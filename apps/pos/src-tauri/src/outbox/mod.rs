//! Durable offline queue and batch retry.

pub mod limits;
pub mod service;

pub use service::{BatchUploadOutcome, OutboxService, PreparedBatch};
