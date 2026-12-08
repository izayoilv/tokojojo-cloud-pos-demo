use std::fmt;

use rusqlite::{OptionalExtension, params};
use zeroize::Zeroizing;

use super::call;
use crate::db::PosDatabase;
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
        let key_set_json = serde_json::to_string(&state.key_set).map_err(|error| {
            PosError::new(
                DB_QUERY_FAILED,
                format!("failed to serialize auth key set: {error}"),
            )
        })?;
        let state = state.clone();
        call(&self.connection, move |connection| {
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
        })
        .await
    }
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
}
