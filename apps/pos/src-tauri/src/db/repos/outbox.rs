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
    pub quarantine_count: i64,
    pub quarantine: Vec<SyncQueueIssue>,
    pub rejected_items: Vec<SyncQueueIssue>,
}

/// Bound on operator-facing quarantine/rejected rows in status payloads.
pub const MAX_SYNC_STATUS_ROWS: i64 = 100;

/// `DUPLICATE` without a server id may be retried in a new batch this many
/// times before it is quarantined for support.
pub const DUPLICATE_NULL_LIMIT: i64 = 5;

/// Stable quarantine code for a duplicate result without a server id.
pub const DUPLICATE_NULL_CODE: &str = "DUPLICATE_NULL";

/// One reconciled batch-item outcome to apply in the batch transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BatchItemApply {
    /// Accepted, duplicate with a server id, or flagged: the item is synced.
    Synced {
        status: SyncBatchItemStatus,
        server_id: String,
        code: Option<String>,
        message: Option<String>,
    },
    /// The original batch was only partially processed. Requeue or quarantine
    /// after [`DUPLICATE_NULL_LIMIT`] attempts; never mark synced.
    DuplicateNull { message: String },
    /// The server rejected the item. Quarantine with the server code/message.
    Rejected {
        code: String,
        message: String,
        server_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchItemApplyRequest {
    pub item_type: SyncItemType,
    pub item_id: String,
    pub apply: BatchItemApply,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BatchApplySummary {
    pub accepted: u32,
    pub duplicate: u32,
    pub flagged: u32,
    pub rejected: u32,
    pub requeued: u32,
    pub quarantined: u32,
}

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
            load_batch_items_in(connection, &client_batch_id)
        })
        .await
    }

    /// Applies every reconciled item result and completes the batch in one
    /// transaction.
    ///
    /// Duplicate-null items are requeued into a new batch or quarantined after
    /// [`DUPLICATE_NULL_LIMIT`] queue attempts. Rejected items are quarantined.
    /// The batch must still be `IN_FLIGHT`; a second call cannot reapply it.
    pub async fn apply_batch_results(
        &self,
        client_batch_id: &str,
        items: &[BatchItemApplyRequest],
        updated_at: &str,
    ) -> Result<BatchApplySummary, PosError> {
        let client_batch_id = client_batch_id.to_owned();
        let items = items.to_vec();
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            apply_batch_results_in(connection, &client_batch_id, &items, &updated_at)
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

    /// Releases a rejected-but-unprocessed batch for a smaller retry.
    ///
    /// The API rejects `QUEUE_LIMIT` before processing, so the queue rows go
    /// back to `PENDING` without counting a duplicate-null attempt. The batch
    /// stays as a quarantined history row; unsynced rows are never deleted.
    pub async fn release_batch_for_retry(
        &self,
        client_batch_id: &str,
        code: &str,
        message: &str,
        updated_at: &str,
    ) -> Result<u64, PosError> {
        let client_batch_id = client_batch_id.to_owned();
        let code = code.to_owned();
        let message = message.to_owned();
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            release_batch_for_retry_in(connection, &client_batch_id, &code, &message, &updated_at)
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
            batch_counts.quarantine_count = connection.query_row(
                "SELECT count(*) FROM sync_queue WHERE status = 'QUARANTINED'",
                [],
                |row| row.get(0),
            )?;
            batch_counts.quarantine = quarantine.collect::<rusqlite::Result<Vec<_>>>()?;

            let mut statement = connection.prepare(
                "SELECT i.item_type, i.item_id, i.code, i.message
                 FROM sync_batch_items i
                 JOIN sync_queue q
                   ON q.item_type = i.item_type AND q.item_id = i.item_id
                 WHERE i.status = 'REJECTED' AND q.status = 'QUARANTINED'
                 ORDER BY i.updated_at, i.batch_id, i.item_id LIMIT ?1",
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

fn load_batch_items_in(
    connection: &rusqlite::Connection,
    client_batch_id: &str,
) -> rusqlite::Result<Vec<SyncBatchItem>> {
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
}

fn apply_batch_results_in(
    connection: &mut rusqlite::Connection,
    client_batch_id: &str,
    items: &[BatchItemApplyRequest],
    updated_at: &str,
) -> rusqlite::Result<BatchApplySummary> {
    let transaction = connection.transaction()?;
    let status: SyncBatchStatus = transaction.query_row(
        "SELECT status FROM sync_batches WHERE client_batch_id = ?1",
        params![client_batch_id],
        |row| row.get(0),
    )?;
    if status != SyncBatchStatus::InFlight {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }

    let mut summary = BatchApplySummary::default();
    for item in items {
        match &item.apply {
            BatchItemApply::Synced {
                status,
                server_id,
                code,
                message,
            } => {
                apply_synced_item_in(
                    &transaction,
                    client_batch_id,
                    &item.item_type,
                    &item.item_id,
                    *status,
                    server_id,
                    code.as_deref(),
                    message.as_deref(),
                    updated_at,
                )?;
                match status {
                    SyncBatchItemStatus::Accepted => summary.accepted += 1,
                    SyncBatchItemStatus::Duplicate => summary.duplicate += 1,
                    SyncBatchItemStatus::Flagged => summary.flagged += 1,
                    SyncBatchItemStatus::Pending | SyncBatchItemStatus::Rejected => {
                        unreachable!("only synced batch item statuses are applied")
                    }
                }
            }
            BatchItemApply::DuplicateNull { message } => {
                apply_duplicate_null_in(
                    &transaction,
                    client_batch_id,
                    &item.item_type,
                    &item.item_id,
                    message,
                    updated_at,
                    &mut summary,
                )?;
            }
            BatchItemApply::Rejected {
                code,
                message,
                server_id,
            } => {
                apply_rejected_item_in(
                    &transaction,
                    client_batch_id,
                    &item.item_type,
                    &item.item_id,
                    code,
                    message,
                    server_id.as_deref(),
                    updated_at,
                )?;
                summary.rejected += 1;
            }
        }
    }

    let has_failures = summary.rejected > 0 || summary.quarantined > 0;
    let (error_code, error_message) = if has_failures {
        (
            Some("SYNC_REJECTED"),
            Some(format!(
                "{} item(s) rejected; {} quarantined",
                summary.rejected, summary.quarantined
            )),
        )
    } else {
        (None, None)
    };
    let changed = transaction.execute(
        "UPDATE sync_batches SET
            status = 'COMPLETED',
            last_error_code = ?2,
            last_error_message = ?3,
            updated_at = ?4
         WHERE client_batch_id = ?1 AND status = 'IN_FLIGHT'",
        params![client_batch_id, error_code, error_message, updated_at],
    )?;
    if changed != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }

    transaction.commit()?;
    Ok(summary)
}

#[allow(clippy::too_many_arguments)]
fn apply_synced_item_in(
    transaction: &rusqlite::Transaction<'_>,
    client_batch_id: &str,
    item_type: &SyncItemType,
    item_id: &str,
    status: SyncBatchItemStatus,
    server_id: &str,
    code: Option<&str>,
    message: Option<&str>,
    updated_at: &str,
) -> rusqlite::Result<()> {
    let changed = match item_type {
        SyncItemType::Sale => transaction.execute(
            "UPDATE sales SET
                server_id = ?2,
                sync_state = 'SYNCED',
                sync_error_code = NULL,
                sync_error_message = NULL,
                server_received_at = COALESCE(server_received_at, ?3),
                updated_at = ?3
             WHERE client_order_id = ?1",
            params![item_id, server_id, updated_at],
        )?,
        SyncItemType::Shift => transaction.execute(
            "UPDATE shifts SET
                server_id = ?2,
                sync_state = 'SYNCED',
                sync_error_code = NULL,
                sync_error_message = NULL,
                server_received_at = COALESCE(server_received_at, ?3),
                updated_at = ?3
             WHERE client_shift_id = ?1",
            params![item_id, server_id, updated_at],
        )?,
    };
    if changed != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }

    let queue_changed = transaction.execute(
        "UPDATE sync_queue SET
            status = 'SYNCED',
            next_attempt_at = NULL,
            last_attempt_at = ?3,
            last_error_code = NULL,
            last_error_message = NULL,
            updated_at = ?3
         WHERE item_type = ?1 AND item_id = ?2",
        params![item_type.as_str(), item_id, updated_at],
    )?;
    if queue_changed != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }

    let item_changed = transaction.execute(
        "UPDATE sync_batch_items SET
            status = ?4,
            code = ?5,
            message = ?6,
            server_id = ?7,
            quarantined = 0,
            updated_at = ?8
         WHERE batch_id = ?1 AND item_type = ?2 AND item_id = ?3",
        params![
            client_batch_id,
            item_type.as_str(),
            item_id,
            status.as_str(),
            code,
            message,
            server_id,
            updated_at,
        ],
    )?;
    if item_changed != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

fn apply_duplicate_null_in(
    transaction: &rusqlite::Transaction<'_>,
    client_batch_id: &str,
    item_type: &SyncItemType,
    item_id: &str,
    message: &str,
    updated_at: &str,
    summary: &mut BatchApplySummary,
) -> rusqlite::Result<()> {
    let attempts: i64 = transaction.query_row(
        "SELECT attempts FROM sync_queue WHERE item_type = ?1 AND item_id = ?2",
        params![item_type.as_str(), item_id],
        |row| row.get(0),
    )?;
    let quarantine = attempts >= DUPLICATE_NULL_LIMIT;

    if quarantine {
        let changed = transaction.execute(
            "UPDATE sync_queue SET
                status = 'QUARANTINED',
                batch_id = NULL,
                next_attempt_at = NULL,
                last_attempt_at = ?3,
                last_error_code = ?4,
                last_error_message = ?5,
                updated_at = ?3
             WHERE item_type = ?1 AND item_id = ?2",
            params![
                item_type.as_str(),
                item_id,
                updated_at,
                DUPLICATE_NULL_CODE,
                message,
            ],
        )?;
        if changed != 1 {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        mark_unsynced_item_in(
            transaction,
            item_type,
            item_id,
            DUPLICATE_NULL_CODE,
            message,
            updated_at,
        )?;
        summary.quarantined += 1;
    } else {
        let changed = transaction.execute(
            "UPDATE sync_queue SET
                status = 'PENDING',
                batch_id = NULL,
                next_attempt_at = NULL,
                last_attempt_at = ?3,
                last_error_code = ?4,
                last_error_message = ?5,
                updated_at = ?3
             WHERE item_type = ?1 AND item_id = ?2",
            params![
                item_type.as_str(),
                item_id,
                updated_at,
                DUPLICATE_NULL_CODE,
                message,
            ],
        )?;
        if changed != 1 {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        summary.requeued += 1;
    }

    let item_changed = transaction.execute(
        "UPDATE sync_batch_items SET
            status = 'DUPLICATE',
            code = ?4,
            message = ?5,
            quarantined = ?6,
            updated_at = ?7
         WHERE batch_id = ?1 AND item_type = ?2 AND item_id = ?3",
        params![
            client_batch_id,
            item_type.as_str(),
            item_id,
            DUPLICATE_NULL_CODE,
            message,
            quarantine,
            updated_at,
        ],
    )?;
    if item_changed != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn apply_rejected_item_in(
    transaction: &rusqlite::Transaction<'_>,
    client_batch_id: &str,
    item_type: &SyncItemType,
    item_id: &str,
    code: &str,
    message: &str,
    server_id: Option<&str>,
    updated_at: &str,
) -> rusqlite::Result<()> {
    mark_unsynced_item_in(transaction, item_type, item_id, code, message, updated_at)?;

    let queue_changed = transaction.execute(
        "UPDATE sync_queue SET
            status = 'QUARANTINED',
            batch_id = NULL,
            next_attempt_at = NULL,
            last_attempt_at = ?3,
            last_error_code = ?4,
            last_error_message = ?5,
            updated_at = ?3
         WHERE item_type = ?1 AND item_id = ?2",
        params![item_type.as_str(), item_id, updated_at, code, message],
    )?;
    if queue_changed != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }

    let item_changed = transaction.execute(
        "UPDATE sync_batch_items SET
            status = 'REJECTED',
            code = ?4,
            message = ?5,
            server_id = ?6,
            quarantined = 1,
            updated_at = ?7
         WHERE batch_id = ?1 AND item_type = ?2 AND item_id = ?3",
        params![
            client_batch_id,
            item_type.as_str(),
            item_id,
            code,
            message,
            server_id,
            updated_at,
        ],
    )?;
    if item_changed != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

fn mark_unsynced_item_in(
    transaction: &rusqlite::Transaction<'_>,
    item_type: &SyncItemType,
    item_id: &str,
    code: &str,
    message: &str,
    updated_at: &str,
) -> rusqlite::Result<()> {
    let changed = match item_type {
        SyncItemType::Sale => transaction.execute(
            "UPDATE sales SET
                sync_state = 'QUARANTINED',
                sync_error_code = ?2,
                sync_error_message = ?3,
                updated_at = ?4
             WHERE client_order_id = ?1",
            params![item_id, code, message, updated_at],
        )?,
        SyncItemType::Shift => transaction.execute(
            "UPDATE shifts SET
                sync_state = 'QUARANTINED',
                sync_error_code = ?2,
                sync_error_message = ?3,
                updated_at = ?4
             WHERE client_shift_id = ?1",
            params![item_id, code, message, updated_at],
        )?,
    };
    if changed != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

fn release_batch_for_retry_in(
    connection: &mut rusqlite::Connection,
    client_batch_id: &str,
    code: &str,
    message: &str,
    updated_at: &str,
) -> rusqlite::Result<u64> {
    let transaction = connection.transaction()?;
    let changed = transaction.execute(
        "UPDATE sync_batches SET
            status = 'QUARANTINED',
            last_error_code = ?2,
            last_error_message = ?3,
            updated_at = ?4
         WHERE client_batch_id = ?1 AND status = 'IN_FLIGHT'",
        params![client_batch_id, code, message, updated_at],
    )?;
    if changed != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    let released = transaction.execute(
        "UPDATE sync_queue SET
            status = 'PENDING',
            batch_id = NULL,
            next_attempt_at = NULL,
            last_attempt_at = ?2,
            last_error_code = ?3,
            last_error_message = ?4,
            attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
            updated_at = ?2
         WHERE batch_id = ?1 AND status = 'BATCHED'",
        params![client_batch_id, updated_at, code, message],
    )?;
    transaction.commit()?;
    Ok(u64::try_from(released).unwrap_or(u64::MAX))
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
        repositories
            .outbox
            .insert_outbox_item(&item(SyncItemType::Sale, "sale-rejected"))
            .await
            .expect("queue rejected sale");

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
                    "UPDATE sync_queue
                     SET status = 'QUARANTINED', last_error_code = 'SYNC_REJECTED',
                         last_error_message = 'ditolak'
                     WHERE item_id = 'sale-rejected'",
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
        assert_eq!(status.quarantine.len(), 2);
        assert!(
            status
                .quarantine
                .iter()
                .any(|issue| issue.item_id == "sale-quarantined"
                    && issue.reason == "stok tidak cocok")
        );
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
                    connection.execute(
                        "INSERT INTO sync_queue (
                            item_type, item_id, status, last_error_message,
                            created_at, updated_at
                         ) VALUES ('SALE', ?1, 'QUARANTINED', 'reason', ?2, ?2)",
                        params![format!("rejected-{index}"), TIMESTAMP],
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
        assert_eq!(status.quarantine_count, 210);
        assert_eq!(status.rejected_items.len(), MAX_SYNC_STATUS_ROWS as usize);

        database.close().await.expect("close database");
    }
}
