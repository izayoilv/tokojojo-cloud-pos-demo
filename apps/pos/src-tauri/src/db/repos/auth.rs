use std::fmt;

use rusqlite::{OptionalExtension, params};
use zeroize::Zeroizing;

use super::call;
use crate::db::PosDatabase;
use crate::db::repos::meta::DeviceStatus;
use crate::error::{DB_QUERY_FAILED, PosError};

#[derive(Clone, PartialEq, Eq, Default)]
pub struct AuthState {
    pub user_id: Option<String>,
    pub access_token: Option<Zeroizing<String>>,
    pub access_expires_at: Option<String>,
    pub refresh_token: Option<Zeroizing<String>>,
    pub refresh_expires_at: Option<String>,
    pub offline_token: Option<Zeroizing<String>>,
    pub offline_expires_at: Option<String>,
    pub grace_until: Option<String>,
    pub key_set: Vec<serde_json::Value>,
    pub server_time: Option<String>,
    pub updated_at: String,
}

impl fmt::Debug for AuthState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthState")
            .field("user_id", &self.user_id)
            .field(
                "access_token",
                &self.access_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("access_expires_at", &self.access_expires_at)
            .field(
                "refresh_token",
                &self.refresh_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("refresh_expires_at", &self.refresh_expires_at)
            .field(
                "offline_token",
                &self.offline_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("offline_expires_at", &self.offline_expires_at)
            .field("grace_until", &self.grace_until)
            .field("key_set", &self.key_set)
            .field("server_time", &self.server_time)
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

pub struct AuthRepository {
    connection: tokio_rusqlite::Connection,
}

impl AuthRepository {
    pub fn new(database: &PosDatabase) -> Self {
        Self {
            connection: database.connection().clone(),
        }
    }

    pub async fn load_auth_state(&self) -> Result<Option<AuthState>, PosError> {
        let row = call(&self.connection, |connection| {
            connection
                .query_row(
                    "SELECT user_id, access_token, access_expires_at, refresh_token,
                            refresh_expires_at, offline_token, offline_expires_at,
                            grace_until, key_set_json, server_time, updated_at
                     FROM auth_state WHERE id = 1",
                    [],
                    row_to_auth_row,
                )
                .optional()
        })
        .await?;

        row.map(AuthStateRow::into_state).transpose()
    }

    pub async fn save_auth_state(&self, state: &AuthState) -> Result<(), PosError> {
        let key_set_json = serialize_key_set(state)?;
        let state = state.clone();
        call(&self.connection, move |connection| {
            write_auth_state(connection, &state, &key_set_json)
        })
        .await
    }

    /// Saves the auth row and the device status in one transaction so a rotated
    /// refresh token can never be persisted without the matching meta state.
    pub async fn save_auth_state_and_meta(
        &self,
        state: &AuthState,
        device_id: Option<&str>,
        device_status: Option<DeviceStatus>,
        meta_updated_at: &str,
    ) -> Result<(), PosError> {
        let key_set_json = serialize_key_set(state)?;
        let state = state.clone();
        let device_id = device_id.map(str::to_owned);
        let meta_updated_at = meta_updated_at.to_owned();
        call(&self.connection, move |connection| {
            let transaction = connection.transaction()?;
            write_auth_state(&transaction, &state, &key_set_json)?;
            update_meta_state(
                &transaction,
                device_id.as_deref(),
                device_status,
                &meta_updated_at,
            )?;
            transaction.commit()
        })
        .await
    }

    pub async fn delete_auth_state(&self) -> Result<(), PosError> {
        call(&self.connection, |connection| {
            connection.execute("DELETE FROM auth_state", [])?;
            Ok(())
        })
        .await
    }

    /// Clears all tokens and updates the device status in one transaction.
    pub async fn delete_auth_state_and_meta(
        &self,
        device_id: Option<&str>,
        device_status: Option<DeviceStatus>,
        meta_updated_at: &str,
    ) -> Result<(), PosError> {
        let device_id = device_id.map(str::to_owned);
        let meta_updated_at = meta_updated_at.to_owned();
        call(&self.connection, move |connection| {
            let transaction = connection.transaction()?;
            transaction.execute("DELETE FROM auth_state", [])?;
            update_meta_state(
                &transaction,
                device_id.as_deref(),
                device_status,
                &meta_updated_at,
            )?;
            transaction.commit()
        })
        .await
    }
}

fn serialize_key_set(state: &AuthState) -> Result<String, PosError> {
    serde_json::to_string(&state.key_set).map_err(|error| {
        PosError::new(
            DB_QUERY_FAILED,
            format!("failed to serialize auth key set: {error}"),
        )
    })
}

fn write_auth_state(
    connection: &rusqlite::Connection,
    state: &AuthState,
    key_set_json: &str,
) -> rusqlite::Result<()> {
    let access_token = state.access_token.as_ref().map(|token| token.as_str());
    let refresh_token = state.refresh_token.as_ref().map(|token| token.as_str());
    let offline_token = state.offline_token.as_ref().map(|token| token.as_str());
    connection.execute(
        "INSERT INTO auth_state (
            id, user_id, access_token, access_expires_at, refresh_token,
            refresh_expires_at, offline_token, offline_expires_at, grace_until,
            key_set_json, server_time, updated_at
         ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT (id) DO UPDATE SET
            user_id = excluded.user_id,
            access_token = excluded.access_token,
            access_expires_at = excluded.access_expires_at,
            refresh_token = excluded.refresh_token,
            refresh_expires_at = excluded.refresh_expires_at,
            offline_token = excluded.offline_token,
            offline_expires_at = excluded.offline_expires_at,
            grace_until = excluded.grace_until,
            key_set_json = excluded.key_set_json,
            server_time = excluded.server_time,
            updated_at = excluded.updated_at",
        params![
            state.user_id,
            access_token,
            state.access_expires_at,
            refresh_token,
            state.refresh_expires_at,
            offline_token,
            state.offline_expires_at,
            state.grace_until,
            key_set_json,
            state.server_time,
            state.updated_at,
        ],
    )?;
    Ok(())
}

fn update_meta_state(
    connection: &rusqlite::Connection,
    device_id: Option<&str>,
    device_status: Option<DeviceStatus>,
    updated_at: &str,
) -> rusqlite::Result<()> {
    let changed = connection.execute(
        "UPDATE meta SET device_id = ?1, device_status = ?2, updated_at = ?3 WHERE id = 1",
        params![
            device_id,
            device_status.map(DeviceStatus::as_str),
            updated_at
        ],
    )?;
    if changed != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

struct AuthStateRow {
    user_id: Option<String>,
    access_token: Option<Zeroizing<String>>,
    access_expires_at: Option<String>,
    refresh_token: Option<Zeroizing<String>>,
    refresh_expires_at: Option<String>,
    offline_token: Option<Zeroizing<String>>,
    offline_expires_at: Option<String>,
    grace_until: Option<String>,
    key_set_json: String,
    server_time: Option<String>,
    updated_at: String,
}

impl AuthStateRow {
    fn into_state(self) -> Result<AuthState, PosError> {
        let key_set = serde_json::from_str(&self.key_set_json).map_err(|error| {
            PosError::new(
                DB_QUERY_FAILED,
                format!("failed to decode auth key set: {error}"),
            )
        })?;
        Ok(AuthState {
            user_id: self.user_id,
            access_token: self.access_token,
            access_expires_at: self.access_expires_at,
            refresh_token: self.refresh_token,
            refresh_expires_at: self.refresh_expires_at,
            offline_token: self.offline_token,
            offline_expires_at: self.offline_expires_at,
            grace_until: self.grace_until,
            key_set,
            server_time: self.server_time,
            updated_at: self.updated_at,
        })
    }
}

fn row_to_auth_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AuthStateRow> {
    Ok(AuthStateRow {
        user_id: row.get(0)?,
        access_token: row.get::<_, Option<String>>(1)?.map(Zeroizing::new),
        access_expires_at: row.get(2)?,
        refresh_token: row.get::<_, Option<String>>(3)?.map(Zeroizing::new),
        refresh_expires_at: row.get(4)?,
        offline_token: row.get::<_, Option<String>>(5)?.map(Zeroizing::new),
        offline_expires_at: row.get(6)?,
        grace_until: row.get(7)?,
        key_set_json: row.get(8)?,
        server_time: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repos::Repositories;
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};

    fn auth_state() -> AuthState {
        AuthState {
            user_id: Some("user-1".to_owned()),
            access_token: Some(Zeroizing::new("v4.public.access".to_owned())),
            access_expires_at: Some("2026-12-09T01:00:00.000Z".to_owned()),
            refresh_token: Some(Zeroizing::new("refresh-token".to_owned())),
            refresh_expires_at: Some("2026-12-16T00:00:00.000Z".to_owned()),
            offline_token: Some(Zeroizing::new("offline-token".to_owned())),
            offline_expires_at: Some("2026-12-16T00:00:00.000Z".to_owned()),
            grace_until: Some("2026-12-23T00:00:00.000Z".to_owned()),
            key_set: vec![serde_json::json!({
                "keyId": "key-1",
                "publicKey": "public-key",
                "status": "ACTIVE"
            })],
            server_time: Some(TIMESTAMP.to_owned()),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    #[test]
    fn debug_output_redacts_bearer_tokens() {
        let state = auth_state();
        let rendered = format!("{state:?}");

        for token in ["v4.public.access", "refresh-token", "offline-token"] {
            assert!(
                !rendered.contains(token),
                "debug output leaked a bearer token: {rendered}"
            );
        }
        assert!(
            rendered.contains("[REDACTED]"),
            "debug output must mark redacted fields: {rendered}"
        );
    }

    #[tokio::test]
    async fn loads_empty_state_and_round_trips_saved_tokens() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        assert!(
            repositories
                .auth
                .load_auth_state()
                .await
                .expect("load empty auth state")
                .is_none()
        );

        let state = auth_state();
        repositories
            .auth
            .save_auth_state(&state)
            .await
            .expect("save auth state");

        let loaded = repositories
            .auth
            .load_auth_state()
            .await
            .expect("load auth state")
            .expect("auth state exists");
        assert_eq!(loaded, state);

        let cleared = AuthState {
            user_id: Some("user-1".to_owned()),
            key_set: vec![],
            updated_at: "2026-12-09T05:00:00.000Z".to_owned(),
            ..AuthState::default()
        };
        repositories
            .auth
            .save_auth_state(&cleared)
            .await
            .expect("overwrite auth state");

        let loaded = repositories
            .auth
            .load_auth_state()
            .await
            .expect("load cleared auth state")
            .expect("cleared auth state exists");
        assert_eq!(loaded, cleared);
        assert!(loaded.access_token.is_none());
        assert!(loaded.offline_expires_at.is_none());

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn auth_and_device_meta_writes_are_atomic() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        database
            .connection()
            .call(|connection| -> rusqlite::Result<()> {
                connection.execute("DELETE FROM meta WHERE id = 1", [])?;
                Ok(())
            })
            .await
            .expect("remove meta row");

        repositories
            .auth
            .save_auth_state_and_meta(
                &auth_state(),
                Some("device-1"),
                Some(DeviceStatus::Active),
                TIMESTAMP,
            )
            .await
            .expect_err("meta update must fail");
        assert!(
            repositories
                .auth
                .load_auth_state()
                .await
                .expect("auth state")
                .is_none(),
            "the auth row must roll back when the meta update fails"
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn delete_auth_state_and_meta_clears_tokens_and_updates_status() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        repositories
            .auth
            .save_auth_state(&auth_state())
            .await
            .expect("save auth state");

        repositories
            .auth
            .delete_auth_state_and_meta(Some("device-1"), Some(DeviceStatus::Revoked), TIMESTAMP)
            .await
            .expect("clear auth and meta");

        assert!(
            repositories
                .auth
                .load_auth_state()
                .await
                .expect("auth state")
                .is_none()
        );
        let meta = repositories.meta.load_meta().await.expect("meta");
        assert_eq!(meta.device_id.as_deref(), Some("device-1"));
        assert_eq!(meta.device_status, Some(DeviceStatus::Revoked));
        assert_eq!(meta.updated_at, TIMESTAMP);

        database.close().await.expect("close database");
    }
}
