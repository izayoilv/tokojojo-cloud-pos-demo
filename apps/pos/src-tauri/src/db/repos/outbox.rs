use rusqlite::params;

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
}
