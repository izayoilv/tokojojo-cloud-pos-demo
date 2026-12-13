//! Sync state, health, batching, reconnect, and reconciliation.

pub mod batch;
pub mod health;
pub mod reconcile;
pub mod reconnect;
pub mod state;

pub use batch::{
    MAX_BATCH_ORDERS, MAX_BATCH_SHIFTS, WireBatch, WireItem, WireOrder, WirePayment, WireShift,
};
pub use health::{Connectivity, HealthMonitor, HealthTransition, OFFLINE_BACKOFF, ONLINE_INTERVAL};
pub use reconcile::ReconcileService;
pub use reconnect::{ReconnectService, SyncPassOutcome, SyncTrigger};
pub use state::{
    OfflineAuthorization, PosEvent, PosState, allows_local_settlement, allows_online_sale,
    apply_offline_token_expiry, sync_allowed,
};
