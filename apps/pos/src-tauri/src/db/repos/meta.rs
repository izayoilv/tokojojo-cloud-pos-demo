use rusqlite::params;

use super::call;
use crate::db::PosDatabase;
use crate::error::PosError;

db_enum! {
    pub enum DeviceStatus {
        Pending => "PENDING",
        Active => "ACTIVE",
        Revoked => "REVOKED",
    }
}

/// Cache completeness flags and watermarks written by a catalog sync.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CacheState {
    pub customers_complete: bool,
    pub stock_complete: bool,
    pub last_catalog_sync_at: Option<String>,
    pub last_stock_sync_at: Option<String>,
    pub last_server_time: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetaState {
    pub device_id: Option<String>,
    pub device_status: Option<DeviceStatus>,
    pub client_seq: i64,
    pub last_sync_at: Option<String>,
    pub last_catalog_sync_at: Option<String>,
    pub last_stock_sync_at: Option<String>,
    pub last_server_time: Option<String>,
    pub customers_complete: bool,
    pub stock_complete: bool,
    pub created_at: String,
    pub updated_at: String,
}

pub struct MetaRepository {
    connection: tokio_rusqlite::Connection,
}

impl MetaRepository {
    pub fn new(database: &PosDatabase) -> Self {
        Self {
            connection: database.connection().clone(),
        }
    }

    pub async fn load_meta(&self) -> Result<MetaState, PosError> {
        call(&self.connection, |connection| {
            connection.query_row(
                "SELECT device_id, device_status, client_seq, last_sync_at,
                        last_catalog_sync_at, last_stock_sync_at, last_server_time,
                        customers_complete, stock_complete, created_at, updated_at
                 FROM meta WHERE id = 1",
                [],
                row_to_meta,
            )
        })
        .await
    }

    pub async fn next_client_seq(&self, updated_at: &str) -> Result<i64, PosError> {
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            let transaction = connection.transaction()?;
            let changed = transaction.execute(
                "UPDATE meta SET client_seq = client_seq + 1, updated_at = ?1 WHERE id = 1",
                params![updated_at],
            )?;
            if changed != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            let client_seq =
                transaction.query_row("SELECT client_seq FROM meta WHERE id = 1", [], |row| {
                    row.get(0)
                })?;
            transaction.commit()?;
            Ok(client_seq)
        })
        .await
    }

    pub async fn set_device_state(
        &self,
        device_id: Option<&str>,
        device_status: Option<DeviceStatus>,
        updated_at: &str,
    ) -> Result<(), PosError> {
        let device_id = device_id.map(str::to_owned);
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            connection.execute(
                "UPDATE meta SET device_id = ?1, device_status = ?2, updated_at = ?3
                 WHERE id = 1",
                params![
                    device_id,
                    device_status.map(DeviceStatus::as_str),
                    updated_at
                ],
            )?;
            Ok(())
        })
        .await
    }

    /// Records the cache completeness flags and sync watermarks.
    pub async fn set_cache_state(&self, state: &CacheState) -> Result<(), PosError> {
        let state = state.clone();
        call(&self.connection, move |connection| {
            set_cache_state_in(connection, &state)
        })
        .await
    }

    /// Records a complete stock-only refresh without touching catalog/customer
    /// completeness or watermarks.
    pub async fn set_stock_sync(&self, updated_at: &str) -> Result<(), PosError> {
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            let changed = connection.execute(
                "UPDATE meta SET
                    stock_complete = 1,
                    last_stock_sync_at = ?1,
                    updated_at = ?1
                 WHERE id = 1",
                params![updated_at],
            )?;
            if changed != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            Ok(())
        })
        .await
    }

    /// Records the last successful end-to-end sync for the status read model.
    pub async fn set_last_sync_at(&self, last_sync_at: &str) -> Result<(), PosError> {
        let last_sync_at = last_sync_at.to_owned();
        call(&self.connection, move |connection| {
            let changed = connection.execute(
                "UPDATE meta SET last_sync_at = ?1 WHERE id = 1",
                params![last_sync_at],
            )?;
            if changed != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            Ok(())
        })
        .await
    }

    /// Clears both completeness flags in one statement.
    ///
    /// Watermarks are deliberately untouched: an incomplete attempt must not
    /// regress the last successful sync time, and a single UPDATE cannot
    /// resurrect stale flag values from a racing read-modify-write.
    pub async fn mark_cache_incomplete(&self, updated_at: &str) -> Result<(), PosError> {
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            mark_cache_incomplete_in(connection, &updated_at)
        })
        .await
    }
}

/// Clears both cache completeness flags without touching watermarks.
pub(crate) fn mark_cache_incomplete_in(
    connection: &rusqlite::Connection,
    updated_at: &str,
) -> rusqlite::Result<()> {
    let changed = connection.execute(
        "UPDATE meta
         SET customers_complete = 0, stock_complete = 0, updated_at = ?1
         WHERE id = 1",
        params![updated_at],
    )?;
    if changed != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

/// Writes cache metadata inside an existing transaction.
pub(crate) fn set_cache_state_in(
    connection: &rusqlite::Connection,
    state: &CacheState,
) -> rusqlite::Result<()> {
    let changed = connection.execute(
        "UPDATE meta SET
            customers_complete = ?1,
            stock_complete = ?2,
            last_catalog_sync_at = ?3,
            last_stock_sync_at = ?4,
            last_server_time = ?5,
            updated_at = ?6
         WHERE id = 1",
        params![
            state.customers_complete,
            state.stock_complete,
            state.last_catalog_sync_at,
            state.last_stock_sync_at,
            state.last_server_time,
            state.updated_at,
        ],
    )?;
    if changed != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

fn row_to_meta(row: &rusqlite::Row<'_>) -> rusqlite::Result<MetaState> {
    Ok(MetaState {
        device_id: row.get(0)?,
        device_status: row.get(1)?,
        client_seq: row.get(2)?,
        last_sync_at: row.get(3)?,
        last_catalog_sync_at: row.get(4)?,
        last_stock_sync_at: row.get(5)?,
        last_server_time: row.get(6)?,
        customers_complete: row.get(7)?,
        stock_complete: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repos::Repositories;
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};

    #[tokio::test]
    async fn loads_seeded_meta_and_device_state() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        let meta = repositories.meta.load_meta().await.expect("load meta");
        assert!(meta.device_id.is_none());
        assert!(meta.device_status.is_none());
        assert_eq!(meta.client_seq, 0);
        assert!(!meta.customers_complete);
        assert!(!meta.stock_complete);
        assert!(meta.last_sync_at.is_none());

        repositories
            .meta
            .set_device_state(Some("device-1"), Some(DeviceStatus::Pending), TIMESTAMP)
            .await
            .expect("set device state");

        let meta = repositories.meta.load_meta().await.expect("reload meta");
        assert_eq!(meta.device_id.as_deref(), Some("device-1"));
        assert_eq!(meta.device_status, Some(DeviceStatus::Pending));
        assert_eq!(meta.updated_at, TIMESTAMP);

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn allocates_monotonic_client_sequences() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        let first = repositories
            .meta
            .next_client_seq(TIMESTAMP)
            .await
            .expect("first sequence");
        let second = repositories
            .meta
            .next_client_seq(TIMESTAMP)
            .await
            .expect("second sequence");
        let third = repositories
            .meta
            .next_client_seq(TIMESTAMP)
            .await
            .expect("third sequence");
        assert_eq!((first, second, third), (1, 2, 3));

        let (left, right) = tokio::join!(
            repositories.meta.next_client_seq(TIMESTAMP),
            repositories.meta.next_client_seq(TIMESTAMP)
        );
        let mut concurrent = vec![
            left.expect("concurrent left sequence"),
            right.expect("concurrent right sequence"),
        ];
        concurrent.sort_unstable();
        assert_eq!(concurrent, vec![4, 5]);

        let meta = repositories
            .meta
            .load_meta()
            .await
            .expect("load meta after allocation");
        assert_eq!(meta.client_seq, 5);

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn records_cache_completeness_flags_and_watermarks() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .meta
            .set_cache_state(&CacheState {
                customers_complete: true,
                stock_complete: true,
                last_catalog_sync_at: Some("2026-12-09T10:05:00.000Z".to_owned()),
                last_stock_sync_at: Some(TIMESTAMP.to_owned()),
                last_server_time: Some("2026-12-09T10:05:00.000Z".to_owned()),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("set complete cache state");

        let meta = repositories.meta.load_meta().await.expect("load meta");
        assert!(meta.customers_complete);
        assert!(meta.stock_complete);
        assert_eq!(
            meta.last_catalog_sync_at.as_deref(),
            Some("2026-12-09T10:05:00.000Z")
        );
        assert_eq!(meta.last_stock_sync_at.as_deref(), Some(TIMESTAMP));
        assert_eq!(
            meta.last_server_time.as_deref(),
            Some("2026-12-09T10:05:00.000Z")
        );
        assert_eq!(meta.updated_at, TIMESTAMP);

        repositories
            .meta
            .set_cache_state(&CacheState {
                customers_complete: false,
                stock_complete: false,
                last_catalog_sync_at: meta.last_catalog_sync_at.clone(),
                last_stock_sync_at: meta.last_stock_sync_at.clone(),
                last_server_time: meta.last_server_time.clone(),
                updated_at: "2026-12-09T11:00:00.000Z".to_owned(),
            })
            .await
            .expect("set incomplete cache state");

        let meta = repositories.meta.load_meta().await.expect("reload meta");
        assert!(!meta.customers_complete);
        assert!(!meta.stock_complete);
        assert_eq!(meta.updated_at, "2026-12-09T11:00:00.000Z");

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn incomplete_marking_clears_flags_without_touching_watermarks() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .meta
            .set_cache_state(&CacheState {
                customers_complete: true,
                stock_complete: true,
                last_catalog_sync_at: Some("2026-12-09T10:05:00.000Z".to_owned()),
                last_stock_sync_at: Some(TIMESTAMP.to_owned()),
                last_server_time: Some("2026-12-09T10:05:00.000Z".to_owned()),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed complete cache state");

        repositories
            .meta
            .mark_cache_incomplete("2026-12-09T11:00:00.000Z")
            .await
            .expect("mark incomplete");

        let meta = repositories.meta.load_meta().await.expect("load meta");
        assert!(!meta.customers_complete);
        assert!(!meta.stock_complete);
        assert_eq!(
            meta.last_catalog_sync_at.as_deref(),
            Some("2026-12-09T10:05:00.000Z")
        );
        assert_eq!(meta.last_stock_sync_at.as_deref(), Some(TIMESTAMP));
        assert_eq!(
            meta.last_server_time.as_deref(),
            Some("2026-12-09T10:05:00.000Z")
        );
        assert_eq!(meta.updated_at, "2026-12-09T11:00:00.000Z");

        database.close().await.expect("close database");
    }
}
