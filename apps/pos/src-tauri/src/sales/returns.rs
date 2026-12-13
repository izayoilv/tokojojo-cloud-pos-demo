//! Online returns and voids.
//!
//! The server owns refund amounts, returned quantities, stock, and voids. This
//! module only validates the local manager/shift policy, maps local sale lines
//! to server `SaleItem.id`s, calls the two mutations, and reproduces the
//! server's answer in the local mirror. It never writes an outbox row.

use std::collections::{HashMap, HashSet};
use std::str::FromStr;

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ts_rs::TS;
use uuid::Uuid;

use crate::api::ApiClient;
use crate::api::error::{
    API_INVALID_RESPONSE, CONFLICT, FORBIDDEN, NOT_FOUND, SHIFT_NOT_FOUND, SYNC_REQUIRED,
    UNAUTHENTICATED, VALIDATION_FAILED,
};
use crate::api::operations::{
    CreateSaleReturn, Sale as SaleQuery, VoidSale, create_sale_return, sale, void_sale,
};
use crate::auth::acting::ActingUser;
use crate::auth::session::SessionManager;
use crate::catalog::{CatalogService, CatalogSyncOptions};
use crate::crypto::jcs_canonicalize;
use crate::db::repos::Repositories;
use crate::db::repos::SyncState;
use crate::db::repos::returns::PendingReturnRow;
use crate::db::repos::sales::{
    LocalSale, LocalSaleItem, PaymentMethod, SaleMirrorUpdate, SaleStatus,
};
use crate::db::repos::users::LocalUser;
use crate::error::{BLOCKED, DB_QUERY_FAILED, PENDING_RETURN_CONFLICT, PosError, SALE_BLOCKED};
use crate::ipc::dto::{
    PaymentMethod as PaymentMethodView, PendingReturnItemView, PendingReturnView,
    SaleReturnItemSummary, SaleReturnSummary, SaleView,
};
use crate::sales::service::sale_view;
use crate::sales::totals;

/// Pending mirror rows retried per History load or manual pass.
pub const MIRROR_REFRESH_RETRY_LIMIT: i64 = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReturnGates {
    /// ONLINE/ONLINE_SYNCING with a live access token.
    pub online: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaleReturnItemRequest {
    /// Local `sale_items.id` chosen by the webview.
    pub sale_item_id: String,
    pub qty: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaleReturnRequest {
    pub client_order_id: String,
    pub items: Vec<SaleReturnItemRequest>,
    pub reason: String,
    pub refund_method: Option<PaymentMethod>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingReturnPayload {
    sale_id: String,
    items: Vec<PendingReturnItem>,
    reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    refund_method: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingReturnItem {
    sale_item_id: String,
    qty: String,
}

/// Successful return/void plus non-fatal refresh warnings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct SaleMutationOutcome {
    pub sale: SaleView,
    pub warning: Option<String>,
}

pub struct ReturnService;

impl ReturnService {
    /// Creates a server-side return and mirrors the resulting sale.
    pub async fn create_return(
        client: &ApiClient,
        session: &SessionManager,
        selected: &LocalUser,
        request: &SaleReturnRequest,
        gates: ReturnGates,
    ) -> Result<SaleMutationOutcome, PosError> {
        require_online(gates, "returns")?;
        let reason = request.reason.trim();
        if reason.is_empty() {
            return Err(PosError::new(
                VALIDATION_FAILED,
                "a return reason is required",
            ));
        }
        if request.items.is_empty() {
            return Err(PosError::new(
                VALIDATION_FAILED,
                "at least one return item is required",
            ));
        }

        let database = session.database().await?;
        let repositories = Repositories::new(&database);
        let sale = load_synced_sale(&repositories, &request.client_order_id).await?;
        if sale.status == SaleStatus::Voided {
            let _ = repositories
                .returns
                .delete_pending(&sale.client_order_id)
                .await;
            return Err(PosError::new(CONFLICT, "the sale is already void"));
        }
        let local_items = repositories
            .sales
            .list_sale_items(&sale.client_order_id)
            .await?;
        let shift_open = repositories
            .shifts
            .current_shift(&selected.id)
            .await?
            .is_some();
        let acting = ActingUser::for_return(selected, shift_open)?;
        let context = session.request_context(Some(&acting)).await?;
        let server_id = sale.server_id.clone().ok_or_else(sync_required)?;

        let local_by_id: HashMap<&str, &LocalSaleItem> = local_items
            .iter()
            .map(|item| (item.id.as_str(), item))
            .collect();
        let mut seen = HashSet::new();
        for item in &request.items {
            if !seen.insert(item.sale_item_id.as_str()) {
                return Err(PosError::new(
                    VALIDATION_FAILED,
                    "a sale item can only appear once per return",
                ));
            }
            if !local_by_id.contains_key(item.sale_item_id.as_str()) {
                return Err(PosError::new(
                    VALIDATION_FAILED,
                    "saleItemId does not belong to this sale",
                ));
            }
            let qty = Decimal::from_str(item.qty.trim()).map_err(|_| {
                PosError::new(VALIDATION_FAILED, "return qty must be a decimal quantity")
            })?;
            if qty <= Decimal::ZERO {
                return Err(PosError::new(
                    VALIDATION_FAILED,
                    "return qty must be greater than zero",
                ));
            }
        }

        let payload = PendingReturnPayload {
            sale_id: sale.client_order_id.clone(),
            items: request
                .items
                .iter()
                .map(|item| PendingReturnItem {
                    sale_item_id: item.sale_item_id.clone(),
                    qty: item.qty.trim().to_owned(),
                })
                .collect(),
            reason: reason.to_owned(),
            refund_method: request
                .refund_method
                .map(|method| method.as_str().to_owned()),
        };
        let payload_json = serde_json::to_string(&payload).map_err(|error| {
            PosError::new(
                DB_QUERY_FAILED,
                format!("return payload could not be serialized: {error}"),
            )
        })?;
        let fingerprint = pending_return_fingerprint(&payload)?;
        let client_return_id = resolve_pending_return(
            session,
            &repositories,
            &payload,
            &payload_json,
            &fingerprint,
        )
        .await?;

        let mut mutation_committed = false;
        let result = async {
            let mapping =
                resolve_server_items(client, session, &repositories, &sale, &local_items).await?;
            let sale = repositories
                .sales
                .get_sale(&sale.client_order_id)
                .await?
                .ok_or_else(|| PosError::new(NOT_FOUND, "the sale disappeared"))?;
            if sale.status == SaleStatus::Voided {
                return Err(PosError::new(CONFLICT, "the sale is already void"));
            }
            let server_item_ids: HashMap<&str, &str> = mapping
                .iter()
                .map(|mapping| (mapping.local_id.as_str(), mapping.server_id.as_str()))
                .collect();

            let input_items = request
                .items
                .iter()
                .map(|item| {
                    Ok(create_sale_return::CreateSaleReturnItemInput {
                        sale_item_id: server_item_ids
                            .get(item.sale_item_id.as_str())
                            .ok_or_else(|| {
                                PosError::new(
                                    API_INVALID_RESPONSE,
                                    "the server sale did not contain every local item",
                                )
                            })?
                            .to_string(),
                        qty: item.qty.trim().to_owned(),
                    })
                })
                .collect::<Result<Vec<_>, PosError>>()?;

            let variables = create_sale_return::Variables {
                input: create_sale_return::CreateSaleReturnInput {
                    sale_id: server_id.clone(),
                    reason: reason.to_owned(),
                    items: input_items,
                    refund_method: request.refund_method.map(wire_payment_method),
                    client_return_id: Some(client_return_id.clone()),
                },
            };
            let (_, raw) = client
                .graphql_with_raw::<CreateSaleReturn>(&context, variables)
                .await?;
            mutation_committed = true;
            let return_summary = parse_created_return(raw)?;
            if return_summary.sale_id != server_id {
                return Err(invalid_response(
                    "the return response belongs to a different sale",
                ));
            }

            let mut warnings = Vec::new();
            let applied = match fetch_remote_sale(client, session, &server_id).await {
                Ok(remote) => {
                    match apply_remote_mirror(session, &repositories, &sale, &remote).await {
                        Ok(()) => true,
                        Err(error) => {
                            warnings.push(format!(
                                "Retur tersimpan di server tetapi mirror lokal gagal diperbarui: {}",
                                error.message
                            ));
                            false
                        }
                    }
                }
                Err(error) => {
                    warnings.push(format!(
                        "Retur tersimpan di server tetapi data penjualan belum dimuat ulang: {}",
                        error.message
                    ));
                    false
                }
            };

            if !applied {
                let minimal =
                    minimal_return_update(session, &sale, &return_summary.summary, &mapping)?;
                repositories.sales.apply_mirror(&minimal).await?;
            }

            CatalogService::refresh_stock(client, session, CatalogSyncOptions::default()).await?;

            let view = load_sale_view(&repositories, &sale.client_order_id).await?;
            Ok(SaleMutationOutcome {
                sale: view,
                warning: join_warnings(warnings),
            })
        }
        .await;

        match result {
            Ok(mut outcome) => {
                if let Err(error) = repositories
                    .returns
                    .delete_pending(&sale.client_order_id)
                    .await
                {
                    outcome = with_warning(
                        outcome,
                        format!("Pending retur gagal dibersihkan: {}", error.message),
                    );
                }
                Ok(outcome)
            }
            Err(error) => {
                if !mutation_committed
                    && pending_cleanup_is_definitive(&error)
                    && let Err(cleanup) = repositories
                        .returns
                        .delete_pending(&sale.client_order_id)
                        .await
                {
                    tracing::warn!(
                        code = cleanup.code,
                        sale_id = %sale.client_order_id,
                        "failed to clear a pending return after a definitive error"
                    );
                }
                Err(error)
            }
        }
    }

    /// Returns the persisted return attempt for one sale, without its key.
    pub async fn pending_return(
        session: &SessionManager,
        sale_id: &str,
    ) -> Result<Option<PendingReturnView>, PosError> {
        let database = session.database().await?;
        let repositories = Repositories::new(&database);
        let Some(row) = repositories.returns.load_pending(sale_id).await? else {
            return Ok(None);
        };
        let payload = parse_pending_payload(&row)?;
        pending_view(&row, payload).map(Some)
    }

    /// Fetches the server sale as the device account and refreshes the mirror.
    ///
    /// When the server already contains the pending return, the pending row is
    /// cleared so History can show the applied refund instead of a retry.
    pub async fn refresh_sale(
        client: &ApiClient,
        session: &SessionManager,
        sale_id: &str,
    ) -> Result<SaleView, PosError> {
        let database = session.database().await?;
        let repositories = Repositories::new(&database);
        let sale = repositories
            .sales
            .get_sale(sale_id)
            .await?
            .ok_or_else(|| PosError::new(NOT_FOUND, "the sale was not found"))?;
        if sale.sync_state != SyncState::Synced || sale.server_id.is_none() {
            return Err(sync_required());
        }
        let server_id = sale.server_id.clone().ok_or_else(sync_required)?;
        let remote = fetch_remote_sale(client, session, &server_id).await?;
        apply_remote_mirror(session, &repositories, &sale, &remote).await?;

        if let Some(pending) = repositories.returns.load_pending(sale_id).await? {
            let applied = remote.returns.iter().any(|sale_return| {
                sale_return.client_return_id.as_deref() == Some(pending.client_return_id.as_str())
            });
            if applied && let Err(error) = repositories.returns.delete_pending(sale_id).await {
                tracing::warn!(
                    code = error.code,
                    sale_id,
                    "failed to clear a pending return after refresh"
                );
            }
        }

        if let Err(error) =
            CatalogService::refresh_stock(client, session, CatalogSyncOptions::default()).await
        {
            tracing::warn!(
                code = error.code,
                sale_id,
                "stock refresh after sale refresh failed"
            );
        }
        load_sale_view(&repositories, sale_id).await
    }

    /// Explicitly discards a pending return after refreshing the server state.
    ///
    /// The operator accepts that an earlier POST may still be processing, so
    /// the local key is always dropped. `applied` reports whether the server
    /// already contained that return; the sale mirror is updated either way.
    pub async fn discard_pending_return(
        client: &ApiClient,
        session: &SessionManager,
        sale_id: &str,
    ) -> Result<crate::ipc::dto::DiscardPendingReturnView, PosError> {
        let database = session.database().await?;
        let repositories = Repositories::new(&database);
        let sale = repositories
            .sales
            .get_sale(sale_id)
            .await?
            .ok_or_else(|| PosError::new(NOT_FOUND, "the sale was not found"))?;
        if sale.sync_state != SyncState::Synced || sale.server_id.is_none() {
            return Err(sync_required());
        }
        let server_id = sale.server_id.clone().ok_or_else(sync_required)?;
        let remote = fetch_remote_sale(client, session, &server_id).await?;

        let pending = repositories.returns.load_pending(sale_id).await?;
        let applied = pending.as_ref().is_some_and(|pending| {
            remote.returns.iter().any(|sale_return| {
                sale_return.client_return_id.as_deref() == Some(pending.client_return_id.as_str())
            })
        });
        // Abandon is an escape hatch: drop the key before touching the mirror so
        // an inconsistent local sale cannot trap the operator forever.
        if pending.is_some() {
            repositories.returns.delete_pending(sale_id).await?;
        }

        apply_remote_mirror(session, &repositories, &sale, &remote).await?;

        if let Err(error) =
            CatalogService::refresh_stock(client, session, CatalogSyncOptions::default()).await
        {
            tracing::warn!(
                code = error.code,
                sale_id,
                "stock refresh after discarding a pending return failed"
            );
        }
        let view = load_sale_view(&repositories, sale_id).await?;
        Ok(crate::ipc::dto::DiscardPendingReturnView {
            applied,
            sale: view,
        })
    }

    /// Voids a sale on the server and mirrors the resulting status.
    pub async fn void_sale(
        client: &ApiClient,
        session: &SessionManager,
        selected: &LocalUser,
        client_order_id: &str,
        reason: &str,
        gates: ReturnGates,
    ) -> Result<SaleMutationOutcome, PosError> {
        require_online(gates, "voids")?;
        let reason = reason.trim();
        if reason.is_empty() {
            return Err(PosError::new(
                VALIDATION_FAILED,
                "a void reason is required",
            ));
        }

        let database = session.database().await?;
        let repositories = Repositories::new(&database);
        let sale = load_synced_sale(&repositories, client_order_id).await?;
        let shift_open = repositories
            .shifts
            .current_shift(&selected.id)
            .await?
            .is_some();
        let acting = ActingUser::for_void(selected, shift_open)?;
        if sale.status == SaleStatus::Voided {
            return Ok(SaleMutationOutcome {
                sale: load_sale_view(&repositories, &sale.client_order_id).await?,
                warning: None,
            });
        }
        let context = session.request_context(Some(&acting)).await?;
        let server_id = sale.server_id.as_deref().ok_or_else(sync_required)?;

        let response = client
            .graphql::<VoidSale>(
                &context,
                void_sale::Variables {
                    id: server_id.to_owned(),
                    reason: reason.to_owned(),
                },
            )
            .await?
            .void_sale;

        let mut warnings = Vec::new();
        let applied = match fetch_remote_sale(client, session, server_id).await {
            Ok(remote) => match apply_remote_mirror(session, &repositories, &sale, &remote).await {
                Ok(()) => true,
                Err(error) => {
                    warnings.push(format!(
                        "Void tersimpan di server tetapi mirror lokal gagal diperbarui: {}",
                        error.message
                    ));
                    false
                }
            },
            Err(error) => {
                warnings.push(format!(
                    "Void tersimpan di server tetapi data penjualan belum dimuat ulang: {}",
                    error.message
                ));
                false
            }
        };

        if !applied {
            let local_items = repositories
                .sales
                .list_sale_items(&sale.client_order_id)
                .await?;
            let minimal = SaleMirrorUpdate {
                client_order_id: sale.client_order_id.clone(),
                invoice_no: None,
                server_received_at: None,
                status: SaleStatus::Voided,
                voided_at: response
                    .voided_at
                    .clone()
                    .or_else(|| Some(session.now_rfc3339())),
                void_reason: response
                    .void_reason
                    .clone()
                    .or_else(|| Some(reason.to_owned())),
                refunded_amount: sale.refunded_amount.clone(),
                returns_json: sale.returns_json.clone(),
                mirror_refresh_pending: true,
                updated_at: session.now_rfc3339(),
                item_server_ids: local_items
                    .iter()
                    .filter_map(|item| {
                        item.server_item_id
                            .as_ref()
                            .map(|server_id| (item.id.clone(), server_id.clone()))
                    })
                    .collect(),
            };
            if let Err(error) = repositories.sales.apply_mirror(&minimal).await {
                warnings.push(format!(
                    "Mirror void lokal gagal disimpan: {}",
                    error.message
                ));
            }
        }

        mark_stock_refresh_failure(
            session,
            &repositories,
            &sale.client_order_id,
            applied,
            CatalogService::refresh_stock(client, session, CatalogSyncOptions::default()).await,
            &mut warnings,
        )
        .await;

        let view = load_sale_view(&repositories, &sale.client_order_id).await?;
        Ok(SaleMutationOutcome {
            sale: view,
            warning: join_warnings(warnings),
        })
    }

    /// Retries sales whose successful return/void mirror fetch failed.
    pub async fn retry_pending_mirrors(
        client: &ApiClient,
        session: &SessionManager,
        limit: i64,
    ) -> Result<u32, PosError> {
        let Some(_device_id) = session.view().await.user_id else {
            return Ok(0);
        };
        let database = session.database().await?;
        let repositories = Repositories::new(&database);
        let pending = repositories
            .sales
            .list_mirror_refresh_pending(limit)
            .await?;

        let mut refreshed = Vec::new();
        for sale in pending {
            let Some(server_id) = sale.server_id.clone() else {
                continue;
            };
            let remote = match fetch_remote_sale(client, session, &server_id).await {
                Ok(remote) => remote,
                Err(error) if error.code == BLOCKED => return Err(error),
                Err(error) => {
                    tracing::debug!(
                        code = error.code,
                        client_order_id = %sale.client_order_id,
                        "return mirror refresh failed; the retry marker stays"
                    );
                    continue;
                }
            };
            match apply_remote_mirror(session, &repositories, &sale, &remote).await {
                Ok(()) => refreshed.push(sale.client_order_id),
                Err(error) => tracing::debug!(
                    code = error.code,
                    client_order_id = %sale.client_order_id,
                    "return mirror could not be applied"
                ),
            }
        }

        if !refreshed.is_empty()
            && let Err(error) =
                CatalogService::refresh_stock(client, session, CatalogSyncOptions::default()).await
        {
            tracing::debug!(code = error.code, "stock refresh after mirror retry failed");
            let updated_at = session.now_rfc3339();
            for client_order_id in &refreshed {
                let _ = repositories
                    .sales
                    .mark_mirror_refresh_pending(client_order_id, &updated_at)
                    .await;
            }
        }
        Ok(u32::try_from(refreshed.len()).unwrap_or(u32::MAX))
    }
}

fn require_online(gates: ReturnGates, label: &str) -> Result<(), PosError> {
    if gates.online {
        return Ok(());
    }
    Err(PosError::new(
        SALE_BLOCKED,
        format!("{label} require an online terminal"),
    ))
}

fn sync_required() -> PosError {
    PosError::new(
        SYNC_REQUIRED,
        "the sale must sync before it can be returned or voided",
    )
}

fn invalid_response(detail: impl Into<String>) -> PosError {
    PosError::new(API_INVALID_RESPONSE, detail.into())
}

async fn load_synced_sale(
    repositories: &Repositories,
    client_order_id: &str,
) -> Result<LocalSale, PosError> {
    let sale = repositories
        .sales
        .get_sale(client_order_id)
        .await?
        .ok_or_else(|| PosError::new(NOT_FOUND, "the sale was not found"))?;
    if sale.sync_state != SyncState::Synced || sale.server_id.is_none() {
        return Err(sync_required());
    }
    Ok(sale)
}

async fn load_sale_view(
    repositories: &Repositories,
    client_order_id: &str,
) -> Result<SaleView, PosError> {
    let sale = repositories
        .sales
        .get_sale(client_order_id)
        .await?
        .ok_or_else(|| PosError::new(NOT_FOUND, "the sale disappeared"))?;
    let items = repositories.sales.list_sale_items(client_order_id).await?;
    let payments = repositories
        .sales
        .list_sale_payments(client_order_id)
        .await?;
    sale_view(&sale, &items, &payments)
}

fn join_warnings(warnings: Vec<String>) -> Option<String> {
    (!warnings.is_empty()).then(|| warnings.join(" "))
}

fn with_warning(mut outcome: SaleMutationOutcome, warning: String) -> SaleMutationOutcome {
    outcome.warning = Some(match outcome.warning {
        Some(existing) => format!("{existing} {warning}"),
        None => warning,
    });
    outcome
}

/// Only a rejection that proves the server did not commit the return may clear
/// the pending key. Everything else stays retryable because a POST may have
/// committed before its response was lost or locally applied.
fn pending_cleanup_is_definitive(error: &PosError) -> bool {
    matches!(
        error.code,
        VALIDATION_FAILED
            | CONFLICT
            | NOT_FOUND
            | FORBIDDEN
            | UNAUTHENTICATED
            | SHIFT_NOT_FOUND
            | SALE_BLOCKED
            | PENDING_RETURN_CONFLICT
    )
}

fn pending_conflict() -> PosError {
    PosError::new(
        PENDING_RETURN_CONFLICT,
        "Ada retur tertunda dengan data berbeda. Selesaikan atau muat ulang retur tersebut.",
    )
}

fn parse_pending_payload(row: &PendingReturnRow) -> Result<PendingReturnPayload, PosError> {
    let payload: PendingReturnPayload =
        serde_json::from_str(&row.payload_json).map_err(|error| {
            PosError::new(
                DB_QUERY_FAILED,
                format!("stored pending return payload is invalid: {error}"),
            )
        })?;
    if payload.sale_id != row.sale_id {
        return Err(PosError::new(
            DB_QUERY_FAILED,
            "stored pending return payload belongs to a different sale",
        ));
    }
    Ok(payload)
}

fn pending_return_fingerprint(payload: &PendingReturnPayload) -> Result<String, PosError> {
    let canonical = jcs_canonicalize(payload)?;
    Ok(hex::encode(Sha256::digest(canonical)))
}

fn pending_view(
    row: &PendingReturnRow,
    payload: PendingReturnPayload,
) -> Result<PendingReturnView, PosError> {
    let refund_method = payload
        .refund_method
        .as_deref()
        .map(parse_payment_method)
        .transpose()?;
    Ok(PendingReturnView {
        sale_id: row.sale_id.clone(),
        items: payload
            .items
            .into_iter()
            .map(|item| PendingReturnItemView {
                sale_item_id: item.sale_item_id,
                qty: item.qty,
            })
            .collect(),
        reason: payload.reason,
        refund_method: refund_method.map(payment_method_view),
        created_at: row.created_at.clone(),
    })
}

async fn resolve_pending_return(
    session: &SessionManager,
    repositories: &Repositories,
    payload: &PendingReturnPayload,
    payload_json: &str,
    fingerprint: &str,
) -> Result<String, PosError> {
    if let Some(row) = repositories.returns.load_pending(&payload.sale_id).await? {
        let existing = parse_pending_payload(&row)?;
        if pending_return_fingerprint(&existing)? == fingerprint {
            return Ok(row.client_return_id);
        }
        return Err(pending_conflict());
    }

    let now = session.now_rfc3339();
    let key = Uuid::now_v7().to_string();
    let row = PendingReturnRow {
        sale_id: payload.sale_id.clone(),
        client_return_id: key.clone(),
        payload_json: payload_json.to_owned(),
        created_at: now.clone(),
        updated_at: now,
    };
    if repositories.returns.insert_pending(&row).await? {
        return Ok(key);
    }

    let Some(existing) = repositories.returns.load_pending(&payload.sale_id).await? else {
        return Err(PosError::new(
            DB_QUERY_FAILED,
            "the pending return disappeared after a conflicting insert",
        ));
    };
    let existing_payload = parse_pending_payload(&existing)?;
    if pending_return_fingerprint(&existing_payload)? == fingerprint {
        Ok(existing.client_return_id)
    } else {
        Err(pending_conflict())
    }
}

/// Keeps a retry marker when the mirror is current but the stock snapshot is
/// not. The next History load retries both and refreshes stock again.
async fn mark_stock_refresh_failure(
    session: &SessionManager,
    repositories: &Repositories,
    client_order_id: &str,
    mirror_applied: bool,
    stock_result: Result<usize, PosError>,
    warnings: &mut Vec<String>,
) {
    let Err(error) = stock_result else {
        return;
    };
    warnings.push(format!("Stok belum diperbarui: {}", error.message));
    if mirror_applied
        && let Err(marker_error) = repositories
            .sales
            .mark_mirror_refresh_pending(client_order_id, &session.now_rfc3339())
            .await
    {
        warnings.push(format!(
            "Penanda muat ulang stok gagal disimpan: {}",
            marker_error.message
        ));
    }
}

struct ItemMapping {
    local_id: String,
    server_id: String,
}

async fn resolve_server_items(
    client: &ApiClient,
    session: &SessionManager,
    repositories: &Repositories,
    sale: &LocalSale,
    local_items: &[LocalSaleItem],
) -> Result<Vec<ItemMapping>, PosError> {
    if local_items.iter().all(|item| item.server_item_id.is_some()) {
        return Ok(local_items
            .iter()
            .filter_map(|item| {
                item.server_item_id.as_ref().map(|server_id| ItemMapping {
                    local_id: item.id.clone(),
                    server_id: server_id.clone(),
                })
            })
            .collect());
    }

    let server_id = sale.server_id.as_deref().ok_or_else(sync_required)?;
    let remote = fetch_remote_sale(client, session, server_id).await?;
    if let Some(remote_client_order_id) = &remote.client_order_id
        && remote_client_order_id != &sale.client_order_id
    {
        return Err(invalid_response(
            "the server sale does not belong to the local sale",
        ));
    }
    let mapping = map_server_items(local_items, &remote.items)?;

    // Persisting item ids now makes the next return skip the mapping fetch even
    // if the post-mutation refresh fails. The rest of the authoritative sale is
    // stored too, so another terminal's return/void is visible immediately.
    let returns_json = serde_json::to_string(&remote.returns).map_err(|error| {
        PosError::new(
            DB_QUERY_FAILED,
            format!("returns could not be serialized: {error}"),
        )
    })?;
    let update = SaleMirrorUpdate {
        client_order_id: sale.client_order_id.clone(),
        invoice_no: Some(remote.invoice_no.clone()),
        server_received_at: Some(remote.received_at.clone()),
        status: remote.status,
        voided_at: remote.voided_at.clone(),
        void_reason: remote.void_reason.clone(),
        refunded_amount: remote.refunded_amount.clone(),
        returns_json,
        mirror_refresh_pending: false,
        updated_at: session.now_rfc3339(),
        item_server_ids: mapping
            .iter()
            .map(|item| (item.local_id.clone(), item.server_id.clone()))
            .collect(),
    };
    repositories.sales.apply_mirror(&update).await?;
    Ok(mapping)
}

fn map_server_items(
    local_items: &[LocalSaleItem],
    remote_items: &[RemoteItem],
) -> Result<Vec<ItemMapping>, PosError> {
    if local_items.len() != remote_items.len() {
        return Err(invalid_response(
            "the server sale item count does not match the local mirror",
        ));
    }

    let mut used = vec![false; remote_items.len()];
    let mut mappings = Vec::with_capacity(local_items.len());
    for item in local_items {
        let existing = item.server_item_id.as_ref().and_then(|server_id| {
            remote_items
                .iter()
                .enumerate()
                .find(|(index, remote)| {
                    !used[*index] && &remote.id == server_id && item_matches(item, remote)
                })
                .map(|(index, _)| index)
        });
        let index = match existing.or_else(|| {
            remote_items
                .iter()
                .enumerate()
                .find(|(index, remote)| !used[*index] && item_matches(item, remote))
                .map(|(index, _)| index)
        }) {
            Some(index) => index,
            None => {
                return Err(invalid_response(
                    "a local sale item has no matching server SaleItem",
                ));
            }
        };
        used[index] = true;
        mappings.push(ItemMapping {
            local_id: item.id.clone(),
            server_id: remote_items[index].id.clone(),
        });
    }
    if used.iter().any(|used| !used) {
        return Err(invalid_response(
            "the server sale has items missing from the local mirror",
        ));
    }
    Ok(mappings)
}

fn item_matches(local: &LocalSaleItem, remote: &RemoteItem) -> bool {
    local.product_id == remote.product_id
        && local.product_unit_id == remote.product_unit_id
        && decimal_eq(&local.qty, &remote.qty)
        && decimal_eq(&local.unit_price, &remote.unit_price)
        && decimal_eq(&local.discount, &remote.discount)
}

fn decimal_eq(left: &str, right: &str) -> bool {
    match (Decimal::from_str(left), Decimal::from_str(right)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

async fn fetch_remote_sale(
    client: &ApiClient,
    session: &SessionManager,
    server_id: &str,
) -> Result<RemoteSale, PosError> {
    let device_user_id = session.view().await.user_id.ok_or_else(|| {
        PosError::new(
            crate::error::AUTH_REQUIRED,
            "the terminal has no device account",
        )
    })?;
    let actor = ActingUser::for_terminal_read(&device_user_id)?;
    let context = session.request_context(Some(&actor)).await?;
    let (_, raw) = client
        .graphql_with_raw::<SaleQuery>(
            &context,
            sale::Variables {
                id: server_id.to_owned(),
            },
        )
        .await?;
    parse_remote_sale(raw, server_id)
}

fn parse_remote_sale(raw: serde_json::Value, server_id: &str) -> Result<RemoteSale, PosError> {
    let data: RawSaleData = serde_json::from_value(raw)
        .map_err(|error| invalid_response(format!("sale response is invalid: {error}")))?;
    let sale = data
        .sale
        .ok_or_else(|| invalid_response("the sale query returned no sale"))?;
    if sale.id != server_id {
        return Err(invalid_response("the sale response has a different id"));
    }
    let status = parse_sale_status(&sale.status)?;
    let mut returns = Vec::with_capacity(sale.returns.len());
    let mut refunded = Decimal::ZERO;
    for raw_return in sale.returns {
        let summary = summary_from_raw_return(raw_return)?;
        refunded = refunded
            .checked_add(
                Decimal::from_str(&summary.total_refund)
                    .map_err(|_| invalid_response("the server return total is not a decimal"))?,
            )
            .ok_or_else(|| invalid_response("the server refund total overflowed"))?;
        returns.push(summary);
    }

    Ok(RemoteSale {
        invoice_no: sale.invoice_no,
        client_order_id: sale.client_order_id,
        received_at: sale.received_at,
        status,
        voided_at: sale.voided_at,
        void_reason: sale.void_reason,
        refunded_amount: totals::money_string(refunded),
        items: sale
            .items
            .into_iter()
            .map(|item| RemoteItem {
                id: item.id,
                product_id: item.product_id,
                product_unit_id: item.product_unit_id,
                qty: item.qty,
                unit_price: item.unit_price,
                discount: item.discount,
            })
            .collect(),
        returns,
    })
}

fn parse_created_return(raw: serde_json::Value) -> Result<CreatedReturn, PosError> {
    let data: RawCreateReturnData = serde_json::from_value(raw)
        .map_err(|error| invalid_response(format!("return response is invalid: {error}")))?;
    let raw_return = data.create_sale_return;
    let summary = summary_from_raw_return(raw_return.clone())?;
    let sale_id = raw_return.sale_id;
    Ok(CreatedReturn { summary, sale_id })
}

fn summary_from_raw_return(raw: RawReturn) -> Result<SaleReturnSummary, PosError> {
    let refund_method = raw
        .refund_method
        .as_deref()
        .map(parse_payment_method)
        .transpose()?;
    let mut items = Vec::with_capacity(raw.items.len());
    for item in raw.items {
        items.push(SaleReturnItemSummary {
            sale_item_id: item.sale_item_id,
            qty: item.qty,
            qty_base: item.qty_base,
            refund_amount: item.refund_amount,
        });
    }
    Ok(SaleReturnSummary {
        id: raw.id,
        return_no: raw.return_no,
        client_return_id: raw.client_return_id,
        reason: raw.reason,
        total_refund: raw.total_refund,
        cash_refund: raw.cash_refund,
        refund_method: refund_method.map(payment_method_view),
        refunded_at: raw.refunded_at,
        created_at: raw.created_at,
        items,
    })
}

fn parse_sale_status(value: &str) -> Result<SaleStatus, PosError> {
    match value {
        "COMPLETED" => Ok(SaleStatus::Completed),
        "VOIDED" => Ok(SaleStatus::Voided),
        other => Err(invalid_response(format!(
            "the server returned an unknown sale status {other:?}"
        ))),
    }
}

fn parse_payment_method(value: &str) -> Result<PaymentMethod, PosError> {
    match value {
        "CASH" => Ok(PaymentMethod::Cash),
        "QRIS" => Ok(PaymentMethod::Qris),
        "DEBIT" => Ok(PaymentMethod::Debit),
        "TRANSFER" => Ok(PaymentMethod::Transfer),
        other => Err(invalid_response(format!(
            "the server returned an unknown refund method {other:?}"
        ))),
    }
}

fn payment_method_view(method: PaymentMethod) -> PaymentMethodView {
    match method {
        PaymentMethod::Cash => PaymentMethodView::Cash,
        PaymentMethod::Qris => PaymentMethodView::Qris,
        PaymentMethod::Debit => PaymentMethodView::Debit,
        PaymentMethod::Transfer => PaymentMethodView::Transfer,
    }
}

fn wire_payment_method(method: PaymentMethod) -> create_sale_return::PaymentMethod {
    match method {
        PaymentMethod::Cash => create_sale_return::PaymentMethod::CASH,
        PaymentMethod::Qris => create_sale_return::PaymentMethod::QRIS,
        PaymentMethod::Debit => create_sale_return::PaymentMethod::DEBIT,
        PaymentMethod::Transfer => create_sale_return::PaymentMethod::TRANSFER,
    }
}

async fn apply_remote_mirror(
    session: &SessionManager,
    repositories: &Repositories,
    sale: &LocalSale,
    remote: &RemoteSale,
) -> Result<(), PosError> {
    let local_items = repositories
        .sales
        .list_sale_items(&sale.client_order_id)
        .await?;
    let mappings = map_server_items(&local_items, &remote.items)?;
    let returns_json = serde_json::to_string(&remote.returns).map_err(|error| {
        PosError::new(
            DB_QUERY_FAILED,
            format!("returns could not be serialized: {error}"),
        )
    })?;
    repositories
        .sales
        .apply_mirror(&SaleMirrorUpdate {
            client_order_id: sale.client_order_id.clone(),
            invoice_no: Some(remote.invoice_no.clone()),
            server_received_at: Some(remote.received_at.clone()),
            status: remote.status,
            voided_at: remote.voided_at.clone(),
            void_reason: remote.void_reason.clone(),
            refunded_amount: remote.refunded_amount.clone(),
            returns_json,
            mirror_refresh_pending: false,
            updated_at: session.now_rfc3339(),
            item_server_ids: mappings
                .into_iter()
                .map(|mapping| (mapping.local_id, mapping.server_id))
                .collect(),
        })
        .await
}

fn minimal_return_update(
    session: &SessionManager,
    sale: &LocalSale,
    new_return: &SaleReturnSummary,
    mapping: &[ItemMapping],
) -> Result<SaleMirrorUpdate, PosError> {
    let mut returns: Vec<SaleReturnSummary> =
        serde_json::from_str(&sale.returns_json).map_err(|error| {
            PosError::new(
                DB_QUERY_FAILED,
                format!("stored returns_json is invalid: {error}"),
            )
        })?;
    if !returns.iter().any(|existing| existing.id == new_return.id) {
        returns.push(new_return.clone());
    }
    let refunded = returns.iter().try_fold(Decimal::ZERO, |sum, item| {
        let amount = Decimal::from_str(&item.total_refund)
            .map_err(|_| PosError::new(DB_QUERY_FAILED, "stored return total is not a decimal"))?;
        sum.checked_add(amount)
            .ok_or_else(|| PosError::new(DB_QUERY_FAILED, "stored refund sum overflowed"))
    })?;
    let returns_json = serde_json::to_string(&returns).map_err(|error| {
        PosError::new(
            DB_QUERY_FAILED,
            format!("returns could not be serialized: {error}"),
        )
    })?;
    Ok(SaleMirrorUpdate {
        client_order_id: sale.client_order_id.clone(),
        invoice_no: None,
        server_received_at: None,
        status: sale.status,
        voided_at: sale.voided_at.clone(),
        void_reason: sale.void_reason.clone(),
        refunded_amount: totals::money_string(refunded),
        returns_json,
        mirror_refresh_pending: true,
        updated_at: session.now_rfc3339(),
        item_server_ids: mapping
            .iter()
            .map(|item| (item.local_id.clone(), item.server_id.clone()))
            .collect(),
    })
}

#[derive(Deserialize)]
struct RawSaleData {
    sale: Option<RawSale>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSale {
    id: String,
    invoice_no: String,
    client_order_id: Option<String>,
    received_at: String,
    status: String,
    voided_at: Option<String>,
    void_reason: Option<String>,
    items: Vec<RawItem>,
    returns: Vec<RawReturn>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawItem {
    id: String,
    product_id: String,
    product_unit_id: String,
    qty: String,
    unit_price: String,
    discount: String,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RawReturn {
    id: String,
    return_no: String,
    sale_id: String,
    client_return_id: Option<String>,
    reason: String,
    total_refund: String,
    cash_refund: String,
    refund_method: Option<String>,
    refunded_at: Option<String>,
    created_at: String,
    items: Vec<RawReturnItem>,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RawReturnItem {
    sale_item_id: String,
    qty: String,
    qty_base: String,
    refund_amount: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCreateReturnData {
    create_sale_return: RawReturn,
}

struct CreatedReturn {
    summary: SaleReturnSummary,
    sale_id: String,
}

struct RemoteSale {
    invoice_no: String,
    client_order_id: Option<String>,
    received_at: String,
    status: SaleStatus,
    voided_at: Option<String>,
    void_reason: Option<String>,
    refunded_amount: String,
    items: Vec<RemoteItem>,
    returns: Vec<SaleReturnSummary>,
}

struct RemoteItem {
    id: String,
    product_id: String,
    product_unit_id: String,
    qty: String,
    unit_price: String,
    discount: String,
}
