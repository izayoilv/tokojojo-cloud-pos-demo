//! Sanitized event payloads emitted to the webview.
//!
//! Payloads carry terminal state, auth status, catalog counts, sale views, and
//! sync status only. Token strings, `AuthState`, database/key handles, and
//! request contexts never cross this boundary.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ipc::dto::{ConnectionState, SaleView, SessionView, SyncStatusView};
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
