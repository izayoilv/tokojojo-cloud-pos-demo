use rusqlite::{OptionalExtension, params};

use super::call;
use crate::db::PosDatabase;
use crate::error::PosError;

db_enum! {
    pub enum SyncItemType {
        Shift => "SHIFT",
        Sale => "SALE",
    }
}

db_enum! {
    pub enum OutboxStatus {
        Pending => "PENDING",
        Batched => "BATCHED",
        Synced => "SYNCED",
        Quarantined => "QUARANTINED",
    }
}

db_enum! {
    pub enum SyncBatchStatus {
        Pending => "PENDING",
        InFlight => "IN_FLIGHT",
        Completed => "COMPLETED",
        Quarantined => "QUARANTINED",
    }
}

db_enum! {
    pub enum SyncBatchItemStatus {
        Pending => "PENDING",
        Accepted => "ACCEPTED",
        Duplicate => "DUPLICATE",
        Flagged => "FLAGGED",
        Rejected => "REJECTED",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredSyncBatch {
    pub client_batch_id: String,
    pub server_batch_id: Option<String>,
    pub batch_hash: String,
    pub payload_json: String,
    pub result_json: Option<String>,
    pub order_count: i64,
    pub shift_count: i64,
    pub status: SyncBatchStatus,
    pub attempts: i64,
    pub last_attempt_at: Option<String>,
    pub last_error_code: Option<String>,
    pub last_error_message: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewSyncBatch {
    pub client_batch_id: String,
    pub batch_hash: String,
    pub payload_json: String,
    pub order_count: i64,
    pub shift_count: i64,
    pub items: Vec<NewSyncBatchItem>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewSyncBatchItem {
    pub item_type: SyncItemType,
    pub item_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncBatchItem {
    pub batch_id: String,
    pub item_type: SyncItemType,
    pub item_id: String,
    pub status: SyncBatchItemStatus,
    pub code: Option<String>,
    pub message: Option<String>,
    pub server_id: Option<String>,
    pub quarantined: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewOutboxItem {
    pub item_type: SyncItemType,
    pub item_id: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxItem {
    pub id: i64,
    pub item_type: SyncItemType,
    pub item_id: String,
    pub status: OutboxStatus,
    pub attempts: i64,
    pub next_attempt_at: Option<String>,
    pub last_attempt_at: Option<String>,
    pub last_error_code: Option<String>,
    pub last_error_message: Option<String>,
    pub batch_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncQueueIssue {
    pub item_type: String,
    pub item_id: String,
    pub reason: String,
    pub code: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SyncQueueStatus {
    pub pending: i64,
    pub accepted: i64,
    pub duplicate: i64,
    pub flagged: i64,
    pub rejected: i64,
    pub quarantine: Vec<SyncQueueIssue>,
    pub rejected_items: Vec<SyncQueueIssue>,
}

/// Bound on operator-facing quarantine/rejected rows in status payloads.
pub const MAX_SYNC_STATUS_ROWS: i64 = 100;

pub struct OutboxRepository {
    connection: tokio_rusqlite::Connection,
}

impl OutboxRepository {
    pub fn new(database: &PosDatabase) -> Self {
        Self {
            connection: database.connection().clone(),
        }
    }

    pub async fn insert_outbox_item(&self, item: &NewOutboxItem) -> Result<(), PosError> {
        let item = item.clone();
        call(&self.connection, move |connection| {
            insert_pending_in(
                connection,
                item.item_type,
                &item.item_id,
                &item.created_at,
                &item.updated_at,
            )
        })
        .await
    }

    pub async fn list_pending(&self, limit: i64) -> Result<Vec<OutboxItem>, PosError> {
        let limit = limit.max(0);
        call(&self.connection, move |connection| {
            let mut statement = connection.prepare(
                "SELECT id, item_type, item_id, status, attempts, next_attempt_at,
                        last_attempt_at, last_error_code, last_error_message, batch_id,
                        created_at, updated_at
                 FROM sync_queue WHERE status = 'PENDING' ORDER BY id LIMIT ?1",
            )?;
            let rows = statement.query_map(params![limit], row_to_item)?;
            rows.collect()
        })
        .await
    }

    /// PENDING rows of one type in queue order. Batch building reads shifts
    /// before sales so a batch never carries an order ahead of its shift.
    pub async fn list_pending_type(
        &self,
        item_type: SyncItemType,
        limit: i64,
    ) -> Result<Vec<OutboxItem>, PosError> {
        let limit = limit.max(0);
        call(&self.connection, move |connection| {
            let mut statement = connection.prepare(
                "SELECT id, item_type, item_id, status, attempts, next_attempt_at,
                        last_attempt_at, last_error_code, last_error_message, batch_id,
                        created_at, updated_at
                 FROM sync_queue
                 WHERE status = 'PENDING' AND item_type = ?1
                 ORDER BY id LIMIT ?2",
            )?;
            let rows = statement.query_map(params![item_type.as_str(), limit], row_to_item)?;
            rows.collect()
        })
        .await
    }

    /// Next page of PENDING rows of one type after a queue id cursor.
    ///
    /// Batch building pages sales so it can skip rows waiting for an unselected
    /// shift without losing rows that are already batchable.
    pub async fn list_pending_type_after(
        &self,
        item_type: SyncItemType,
        after_id: i64,
        limit: i64,
    ) -> Result<Vec<OutboxItem>, PosError> {
        let limit = limit.max(0);
        call(&self.connection, move |connection| {
            let mut statement = connection.prepare(
                "SELECT id, item_type, item_id, status, attempts, next_attempt_at,
                        last_attempt_at, last_error_code, last_error_message, batch_id,
                        created_at, updated_at
                 FROM sync_queue
                 WHERE status = 'PENDING' AND item_type = ?1 AND id > ?2
                 ORDER BY id LIMIT ?3",
            )?;
            let rows =
                statement.query_map(params![item_type.as_str(), after_id, limit], row_to_item)?;
            rows.collect()
        })
        .await
    }

    pub async fn find_unfinished_batch(&self) -> Result<Option<StoredSyncBatch>, PosError> {
        call(&self.connection, |connection| {
            connection
                .query_row(
                    &format!(
                        "SELECT {BATCH_COLUMNS} FROM sync_batches
                         WHERE status IN ('PENDING', 'IN_FLIGHT')
                         ORDER BY created_at, client_batch_id LIMIT 1"
                    ),
                    [],
                    row_to_batch,
                )
                .optional()
        })
        .await
    }

    pub async fn get_batch(
        &self,
        client_batch_id: &str,
    ) -> Result<Option<StoredSyncBatch>, PosError> {
        let client_batch_id = client_batch_id.to_owned();
        call(&self.connection, move |connection| {
            connection
                .query_row(
                    &format!("SELECT {BATCH_COLUMNS} FROM sync_batches WHERE client_batch_id = ?1"),
                    params![client_batch_id],
                    row_to_batch,
                )
                .optional()
        })
        .await
    }

    /// Persists one batch, its PENDING item rows, and marks exactly the selected
    /// PENDING queue rows BATCHED in one transaction. A queue row that changed
    /// status concurrently rolls the whole batch back.
    pub async fn insert_batch(&self, batch: &NewSyncBatch) -> Result<(), PosError> {
        let batch = batch.clone();
        call(&self.connection, move |connection| {
            let transaction = connection.transaction()?;
            transaction.execute(
                "INSERT INTO sync_batches (
                    client_batch_id, batch_hash, payload_json, order_count,
                    shift_count, status, attempts, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 'PENDING', 0, ?6, ?6)",
                params![
                    batch.client_batch_id,
                    batch.batch_hash,
                    batch.payload_json,
                    batch.order_count,
                    batch.shift_count,
                    batch.created_at,
                ],
            )?;
            for item in &batch.items {
                transaction.execute(
                    "INSERT INTO sync_batch_items (
                        batch_id, item_type, item_id, status, quarantined,
                        created_at, updated_at
                     ) VALUES (?1, ?2, ?3, 'PENDING', 0, ?4, ?4)",
                    params![
                        batch.client_batch_id,
                        item.item_type.as_str(),
                        item.item_id,
                        batch.created_at,
                    ],
                )?;
                let changed = transaction.execute(
                    "UPDATE sync_queue SET
                        status = 'BATCHED',
                        batch_id = ?3,
                        attempts = attempts + 1,
                        last_attempt_at = ?4,
                        updated_at = ?4
                     WHERE item_type = ?1 AND item_id = ?2 AND status = 'PENDING'",
                    params![
                        item.item_type.as_str(),
                        item.item_id,
                        batch.client_batch_id,
                        batch.updated_at,
                    ],
                )?;
                if changed != 1 {
                    return Err(rusqlite::Error::QueryReturnedNoRows);
                }
            }
            transaction.commit()?;
            Ok(())
        })
        .await
    }

    /// Stores the server batch id and raw GraphQL data; the batch stays
    /// IN_FLIGHT until result application marks it complete.
    pub async fn record_batch_upload_success(
        &self,
        client_batch_id: &str,
        server_batch_id: &str,
        result_json: &str,
        attempts: i64,
        attempted_at: &str,
    ) -> Result<(), PosError> {
        let client_batch_id = client_batch_id.to_owned();
        let server_batch_id = server_batch_id.to_owned();
        let result_json = result_json.to_owned();
        let attempts = attempts.max(0);
        let attempted_at = attempted_at.to_owned();
        call(&self.connection, move |connection| {
            let changed = connection.execute(
                "UPDATE sync_batches SET
                    status = 'IN_FLIGHT',
                    server_batch_id = ?2,
                    result_json = ?3,
                    attempts = ?4,
                    last_attempt_at = ?5,
                    last_error_code = NULL,
                    last_error_message = NULL,
                    updated_at = ?5
                 WHERE client_batch_id = ?1",
                params![
                    client_batch_id,
                    server_batch_id,
                    result_json,
                    attempts,
                    attempted_at,
                ],
            )?;
            if changed != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            Ok(())
        })
        .await
    }

    /// Records one failed attempt without discarding a previous result or the
    /// payload the next retry must reuse.
    pub async fn record_batch_attempt_failure(
        &self,
        client_batch_id: &str,
        status: SyncBatchStatus,
        attempts: i64,
        attempted_at: &str,
        code: &str,
        message: &str,
    ) -> Result<(), PosError> {
        let client_batch_id = client_batch_id.to_owned();
        let attempts = attempts.max(0);
        let attempted_at = attempted_at.to_owned();
        let code = code.to_owned();
        let message = message.to_owned();
        call(&self.connection, move |connection| {
            let changed = connection.execute(
                "UPDATE sync_batches SET
                    status = ?2,
                    attempts = ?3,
                    last_attempt_at = ?4,
                    last_error_code = ?5,
                    last_error_message = ?6,
                    updated_at = ?4
                 WHERE client_batch_id = ?1",
                params![
                    client_batch_id,
                    status.as_str(),
                    attempts,
                    attempted_at,
                    code,
                    message,
                ],
            )?;
            if changed != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            Ok(())
        })
        .await
    }

    pub async fn list_batch_items(
        &self,
        client_batch_id: &str,
    ) -> Result<Vec<SyncBatchItem>, PosError> {
        let client_batch_id = client_batch_id.to_owned();
        call(&self.connection, move |connection| {
            let mut statement = connection.prepare(
                "SELECT batch_id, item_type, item_id, status, code, message,
                        server_id, quarantined, created_at, updated_at
                 FROM sync_batch_items
                 WHERE batch_id = ?1
                 ORDER BY CASE item_type WHEN 'SHIFT' THEN 0 ELSE 1 END, item_id",
            )?;
            let rows = statement.query_map(params![client_batch_id], |row| {
                Ok(SyncBatchItem {
                    batch_id: row.get(0)?,
                    item_type: row.get(1)?,
                    item_id: row.get(2)?,
                    status: row.get(3)?,
                    code: row.get(4)?,
                    message: row.get(5)?,
                    server_id: row.get(6)?,
                    quarantined: row.get(7)?,
                    created_at: row.get(8)?,
                    updated_at: row.get(9)?,
                })
            })?;
            rows.collect()
        })
        .await
    }

    /// Requeues every operator-quarantined sync row with fresh attempts.
    ///
    /// This is the only path that requeues a quarantine; automatic sync never
    /// retries rejected or duplicate-null quarantine rows.
    pub async fn retry_quarantined(&self, updated_at: &str) -> Result<u64, PosError> {
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            retry_quarantined_in(connection, &updated_at)
        })
        .await
    }

    /// Counts unsynced queue items, including orders already in flight.
    pub async fn pending_count(&self) -> Result<i64, PosError> {
        call(&self.connection, |connection| {
            connection.query_row(
                "SELECT count(*) FROM sync_queue WHERE status IN ('PENDING', 'BATCHED')",
                [],
                |row| row.get(0),
            )
        })
        .await
    }

    /// Local sync status read model: queue counts, cumulative batch outcomes,
    /// and the rows an operator may need to act on.
    pub async fn sync_status(&self) -> Result<SyncQueueStatus, PosError> {
        call(&self.connection, |connection| {
            let pending = connection.query_row(
                "SELECT count(*) FROM sync_queue WHERE status IN ('PENDING', 'BATCHED')",
                [],
                |row| row.get(0),
            )?;
            let mut batch_counts = SyncQueueStatus {
                pending,
                ..SyncQueueStatus::default()
            };
            let mut statement = connection
                .prepare("SELECT status, count(*) FROM sync_batch_items GROUP BY status")?;
            let counts = statement.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?;
            for count in counts {
                let (status, total) = count?;
                match status.as_str() {
                    "ACCEPTED" => batch_counts.accepted = total,
                    "DUPLICATE" => batch_counts.duplicate = total,
                    "FLAGGED" => batch_counts.flagged = total,
                    "REJECTED" => batch_counts.rejected = total,
                    _ => {}
                }
            }

            let mut statement = connection.prepare(
                "SELECT item_type, item_id, last_error_message, last_error_code
                 FROM sync_queue WHERE status = 'QUARANTINED'
                 ORDER BY updated_at, id LIMIT ?1",
            )?;
            let quarantine = statement.query_map(params![MAX_SYNC_STATUS_ROWS], |row| {
                let message: Option<String> = row.get(2)?;
                let code: Option<String> = row.get(3)?;
                Ok(SyncQueueIssue {
                    item_type: row.get(0)?,
                    item_id: row.get(1)?,
                    reason: message
                        .clone()
                        .or_else(|| code.clone())
                        .unwrap_or_else(|| "UNKNOWN".to_owned()),
                    code,
                    message,
                })
            })?;
            batch_counts.quarantine = quarantine.collect::<rusqlite::Result<Vec<_>>>()?;

            let mut statement = connection.prepare(
                "SELECT item_type, item_id, code, message
                 FROM sync_batch_items WHERE status = 'REJECTED'
                 ORDER BY updated_at, batch_id, item_id LIMIT ?1",
            )?;
            let rejected = statement.query_map(params![MAX_SYNC_STATUS_ROWS], |row| {
                let code: Option<String> = row.get(2)?;
                let message: Option<String> = row.get(3)?;
                Ok(SyncQueueIssue {
                    item_type: row.get(0)?,
                    item_id: row.get(1)?,
                    reason: message
                        .clone()
                        .or_else(|| code.clone())
                        .unwrap_or_else(|| "REJECTED".to_owned()),
                    code,
                    message,
                })
            })?;
            batch_counts.rejected_items = rejected.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(batch_counts)
        })
        .await
    }
}

pub(crate) fn insert_pending_in(
    connection: &rusqlite::Connection,
    item_type: SyncItemType,
    item_id: &str,
    created_at: &str,
    updated_at: &str,
) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO sync_queue (
            item_type, item_id, status, attempts, created_at, updated_at
         ) VALUES (?1, ?2, 'PENDING', 0, ?3, ?4)",
        params![item_type.as_str(), item_id, created_at, updated_at],
    )?;
    Ok(())
}

pub(crate) fn requeue_in(
    connection: &rusqlite::Connection,
    item_type: SyncItemType,
    item_id: &str,
    created_at: &str,
    updated_at: &str,
) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO sync_queue (
            item_type, item_id, status, attempts, created_at, updated_at
         ) VALUES (?1, ?2, 'PENDING', 0, ?3, ?4)
         ON CONFLICT (item_type, item_id) DO UPDATE SET
            status = 'PENDING',
            attempts = 0,
            next_attempt_at = NULL,
            last_attempt_at = NULL,
            last_error_code = NULL,
            last_error_message = NULL,
            batch_id = NULL,
            updated_at = excluded.updated_at",
        params![item_type.as_str(), item_id, created_at, updated_at],
    )?;
    Ok(())
}

fn retry_quarantined_in(
    connection: &mut rusqlite::Connection,
    updated_at: &str,
) -> rusqlite::Result<u64> {
    let transaction = connection.transaction()?;
    let requeued = transaction.execute(
        "UPDATE sync_queue SET
            status = 'PENDING',
            attempts = 0,
            next_attempt_at = NULL,
            last_attempt_at = NULL,
            last_error_code = NULL,
            last_error_message = NULL,
            batch_id = NULL,
            updated_at = ?1
         WHERE status = 'QUARANTINED'",
        params![updated_at],
    )?;
    transaction.execute(
        "UPDATE sales SET
            sync_state = 'PENDING',
            sync_error_code = NULL,
            sync_error_message = NULL,
            updated_at = ?1
         WHERE sync_state = 'QUARANTINED'",
        params![updated_at],
    )?;
    transaction.execute(
        "UPDATE shifts SET
            sync_state = 'PENDING',
            sync_error_code = NULL,
            sync_error_message = NULL,
            updated_at = ?1
         WHERE sync_state = 'QUARANTINED'",
        params![updated_at],
    )?;
    transaction.commit()?;
    Ok(u64::try_from(requeued).unwrap_or(u64::MAX))
}

const BATCH_COLUMNS: &str = "client_batch_id, server_batch_id, batch_hash, payload_json,
    result_json, order_count, shift_count, status, attempts, last_attempt_at,
    last_error_code, last_error_message, created_at, updated_at";

fn row_to_batch(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredSyncBatch> {
    Ok(StoredSyncBatch {
        client_batch_id: row.get(0)?,
        server_batch_id: row.get(1)?,
        batch_hash: row.get(2)?,
        payload_json: row.get(3)?,
        result_json: row.get(4)?,
        order_count: row.get(5)?,
        shift_count: row.get(6)?,
        status: row.get(7)?,
        attempts: row.get(8)?,
        last_attempt_at: row.get(9)?,
        last_error_code: row.get(10)?,
        last_error_message: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
    })
}

fn row_to_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<OutboxItem> {
    Ok(OutboxItem {
        id: row.get(0)?,
        item_type: row.get(1)?,
        item_id: row.get(2)?,
        status: row.get(3)?,
        attempts: row.get(4)?,
        next_attempt_at: row.get(5)?,
        last_attempt_at: row.get(6)?,
        last_error_code: row.get(7)?,
        last_error_message: row.get(8)?,
        batch_id: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repos::Repositories;
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};

    fn item(item_type: SyncItemType, id: &str) -> NewOutboxItem {
        NewOutboxItem {
            item_type,
            item_id: id.to_owned(),
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    #[tokio::test]
    async fn inserts_and_lists_pending_outbox_items_in_order() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .outbox
            .insert_outbox_item(&item(SyncItemType::Sale, "sale-1"))
            .await
            .expect("insert sale item");
        repositories
            .outbox
            .insert_outbox_item(&item(SyncItemType::Shift, "shift-1"))
            .await
            .expect("insert shift item");

        assert_eq!(
            repositories
                .outbox
                .pending_count()
                .await
                .expect("pending count"),
            2
        );

        let pending = repositories
            .outbox
            .list_pending(1)
            .await
            .expect("list one pending item");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].item_type, SyncItemType::Sale);
        assert_eq!(pending[0].item_id, "sale-1");
        assert_eq!(pending[0].status, OutboxStatus::Pending);
        assert_eq!(pending[0].attempts, 0);

        let duplicate = repositories
            .outbox
            .insert_outbox_item(&item(SyncItemType::Sale, "sale-1"))
            .await;
        assert!(duplicate.is_err(), "duplicate queue items must fail");

        assert_eq!(
            repositories
                .outbox
                .pending_count()
                .await
                .expect("pending count after duplicate"),
            2
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn clamps_negative_pending_limit() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .outbox
            .insert_outbox_item(&item(SyncItemType::Sale, "sale-1"))
            .await
            .expect("insert sale item");

        assert!(
            repositories
                .outbox
                .list_pending(-1)
                .await
                .expect("list with negative limit")
                .is_empty(),
            "a negative limit must not become unbounded"
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn counts_batched_items_as_unsynced() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .outbox
            .insert_outbox_item(&item(SyncItemType::Sale, "sale-1"))
            .await
            .expect("insert sale item");
        repositories
            .outbox
            .insert_outbox_item(&item(SyncItemType::Shift, "shift-1"))
            .await
            .expect("insert shift item");

        set_status(&database, "sale-1", "BATCHED").await;
        assert_eq!(
            repositories
                .outbox
                .pending_count()
                .await
                .expect("pending count with batched item"),
            2,
            "in-flight BATCHED items are still unsynced"
        );
        let pending = repositories
            .outbox
            .list_pending(10)
            .await
            .expect("list pending");
        assert_eq!(pending.len(), 1, "only PENDING items are batchable");
        assert_eq!(pending[0].item_id, "shift-1");

        set_status(&database, "shift-1", "SYNCED").await;
        assert_eq!(
            repositories
                .outbox
                .pending_count()
                .await
                .expect("pending count with synced item"),
            1
        );

        set_status(&database, "sale-1", "QUARANTINED").await;
        assert_eq!(
            repositories
                .outbox
                .pending_count()
                .await
                .expect("pending count with quarantined item"),
            0
        );

        database.close().await.expect("close database");
    }

    async fn set_status(database: &crate::db::PosDatabase, item_id: &str, status: &str) {
        let item_id = item_id.to_owned();
        let status = status.to_owned();
        database
            .connection()
            .call(move |connection| {
                connection.execute(
                    "UPDATE sync_queue SET status = ?1 WHERE item_id = ?2",
                    params![status, item_id],
                )
            })
            .await
            .expect("set queue status");
    }

    #[tokio::test]
    async fn reports_local_sync_status_counts_quarantine_and_rejected_items() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        repositories
            .outbox
            .insert_outbox_item(&item(SyncItemType::Sale, "sale-pending"))
            .await
            .expect("queue pending sale");
        repositories
            .outbox
            .insert_outbox_item(&item(SyncItemType::Shift, "shift-batched"))
            .await
            .expect("queue batched shift");
        repositories
            .outbox
            .insert_outbox_item(&item(SyncItemType::Sale, "sale-quarantined"))
            .await
            .expect("queue quarantined sale");

        database
            .connection()
            .call(|connection| {
                connection.execute(
                    "UPDATE sync_queue SET status = 'BATCHED' WHERE item_id = 'shift-batched'",
                    [],
                )?;
                connection.execute(
                    "UPDATE sync_queue
                     SET status = 'QUARANTINED', last_error_code = 'SYNC_REJECTED',
                         last_error_message = 'stok tidak cocok'
                     WHERE item_id = 'sale-quarantined'",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO sync_batches (
                        client_batch_id, batch_hash, payload_json, order_count,
                        shift_count, status, created_at, updated_at
                     ) VALUES ('batch-1', 'hash', '{}', 2, 0, 'COMPLETED', ?1, ?1)",
                    params![TIMESTAMP],
                )?;
                for (item_id, status, code, message) in [
                    ("sale-accepted", "ACCEPTED", None, None),
                    ("sale-duplicate", "DUPLICATE", None, None),
                    (
                        "sale-flagged",
                        "FLAGGED",
                        Some("ORDER_FLAGGED"),
                        Some("perlu review"),
                    ),
                    (
                        "sale-rejected",
                        "REJECTED",
                        Some("SYNC_REJECTED"),
                        Some("ditolak"),
                    ),
                ] {
                    connection.execute(
                        "INSERT INTO sync_batch_items (
                            batch_id, item_type, item_id, status, code, message,
                            quarantined, created_at, updated_at
                         ) VALUES ('batch-1', 'SALE', ?1, ?2, ?3, ?4, 0, ?5, ?5)",
                        params![item_id, status, code, message, TIMESTAMP],
                    )?;
                }
                Ok::<(), rusqlite::Error>(())
            })
            .await
            .expect("seed batch items");

        let status = repositories
            .outbox
            .sync_status()
            .await
            .expect("sync status");

        assert_eq!(status.pending, 2);
        assert_eq!(status.accepted, 1);
        assert_eq!(status.duplicate, 1);
        assert_eq!(status.flagged, 1);
        assert_eq!(status.rejected, 1);
        assert_eq!(status.quarantine.len(), 1);
        assert_eq!(status.quarantine[0].item_id, "sale-quarantined");
        assert_eq!(status.quarantine[0].reason, "stok tidak cocok");
        assert_eq!(status.rejected_items.len(), 1);
        assert_eq!(status.rejected_items[0].item_id, "sale-rejected");
        assert_eq!(
            status.rejected_items[0].code.as_deref(),
            Some("SYNC_REJECTED")
        );
        assert_eq!(status.rejected_items[0].message.as_deref(), Some("ditolak"));

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn sync_status_bounds_quarantine_and_rejected_rows() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        database
            .connection()
            .call(|connection| {
                for index in 0..105 {
                    connection.execute(
                        "INSERT INTO sync_queue (
                            item_type, item_id, status, last_error_message,
                            created_at, updated_at
                         ) VALUES ('SALE', ?1, 'QUARANTINED', 'reason', ?2, ?2)",
                        params![format!("sale-{index}"), TIMESTAMP],
                    )?;
                }
                connection.execute(
                    "INSERT INTO sync_batches (
                        client_batch_id, batch_hash, payload_json, order_count,
                        shift_count, status, created_at, updated_at
                     ) VALUES ('batch-1', 'hash', '{}', 105, 0, 'COMPLETED', ?1, ?1)",
                    params![TIMESTAMP],
                )?;
                for index in 0..105 {
                    connection.execute(
                        "INSERT INTO sync_batch_items (
                            batch_id, item_type, item_id, status, quarantined,
                            created_at, updated_at
                         ) VALUES ('batch-1', 'SALE', ?1, 'REJECTED', 0, ?2, ?2)",
                        params![format!("rejected-{index}"), TIMESTAMP],
                    )?;
                }
                Ok::<(), rusqlite::Error>(())
            })
            .await
            .expect("seed bounded status rows");

        let status = Repositories::new(&database)
            .outbox
            .sync_status()
            .await
            .expect("sync status");

        assert_eq!(status.quarantine.len(), MAX_SYNC_STATUS_ROWS as usize);
        assert_eq!(status.rejected_items.len(), MAX_SYNC_STATUS_ROWS as usize);

        database.close().await.expect("close database");
    }
}
