//! Key/value settings persisted in the encrypted local database.

use rusqlite::{OptionalExtension, params};

use super::call;
use crate::db::PosDatabase;
use crate::error::PosError;

pub struct SettingsRepository {
    connection: tokio_rusqlite::Connection,
}

impl SettingsRepository {
    pub fn new(database: &PosDatabase) -> Self {
        Self {
            connection: database.connection().clone(),
        }
    }

    pub async fn get(&self, key: &str) -> Result<Option<String>, PosError> {
        let key = key.to_owned();
        call(&self.connection, move |connection| {
            connection
                .query_row(
                    "SELECT value FROM settings WHERE key = ?1",
                    params![key],
                    |row| row.get(0),
                )
                .optional()
        })
        .await
    }

    pub async fn set(&self, key: &str, value: &str, updated_at: &str) -> Result<(), PosError> {
        let key = key.to_owned();
        let value = value.to_owned();
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            connection.execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT (key) DO UPDATE SET
                    value = excluded.value,
                    updated_at = excluded.updated_at",
                params![key, value, updated_at],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn delete(&self, key: &str) -> Result<(), PosError> {
        let key = key.to_owned();
        call(&self.connection, move |connection| {
            connection.execute("DELETE FROM settings WHERE key = ?1", params![key])?;
            Ok(())
        })
        .await
    }

    /// Deletes the row only when it still holds `value`, so a concurrent
    /// selection update is not lost. Returns whether a row was deleted.
    pub async fn delete_if_value(&self, key: &str, value: &str) -> Result<bool, PosError> {
        let key = key.to_owned();
        let value = value.to_owned();
        call(&self.connection, move |connection| {
            let deleted = connection.execute(
                "DELETE FROM settings WHERE key = ?1 AND value = ?2",
                params![key, value],
            )?;
            Ok(deleted > 0)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use crate::db::repos::Repositories;
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};

    #[tokio::test]
    async fn round_trips_upserts_and_deletes_settings() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let settings = Repositories::new(&database).settings;

        assert_eq!(
            settings
                .get("last_local_user_id")
                .await
                .expect("get missing"),
            None
        );

        settings
            .set("last_local_user_id", "user-1", TIMESTAMP)
            .await
            .expect("insert setting");
        assert_eq!(
            settings
                .get("last_local_user_id")
                .await
                .expect("get inserted"),
            Some("user-1".to_owned())
        );

        settings
            .set("last_local_user_id", "user-2", "2026-12-09T01:00:00.000Z")
            .await
            .expect("upsert setting");
        assert_eq!(
            settings
                .get("last_local_user_id")
                .await
                .expect("get upserted"),
            Some("user-2".to_owned())
        );

        settings
            .delete("last_local_user_id")
            .await
            .expect("delete setting");
        assert_eq!(
            settings
                .get("last_local_user_id")
                .await
                .expect("get deleted"),
            None
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn deletes_only_a_matching_value() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let settings = Repositories::new(&database).settings;

        settings
            .set("last_local_user_id", "user-1", TIMESTAMP)
            .await
            .expect("insert setting");

        assert!(
            !settings
                .delete_if_value("last_local_user_id", "user-2")
                .await
                .expect("mismatched compare-delete"),
            "a mismatched value must not delete"
        );
        assert_eq!(
            settings
                .get("last_local_user_id")
                .await
                .expect("get after mismatch"),
            Some("user-1".to_owned())
        );

        assert!(
            settings
                .delete_if_value("last_local_user_id", "user-1")
                .await
                .expect("matching compare-delete"),
            "the matching value must delete"
        );
        assert_eq!(
            settings
                .get("last_local_user_id")
                .await
                .expect("get after match"),
            None
        );

        database.close().await.expect("close database");
    }
}
