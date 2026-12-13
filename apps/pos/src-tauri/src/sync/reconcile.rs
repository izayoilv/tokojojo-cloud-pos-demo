//! Applies uploaded `syncOfflineBatch` results, fetches server invoices, and
//! exposes the only quarantine-requeue path.
//!
//! The raw GraphQL `data` stored by the outbox service is the source of truth.
//! A result that does not exactly cover the persisted batch items is a protocol
//! error: the batch stays `IN_FLIGHT` and resumable instead of guessing.

use std::collections::{HashMap, HashSet};

use serde::Deserialize;

use crate::api::error::{API_INVALID_RESPONSE, SYNC_REJECTED, USER_DISABLED};
use crate::api::operations::Sale as SaleQuery;
use crate::auth::acting::ActingUser;
use crate::auth::local_users::LAST_LOCAL_USER_KEY;
use crate::auth::session::SessionManager;
use crate::db::repos::Repositories;
use crate::db::repos::outbox::{
    BatchApplySummary, BatchItemApply, BatchItemApplyRequest, SyncBatchItemStatus, SyncBatchStatus,
    SyncItemType,
};
use crate::error::{BLOCKED, PosError};

/// Missing invoices retried per pass. A failed fetch stays retryable.
pub const INVOICE_RETRY_LIMIT: i64 = 50;

/// Result of applying one uploaded batch.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ApplyOutcome {
    pub completed: bool,
    pub summary: BatchApplySummary,
    pub invoices_fetched: u32,
}

type MatchedResults = (Vec<BatchItemApplyRequest>, Vec<(SyncItemType, String)>);

pub struct ReconcileService;

impl ReconcileService {
    /// Applies every item in one uploaded batch and then retries missing
    /// invoices. The batch is completed only when its full item set was applied.
    pub async fn apply(
        session: &SessionManager,
        client_batch_id: &str,
    ) -> Result<ApplyOutcome, PosError> {
        let database = session.database().await?;
        let repositories = Repositories::new(&database);
        let stored = repositories
            .outbox
            .get_batch(client_batch_id)
            .await?
            .ok_or_else(|| invalid_result(format!("batch {client_batch_id} does not exist")))?;

        match stored.status {
            SyncBatchStatus::Completed => {
                return Ok(ApplyOutcome {
                    completed: true,
                    ..ApplyOutcome::default()
                });
            }
            SyncBatchStatus::Quarantined => {
                return Err(PosError::new(
                    SYNC_REJECTED,
                    "the sync batch is quarantined and cannot be applied",
                ));
            }
            SyncBatchStatus::Pending => {
                return Err(invalid_result("the sync batch has not been uploaded"));
            }
            SyncBatchStatus::InFlight => {}
        }

        let result_json = stored
            .result_json
            .as_deref()
            .ok_or_else(|| invalid_result("the uploaded batch has no result"))?;
        let raw = parse_result(result_json)?;
        let server_batch_id = stored
            .server_batch_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| invalid_result("the uploaded batch has no server id"))?;

        if raw.batch_id.is_empty() || raw.batch_id != server_batch_id {
            return Err(invalid_result(format!(
                "batch id {} does not match the uploaded batch",
                raw.batch_id
            )));
        }
        if raw.shifts.len() as i64 != stored.shift_count
            || raw.orders.len() as i64 != stored.order_count
        {
            return Err(invalid_result("result counts do not match the batch"));
        }

        let batch_items = repositories
            .outbox
            .list_batch_items(client_batch_id)
            .await?;
        let (items, disabled_items) = match_results(&batch_items, raw)?;

        let summary = repositories
            .outbox
            .apply_batch_results(client_batch_id, &items, &session.now_rfc3339())
            .await?;

        for (item_type, item_id) in disabled_items {
            let user_id = match item_type {
                SyncItemType::Sale => repositories
                    .sales
                    .get_sale(&item_id)
                    .await?
                    .map(|sale| sale.user_id),
                SyncItemType::Shift => repositories
                    .shifts
                    .get_shift(&item_id)
                    .await?
                    .map(|shift| shift.user_id),
            };
            if let Some(user_id) = user_id {
                deactivate_local_cashier(&repositories, &user_id, session).await;
            }
        }

        let invoices_fetched = retry_missing_invoices(session, INVOICE_RETRY_LIMIT).await?;

        Ok(ApplyOutcome {
            completed: true,
            summary,
            invoices_fetched,
        })
    }

    /// Fetches `sale(id)` for synced sales that have no server invoice yet.
    ///
    /// A failed fetch keeps the local receipt number and leaves the row for a
    /// later pass. Only a device-auth block stops the retry loop.
    pub async fn retry_missing_invoices(
        session: &SessionManager,
        limit: i64,
    ) -> Result<u32, PosError> {
        retry_missing_invoices(session, limit).await
    }

    /// Requeues operator-quarantined rows. This is the only requeue path.
    pub async fn retry_quarantine(session: &SessionManager) -> Result<u64, PosError> {
        let database = session.database().await?;
        Repositories::new(&database)
            .outbox
            .retry_quarantined(&session.now_rfc3339())
            .await
    }
}

async fn retry_missing_invoices(session: &SessionManager, limit: i64) -> Result<u32, PosError> {
    let view = session.view().await;
    if !view.unlocked || !view.has_access_token {
        return Ok(0);
    }
    let Some(device_user_id) = view.user_id else {
        return Ok(0);
    };

    let database = session.database().await?;
    let repositories = Repositories::new(&database);
    let sales = repositories
        .sales
        .list_synced_sales_missing_invoice(limit)
        .await?;

    let mut fetched = 0u32;
    for sale in sales {
        let Some(server_id) = sale.server_id.as_deref().filter(|id| !id.is_empty()) else {
            continue;
        };
        match fetch_invoice(session, &device_user_id, server_id, &sale.client_order_id).await {
            Ok(true) => fetched = fetched.saturating_add(1),
            Ok(false) => {}
            Err(error) if error.code == BLOCKED => return Err(error),
            Err(error) => tracing::debug!(
                code = error.code,
                client_order_id = %sale.client_order_id,
                "invoice fetch failed; the local receipt number stays and the sale is retried later"
            ),
        }
    }
    Ok(fetched)
}

async fn fetch_invoice(
    session: &SessionManager,
    device_user_id: &str,
    server_id: &str,
    client_order_id: &str,
) -> Result<bool, PosError> {
    let actor = ActingUser::for_terminal_read(device_user_id)?;
    let context = session.request_context(Some(&actor)).await?;
    let remote = session
        .api_client()
        .graphql::<SaleQuery>(
            &context,
            crate::api::operations::sale::Variables {
                id: server_id.to_owned(),
            },
        )
        .await?
        .sale
        .ok_or_else(|| invalid_result("the invoice query returned no sale"))?;

    if remote.id != server_id || remote.client_order_id.as_deref() != Some(client_order_id) {
        return Err(invalid_result(
            "the invoice response does not belong to the synced sale",
        ));
    }
    let invoice_no = remote.invoice_no.trim();
    if invoice_no.is_empty() {
        return Ok(false);
    }

    let database = session.database().await?;
    Repositories::new(&database)
        .sales
        .set_sale_invoice(
            client_order_id,
            invoice_no,
            &remote.received_at,
            &session.now_rfc3339(),
        )
        .await?;
    Ok(true)
}

async fn deactivate_local_cashier(
    repositories: &Repositories,
    user_id: &str,
    session: &SessionManager,
) {
    let now = session.now_rfc3339();
    if let Err(error) = repositories
        .users
        .set_user_active(user_id, false, &now)
        .await
    {
        tracing::warn!(
            code = error.code,
            user_id,
            "failed to deactivate a disabled local cashier"
        );
        return;
    }
    if let Err(error) = repositories
        .settings
        .delete_if_value(LAST_LOCAL_USER_KEY, user_id)
        .await
    {
        tracing::warn!(
            code = error.code,
            user_id,
            "failed to clear a disabled local cashier selection"
        );
    }
}

fn match_results(
    batch_items: &[crate::db::repos::outbox::SyncBatchItem],
    raw: RawBatch,
) -> Result<MatchedResults, PosError> {
    if batch_items.is_empty() {
        return Err(invalid_result("the batch has no items"));
    }

    let mut shifts = HashMap::new();
    let mut sales = HashMap::new();
    for item in batch_items {
        let target = match item.item_type {
            SyncItemType::Shift => &mut shifts,
            SyncItemType::Sale => &mut sales,
        };
        if target.insert(item.item_id.clone(), item).is_some() {
            return Err(invalid_result("the batch has duplicate item rows"));
        }
    }

    let mut applied = Vec::with_capacity(batch_items.len());
    let mut seen = HashSet::with_capacity(batch_items.len());
    let mut disabled_cashiers = Vec::new();
    for raw_item in raw.shifts {
        push_result(
            SyncItemType::Shift,
            &mut shifts,
            raw_item,
            &mut applied,
            &mut seen,
            &mut disabled_cashiers,
        )?;
    }
    for raw_item in raw.orders {
        push_result(
            SyncItemType::Sale,
            &mut sales,
            raw_item,
            &mut applied,
            &mut seen,
            &mut disabled_cashiers,
        )?;
    }

    if applied.len() != batch_items.len() || !shifts.is_empty() || !sales.is_empty() {
        return Err(invalid_result(
            "result items do not match the persisted batch items",
        ));
    }

    Ok((applied, disabled_cashiers))
}
fn push_result(
    item_type: SyncItemType,
    expected: &mut HashMap<String, &crate::db::repos::outbox::SyncBatchItem>,
    raw: RawItem,
    applied: &mut Vec<BatchItemApplyRequest>,
    seen: &mut HashSet<(SyncItemType, String)>,
    disabled_cashiers: &mut Vec<(SyncItemType, String)>,
) -> Result<(), PosError> {
    if raw.client_id.is_empty() {
        return Err(invalid_result("a result item has an empty client id"));
    }
    if expected.remove(&raw.client_id).is_none() {
        return Err(invalid_result(format!(
            "result item {} is not part of the batch",
            raw.client_id
        )));
    }
    if !seen.insert((item_type, raw.client_id.clone())) {
        return Err(invalid_result(format!(
            "result item {} appears more than once",
            raw.client_id
        )));
    }

    let server_id = raw.server_id.filter(|id| !id.is_empty());
    let apply = match raw.status {
        RawStatus::Accepted => BatchItemApply::Synced {
            status: SyncBatchItemStatus::Accepted,
            server_id: required_server_id(server_id)?,
            code: raw.code,
            message: raw.message,
        },
        RawStatus::Duplicate => match server_id {
            Some(server_id) => BatchItemApply::Synced {
                status: SyncBatchItemStatus::Duplicate,
                server_id,
                code: raw.code,
                message: raw.message,
            },
            None => BatchItemApply::DuplicateNull {
                message: raw.message.unwrap_or_else(|| {
                    "the original batch was only partially processed".to_owned()
                }),
            },
        },
        RawStatus::Flagged => BatchItemApply::Synced {
            status: SyncBatchItemStatus::Flagged,
            server_id: required_server_id(server_id)?,
            code: raw.code,
            message: raw.message,
        },
        RawStatus::Rejected => {
            let code = raw.code.unwrap_or_else(|| SYNC_REJECTED.to_owned());
            if code == USER_DISABLED {
                disabled_cashiers.push((item_type, raw.client_id.clone()));
            }
            BatchItemApply::Rejected {
                code,
                message: raw
                    .message
                    .unwrap_or_else(|| "the server rejected this item".to_owned()),
                server_id,
            }
        }
    };

    applied.push(BatchItemApplyRequest {
        item_type,
        item_id: raw.client_id,
        apply,
    });
    Ok(())
}

fn required_server_id(server_id: Option<String>) -> Result<String, PosError> {
    server_id.ok_or_else(|| invalid_result("a synced result is missing its server id"))
}

fn parse_result(result_json: &str) -> Result<RawBatch, PosError> {
    let parsed: RawResult = serde_json::from_str(result_json)
        .map_err(|error| invalid_result(format!("result JSON is invalid: {error}")))?;
    Ok(parsed.sync_offline_batch)
}

fn invalid_result(detail: impl Into<String>) -> PosError {
    PosError::new(
        API_INVALID_RESPONSE,
        format!("syncOfflineBatch result is invalid: {}", detail.into()),
    )
}

#[derive(Deserialize)]
struct RawResult {
    #[serde(rename = "syncOfflineBatch")]
    sync_offline_batch: RawBatch,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawBatch {
    batch_id: String,
    shifts: Vec<RawItem>,
    orders: Vec<RawItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawItem {
    client_id: String,
    status: RawStatus,
    server_id: Option<String>,
    code: Option<String>,
    message: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
enum RawStatus {
    Accepted,
    Duplicate,
    Flagged,
    Rejected,
}
#[cfg(test)]
mod tests {
    use chrono::{DateTime, TimeZone, Utc};
    use serde_json::{Value, json};
    use wiremock::matchers::{body_string_contains, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    use zeroize::Zeroizing;

    use super::*;
    use crate::api::ApiClient;
    use crate::auth::session::SessionManager;
    use crate::config::RuntimeConfig;
    use crate::db::PosDatabase;
    use crate::db::repos::SyncState;
    use crate::db::repos::meta::DeviceStatus;
    use crate::db::repos::outbox::{DUPLICATE_NULL_CODE, SyncBatchItemStatus, requeue_in};
    use crate::db::repos::sales::{
        LocalSale, LocalSaleItem, LocalSalePayment, PaymentMethod, SaleSettlement, SaleSource,
        SaleStatus, SaleWrite,
    };
    use crate::db::repos::shifts::{LocalShift, ShiftSource, ShiftStatus};
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};
    use crate::db::repos::users::{LocalUser, UserRole};

    const DEVICE_USER: &str = "device-user";
    const ACCESS_TOKEN: &str = "access-token";
    const DEVICE_ID: &str = "device-1";
    const SERVER_TIME: &str = "2026-12-09T10:00:00.000Z";
    const SHIFT_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e70";
    const SALE_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e72";
    const CASHIER_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e71";
    const SALE_ID_2: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e75";
    const PRODUCT_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e73";
    const UNIT_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e74";

    struct Fixture {
        _directory: tempfile::TempDir,
        database: PosDatabase,
        manager: SessionManager,
    }

    impl Fixture {
        async fn shutdown(self) {
            let _ = self.manager.lock().await;
            let _ = self.database.close().await;
        }

        fn repositories(&self) -> Repositories {
            Repositories::new(&self.database)
        }
    }

    fn fixed_now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 9, 10, 0, 0)
            .single()
            .expect("fixed test time")
    }

    fn runtime_config(server: &MockServer) -> RuntimeConfig {
        RuntimeConfig {
            api_base_url: reqwest::Url::parse(&format!("{}/graphql", server.uri()))
                .expect("graphql url"),
            support_phone: None,
            support_qr: None,
        }
    }

    async fn fixture(server: &MockServer, access_token: Option<&str>) -> Fixture {
        let (directory, path) = temp_db();
        let database = open_migrated(&path).await;
        Repositories::new(&database)
            .meta
            .set_device_state(Some(DEVICE_ID), Some(DeviceStatus::Active), TIMESTAMP)
            .await
            .expect("seed device meta");
        let manager = SessionManager::new_with_clock(
            ApiClient::new(runtime_config(server)).expect("client"),
            directory.path(),
            Zeroizing::new([0x42; 32]),
            std::sync::Arc::new(fixed_now),
        );
        manager
            .install_test_session(database.clone(), Some(DEVICE_USER), access_token)
            .await;
        Fixture {
            _directory: directory,
            database,
            manager,
        }
    }

    fn local_shift(status: ShiftStatus) -> LocalShift {
        LocalShift {
            client_shift_id: SHIFT_ID.to_owned(),
            server_id: None,
            user_id: CASHIER_ID.to_owned(),
            username: "kasir".to_owned(),
            user_name: "Budi".to_owned(),
            status,
            source: ShiftSource::Offline,
            opening_cash: "100000".to_owned(),
            expected_cash: (status == ShiftStatus::Closed).then(|| "105000".to_owned()),
            actual_cash: (status == ShiftStatus::Closed).then(|| "105000".to_owned()),
            opened_at: TIMESTAMP.to_owned(),
            opened_at_client: Some(SERVER_TIME.to_owned()),
            closed_at: (status == ShiftStatus::Closed).then(|| TIMESTAMP.to_owned()),
            closed_at_client: (status == ShiftStatus::Closed).then(|| SERVER_TIME.to_owned()),
            sync_state: SyncState::Pending,
            sync_error_code: None,
            sync_error_message: None,
            server_received_at: None,
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn sale_write(
        sync_state: SyncState,
        server_id: Option<&str>,
        invoice_no: Option<&str>,
    ) -> SaleWrite {
        sale_write_for(SALE_ID, 1, sync_state, server_id, invoice_no)
    }

    fn sale_write_for(
        id: &str,
        seq: i64,
        sync_state: SyncState,
        server_id: Option<&str>,
        invoice_no: Option<&str>,
    ) -> SaleWrite {
        let mut write = base_sale_write(sync_state, server_id, invoice_no);
        write.sale.client_order_id = id.to_owned();
        write.sale.client_seq = seq;
        write.items[0].id = format!("item-{id}");
        write.items[0].sale_id = id.to_owned();
        write.payments[0].id = format!("payment-{id}");
        write.payments[0].sale_id = id.to_owned();
        write
    }

    fn base_sale_write(
        sync_state: SyncState,
        server_id: Option<&str>,
        invoice_no: Option<&str>,
    ) -> SaleWrite {
        let items = vec![LocalSaleItem {
            id: "item-1".to_owned(),
            sale_id: SALE_ID.to_owned(),
            line_no: 1,
            product_id: PRODUCT_ID.to_owned(),
            product_unit_id: UNIT_ID.to_owned(),
            sku: "SKU-1".to_owned(),
            product_name: "Teh".to_owned(),
            unit_name: "pcs".to_owned(),
            qty: "1".to_owned(),
            qty_base: "1".to_owned(),
            unit_price: "5000".to_owned(),
            discount: "0".to_owned(),
            subtotal: "5000".to_owned(),
            server_item_id: None,
            created_at: TIMESTAMP.to_owned(),
        }];
        let payments = vec![LocalSalePayment {
            id: "payment-1".to_owned(),
            sale_id: SALE_ID.to_owned(),
            line_no: 1,
            method: PaymentMethod::Cash,
            amount: "5000".to_owned(),
            cash_received: Some("5000".to_owned()),
            change: Some("0".to_owned()),
            payment_ref: None,
            paid_at: TIMESTAMP.to_owned(),
            shift_id: Some(SHIFT_ID.to_owned()),
            received_by_user_id: Some(CASHIER_ID.to_owned()),
            created_at: TIMESTAMP.to_owned(),
        }];
        SaleWrite {
            sale: LocalSale {
                client_order_id: SALE_ID.to_owned(),
                server_id: server_id.map(str::to_owned),
                invoice_no: invoice_no.map(str::to_owned),
                client_seq: 1,
                shift_id: SHIFT_ID.to_owned(),
                user_id: CASHIER_ID.to_owned(),
                username: "kasir".to_owned(),
                user_name: "Budi".to_owned(),
                customer_id: None,
                customer_name: None,
                settlement: SaleSettlement::Cash,
                source: SaleSource::Offline,
                status: SaleStatus::Completed,
                subtotal: "5000".to_owned(),
                discount: "0".to_owned(),
                total_amount: "5000".to_owned(),
                refunded_amount: "0".to_owned(),
                voided_at: None,
                void_reason: None,
                returns_json: "[]".to_owned(),
                mirror_refresh_pending: false,
                signature: Some("test-signature".to_owned()),
                sync_state,
                sync_error_code: None,
                sync_error_message: None,
                client_created_at: SERVER_TIME.to_owned(),
                created_at: TIMESTAMP.to_owned(),
                server_received_at: None,
                updated_at: TIMESTAMP.to_owned(),
            },
            items,
            payments,
            movements: vec![],
            balances: vec![],
        }
    }

    async fn seed_shift_and_sale(fixture: &Fixture, queue_shift: bool) {
        let repositories = fixture.repositories();
        repositories
            .shifts
            .save_shift(&local_shift(ShiftStatus::Closed))
            .await
            .expect("save shift");
        if queue_shift {
            let shift_id = SHIFT_ID.to_owned();
            fixture
                .database
                .connection()
                .call(move |connection| {
                    requeue_in(
                        connection,
                        SyncItemType::Shift,
                        &shift_id,
                        TIMESTAMP,
                        TIMESTAMP,
                    )
                })
                .await
                .expect("queue shift");
        }
        repositories
            .sales
            .insert_sale_with_items_and_outbox(&sale_write(SyncState::Pending, None, None))
            .await
            .expect("insert queued sale");
    }

    async fn seed_extra_sale(fixture: &Fixture, id: &str, seq: i64) {
        fixture
            .repositories()
            .sales
            .insert_sale_with_items_and_outbox(&sale_write_for(
                id,
                seq,
                SyncState::Pending,
                None,
                None,
            ))
            .await
            .expect("insert extra queued sale");
    }

    async fn seed_synced_sale(fixture: &Fixture, invoice_no: Option<&str>) {
        fixture
            .repositories()
            .shifts
            .save_shift(&local_shift(ShiftStatus::Closed))
            .await
            .expect("save shift");
        fixture
            .repositories()
            .sales
            .insert_sale_with_items(&sale_write(
                SyncState::Synced,
                Some("server-sale-1"),
                invoice_no,
            ))
            .await
            .expect("insert synced sale");
    }

    async fn seed_batch(
        fixture: &Fixture,
        batch_id: &str,
        items: &[(SyncItemType, &str)],
        attempts: &[i64],
        result: Value,
    ) {
        let batch_id = batch_id.to_owned();
        let items = items
            .iter()
            .zip(attempts.iter())
            .map(|((item_type, item_id), attempts)| (*item_type, (*item_id).to_owned(), *attempts))
            .collect::<Vec<_>>();
        let order_count = items
            .iter()
            .filter(|(item_type, _, _)| *item_type == SyncItemType::Sale)
            .count() as i64;
        let shift_count = items
            .iter()
            .filter(|(item_type, _, _)| *item_type == SyncItemType::Shift)
            .count() as i64;
        let result_json = serde_json::to_string(&result).expect("result json");
        fixture
            .database
            .connection()
            .call(move |connection| {
                let transaction = connection.transaction()?;
                transaction.execute(
                    "INSERT INTO sync_batches (
                        client_batch_id, server_batch_id, batch_hash, payload_json,
                        result_json, order_count, shift_count, status, attempts,
                        created_at, updated_at
                     ) VALUES (?1, 'server-batch', 'hash', '{}', ?2, ?3, ?4,
                               'IN_FLIGHT', 1, ?5, ?5)",
                    rusqlite::params![batch_id, result_json, order_count, shift_count, TIMESTAMP],
                )?;
                for (item_type, item_id, attempts) in items {
                    transaction.execute(
                        "INSERT INTO sync_batch_items (
                            batch_id, item_type, item_id, status, quarantined,
                            created_at, updated_at
                         ) VALUES (?1, ?2, ?3, 'PENDING', 0, ?4, ?4)",
                        rusqlite::params![batch_id, item_type.as_str(), item_id, TIMESTAMP],
                    )?;
                    let changed = transaction.execute(
                        "UPDATE sync_queue SET
                            status = 'BATCHED',
                            batch_id = ?3,
                            attempts = ?4,
                            last_attempt_at = ?5,
                            updated_at = ?5
                         WHERE item_type = ?1 AND item_id = ?2",
                        rusqlite::params![
                            item_type.as_str(),
                            item_id,
                            batch_id,
                            attempts,
                            TIMESTAMP
                        ],
                    )?;
                    if changed != 1 {
                        return Err(rusqlite::Error::QueryReturnedNoRows);
                    }
                }
                transaction.commit()?;
                Ok::<(), rusqlite::Error>(())
            })
            .await
            .expect("seed batch");
    }

    fn result(batch_id: &str, shifts: Vec<Value>, orders: Vec<Value>) -> Value {
        json!({"syncOfflineBatch": {
            "batchId": batch_id,
            "shifts": shifts,
            "orders": orders
        }})
    }

    fn item(
        client_id: &str,
        status: &str,
        server_id: Option<&str>,
        code: Option<&str>,
        message: Option<&str>,
    ) -> Value {
        json!({
            "clientId": client_id,
            "status": status,
            "serverId": server_id,
            "code": code,
            "message": message
        })
    }

    async fn sale_state(fixture: &Fixture) -> LocalSale {
        fixture
            .repositories()
            .sales
            .get_sale(SALE_ID)
            .await
            .expect("sale")
            .expect("sale row")
    }

    async fn batch_status(fixture: &Fixture, batch_id: &str) -> SyncBatchStatus {
        fixture
            .repositories()
            .outbox
            .get_batch(batch_id)
            .await
            .expect("batch")
            .expect("batch row")
            .status
    }

    #[tokio::test]
    async fn accepted_results_mark_shift_and_sale_synced() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, true).await;
        seed_batch(
            &fixture,
            "batch-1",
            &[
                (SyncItemType::Shift, SHIFT_ID),
                (SyncItemType::Sale, SALE_ID),
            ],
            &[1, 1],
            result(
                "server-batch",
                vec![item(
                    SHIFT_ID,
                    "ACCEPTED",
                    Some("server-shift-1"),
                    None,
                    None,
                )],
                vec![item(SALE_ID, "ACCEPTED", Some("server-sale-1"), None, None)],
            ),
        )
        .await;

        let outcome = ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect("apply accepted");
        assert!(outcome.completed);
        assert_eq!(outcome.summary.accepted, 2);

        let sale = sale_state(&fixture).await;
        assert_eq!(sale.sync_state, SyncState::Synced);
        assert_eq!(sale.server_id.as_deref(), Some("server-sale-1"));
        assert!(sale.server_received_at.is_some());
        assert!(
            sale.invoice_no.is_none(),
            "invoice waits for the sale query"
        );

        let shift = fixture
            .repositories()
            .shifts
            .get_shift(SHIFT_ID)
            .await
            .expect("shift")
            .expect("shift row");
        assert_eq!(shift.sync_state, SyncState::Synced);
        assert_eq!(shift.server_id.as_deref(), Some("server-shift-1"));
        assert_eq!(
            batch_status(&fixture, "batch-1").await,
            SyncBatchStatus::Completed
        );

        let status = fixture
            .repositories()
            .outbox
            .sync_status()
            .await
            .expect("sync status");
        assert_eq!(status.pending, 0);
        assert_eq!(status.accepted, 2);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn duplicate_with_a_server_id_is_synced() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, false).await;
        seed_batch(
            &fixture,
            "batch-1",
            &[(SyncItemType::Sale, SALE_ID)],
            &[1],
            result(
                "server-batch",
                vec![],
                vec![item(
                    SALE_ID,
                    "DUPLICATE",
                    Some("server-sale-1"),
                    Some("DUPLICATE_ORDER"),
                    None,
                )],
            ),
        )
        .await;

        let outcome = ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect("apply duplicate");
        assert_eq!(outcome.summary.duplicate, 1);

        let sale = sale_state(&fixture).await;
        assert_eq!(sale.sync_state, SyncState::Synced);
        assert_eq!(sale.server_id.as_deref(), Some("server-sale-1"));
        assert_eq!(
            batch_status(&fixture, "batch-1").await,
            SyncBatchStatus::Completed
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn flagged_results_stay_distinguishable_after_sync() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, false).await;
        seed_batch(
            &fixture,
            "batch-1",
            &[(SyncItemType::Sale, SALE_ID)],
            &[1],
            result(
                "server-batch",
                vec![],
                vec![item(
                    SALE_ID,
                    "FLAGGED",
                    Some("server-sale-1"),
                    Some("ORDER_FLAGGED"),
                    Some("harga berbeda"),
                )],
            ),
        )
        .await;

        ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect("apply flagged");

        let sale = sale_state(&fixture).await;
        assert_eq!(sale.sync_state, SyncState::Synced);
        assert_eq!(sale.server_id.as_deref(), Some("server-sale-1"));
        let items = fixture
            .repositories()
            .outbox
            .list_batch_items("batch-1")
            .await
            .expect("batch items");
        assert_eq!(items[0].status, SyncBatchItemStatus::Flagged);
        assert_eq!(items[0].code.as_deref(), Some("ORDER_FLAGGED"));
        assert_eq!(
            fixture
                .repositories()
                .outbox
                .sync_status()
                .await
                .expect("sync status")
                .flagged,
            1
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn rejected_results_quarantine_with_code_and_message() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, true).await;
        seed_batch(
            &fixture,
            "batch-1",
            &[
                (SyncItemType::Shift, SHIFT_ID),
                (SyncItemType::Sale, SALE_ID),
            ],
            &[1, 1],
            result(
                "server-batch",
                vec![item(
                    SHIFT_ID,
                    "REJECTED",
                    None,
                    Some("INVALID_SHIFT"),
                    Some("shift tidak valid"),
                )],
                vec![item(
                    SALE_ID,
                    "REJECTED",
                    None,
                    Some("SHIFT_SYNC_REQUIRED"),
                    Some("sinkronkan shift"),
                )],
            ),
        )
        .await;

        let outcome = ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect("apply rejected");
        assert_eq!(outcome.summary.rejected, 2);

        let sale = sale_state(&fixture).await;
        assert_eq!(sale.sync_state, SyncState::Quarantined);
        assert_eq!(sale.sync_error_code.as_deref(), Some("SHIFT_SYNC_REQUIRED"));
        let shift = fixture
            .repositories()
            .shifts
            .get_shift(SHIFT_ID)
            .await
            .expect("shift")
            .expect("shift row");
        assert_eq!(shift.sync_state, SyncState::Quarantined);
        assert_eq!(shift.sync_error_code.as_deref(), Some("INVALID_SHIFT"));
        assert_eq!(
            batch_status(&fixture, "batch-1").await,
            SyncBatchStatus::Completed
        );

        let status = fixture
            .repositories()
            .outbox
            .sync_status()
            .await
            .expect("sync status");
        assert_eq!(status.rejected, 2);
        assert_eq!(status.quarantine.len(), 2);
        assert!(
            status
                .quarantine
                .iter()
                .any(|issue| issue.item_id == SALE_ID && issue.reason == "sinkronkan shift")
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn inactive_customer_rejection_quarantines_without_a_terminal_block() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, false).await;
        seed_batch(
            &fixture,
            "batch-1",
            &[(SyncItemType::Sale, SALE_ID)],
            &[1],
            result(
                "server-batch",
                vec![],
                vec![item(
                    SALE_ID,
                    "REJECTED",
                    None,
                    Some(crate::api::error::CUSTOMER_INACTIVE),
                    Some("pelanggan nonaktif"),
                )],
            ),
        )
        .await;

        ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect("apply customer inactive");

        let sale = sale_state(&fixture).await;
        assert_eq!(sale.sync_state, SyncState::Quarantined);
        assert_eq!(
            sale.sync_error_code.as_deref(),
            Some(crate::api::error::CUSTOMER_INACTIVE)
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn duplicate_null_requeues_then_quarantines_after_five_attempts() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, false).await;

        for attempt in 1..=5 {
            let batch_id = format!("batch-{attempt}");
            if attempt > 1 {
                fixture
                    .database
                    .connection()
                    .call(|connection| {
                        connection.execute(
                            "UPDATE sync_batches SET server_batch_id = NULL
                             WHERE server_batch_id = 'server-batch'",
                            [],
                        )?;
                        Ok::<(), rusqlite::Error>(())
                    })
                    .await
                    .expect("release the previous server batch id");
            }
            seed_batch(
                &fixture,
                &batch_id,
                &[(SyncItemType::Sale, SALE_ID)],
                &[attempt],
                result(
                    "server-batch",
                    vec![],
                    vec![item(
                        SALE_ID,
                        "DUPLICATE",
                        None,
                        Some("DUPLICATE_ORDER"),
                        Some("batch hanya sebagian diproses"),
                    )],
                ),
            )
            .await;

            let outcome = ReconcileService::apply(&fixture.manager, &batch_id)
                .await
                .expect("apply duplicate null");
            assert_eq!(
                batch_status(&fixture, &batch_id).await,
                SyncBatchStatus::Completed
            );

            let sale = sale_state(&fixture).await;
            if attempt < 5 {
                assert_eq!(sale.sync_state, SyncState::Pending);
                assert_eq!(outcome.summary.requeued, 1);
                let queue = fixture
                    .repositories()
                    .outbox
                    .list_pending(10)
                    .await
                    .expect("pending queue");
                assert_eq!(queue.len(), 1);
                assert_eq!(queue[0].item_id, SALE_ID);
                assert_eq!(
                    queue[0].last_error_code.as_deref(),
                    Some(DUPLICATE_NULL_CODE)
                );
            } else {
                assert_eq!(sale.sync_state, SyncState::Quarantined);
                assert_eq!(sale.sync_error_code.as_deref(), Some(DUPLICATE_NULL_CODE));
                assert_eq!(outcome.summary.quarantined, 1);
                let status = fixture
                    .repositories()
                    .outbox
                    .sync_status()
                    .await
                    .expect("sync status");
                assert_eq!(status.quarantine.len(), 1);
                assert_eq!(
                    status.quarantine[0].code.as_deref(),
                    Some(DUPLICATE_NULL_CODE)
                );
            }
        }

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn malformed_results_keep_the_batch_resumable() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, false).await;
        seed_batch(
            &fixture,
            "batch-1",
            &[(SyncItemType::Sale, SALE_ID)],
            &[1],
            result("server-batch", vec![], vec![]),
        )
        .await;

        let error = ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect_err("a missing item is a protocol error");
        assert_eq!(error.code, API_INVALID_RESPONSE);
        assert_eq!(
            batch_status(&fixture, "batch-1").await,
            SyncBatchStatus::InFlight
        );
        assert_eq!(sale_state(&fixture).await.sync_state, SyncState::Pending);

        let corrected = serde_json::to_string(&result(
            "server-batch",
            vec![],
            vec![item(SALE_ID, "ACCEPTED", Some("server-sale-1"), None, None)],
        ))
        .expect("corrected result");
        fixture
            .database
            .connection()
            .call(move |connection| {
                connection.execute(
                    "UPDATE sync_batches SET result_json = ?1 WHERE client_batch_id = 'batch-1'",
                    rusqlite::params![corrected],
                )?;
                Ok::<(), rusqlite::Error>(())
            })
            .await
            .expect("rewrite result");

        ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect("the corrected batch applies");
        assert_eq!(sale_state(&fixture).await.sync_state, SyncState::Synced);
        assert_eq!(
            batch_status(&fixture, "batch-1").await,
            SyncBatchStatus::Completed
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn batch_id_mismatch_fails_closed() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, false).await;
        seed_batch(
            &fixture,
            "batch-1",
            &[(SyncItemType::Sale, SALE_ID)],
            &[1],
            result(
                "other-batch",
                vec![],
                vec![item(SALE_ID, "ACCEPTED", Some("server-sale-1"), None, None)],
            ),
        )
        .await;

        let error = ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect_err("a mismatched batch id is a protocol error");
        assert_eq!(error.code, API_INVALID_RESPONSE);
        assert_eq!(
            batch_status(&fixture, "batch-1").await,
            SyncBatchStatus::InFlight
        );
        assert_eq!(sale_state(&fixture).await.sync_state, SyncState::Pending);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn result_count_mismatch_fails_closed() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, false).await;
        seed_batch(
            &fixture,
            "batch-1",
            &[(SyncItemType::Sale, SALE_ID)],
            &[1],
            result("server-batch", vec![], vec![]),
        )
        .await;

        let error = ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect_err("missing results are a protocol error");
        assert_eq!(error.code, API_INVALID_RESPONSE);
        assert_eq!(
            batch_status(&fixture, "batch-1").await,
            SyncBatchStatus::InFlight
        );
        assert_eq!(sale_state(&fixture).await.sync_state, SyncState::Pending);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn unknown_result_client_id_fails_closed() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, false).await;
        seed_batch(
            &fixture,
            "batch-1",
            &[(SyncItemType::Sale, SALE_ID)],
            &[1],
            result(
                "server-batch",
                vec![],
                vec![item(
                    "unknown-sale",
                    "ACCEPTED",
                    Some("server-sale-1"),
                    None,
                    None,
                )],
            ),
        )
        .await;

        let error = ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect_err("an unknown client id is a protocol error");
        assert_eq!(error.code, API_INVALID_RESPONSE);
        assert_eq!(
            batch_status(&fixture, "batch-1").await,
            SyncBatchStatus::InFlight
        );
        assert_eq!(sale_state(&fixture).await.sync_state, SyncState::Pending);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn duplicate_result_client_id_fails_closed() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, false).await;
        seed_extra_sale(&fixture, SALE_ID_2, 2).await;
        seed_batch(
            &fixture,
            "batch-1",
            &[
                (SyncItemType::Sale, SALE_ID),
                (SyncItemType::Sale, SALE_ID_2),
            ],
            &[1, 1],
            result(
                "server-batch",
                vec![],
                vec![
                    item(SALE_ID, "ACCEPTED", Some("server-sale-1"), None, None),
                    item(SALE_ID, "ACCEPTED", Some("server-sale-2"), None, None),
                ],
            ),
        )
        .await;

        let error = ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect_err("a duplicate client id is a protocol error");
        assert_eq!(error.code, API_INVALID_RESPONSE);
        assert_eq!(
            batch_status(&fixture, "batch-1").await,
            SyncBatchStatus::InFlight
        );
        assert_eq!(sale_state(&fixture).await.sync_state, SyncState::Pending);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn result_in_the_wrong_array_fails_closed() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, true).await;
        seed_batch(
            &fixture,
            "batch-1",
            &[
                (SyncItemType::Shift, SHIFT_ID),
                (SyncItemType::Sale, SALE_ID),
            ],
            &[1, 1],
            result(
                "server-batch",
                vec![item(SALE_ID, "ACCEPTED", Some("server-sale-1"), None, None)],
                vec![item(
                    SHIFT_ID,
                    "ACCEPTED",
                    Some("server-shift-1"),
                    None,
                    None,
                )],
            ),
        )
        .await;

        let error = ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect_err("a shift id in the order array is a protocol error");
        assert_eq!(error.code, API_INVALID_RESPONSE);
        assert_eq!(
            batch_status(&fixture, "batch-1").await,
            SyncBatchStatus::InFlight
        );
        assert_eq!(sale_state(&fixture).await.sync_state, SyncState::Pending);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn rejected_disabled_cashier_is_deactivated_not_blocked() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, true).await;
        fixture
            .repositories()
            .users
            .upsert_user(&LocalUser {
                id: CASHIER_ID.to_owned(),
                username: "kasir".to_owned(),
                name: "Budi".to_owned(),
                role: UserRole::Cashier,
                is_active: true,
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed cashier");
        fixture
            .repositories()
            .settings
            .set(LAST_LOCAL_USER_KEY, CASHIER_ID, TIMESTAMP)
            .await
            .expect("select cashier");
        seed_batch(
            &fixture,
            "batch-1",
            &[
                (SyncItemType::Shift, SHIFT_ID),
                (SyncItemType::Sale, SALE_ID),
            ],
            &[1, 1],
            result(
                "server-batch",
                vec![item(
                    SHIFT_ID,
                    "REJECTED",
                    None,
                    Some(USER_DISABLED),
                    Some("kasir dinonaktifkan"),
                )],
                vec![item(
                    SALE_ID,
                    "REJECTED",
                    None,
                    Some(USER_DISABLED),
                    Some("kasir dinonaktifkan"),
                )],
            ),
        )
        .await;

        ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect("apply disabled cashier");

        let user = fixture
            .repositories()
            .users
            .find_user(CASHIER_ID)
            .await
            .expect("user")
            .expect("user row");
        assert!(!user.is_active, "the local cashier must be deactivated");
        assert_eq!(
            fixture
                .repositories()
                .settings
                .get(LAST_LOCAL_USER_KEY)
                .await
                .expect("selection"),
            None,
            "the disabled cashier selection must be cleared"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn invoice_fetch_uses_the_device_account_after_a_closed_shift() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Sale"))
            .and(header("authorization", "Bearer access-token"))
            .and(header("x-acting-user-id", DEVICE_USER))
            .and(header("x-client-platform", "TAURI"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {"sale": {
                    "id": "server-sale-1",
                    "invoiceNo": "INV-1",
                    "clientOrderId": SALE_ID,
                    "receivedAt": SERVER_TIME,
                    "status": "COMPLETED",
                    "totalAmount": "5000",
                    "voidedAt": null,
                    "voidReason": null,
                    "items": [],
                    "returns": []
                }}
            })))
            .mount(&server)
            .await;
        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        seed_synced_sale(&fixture, None).await;

        let fetched = ReconcileService::retry_missing_invoices(&fixture.manager, 50)
            .await
            .expect("fetch invoice");
        assert_eq!(fetched, 1);

        let sale = sale_state(&fixture).await;
        assert_eq!(sale.invoice_no.as_deref(), Some("INV-1"));
        assert_eq!(sale.server_received_at.as_deref(), Some(SERVER_TIME));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn failed_invoice_fetch_keeps_the_local_number_and_retries() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Sale"))
            .respond_with(ResponseTemplate::new(500).set_body_json(json!({
                "error": {"code": "INTERNAL_SERVER_ERROR", "message": "coba lagi"}
            })))
            .mount(&server)
            .await;
        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        seed_synced_sale(&fixture, None).await;

        let fetched = ReconcileService::retry_missing_invoices(&fixture.manager, 50)
            .await
            .expect("failed fetch is not fatal");
        assert_eq!(fetched, 0);
        let sale = sale_state(&fixture).await;
        assert!(sale.invoice_no.is_none());
        assert_eq!(sale.client_seq, 1, "the local receipt sequence is kept");

        server.reset().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Sale"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {"sale": {
                    "id": "server-sale-1",
                    "invoiceNo": "INV-2",
                    "clientOrderId": SALE_ID,
                    "receivedAt": SERVER_TIME,
                    "status": "COMPLETED",
                    "totalAmount": "5000",
                    "voidedAt": null,
                    "voidReason": null,
                    "items": [],
                    "returns": []
                }}
            })))
            .mount(&server)
            .await;

        let fetched = ReconcileService::retry_missing_invoices(&fixture.manager, 50)
            .await
            .expect("retry invoice");
        assert_eq!(fetched, 1);
        assert_eq!(
            sale_state(&fixture).await.invoice_no.as_deref(),
            Some("INV-2")
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn retry_quarantine_resets_rows_and_is_the_only_requeue() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, false).await;
        fixture
            .database
            .connection()
            .call(|connection| {
                connection.execute(
                    "UPDATE sales SET
                        sync_state = 'QUARANTINED',
                        sync_error_code = 'CUSTOMER_INACTIVE',
                        sync_error_message = 'pelanggan nonaktif'
                     WHERE client_order_id = ?1",
                    rusqlite::params![SALE_ID],
                )?;
                connection.execute(
                    "UPDATE sync_queue SET
                        status = 'QUARANTINED',
                        attempts = 3,
                        last_error_code = 'CUSTOMER_INACTIVE',
                        last_error_message = 'pelanggan nonaktif'
                     WHERE item_type = 'SALE' AND item_id = ?1",
                    rusqlite::params![SALE_ID],
                )?;
                Ok::<(), rusqlite::Error>(())
            })
            .await
            .expect("seed quarantine");

        let requeued = ReconcileService::retry_quarantine(&fixture.manager)
            .await
            .expect("retry quarantine");
        assert_eq!(requeued, 1);

        let sale = sale_state(&fixture).await;
        assert_eq!(sale.sync_state, SyncState::Pending);
        assert!(sale.sync_error_code.is_none());
        let queue = fixture
            .repositories()
            .outbox
            .list_pending(10)
            .await
            .expect("pending queue");
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].attempts, 0);
        assert!(queue[0].last_error_code.is_none());

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn retry_quarantine_and_resync_clear_the_rejected_item_list() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, false).await;
        seed_batch(
            &fixture,
            "batch-1",
            &[(SyncItemType::Sale, SALE_ID)],
            &[1],
            result(
                "server-batch",
                vec![],
                vec![item(
                    SALE_ID,
                    "REJECTED",
                    None,
                    Some(crate::api::error::CUSTOMER_INACTIVE),
                    Some("pelanggan nonaktif"),
                )],
            ),
        )
        .await;
        ReconcileService::apply(&fixture.manager, "batch-1")
            .await
            .expect("apply rejected sale");

        let status = fixture
            .repositories()
            .outbox
            .sync_status()
            .await
            .expect("sync status");
        assert_eq!(status.rejected, 1);
        assert_eq!(status.rejected_items.len(), 1);

        ReconcileService::retry_quarantine(&fixture.manager)
            .await
            .expect("retry quarantine");
        let status = fixture
            .repositories()
            .outbox
            .sync_status()
            .await
            .expect("sync status after retry");
        assert_eq!(
            status.rejected, 1,
            "cumulative rejected counts stay cumulative"
        );
        assert!(
            status.rejected_items.is_empty(),
            "a requeued sale must no longer appear as an outstanding rejection"
        );

        fixture
            .database
            .connection()
            .call(|connection| {
                connection.execute(
                    "UPDATE sync_batches SET server_batch_id = NULL
                     WHERE server_batch_id = 'server-batch'",
                    [],
                )?;
                Ok::<(), rusqlite::Error>(())
            })
            .await
            .expect("release the old server batch id");
        seed_batch(
            &fixture,
            "batch-2",
            &[(SyncItemType::Sale, SALE_ID)],
            &[1],
            result(
                "server-batch",
                vec![],
                vec![item(SALE_ID, "ACCEPTED", Some("server-sale-1"), None, None)],
            ),
        )
        .await;
        ReconcileService::apply(&fixture.manager, "batch-2")
            .await
            .expect("apply accepted retry");

        let status = fixture
            .repositories()
            .outbox
            .sync_status()
            .await
            .expect("sync status after success");
        assert_eq!(status.accepted, 1);
        assert_eq!(status.rejected, 1);
        assert!(status.rejected_items.is_empty());

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn a_quarantined_sale_still_counts_for_the_local_shift_close() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;
        seed_shift_and_sale(&fixture, false).await;
        fixture
            .database
            .connection()
            .call(|connection| {
                connection.execute(
                    "UPDATE sync_queue SET status = 'QUARANTINED'
                     WHERE item_type = 'SALE' AND item_id = ?1",
                    rusqlite::params![SALE_ID],
                )?;
                Ok::<(), rusqlite::Error>(())
            })
            .await
            .expect("quarantine sale");

        assert!(
            fixture
                .repositories()
                .sales
                .has_pending_sales_for_shift(SHIFT_ID)
                .await
                .expect("pending sales"),
            "a quarantined cash sale still needs the local close"
        );

        fixture.shutdown().await;
    }
}
