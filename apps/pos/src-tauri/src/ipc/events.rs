//! Sanitized event payloads emitted to the webview.
//!
//! Payloads carry terminal state, auth status, catalog counts, sale views, and
//! sync status only. Token strings, stored auth rows, database/key handles, and
//! request contexts never cross this boundary.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use ts_rs::TS;

use crate::catalog::CatalogSyncOutcome;
use crate::error::PosError;
use crate::ipc::AppState;
use crate::ipc::dto::{ConnectionState, SaleView, SessionView, SyncStatusView};
use crate::sales::service::SaleOutcome;
use crate::sync::state::PosState;

pub const STATE_EVENT: &str = "pos://state";
pub const AUTH_EVENT: &str = "pos://auth";
pub const CATALOG_EVENT: &str = "pos://catalog";
pub const SALE_EVENT: &str = "pos://sale";
pub const SYNC_EVENT: &str = "pos://sync";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum PosStateView {
    Boot,
    Enrollment,
    Pending,
    Lock,
    Online,
    OnlineSyncing,
    Offline,
    Grace,
    HardLock,
    AuthRequired,
    Blocked,
}

impl From<PosState> for PosStateView {
    fn from(state: PosState) -> Self {
        match state {
            PosState::Boot => Self::Boot,
            PosState::Enrollment => Self::Enrollment,
            PosState::Pending => Self::Pending,
            PosState::Lock => Self::Lock,
            PosState::Online => Self::Online,
            PosState::OnlineSyncing => Self::OnlineSyncing,
            PosState::Offline => Self::Offline,
            PosState::Grace => Self::Grace,
            PosState::HardLock => Self::HardLock,
            PosState::AuthRequired => Self::AuthRequired,
            PosState::Blocked => Self::Blocked,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct StateEvent {
    pub connection: ConnectionState,
    pub pos_state: PosStateView,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct AuthEvent {
    pub session: Option<SessionView>,
    pub auth: crate::ipc::dto::AuthSessionView,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct CatalogEvent {
    pub products: u32,
    pub customers: u32,
    pub synced_at: Option<String>,
    pub applied: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct SaleEvent {
    pub sale: SaleView,
    pub duplicate: bool,
    pub synced: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct SyncEvent {
    pub status: SyncStatusView,
}

pub fn state_event(state: &AppState) -> StateEvent {
    StateEvent {
        connection: state.connection(),
        pos_state: state.pos_state().into(),
        reason: state.reason(),
    }
}

pub async fn auth_event(state: &AppState) -> AuthEvent {
    let auth = state.auth_view().await;
    let session = if auth.unlocked {
        state.app_session().await.ok().flatten()
    } else {
        None
    };
    AuthEvent { session, auth }
}

pub fn catalog_event_from_sync(outcome: &CatalogSyncOutcome) -> CatalogEvent {
    CatalogEvent {
        products: to_u32(outcome.products),
        customers: to_u32(outcome.customers),
        synced_at: Some(outcome.server_time.clone()),
        applied: outcome.applied,
        warnings: outcome.warnings.clone(),
    }
}

pub async fn catalog_event_from_store(state: &AppState) -> Result<CatalogEvent, PosError> {
    let (products, customers) = state.catalog_counts().await?;
    Ok(CatalogEvent {
        products,
        customers,
        synced_at: None,
        applied: true,
        warnings: Vec::new(),
    })
}

pub fn sale_event(outcome: &SaleOutcome) -> SaleEvent {
    SaleEvent {
        sale: outcome.sale.clone(),
        duplicate: outcome.duplicate,
        synced: outcome.synced,
    }
}

pub fn sync_event(status: &SyncStatusView) -> SyncEvent {
    SyncEvent {
        status: status.clone(),
    }
}

pub fn emit_state(app: &AppHandle, state: &AppState) {
    emit(app, STATE_EVENT, &state_event(state));
}

pub async fn emit_auth(app: &AppHandle, state: &AppState) {
    let payload = auth_event(state).await;
    emit(app, AUTH_EVENT, &payload);
}

pub fn emit_catalog(app: &AppHandle, payload: &CatalogEvent) {
    emit(app, CATALOG_EVENT, payload);
}

pub async fn emit_store_catalog(app: &AppHandle, state: &AppState) {
    match catalog_event_from_store(state).await {
        Ok(payload) => emit_catalog(app, &payload),
        Err(error) => tracing::warn!(
            code = error.code,
            "failed to build the catalog event payload"
        ),
    }
}

pub fn emit_sale(app: &AppHandle, outcome: &SaleOutcome) {
    emit(app, SALE_EVENT, &sale_event(outcome));
}

pub async fn emit_sync(app: &AppHandle, state: &AppState) {
    match state.sync_status().await {
        Ok(status) => emit(app, SYNC_EVENT, &sync_event(&status)),
        Err(error) => tracing::warn!(code = error.code, "failed to build the sync event payload"),
    }
}

fn emit<T>(app: &AppHandle, event: &str, payload: &T)
where
    T: Serialize + Clone,
{
    if let Err(error) = app.emit(event, payload) {
        tracing::warn!(event, %error, "failed to emit a POS event");
    }
}

fn to_u32(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_event_uses_outcome_counts_and_server_time() {
        let event = catalog_event_from_sync(&CatalogSyncOutcome {
            applied: true,
            products: 12,
            categories: 3,
            stock_balances: 20,
            customers: 4,
            warnings: vec![],
            server_time: "2026-12-09T10:00:00.000Z".to_owned(),
        });

        assert_eq!(event.products, 12);
        assert_eq!(event.customers, 4);
        assert_eq!(event.synced_at.as_deref(), Some("2026-12-09T10:00:00.000Z"));
        let json = serde_json::to_value(&event).expect("catalog json");
        assert_eq!(json["products"], 12);
        assert_eq!(json["customers"], 4);
        assert_eq!(json["syncedAt"], "2026-12-09T10:00:00.000Z");
    }

    #[test]
    fn state_events_use_wire_names_and_carry_the_lock_reason() {
        let event = StateEvent {
            connection: ConnectionState::Locked,
            pos_state: PosState::Lock.into(),
            reason: Some("logged out".to_owned()),
        };
        let json = serde_json::to_value(&event).expect("state json");

        assert_eq!(json["posState"], "LOCK");
        assert_eq!(json["connection"], "LOCKED");
        assert_eq!(json["reason"], "logged out");
    }
}
