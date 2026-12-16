use std::fmt;

use serde::Serialize;

pub const CONFIG_MISSING: &str = "CONFIG_MISSING";
pub const CONFIG_INVALID: &str = "CONFIG_INVALID";
pub const APP_START_FAILED: &str = "APP_START_FAILED";
pub const DB_META_MISSING: &str = "DB_META_MISSING";
pub const DB_META_INVALID: &str = "DB_META_INVALID";
pub const LOCK_STATE_MISSING: &str = "LOCK_STATE_MISSING";
pub const LOCK_STATE_INVALID: &str = "LOCK_STATE_INVALID";
pub const STORAGE_FAILED: &str = "STORAGE_FAILED";
pub const CRYPTO_FAILED: &str = "CRYPTO_FAILED";
pub const INVALID_MAC: &str = "INVALID_MAC";
pub const INVALID_SIGNATURE: &str = "INVALID_SIGNATURE";
pub const CLOCK_ANOMALY: &str = "CLOCK_ANOMALY";
pub const DB_OPEN_FAILED: &str = "DB_OPEN_FAILED";
pub const DB_MISSING: &str = "DB_MISSING";
pub const DB_KEY_INVALID: &str = "DB_KEY_INVALID";
pub const DB_SCHEMA_TOO_NEW: &str = "DB_SCHEMA_TOO_NEW";
pub const DB_MIGRATION_FAILED: &str = "DB_MIGRATION_FAILED";
pub const DB_QUERY_FAILED: &str = "DB_QUERY_FAILED";
pub const DB_CLOSED: &str = "DB_CLOSED";
pub const REKEY_FAILED: &str = "REKEY_FAILED";
pub const SINGLE_INSTANCE_LOCKED: &str = "SINGLE_INSTANCE_LOCKED";
pub const HEARTBEAT_FAILED: &str = "HEARTBEAT_FAILED";
pub const ENROLLMENT_RECONCILE: &str = "ENROLLMENT_RECONCILE";
pub const ENROLLMENT_PIN_MISMATCH: &str = "ENROLLMENT_PIN_MISMATCH";
pub const ENROLLMENT_RESET_NOT_ALLOWED: &str = "ENROLLMENT_RESET_NOT_ALLOWED";
pub const SESSION_LOCKED: &str = "SESSION_LOCKED";
pub const PIN_INVALID: &str = "PIN_INVALID";
pub const PIN_LOCKED: &str = "PIN_LOCKED";
pub const DEVICE_NOT_ENROLLED: &str = "DEVICE_NOT_ENROLLED";
pub const DEVICE_KEY_MISSING: &str = "DEVICE_KEY_MISSING";
pub const AUTH_REQUIRED: &str = "AUTH_REQUIRED";
pub const LOGOUT_PENDING: &str = "LOGOUT_PENDING";
pub const BLOCKED: &str = "BLOCKED";
pub const SYNC_UNAVAILABLE: &str = "SYNC_UNAVAILABLE";
pub const SALE_BLOCKED: &str = "SALE_BLOCKED";
pub const PENDING_RETURN_CONFLICT: &str = "PENDING_RETURN_CONFLICT";
pub const SHIFT_BLOCKED: &str = "SHIFT_BLOCKED";
pub const QUEUE_LIMIT: &str = "QUEUE_LIMIT";
pub const STORAGE_LOW: &str = "STORAGE_LOW";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PosError {
    pub code: &'static str,
    pub message: String,
    pub retryable: bool,
}

impl PosError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retryable: false,
        }
    }

    pub fn retryable(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            retryable: true,
            ..Self::new(code, message)
        }
    }
}

impl fmt::Display for PosError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for PosError {}
