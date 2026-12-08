use std::fmt;

use serde::Serialize;

pub const CONFIG_MISSING: &str = "CONFIG_MISSING";
pub const CONFIG_INVALID: &str = "CONFIG_INVALID";
pub const APP_START_FAILED: &str = "APP_START_FAILED";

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
