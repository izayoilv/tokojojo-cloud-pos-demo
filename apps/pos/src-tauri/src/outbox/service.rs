//! Build, resume, and upload one signed `syncOfflineBatch` payload.
//!
//! A batch is built once from persisted shift/sale rows. While it is PENDING or
//! IN_FLIGHT every retry reuses the stored `payload_json`, `clientBatchId`, and
//! `batchHash`; new queue rows wait for the next batch. Result application
//! belongs to reconciliation, not this service.

use std::collections::HashSet;

use uuid::Uuid;

use crate::api::error::{
    API_INVALID_RESPONSE, CLOCK_SKEW, CONFLICT, INVALID_NONCE, INVALID_SIGNATURE, QUEUE_LIMIT,
    SYNC_REJECTED,
};
use crate::api::operations::SyncOfflineBatch;
use crate::auth::session::SessionManager;
use crate::db::repos::Repositories;
use crate::db::repos::outbox::{
    NewSyncBatch, NewSyncBatchItem, StoredSyncBatch, SyncBatchStatus, SyncItemType,
};
use crate::db::repos::sales::SaleSource;
use crate::error::{DB_QUERY_FAILED, PosError};
use crate::sync::batch::{self, WireBatch};

/// PENDING sale rows read per page while filling one batch.
const SALE_SCAN_PAGE: i64 = 50;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedBatch {
    pub client_batch_id: String,
    pub batch_hash: String,
    pub payload_json: String,
    pub order_count: i64,
    pub shift_count: i64,
    pub attempts: i64,
    pub resumed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchUploadOutcome {
    pub client_batch_id: String,
    pub server_batch_id: String,
    pub result_json: String,
    pub attempts: i64,
}

pub struct OutboxService;

impl OutboxService {
    /// Returns the unfinished batch unchanged, or builds one from PENDING queue
    /// rows: every SHIFT first, then SALE rows in queue id order. New rows are
    /// never added to an existing unfinished batch.
    pub async fn build_or_resume(
        session: &SessionManager,
        max_items: usize,
    ) -> Result<Option<PreparedBatch>, PosError> {
        let database = session.database().await?;
        let repositories = Repositories::new(&database);

        if let Some(stored) = repositories.outbox.find_unfinished_batch().await? {
            let payload = batch::parse_payload(&stored.payload_json)?;
            validate_stored_payload(&stored, &payload)?;
            return Ok(Some(prepared_from_stored(stored, true)));
        }

        let (shift_limit, order_limit) = batch::batch_limits(max_items);
        let shift_rows = repositories
            .outbox
            .list_pending_type(SyncItemType::Shift, shift_limit as i64)
            .await?;

        let mut shifts = Vec::with_capacity(shift_rows.len());
        let mut included_shift_rows = Vec::with_capacity(shift_rows.len());
        let mut selected_shift_ids = HashSet::with_capacity(shift_rows.len());
        for row in shift_rows {
            let shift = match repositories.shifts.get_shift(&row.item_id).await {
                Ok(Some(shift)) => shift,
                Ok(None) => {
                    record_skip(
                        SyncItemType::Shift,
                        &row.item_id,
                        missing_row("shift", &row.item_id),
                    );
                    continue;
                }
                Err(error) => {
                    record_skip(SyncItemType::Shift, &row.item_id, error);
                    continue;
                }
            };
            match batch::shift_from_local(&shift) {
                Ok(wire) => {
                    selected_shift_ids.insert(shift.client_shift_id.clone());
                    included_shift_rows.push(row);
                    shifts.push(wire);
                }
                Err(error) => record_skip(SyncItemType::Shift, &row.item_id, error),
            }
        }

        let mut orders = Vec::new();
        let mut included_sale_rows = Vec::new();
        let mut cursor = 0i64;
        while orders.len() < order_limit {
            let rows = repositories
                .outbox
                .list_pending_type_after(SyncItemType::Sale, cursor, SALE_SCAN_PAGE)
                .await?;
            let Some(last) = rows.last() else {
                break;
            };
            cursor = last.id;
            for row in rows {
                if orders.len() >= order_limit {
                    break;
                }
                let sale = match repositories.sales.get_sale(&row.item_id).await {
                    Ok(Some(sale)) => sale,
                    Ok(None) => {
                        record_skip(
                            SyncItemType::Sale,
                            &row.item_id,
                            missing_row("sale", &row.item_id),
                        );
                        continue;
                    }
                    Err(error) => {
                        record_skip(SyncItemType::Sale, &row.item_id, error);
                        continue;
                    }
                };
                let shift = match repositories.shifts.get_shift(&sale.shift_id).await {
                    Ok(Some(shift)) => shift,
                    Ok(None) => {
                        record_skip(
                            SyncItemType::Sale,
                            &row.item_id,
                            format!("sale shift {} is missing", sale.shift_id),
                        );
                        continue;
                    }
                    Err(error) => {
                        record_skip(SyncItemType::Sale, &row.item_id, error);
                        continue;
                    }
                };
                // Orders may only join a batch when their shift is in this
                // batch or already created on the server.
                if !selected_shift_ids.contains(&shift.client_shift_id) && shift.server_id.is_none()
                {
                    tracing::debug!(
                        item_id = %row.item_id,
                        shift_id = %sale.shift_id,
                        "sale waits for its shift to be selected in a later batch"
                    );
                    continue;
                }
                // An ONLINE row signs `shiftId` with the server shift id while
                // the batch carries the local id; they must be the same row.
                if sale.source == SaleSource::Online
                    && let Some(server_id) = shift.server_id.as_deref()
                    && server_id != sale.shift_id
                {
                    record_skip(
                        SyncItemType::Sale,
                        &row.item_id,
                        format!(
                            "online sale shift {} does not match the server shift {server_id}",
                            sale.shift_id
                        ),
                    );
                    continue;
                }
                let items = match repositories.sales.list_sale_items(&row.item_id).await {
                    Ok(items) => items,
                    Err(error) => {
                        record_skip(SyncItemType::Sale, &row.item_id, error);
                        continue;
                    }
                };
                let payments = match repositories.sales.list_sale_payments(&row.item_id).await {
                    Ok(payments) => payments,
                    Err(error) => {
                        record_skip(SyncItemType::Sale, &row.item_id, error);
                        continue;
                    }
                };
                match batch::order_from_local(&sale, &items, &payments) {
                    Ok(order) => {
                        included_sale_rows.push(row);
                        orders.push(order);
                    }
                    Err(error) => record_skip(SyncItemType::Sale, &row.item_id, error),
                }
            }
        }

        if shifts.is_empty() && orders.is_empty() {
            return Ok(None);
        }

        let wire = WireBatch::new(Uuid::now_v7().to_string(), shifts, orders)?;
        let payload_json = wire.payload_json()?;
        let now = session.now_rfc3339();
        let items = included_shift_rows
            .iter()
            .map(|row| NewSyncBatchItem {
                item_type: SyncItemType::Shift,
                item_id: row.item_id.clone(),
            })
            .chain(included_sale_rows.iter().map(|row| NewSyncBatchItem {
                item_type: SyncItemType::Sale,
                item_id: row.item_id.clone(),
            }))
            .collect();

        let new_batch = NewSyncBatch {
            client_batch_id: wire.client_batch_id.clone(),
            batch_hash: wire.batch_hash.clone(),
            payload_json: payload_json.clone(),
            order_count: wire.orders.len() as i64,
            shift_count: wire.shifts.len() as i64,
            items,
            created_at: now.clone(),
            updated_at: now,
        };
        repositories.outbox.insert_batch(&new_batch).await?;

        Ok(Some(PreparedBatch {
            client_batch_id: wire.client_batch_id,
            batch_hash: wire.batch_hash,
            payload_json,
            order_count: new_batch.order_count,
            shift_count: new_batch.shift_count,
            attempts: 0,
            resumed: false,
        }))
    }

    /// Uploads the stored payload with a `syncOfflineBatch` device proof and
    /// persists the raw result. Item results are not applied here.
    pub async fn upload_batch(
        session: &SessionManager,
        batch: &PreparedBatch,
    ) -> Result<BatchUploadOutcome, PosError> {
        let database = session.database().await?;
        let repositories = Repositories::new(&database);
        let stored = repositories
            .outbox
            .get_batch(&batch.client_batch_id)
            .await?
            .ok_or_else(|| PosError::new(DB_QUERY_FAILED, "the sync batch no longer exists"))?;

        match stored.status {
            SyncBatchStatus::Quarantined => {
                return Err(PosError::new(
                    SYNC_REJECTED,
                    "the sync batch is quarantined; it is not retried automatically",
                ));
            }
            SyncBatchStatus::Completed => {
                return Err(PosError::new(
                    SYNC_REJECTED,
                    "the sync batch is already completed",
                ));
            }
            SyncBatchStatus::Pending | SyncBatchStatus::InFlight => {}
        }

        // The persisted bytes are the source of truth, not the caller's copy.
        let wire = batch::parse_payload(&stored.payload_json)?;
        validate_stored_payload(&stored, &wire)?;
        let variables = batch::graphql_variables(&wire)?;
        let attempted_at = session.now_rfc3339();
        let attempts = stored.attempts + 1;

        let context = match session.batch_context(&stored.batch_hash).await {
            Ok(context) => context,
            Err(error) => {
                return Err(persist_failure(
                    &repositories,
                    &stored,
                    attempts,
                    &attempted_at,
                    error,
                )
                .await);
            }
        };

        match session
            .api_client()
            .graphql_with_raw::<SyncOfflineBatch>(&context, variables)
            .await
        {
            Ok((data, raw)) => {
                let server_batch_id = data.sync_offline_batch.batch_id;
                let result_json = serde_json::to_string(&raw).map_err(|error| {
                    PosError::new(
                        API_INVALID_RESPONSE,
                        format!("could not store the sync batch result: {error}"),
                    )
                });
                let result_json = match result_json {
                    Ok(result_json) if !server_batch_id.is_empty() => result_json,
                    Ok(_) => {
                        let error = PosError::new(
                            API_INVALID_RESPONSE,
                            "syncOfflineBatch returned an empty batch id",
                        );
                        return Err(persist_failure(
                            &repositories,
                            &stored,
                            attempts,
                            &attempted_at,
                            error,
                        )
                        .await);
                    }
                    Err(error) => {
                        return Err(persist_failure(
                            &repositories,
                            &stored,
                            attempts,
                            &attempted_at,
                            error,
                        )
                        .await);
                    }
                };

                repositories
                    .outbox
                    .record_batch_upload_success(
                        &stored.client_batch_id,
                        &server_batch_id,
                        &result_json,
                        attempts,
                        &attempted_at,
                    )
                    .await?;
                Ok(BatchUploadOutcome {
                    client_batch_id: stored.client_batch_id,
                    server_batch_id,
                    result_json,
                    attempts,
                })
            }
            Err(error) => {
                Err(persist_failure(&repositories, &stored, attempts, &attempted_at, error).await)
            }
        }
    }
}

fn prepared_from_stored(stored: StoredSyncBatch, resumed: bool) -> PreparedBatch {
    PreparedBatch {
        client_batch_id: stored.client_batch_id,
        batch_hash: stored.batch_hash,
        payload_json: stored.payload_json,
        order_count: stored.order_count,
        shift_count: stored.shift_count,
        attempts: stored.attempts,
        resumed,
    }
}

fn validate_stored_payload(stored: &StoredSyncBatch, wire: &WireBatch) -> Result<(), PosError> {
    if wire.client_batch_id != stored.client_batch_id
        || !wire.batch_hash.eq_ignore_ascii_case(&stored.batch_hash)
    {
        return Err(PosError::new(
            DB_QUERY_FAILED,
            "stored sync batch payload does not match its row",
        ));
    }
    if wire.orders.len() as i64 != stored.order_count
        || wire.shifts.len() as i64 != stored.shift_count
    {
        return Err(PosError::new(
            DB_QUERY_FAILED,
            "stored sync batch counts do not match its payload",
        ));
    }
    if !wire.batch_hash()?.eq_ignore_ascii_case(&stored.batch_hash) {
        return Err(PosError::new(
            DB_QUERY_FAILED,
            "stored sync batch hash does not match its payload",
        ));
    }
    Ok(())
}

async fn persist_failure(
    repositories: &Repositories,
    stored: &StoredSyncBatch,
    attempts: i64,
    attempted_at: &str,
    mut error: PosError,
) -> PosError {
    let (status, retryable) = failure_policy(&error);
    if let Err(persist_error) = repositories
        .outbox
        .record_batch_attempt_failure(
            &stored.client_batch_id,
            status,
            attempts,
            attempted_at,
            error.code,
            &error.message,
        )
        .await
    {
        tracing::error!(
            code = persist_error.code,
            "failed to persist a sync batch attempt result"
        );
        return persist_error;
    }
    error.retryable = retryable;
    error
}

fn failure_policy(error: &PosError) -> (SyncBatchStatus, bool) {
    match error.code {
        INVALID_SIGNATURE | INVALID_NONCE | CLOCK_SKEW | CONFLICT => {
            (SyncBatchStatus::Quarantined, false)
        }
        QUEUE_LIMIT => (SyncBatchStatus::InFlight, true),
        _ if error.retryable => (SyncBatchStatus::InFlight, true),
        _ => (SyncBatchStatus::InFlight, false),
    }
}

fn missing_row(kind: &str, id: &str) -> PosError {
    PosError::new(
        SYNC_REJECTED,
        format!("the sync queue references a missing {kind} {id}"),
    )
}

fn record_skip(item_type: SyncItemType, item_id: &str, reason: impl std::fmt::Display) {
    tracing::warn!(
        item_type = item_type.as_str(),
        item_id,
        reason = %reason,
        "skipping an unbatchable sync row; it stays PENDING for a later batch"
    );
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use chrono::{DateTime, TimeZone, Utc};
    use serde_json::json as json_value;
    use serde_json::{Value, json};
    use wiremock::matchers::{header as header_match, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    use zeroize::Zeroizing;

    use super::*;
    use crate::api::ApiClient;
    use crate::api::error::API_UNAVAILABLE;
    use crate::auth::device::DeviceKey;
    use crate::config::RuntimeConfig;
    use crate::crypto::{verify_ed25519, verifying_key_from_b64};
    use crate::db::PosDatabase;
    use crate::db::repos::SyncState;
    use crate::db::repos::meta::DeviceStatus;
    use crate::db::repos::outbox::SyncBatchItemStatus;
    use crate::db::repos::sales::{
        LocalSale, LocalSaleItem, LocalSalePayment, PaymentMethod, SaleSettlement, SaleSource,
        SaleStatus, SaleWrite,
    };
    use crate::db::repos::shifts::{LocalShift, ShiftSource, ShiftStatus};
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};
    use crate::sales::signature::{OrderItem, OrderPayment, OrderSigning, canonical_order};

    const DEVICE_USER: &str = "device-user";
    const ACCESS_TOKEN: &str = "access-token";
    const DEVICE_ID: &str = "11111111-1111-4111-8111-111111111111";
    const KEY_ID: &str = "key-1";
    const SERVER_TIME: &str = "2026-12-09T10:00:00.000Z";
    const SHIFT_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e70";
    const CASHIER_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e71";
    const CUSTOMER_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e72";
    const PRODUCT_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e73";
    const UNIT_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e74";

    struct Fixture {
        _directory: tempfile::TempDir,
        database: PosDatabase,
        manager: SessionManager,
        public_key: String,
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

    async fn fixture(server: &MockServer) -> Fixture {
        let (directory, path) = temp_db();
        let database = open_migrated(&path).await;
        Repositories::new(&database)
            .meta
            .set_device_state(Some(DEVICE_ID), Some(DeviceStatus::Active), TIMESTAMP)
            .await
            .expect("seed device meta");
        let customer = crate::db::repos::customers::Customer {
            id: CUSTOMER_ID.to_owned(),
            name: "Sari".to_owned(),
            phone: None,
            address: None,
            notes: None,
            is_active: true,
            outstanding_receivable: "0".to_owned(),
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        };
        Repositories::new(&database)
            .customers
            .upsert_customer(&customer)
            .await
            .expect("seed customer");
        let key = DeviceKey::from_seed([0x42; 32], KEY_ID).expect("device key");
        let public_key = key.public_key_b64();
        let seed = key.seed_b64();
        let public_key_for_row = public_key.clone();
        crate::db::repos::call(database.connection(), move |connection| {
            connection.execute(
                "INSERT INTO device_keys (
                    key_id, device_id, key_alg, public_key, private_seed, status,
                    activated_at, created_at, updated_at
                 ) VALUES (?1, ?2, 'ed25519', ?3, ?4, 'ACTIVE', ?5, ?5, ?5)",
                rusqlite::params![
                    KEY_ID,
                    DEVICE_ID,
                    public_key_for_row,
                    seed.as_str(),
                    TIMESTAMP
                ],
            )?;
            Ok(())
        })
        .await
        .expect("seed device key");
        let manager = SessionManager::new_with_clock(
            ApiClient::new(runtime_config(server)).expect("client"),
            directory.path(),
            Zeroizing::new([0x42; 32]),
            Arc::new(fixed_now),
        );
        manager
            .install_test_session(database.clone(), Some(DEVICE_USER), Some(ACCESS_TOKEN))
            .await;
        Fixture {
            _directory: directory,
            database,
            manager,
            public_key,
        }
    }

    fn local_shift(id: &str, user_id: &str, status: ShiftStatus) -> LocalShift {
        LocalShift {
            client_shift_id: id.to_owned(),
            server_id: None,
            user_id: user_id.to_owned(),
            username: "kasir".to_owned(),
            user_name: "Budi".to_owned(),
            status,
            source: ShiftSource::Offline,
            opening_cash: "100000".to_owned(),
            expected_cash: (status == ShiftStatus::Closed).then(|| "150000".to_owned()),
            actual_cash: (status == ShiftStatus::Closed).then(|| "149500".to_owned()),
            opened_at: TIMESTAMP.to_owned(),
            opened_at_client: Some("2026-12-09T09:00:00.000Z".to_owned()),
            closed_at: (status == ShiftStatus::Closed).then(|| TIMESTAMP.to_owned()),
            closed_at_client: (status == ShiftStatus::Closed)
                .then(|| "2026-12-09T17:00:00.000Z".to_owned()),
            sync_state: SyncState::Pending,
            sync_error_code: None,
            sync_error_message: None,
            server_received_at: None,
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    async fn seed_shift(fixture: &Fixture, shift: &LocalShift) {
        let repositories = fixture.repositories();
        repositories
            .shifts
            .save_shift(shift)
            .await
            .expect("save shift row");
        let id = shift.client_shift_id.clone();
        fixture
            .database
            .connection()
            .call(move |connection| {
                crate::db::repos::outbox::requeue_in(
                    connection,
                    SyncItemType::Shift,
                    &id,
                    TIMESTAMP,
                    TIMESTAMP,
                )
            })
            .await
            .expect("queue shift");
    }

    fn sale_write(
        id: &str,
        seq: i64,
        customer_id: Option<&str>,
        settlement: SaleSettlement,
        payments: Vec<(&str, Option<&str>, Option<&str>)>,
    ) -> SaleWrite {
        let items = vec![LocalSaleItem {
            id: format!("item-{id}"),
            sale_id: id.to_owned(),
            line_no: 1,
            product_id: PRODUCT_ID.to_owned(),
            product_unit_id: UNIT_ID.to_owned(),
            sku: "SKU-1".to_owned(),
            product_name: "Teh".to_owned(),
            unit_name: "pcs".to_owned(),
            qty: "2".to_owned(),
            qty_base: "2".to_owned(),
            unit_price: "5000".to_owned(),
            discount: "0".to_owned(),
            subtotal: "10000".to_owned(),
            server_item_id: None,
            created_at: TIMESTAMP.to_owned(),
        }];
        let payment_rows = payments
            .iter()
            .enumerate()
            .map(
                |(index, (amount, cash_received, payment_ref))| LocalSalePayment {
                    id: format!("payment-{id}-{index}"),
                    sale_id: id.to_owned(),
                    line_no: index as i64 + 1,
                    method: PaymentMethod::Cash,
                    amount: (*amount).to_owned(),
                    cash_received: cash_received.map(str::to_owned),
                    change: None,
                    payment_ref: payment_ref.map(str::to_owned),
                    paid_at: TIMESTAMP.to_owned(),
                    shift_id: Some(SHIFT_ID.to_owned()),
                    received_by_user_id: Some(CASHIER_ID.to_owned()),
                    created_at: TIMESTAMP.to_owned(),
                },
            )
            .collect::<Vec<_>>();

        let item_refs = items
            .iter()
            .map(|item| OrderItem {
                product_id: &item.product_id,
                product_unit_id: &item.product_unit_id,
                qty: &item.qty,
                unit_price: &item.unit_price,
            })
            .collect::<Vec<_>>();
        let payment_refs = payment_rows
            .iter()
            .map(|payment| OrderPayment {
                method: payment.method,
                amount: &payment.amount,
                cash_received: payment.cash_received.as_deref(),
                payment_ref: payment.payment_ref.as_deref(),
            })
            .collect::<Vec<_>>();
        let canonical = canonical_order(&OrderSigning {
            client_order_id: id,
            client_seq: &seq.to_string(),
            client_created_at: TIMESTAMP,
            shift_id: SHIFT_ID,
            customer_id,
            items: &item_refs,
            payments: &payment_refs,
            user_id: CASHIER_ID,
        })
        .expect("canonical order");
        let signature = DeviceKey::from_seed([0x42; 32], KEY_ID)
            .expect("device key")
            .sign(&canonical);

        SaleWrite {
            sale: LocalSale {
                client_order_id: id.to_owned(),
                server_id: None,
                invoice_no: None,
                client_seq: seq,
                shift_id: SHIFT_ID.to_owned(),
                user_id: CASHIER_ID.to_owned(),
                username: "kasir".to_owned(),
                user_name: "Budi".to_owned(),
                customer_id: customer_id.map(str::to_owned),
                customer_name: customer_id.map(|_| "Sari".to_owned()),
                settlement,
                source: SaleSource::Offline,
                status: SaleStatus::Completed,
                subtotal: "10000".to_owned(),
                discount: "0".to_owned(),
                total_amount: "10000".to_owned(),
                refunded_amount: "0".to_owned(),
                voided_at: None,
                void_reason: None,
                returns_json: "[]".to_owned(),
                mirror_refresh_pending: false,
                signature: Some(signature),
                sync_state: SyncState::Pending,
                sync_error_code: None,
                sync_error_message: None,
                client_created_at: TIMESTAMP.to_owned(),
                created_at: TIMESTAMP.to_owned(),
                server_received_at: None,
                updated_at: TIMESTAMP.to_owned(),
            },
            items,
            payments: payment_rows,
            movements: vec![],
            balances: vec![],
        }
    }

    async fn seed_sale(fixture: &Fixture, write: &SaleWrite) {
        fixture
            .repositories()
            .sales
            .insert_sale_with_items_and_outbox(write)
            .await
            .expect("insert queued sale");
    }

    fn order_ids() -> [&'static str; 3] {
        [
            "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e80",
            "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e81",
            "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e82",
        ]
    }

    async fn seed_full_debt(fixture: &Fixture, id: &str, seq: i64) {
        seed_sale(
            fixture,
            &sale_write(id, seq, Some(CUSTOMER_ID), SaleSettlement::Debt, vec![]),
        )
        .await;
    }

    async fn seed_partial_debt(fixture: &Fixture, id: &str, seq: i64) {
        seed_sale(
            fixture,
            &sale_write(
                id,
                seq,
                None,
                SaleSettlement::Debt,
                vec![("4000", Some("5000"), None)],
            ),
        )
        .await;
    }

    async fn mount_nonce(server: &MockServer, nonce: &str) {
        Mock::given(method("GET"))
            .and(path("/auth/nonce"))
            .and(header_match("x-client-platform", "TAURI"))
            .and(header_match("x-device-id", DEVICE_ID))
            .and(header_match("x-device-key-id", KEY_ID))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "nonce": nonce,
                "serverTime": SERVER_TIME,
                "expiresAt": "2026-12-09T10:02:00.000Z"
            })))
            .mount(server)
            .await;
    }

    fn accepted_batch_body() -> Value {
        json!({
            "data": {
                "syncOfflineBatch": {
                    "batchId": "server-batch-1",
                    "shifts": [{
                        "clientId": SHIFT_ID,
                        "code": null,
                        "message": null,
                        "serverId": SHIFT_ID,
                        "status": "ACCEPTED"
                    }],
                    "orders": [{
                        "clientId": order_ids()[0],
                        "code": null,
                        "message": null,
                        "serverId": "server-sale-1",
                        "status": "ACCEPTED"
                    }]
                }
            }
        })
    }

    async fn mount_batch_response(server: &MockServer, body: Value) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .mount(server)
            .await;
    }

    #[tokio::test]
    async fn builds_a_shift_first_batch_with_the_exact_wire_shape() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_shift(
            &fixture,
            &local_shift(SHIFT_ID, CASHIER_ID, ShiftStatus::Closed),
        )
        .await;
        seed_full_debt(&fixture, order_ids()[0], 7).await;
        seed_partial_debt(&fixture, order_ids()[1], 8).await;

        let batch = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("build batch")
            .expect("a batch exists");

        assert!(!batch.resumed);
        assert_eq!(batch.shift_count, 1);
        assert_eq!(batch.order_count, 2);
        assert_eq!(batch.attempts, 0);
        assert_eq!(batch.batch_hash.len(), 64);

        let payload: Value = serde_json::from_str(&batch.payload_json).expect("payload json");
        assert_eq!(payload["clientBatchId"], batch.client_batch_id);
        assert_eq!(payload["batchHash"], batch.batch_hash);
        assert_eq!(payload["shifts"][0]["id"], SHIFT_ID);
        assert_eq!(
            payload["shifts"][0]["openedAtClient"],
            "2026-12-09T09:00:00.000Z"
        );
        assert_eq!(payload["shifts"][0]["actualCash"], "149500");
        assert_eq!(payload["orders"][0]["clientOrderId"], order_ids()[0]);
        assert_eq!(payload["orders"][0]["payments"], json_value!([]));
        assert_eq!(payload["orders"][1]["payments"][0]["method"], "CASH");
        assert_eq!(payload["orders"][1]["payments"][0]["amount"], "4000");
        assert!(payload["orders"][0].get("userId").is_none());

        let stored = fixture
            .repositories()
            .outbox
            .get_batch(&batch.client_batch_id)
            .await
            .expect("get batch")
            .expect("stored batch");
        assert_eq!(stored.status, SyncBatchStatus::Pending);
        assert_eq!(stored.payload_json, batch.payload_json);

        let queue = fixture
            .repositories()
            .outbox
            .list_pending(10)
            .await
            .expect("list pending");
        assert!(queue.is_empty(), "all selected rows are BATCHED");

        let items = fixture
            .repositories()
            .outbox
            .list_batch_items(&batch.client_batch_id)
            .await
            .expect("batch items");
        assert_eq!(items.len(), 3);
        assert!(
            items
                .iter()
                .all(|item| item.status == SyncBatchItemStatus::Pending)
        );
        assert_eq!(items[0].item_type, SyncItemType::Shift);
        assert_eq!(items[1].item_type, SyncItemType::Sale);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn resumes_a_pending_batch_without_rebuilding_it() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_shift(
            &fixture,
            &local_shift(SHIFT_ID, CASHIER_ID, ShiftStatus::Open),
        )
        .await;
        seed_full_debt(&fixture, order_ids()[0], 7).await;

        let batch = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("build batch")
            .expect("a batch exists");
        assert!(!batch.resumed);

        let resumed = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("resume batch")
            .expect("a batch exists");
        assert!(resumed.resumed);
        assert_eq!(resumed.client_batch_id, batch.client_batch_id);
        assert_eq!(resumed.batch_hash, batch.batch_hash);
        assert_eq!(resumed.payload_json, batch.payload_json);
        assert_eq!(resumed.attempts, 0, "building a batch is not an upload");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn resumes_the_same_bytes_and_never_adds_new_orders() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_shift(
            &fixture,
            &local_shift(SHIFT_ID, CASHIER_ID, ShiftStatus::Open),
        )
        .await;
        seed_full_debt(&fixture, order_ids()[0], 7).await;

        let batch = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("build batch")
            .expect("a batch exists");

        mount_nonce(&server, "nonce-1").await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&server)
            .await;
        let error = OutboxService::upload_batch(&fixture.manager, &batch)
            .await
            .expect_err("network failure must fail the attempt");
        assert_eq!(error.code, API_UNAVAILABLE);
        assert!(error.retryable);

        seed_full_debt(&fixture, order_ids()[1], 8).await;

        let resumed = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("resume batch")
            .expect("a batch exists");
        assert!(resumed.resumed);
        assert_eq!(resumed.client_batch_id, batch.client_batch_id);
        assert_eq!(resumed.batch_hash, batch.batch_hash);
        assert_eq!(resumed.payload_json, batch.payload_json);
        assert_eq!(resumed.attempts, 1);

        let items = fixture
            .repositories()
            .outbox
            .list_batch_items(&resumed.client_batch_id)
            .await
            .expect("batch items");
        assert_eq!(
            items.len(),
            2,
            "the new order must not join the in-flight batch"
        );

        let pending = fixture
            .repositories()
            .outbox
            .list_pending(10)
            .await
            .expect("pending queue");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].item_id, order_ids()[1]);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn upload_persists_the_raw_result_and_never_marks_items_synced() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_shift(
            &fixture,
            &local_shift(SHIFT_ID, CASHIER_ID, ShiftStatus::Closed),
        )
        .await;
        seed_full_debt(&fixture, order_ids()[0], 7).await;
        seed_partial_debt(&fixture, order_ids()[1], 8).await;

        let batch = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("build batch")
            .expect("a batch exists");

        mount_nonce(&server, "nonce-1").await;
        mount_batch_response(&server, accepted_batch_body()).await;

        let outcome = OutboxService::upload_batch(&fixture.manager, &batch)
            .await
            .expect("upload batch");
        assert_eq!(outcome.client_batch_id, batch.client_batch_id);
        assert_eq!(outcome.server_batch_id, "server-batch-1");
        assert_eq!(outcome.attempts, 1);

        let stored = fixture
            .repositories()
            .outbox
            .get_batch(&batch.client_batch_id)
            .await
            .expect("get batch")
            .expect("stored batch");
        assert_eq!(stored.status, SyncBatchStatus::InFlight);
        assert_eq!(stored.server_batch_id.as_deref(), Some("server-batch-1"));
        assert_eq!(stored.attempts, 1);
        assert_eq!(
            stored.result_json.as_deref(),
            Some(outcome.result_json.as_str())
        );
        assert!(stored.last_error_code.is_none());
        let raw: Value = serde_json::from_str(&outcome.result_json).expect("raw result json");
        assert_eq!(raw["syncOfflineBatch"]["batchId"], "server-batch-1");

        let sale = fixture
            .repositories()
            .sales
            .get_sale(order_ids()[0])
            .await
            .expect("get sale")
            .expect("sale");
        assert_eq!(sale.sync_state, SyncState::Pending);
        let shift = fixture
            .repositories()
            .shifts
            .get_shift(SHIFT_ID)
            .await
            .expect("get shift")
            .expect("shift");
        assert_eq!(shift.sync_state, SyncState::Pending);
        let items = fixture
            .repositories()
            .outbox
            .list_batch_items(&batch.client_batch_id)
            .await
            .expect("batch items");
        assert!(
            items
                .iter()
                .all(|item| item.status == SyncBatchItemStatus::Pending)
        );

        let requests = server.received_requests().await.expect("requests");
        let post = requests
            .iter()
            .find(|request| request.url.path() == "/graphql")
            .expect("graphql request");
        assert!(
            post.headers.get("authorization").is_none(),
            "syncOfflineBatch must not carry a bearer"
        );
        let header = |name: &str| {
            post.headers
                .get(name)
                .unwrap_or_else(|| panic!("missing {name}"))
                .to_str()
                .expect("header text")
        };
        let canonical = crate::auth::nonce::canonical_signature(
            crate::auth::nonce::DeviceOperation::SyncOfflineBatch,
            DEVICE_ID,
            KEY_ID,
            header("x-nonce"),
            header("x-client-time"),
            &batch.batch_hash,
        );
        let signature = header("x-device-signature")
            .strip_prefix("v1:")
            .expect("three-part signature");
        verify_ed25519(
            &verifying_key_from_b64(&fixture.public_key).expect("public key"),
            canonical.as_bytes(),
            signature,
        )
        .expect("batch proof verifies over the batch hash");

        let body: Value = serde_json::from_slice(&post.body).expect("request body");
        assert_eq!(body["variables"]["input"]["batchHash"], batch.batch_hash);
        assert_eq!(
            body["variables"]["input"]["orders"][0]["clientOrderId"],
            order_ids()[0]
        );
        assert_eq!(
            body["variables"]["input"],
            serde_json::from_str::<Value>(&batch.payload_json).expect("stored payload")
        );

        assert_eq!(count(&fixture, "sync_batches").await, 1);
        assert_eq!(count(&fixture, "sync_batch_items").await, 3);
        assert_eq!(count(&fixture, "sync_queue").await, 3);
        assert_eq!(count(&fixture, "sales").await, 2);
        assert_eq!(count(&fixture, "shifts").await, 1);

        fixture.shutdown().await;
    }

    async fn count(fixture: &Fixture, table: &'static str) -> i64 {
        fixture
            .database
            .connection()
            .call(move |connection| {
                connection.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
            })
            .await
            .expect("count rows")
    }

    #[tokio::test]
    async fn network_failure_keeps_the_batch_in_flight_and_resumable() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_shift(
            &fixture,
            &local_shift(SHIFT_ID, CASHIER_ID, ShiftStatus::Open),
        )
        .await;
        seed_full_debt(&fixture, order_ids()[0], 7).await;

        let batch = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("build batch")
            .expect("a batch exists");

        mount_nonce(&server, "nonce-1").await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(503).set_body_json(json!({
                "error": {"code": "UNAVAILABLE", "message": "coba lagi"}
            })))
            .mount(&server)
            .await;

        let error = OutboxService::upload_batch(&fixture.manager, &batch)
            .await
            .expect_err("network failure");
        assert_eq!(error.code, API_UNAVAILABLE);
        assert!(error.retryable);

        let stored = fixture
            .repositories()
            .outbox
            .get_batch(&batch.client_batch_id)
            .await
            .expect("get batch")
            .expect("stored batch");
        assert_eq!(stored.status, SyncBatchStatus::InFlight);
        assert_eq!(stored.attempts, 1);
        assert_eq!(stored.last_error_code.as_deref(), Some(API_UNAVAILABLE));
        assert_eq!(stored.payload_json, batch.payload_json);
        assert!(stored.result_json.is_none());

        let resumed = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("resume")
            .expect("same batch");
        assert_eq!(resumed.client_batch_id, batch.client_batch_id);
        assert_eq!(resumed.payload_json, batch.payload_json);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn fatal_device_proof_errors_are_persisted_and_never_resumed() {
        for code in [INVALID_SIGNATURE, INVALID_NONCE, CLOCK_SKEW, CONFLICT] {
            let server = MockServer::start().await;
            let fixture = fixture(&server).await;
            seed_shift(
                &fixture,
                &local_shift(SHIFT_ID, CASHIER_ID, ShiftStatus::Open),
            )
            .await;
            seed_full_debt(&fixture, order_ids()[0], 7).await;

            let batch = OutboxService::build_or_resume(&fixture.manager, 50)
                .await
                .expect("build batch")
                .expect("a batch exists");

            mount_nonce(&server, "nonce-1").await;
            mount_batch_response(
                &server,
                json!({
                    "data": null,
                    "errors": [{"message": format!("batch rejected: {code}"), "extensions": {"code": code}}]
                }),
            )
            .await;

            let error = OutboxService::upload_batch(&fixture.manager, &batch)
                .await
                .expect_err("fatal batch error");
            assert_eq!(error.code, code);
            assert!(!error.retryable, "{code} must not be retried automatically");

            let stored = fixture
                .repositories()
                .outbox
                .get_batch(&batch.client_batch_id)
                .await
                .expect("get batch")
                .expect("stored batch");
            assert_eq!(stored.status, SyncBatchStatus::Quarantined, "{code}");
            assert_eq!(stored.last_error_code.as_deref(), Some(code));
            assert!(stored.payload_json == batch.payload_json);
            assert!(stored.result_json.is_none());

            let resumed = OutboxService::build_or_resume(&fixture.manager, 50)
                .await
                .expect("resume");
            assert!(resumed.is_none(), "{code} must not resume automatically");

            fixture.shutdown().await;
        }
    }

    #[tokio::test]
    async fn queue_limit_is_a_retryable_backoff_hint() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_shift(
            &fixture,
            &local_shift(SHIFT_ID, CASHIER_ID, ShiftStatus::Open),
        )
        .await;

        let batch = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("build batch")
            .expect("a batch exists");

        mount_nonce(&server, "nonce-1").await;
        mount_batch_response(
            &server,
            json!({
                "data": null,
                "errors": [{"message": "terlalu banyak", "extensions": {"code": QUEUE_LIMIT}}]
            }),
        )
        .await;

        let error = OutboxService::upload_batch(&fixture.manager, &batch)
            .await
            .expect_err("queue limit");
        assert_eq!(error.code, QUEUE_LIMIT);
        assert!(error.retryable, "Task 20 needs a backoff hint");

        let stored = fixture
            .repositories()
            .outbox
            .get_batch(&batch.client_batch_id)
            .await
            .expect("get batch")
            .expect("stored batch");
        assert_eq!(stored.status, SyncBatchStatus::InFlight);
        assert_eq!(stored.last_error_code.as_deref(), Some(QUEUE_LIMIT));

        let resumed = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("resume")
            .expect("same batch");
        assert_eq!(resumed.client_batch_id, batch.client_batch_id);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn max_order_limit_keeps_shifts_first_and_leaves_extra_sales_pending() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_shift(
            &fixture,
            &local_shift(SHIFT_ID, CASHIER_ID, ShiftStatus::Open),
        )
        .await;
        seed_full_debt(&fixture, order_ids()[0], 7).await;
        seed_full_debt(&fixture, order_ids()[1], 8).await;
        seed_full_debt(&fixture, order_ids()[2], 9).await;

        let batch = OutboxService::build_or_resume(&fixture.manager, 2)
            .await
            .expect("build")
            .expect("a batch exists");
        assert_eq!(batch.shift_count, 1);
        assert_eq!(batch.order_count, 2);

        let payload: Value = serde_json::from_str(&batch.payload_json).expect("payload");
        assert_eq!(payload["orders"][0]["clientOrderId"], order_ids()[0]);
        assert_eq!(payload["orders"][1]["clientOrderId"], order_ids()[1]);
        let pending = fixture
            .repositories()
            .outbox
            .list_pending(10)
            .await
            .expect("pending");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].item_id, order_ids()[2]);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn batch_selection_is_capped_at_fifty_shifts_and_fifty_orders() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        let repositories = fixture.repositories();

        for index in 0..51 {
            let id = format!("01939a4c-6a5b-7c3d-8e4f-{index:012x}");
            let user = format!("cashier-{index}");
            let shift = local_shift(&id, &user, ShiftStatus::Closed);
            repositories
                .shifts
                .save_shift(&shift)
                .await
                .expect("save shift");
            let id_for_queue = id.clone();
            fixture
                .database
                .connection()
                .call(move |connection| {
                    crate::db::repos::outbox::requeue_in(
                        connection,
                        SyncItemType::Shift,
                        &id_for_queue,
                        TIMESTAMP,
                        TIMESTAMP,
                    )
                })
                .await
                .expect("queue shift");
        }
        let base_shift = format!("01939a4c-6a5b-7c3d-8e4f-{:012x}", 0);
        let mut sale = sale_write(
            &format!("01939a4c-6a5b-7c3d-8e4f-{:012x}", 1000),
            1,
            None,
            SaleSettlement::Cash,
            vec![("10000", None, None)],
        );
        sale.sale.shift_id = base_shift;
        for payment in &mut sale.payments {
            payment.shift_id = Some(sale.sale.shift_id.clone());
        }
        let mut order_items = sale.items.clone();
        for item in &mut order_items {
            item.sale_id = sale.sale.client_order_id.clone();
        }
        for index in 1..=51 {
            let id = format!("01939a4c-6a5b-7c3d-8e4f-{:012x}", 1000 + index);
            let mut write = sale.clone();
            write.sale.client_order_id = id.clone();
            write.sale.client_seq = index;
            write.items = order_items.clone();
            for item in &mut write.items {
                item.id = format!("item-{id}");
                item.sale_id = id.clone();
            }
            for payment in &mut write.payments {
                payment.id = format!("payment-{id}");
                payment.sale_id = id.clone();
            }
            repositories
                .sales
                .insert_sale_with_items_and_outbox(&write)
                .await
                .expect("insert sale");
        }

        let batch = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("build")
            .expect("a batch exists");
        assert_eq!(batch.shift_count, 50);
        assert_eq!(batch.order_count, 50);
        let payload: Value = serde_json::from_str(&batch.payload_json).expect("payload");
        assert_eq!(payload["shifts"].as_array().expect("shifts").len(), 50);
        assert_eq!(payload["orders"].as_array().expect("orders").len(), 50);
        let pending = fixture
            .repositories()
            .outbox
            .list_pending(200)
            .await
            .expect("pending");
        assert_eq!(
            pending.len(),
            2,
            "one shift and one sale wait for the next batch"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn unbatchable_sales_are_skipped_without_aborting_the_batch() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_shift(
            &fixture,
            &local_shift(SHIFT_ID, CASHIER_ID, ShiftStatus::Open),
        )
        .await;
        seed_full_debt(&fixture, order_ids()[0], 7).await;

        let mut unsigned = sale_write(
            order_ids()[1],
            8,
            None,
            SaleSettlement::Cash,
            vec![("10000", None, None)],
        );
        unsigned.sale.signature = None;
        seed_sale(&fixture, &unsigned).await;

        fixture
            .repositories()
            .outbox
            .insert_outbox_item(&crate::db::repos::outbox::NewOutboxItem {
                item_type: SyncItemType::Sale,
                item_id: order_ids()[2].to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("queue a sale row without a stored sale");

        let batch = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("skipped rows must not abort the build")
            .expect("a batch exists");
        assert_eq!(batch.shift_count, 1);
        assert_eq!(batch.order_count, 1);
        let payload: Value = serde_json::from_str(&batch.payload_json).expect("payload");
        assert_eq!(payload["orders"][0]["clientOrderId"], order_ids()[0]);

        let pending = fixture
            .repositories()
            .outbox
            .list_pending(10)
            .await
            .expect("pending queue");
        assert_eq!(pending.len(), 2);
        assert_eq!(pending[0].item_id, order_ids()[1]);
        assert_eq!(pending[1].item_id, order_ids()[2]);
        let sale = fixture
            .repositories()
            .sales
            .get_sale(order_ids()[1])
            .await
            .expect("get unsigned sale")
            .expect("unsigned sale row");
        assert_eq!(sale.sync_state, SyncState::Pending);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn online_sale_with_a_mismatched_server_shift_is_skipped() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        let mut shift = local_shift(SHIFT_ID, CASHIER_ID, ShiftStatus::Open);
        shift.server_id = Some("01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5efe".to_owned());
        shift.source = ShiftSource::Online;
        fixture
            .repositories()
            .shifts
            .save_shift(&shift)
            .await
            .expect("save online shift");

        let mut online = sale_write(
            order_ids()[0],
            7,
            None,
            SaleSettlement::Cash,
            vec![("10000", None, None)],
        );
        online.sale.source = SaleSource::Online;
        seed_sale(&fixture, &online).await;

        let batch = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("a mismatched online row must not abort the build");
        assert!(batch.is_none());

        let sale = fixture
            .repositories()
            .sales
            .get_sale(order_ids()[0])
            .await
            .expect("get online sale")
            .expect("online sale row");
        assert_eq!(sale.sync_state, SyncState::Pending);
        let pending = fixture
            .repositories()
            .outbox
            .list_pending(10)
            .await
            .expect("pending queue");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].item_id, order_ids()[0]);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn sales_wait_for_their_unselected_shift_until_the_next_batch() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        let repositories = fixture.repositories();

        for index in 0..51 {
            let id = format!("01939a4c-6a5b-7c3d-8e4f-{index:012x}");
            let user = format!("cashier-{index}");
            let shift = local_shift(&id, &user, ShiftStatus::Closed);
            repositories
                .shifts
                .save_shift(&shift)
                .await
                .expect("save shift");
            let id_for_queue = id.clone();
            fixture
                .database
                .connection()
                .call(move |connection| {
                    crate::db::repos::outbox::requeue_in(
                        connection,
                        SyncItemType::Shift,
                        &id_for_queue,
                        TIMESTAMP,
                        TIMESTAMP,
                    )
                })
                .await
                .expect("queue shift");
        }

        let last_shift = format!("01939a4c-6a5b-7c3d-8e4f-{:012x}", 50);
        let sale_id = order_ids()[0];
        let mut sale = sale_write(
            sale_id,
            7,
            None,
            SaleSettlement::Cash,
            vec![("10000", None, None)],
        );
        sale.sale.shift_id = last_shift.clone();
        for payment in &mut sale.payments {
            payment.shift_id = Some(last_shift.clone());
        }
        seed_sale(&fixture, &sale).await;

        let first = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("build first batch")
            .expect("a batch exists");
        assert_eq!(first.shift_count, 50);
        assert_eq!(first.order_count, 0, "the sale's shift is not selected yet");

        let sale = repositories
            .sales
            .get_sale(sale_id)
            .await
            .expect("get sale")
            .expect("sale row");
        assert_eq!(sale.sync_state, SyncState::Pending);
        let pending = repositories
            .outbox
            .list_pending(200)
            .await
            .expect("pending queue");
        assert_eq!(pending.len(), 2, "the 51st shift and its sale wait");
        assert!(pending.iter().any(|row| row.item_id == sale_id));

        let completed_batch = first.client_batch_id.clone();
        fixture
            .database
            .connection()
            .call(move |connection| {
                connection.execute(
                    "UPDATE sync_batches SET status = 'COMPLETED' WHERE client_batch_id = ?1",
                    rusqlite::params![completed_batch],
                )
            })
            .await
            .expect("complete first batch");

        let second = OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("build second batch")
            .expect("a batch exists");
        assert_eq!(second.shift_count, 1);
        assert_eq!(second.order_count, 1);
        let payload: Value = serde_json::from_str(&second.payload_json).expect("payload");
        assert_eq!(payload["shifts"][0]["id"], last_shift);
        assert_eq!(payload["orders"][0]["clientOrderId"], sale_id);

        let pending = repositories
            .outbox
            .list_pending(200)
            .await
            .expect("pending queue");
        assert!(pending.is_empty(), "the second batch drains the queue");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn no_pending_rows_and_no_unfinished_batch_yields_none() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;

        assert!(
            OutboxService::build_or_resume(&fixture.manager, 50)
                .await
                .expect("build")
                .is_none()
        );

        fixture.shutdown().await;
    }
}
