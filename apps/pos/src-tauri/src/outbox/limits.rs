//! Queue depth and free-disk limits for local offline writes.
//!
//! Warn at 500 unsynced queue rows, block new local writes at 10,000 rows or
//! when the data volume has less than 500 MB free. Limits never delete
//! unsynced rows; a blocked write simply leaves the queue untouched.

use std::path::Path;

use crate::db::repos::Repositories;
use crate::error::{PosError, QUEUE_LIMIT, STORAGE_FAILED, STORAGE_LOW};

/// Pending/BATCHED queue rows at which the terminal warns the operator.
pub const WARN_PENDING: i64 = 500;

/// Pending/BATCHED queue rows at which new local writes are refused.
pub const BLOCK_PENDING: i64 = 10_000;

/// Minimum free bytes on the data volume before local writes are refused.
pub const MIN_FREE_DISK_BYTES: u64 = 500 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QueueStatus {
    pub pending: i64,
    /// Queue reached the 500-row warning threshold.
    pub warn: bool,
    /// Any limit is blocking new local writes.
    pub blocked: bool,
    /// The pending row count reached the hard queue limit.
    pub queue_blocked: bool,
    /// Free space on the data volume is below the minimum.
    pub disk_low: bool,
}

pub fn evaluate(pending: i64, free_bytes: u64) -> QueueStatus {
    let queue_blocked = pending >= BLOCK_PENDING;
    let disk_low = free_bytes < MIN_FREE_DISK_BYTES;
    QueueStatus {
        pending,
        warn: pending >= WARN_PENDING,
        blocked: queue_blocked || disk_low,
        queue_blocked,
        disk_low,
    }
}

/// Reads the live queue count and data-volume free space.
///
/// A failed free-space read is a typed `STORAGE_FAILED`, never an implicit
/// pass; the caller must not write unsynced data when the volume is unknown.
pub async fn check(repositories: &Repositories, data_dir: &Path) -> Result<QueueStatus, PosError> {
    let pending = repositories.outbox.pending_count().await?;
    let free_bytes = fs4::available_space(data_dir).map_err(|error| {
        PosError::new(
            STORAGE_FAILED,
            format!("cannot read free disk space: {error}"),
        )
    })?;
    Ok(evaluate(pending, free_bytes))
}

/// Maps a blocking limit to the typed error a command returns.
pub fn ensure_capacity(status: &QueueStatus) -> Result<(), PosError> {
    if status.queue_blocked {
        return Err(PosError::new(
            QUEUE_LIMIT,
            format!(
                "the sync queue holds {} unsynced items; sync before selling again",
                status.pending
            ),
        ));
    }
    if status.disk_low {
        return Err(PosError::new(
            STORAGE_LOW,
            "free disk space is below 500 MB; free space before selling again",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};

    const MB: u64 = 1024 * 1024;

    #[test]
    fn warning_starts_at_500_without_blocking() {
        let below = evaluate(499, 10_000 * MB);
        assert!(!below.warn);
        assert!(!below.blocked);
        assert!(!below.queue_blocked);
        assert!(ensure_capacity(&below).is_ok());

        let warn = evaluate(500, 10_000 * MB);
        assert!(warn.warn);
        assert!(!warn.blocked);
        assert!(
            ensure_capacity(&warn).is_ok(),
            "the warning threshold must stay non-blocking"
        );
    }

    #[test]
    fn queue_blocks_at_10_000_rows() {
        let below = evaluate(9_999, 10_000 * MB);
        assert!(below.warn);
        assert!(!below.blocked);
        assert!(!below.queue_blocked);
        assert!(ensure_capacity(&below).is_ok());

        let blocked = evaluate(10_000, 10_000 * MB);
        assert!(blocked.blocked);
        assert!(blocked.queue_blocked);
        assert!(!blocked.disk_low);
        let error = ensure_capacity(&blocked).expect_err("queue limit");
        assert_eq!(error.code, QUEUE_LIMIT);
    }

    #[test]
    fn low_free_disk_blocks_at_below_500_mb() {
        let exact = evaluate(0, MIN_FREE_DISK_BYTES);
        assert!(!exact.disk_low);
        assert!(!exact.blocked);
        assert!(ensure_capacity(&exact).is_ok());

        let low = evaluate(0, MIN_FREE_DISK_BYTES - 1);
        assert!(low.disk_low);
        assert!(low.blocked);
        assert!(!low.queue_blocked);
        let error = ensure_capacity(&low).expect_err("storage low");
        assert_eq!(error.code, STORAGE_LOW);
    }

    #[tokio::test]
    async fn check_reads_the_live_queue_and_volume() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        let data_dir = path.parent().expect("temp parent");

        let status = check(&repositories, data_dir).await.expect("queue status");
        assert_eq!(status.pending, 0);
        assert!(!status.warn);
        assert!(!status.blocked);

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn an_unreadable_volume_is_a_typed_storage_failure() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        let missing = path.with_file_name("missing-data-dir");

        let error = check(&repositories, &missing)
            .await
            .expect_err("unreadable volume must fail closed");
        assert_eq!(error.code, STORAGE_FAILED);

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn a_full_queue_status_is_reported_from_persisted_rows() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        database
            .connection()
            .call(|connection| {
                let transaction = connection.transaction()?;
                for index in 0..500 {
                    transaction.execute(
                        "INSERT INTO sync_queue (
                            item_type, item_id, status, created_at, updated_at
                         ) VALUES ('SALE', ?1, 'PENDING', ?2, ?2)",
                        rusqlite::params![format!("sale-{index}"), TIMESTAMP],
                    )?;
                }
                transaction.commit()
            })
            .await
            .expect("seed queue rows");
        let repositories = Repositories::new(&database);
        let data_dir = path.parent().expect("temp parent");

        let status = check(&repositories, data_dir).await.expect("queue status");
        assert_eq!(status.pending, 500);
        assert!(status.warn);
        assert!(!status.blocked);

        database.close().await.expect("close database");
    }
}
