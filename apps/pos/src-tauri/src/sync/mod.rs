//! Sync state, health, batching, reconnect, and reconciliation.

pub mod health;
pub mod state;

pub use health::{Connectivity, HealthMonitor, HealthTransition, OFFLINE_BACKOFF, ONLINE_INTERVAL};
pub use state::{
    OfflineAuthorization, PosEvent, PosState, allows_local_settlement, allows_online_sale,
    apply_offline_token_expiry, sync_allowed,
};
