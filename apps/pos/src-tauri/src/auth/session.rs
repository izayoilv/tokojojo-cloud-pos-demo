//! Terminal unlock/lock and native authentication sessions.
//!
//! PIN unlock verifies `db-meta.json`, enforces the pepper-MACed lock state, and
//! opens the existing SQLCipher database only with the derived key. Login,
//! refresh, offline-session upgrade, logout, and device-key rotation sign native
//! requests with the enrolled device key. Access tokens stay in memory; refresh
//! and offline tokens are persisted in the encrypted `auth_state` row.

use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use pasetors::Public;
use pasetors::keys::AsymmetricPublicKey;
use pasetors::token::UntrustedToken;
use pasetors::version4::{PublicToken, V4};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ts_rs::TS;
use zeroize::Zeroizing;

use super::acting::ActingUser;
use super::device::DeviceKey;
use super::enroll::DATABASE_FILE_NAME;
use super::nonce::{self, DeviceOperation};
use super::validate_pin;
use crate::api::ApiClient;
use crate::api::error::{
    DEVICE_REVOKED, GRACE_EXPIRED, INVALID_SIGNATURE, UNAUTHENTICATED, USER_DISABLED,
};
use crate::api::operations::{
    Login, Logout, Refresh, RotateDeviceKey, UpgradeOfflineSession, login, logout, refresh,
    rotate_device_key, upgrade_offline_session,
};
use crate::crypto::{b64url_decode_array, derive_db_key, derive_pin_key};
use crate::db::PosDatabase;
use crate::db::repos::Repositories;
use crate::db::repos::auth::AuthState;
use crate::db::repos::meta::DeviceStatus;
use crate::db::repos::users::LocalUser;
use crate::error::{
    AUTH_REQUIRED, BLOCKED, DB_KEY_INVALID, DB_MISSING, DEVICE_KEY_MISSING, DEVICE_NOT_ENROLLED,
    LOCK_STATE_INVALID, LOGOUT_PENDING, PIN_LOCKED, PosError, REKEY_FAILED, SESSION_LOCKED,
    STORAGE_FAILED,
};
use crate::ipc::dto::{DeviceStatus as DeviceStatusView, PinLockoutView};
use crate::metadata::{
    DbMeta, LockState, cleanup_db_meta_next, db_meta_next_path, db_meta_path, lock_state_path,
    promote_db_meta_next, read_db_meta, read_lock_state, verify_db_meta, verify_lock_state,
    write_db_meta_next, write_lock_state_atomic,
};

pub const MAX_UNLOCK_ATTEMPTS: u32 = 10;
pub const LOCKOUT_AFTER_ATTEMPTS: u32 = 5;
pub const LOCKOUT_MINUTES: i64 = 5;
pub const RETIRED_KEY_WINDOW_DAYS: i64 = 14;

pub const OFFLINE_TOKEN_SCOPE: [&str; 3] = ["sales:create", "catalog:read", "inventory:read"];

type ClockFn = Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OfflineTokenPolicy {
    /// Replace the cached offline token with the response (login/refresh).
    Replace,
    /// Keep the old offline token when the response omits one (grace-only upgrade).
    KeepOnMissing,
}

pub struct SessionManager {
    data_dir: PathBuf,
    pepper: Zeroizing<[u8; 32]>,
    client: ApiClient,
    clock: ClockFn,
    inner: tokio::sync::Mutex<Option<SessionInner>>,
}

struct SessionInner {
    database: PosDatabase,
    auth: Option<AuthState>,
    access_token: Option<Zeroizing<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct UnlockOutcome {
    pub unlocked: bool,
    pub failed_attempts: u32,
    pub attempts_remaining: u32,
    pub locked_until: Option<DateTime<Utc>>,
    pub support_required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct AuthOutcome {
    pub user_id: Option<String>,
    pub device_status: DeviceStatusView,
    pub tokens_issued: bool,
    pub access_expires_at: Option<String>,
    pub refresh_expires_at: Option<String>,
    pub offline_expires_at: Option<String>,
    pub grace_until: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct RotatedKey {
    pub key_id: String,
    pub public_key_b64: String,
}

/// Sanitized session state for the IPC layer and UI.
///
/// Deliberately excludes access, refresh, and offline token strings. Task 17
/// must use [`SessionManager::view`] instead of token-bearing accessors.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub unlocked: bool,
    pub user_id: Option<String>,
    pub device_id: Option<String>,
    pub device_status: Option<String>,
    pub access_expires_at: Option<String>,
    pub refresh_expires_at: Option<String>,
    pub offline_expires_at: Option<String>,
    pub grace_until: Option<String>,
    pub server_time: Option<String>,
    pub has_access_token: bool,
    pub has_refresh_token: bool,
    pub has_offline_token: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OfflineTokenState {
    Valid,
    Grace,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct OfflineTokenClaims {
    pub typ: String,
    pub sub: String,
    pub device_id: String,
    pub device_key_id: String,
    pub credential_version: u64,
    pub scope: Vec<String>,
    pub kid: String,
    pub jti: String,
    pub iat: String,
    pub exp: String,
    pub grace_until: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedOfflineToken {
    pub state: OfflineTokenState,
    pub claims: OfflineTokenClaims,
}

impl SessionManager {
    pub fn new(
        client: ApiClient,
        data_dir: impl Into<PathBuf>,
        pepper: Zeroizing<[u8; 32]>,
    ) -> Self {
        Self::build(client, data_dir.into(), pepper, Arc::new(Utc::now))
    }

    fn build(
        client: ApiClient,
        data_dir: PathBuf,
        pepper: Zeroizing<[u8; 32]>,
        clock: ClockFn,
    ) -> Self {
        Self {
            data_dir,
            pepper,
            client,
            clock,
            inner: tokio::sync::Mutex::new(None),
        }
    }

    #[cfg(test)]
    pub(crate) fn new_with_clock(
        client: ApiClient,
        data_dir: impl Into<PathBuf>,
        pepper: Zeroizing<[u8; 32]>,
        clock: ClockFn,
    ) -> Self {
        Self::build(client, data_dir.into(), pepper, clock)
    }

    pub async fn unlock(&self, pin: &str) -> Result<UnlockOutcome, PosError> {
        let database_path = self.data_dir.join(DATABASE_FILE_NAME);

        let mut session = self.inner.lock().await;
        let now = self.now();
        let mut lock_state = match read_lock_state(&lock_state_path(&self.data_dir)) {
            Ok(state) => {
                if verify_lock_state(&state, &self.pepper).is_err() {
                    return self.support_lock();
                }
                state
            }
            Err(error) if error.code == crate::error::LOCK_STATE_MISSING => LockState::default(),
            Err(error) if error.code == LOCK_STATE_INVALID => return self.support_lock(),
            Err(error) => return Err(error),
        };

        if lock_state.failed_attempts >= MAX_UNLOCK_ATTEMPTS {
            return Ok(outcome_from_state(&lock_state, false));
        }
        if lock_state
            .locked_until
            .is_some_and(|locked_until| locked_until > now)
        {
            return Ok(outcome_from_state(&lock_state, false));
        }

        let meta = match self.resolve_db_meta(pin).await {
            Ok(meta) => meta,
            Err(error) if error.code == DB_KEY_INVALID => {
                let outcome = self.record_failure(&mut lock_state, now)?;
                return Ok(outcome);
            }
            Err(error) => return Err(error),
        };

        match std::fs::metadata(&database_path) {
            Ok(metadata) if metadata.len() > 0 => {}
            Ok(_) => {
                return Err(PosError::new(
                    DB_KEY_INVALID,
                    format!(
                        "database {} is empty; the PIN or key is invalid",
                        database_path.display()
                    ),
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(PosError::new(
                    DB_MISSING,
                    format!("database {} does not exist", database_path.display()),
                ));
            }
            Err(error) => {
                return Err(PosError::new(
                    STORAGE_FAILED,
                    format!(
                        "cannot inspect database {}: {error}",
                        database_path.display()
                    ),
                ));
            }
        }

        let pin_key = derive_pin_key(pin, &meta)?;
        let db_key = derive_db_key(pin_key.as_slice(), &self.pepper);
        let database = match PosDatabase::open_existing(&database_path, db_key.as_slice()).await {
            Ok(database) => database,
            Err(error) if error.code == DB_KEY_INVALID => {
                let outcome = self.record_failure(&mut lock_state, now)?;
                return Ok(outcome);
            }
            Err(error) => return Err(error),
        };

        if let Err(error) = database.migrate().await {
            let _ = database.close().await;
            return Err(error);
        }

        let auth = match Repositories::new(&database).auth.load_auth_state().await {
            Ok(auth) => auth,
            Err(error) => {
                let _ = database.close().await;
                return Err(error);
            }
        };

        let mut reset = LockState::default();
        reset.sign_mac(&self.pepper)?;
        if let Err(error) =
            write_lock_state_atomic(&lock_state_path(&self.data_dir), &reset, &self.pepper)
        {
            let _ = database.close().await;
            return Err(error);
        }

        let previous = session.replace(SessionInner {
            database,
            auth,
            access_token: None,
        });
        drop(session);
        if let Some(previous) = previous {
            let _ = previous.database.close().await;
        }

        Ok(outcome_from_state(&reset, true))
    }

    /// Private pre-open resolver for the verified `db-meta.json` matching `pin`.
    ///
    /// Both callers live in this module and hold the session mutex. This is
    /// never an IPC surface; Task 17 must call [`SessionManager::unlock`].
    ///
    /// A MAC-verified `db-meta.next.json` is tried first because a crash may
    /// have rekeyed the database before the journal could be promoted. A journal
    /// that opens with the PIN is flushed to durable storage before promotion.
    /// If the journal key does not open the database but the current key does,
    /// the journal was written before the rekey and is stale. If neither opens,
    /// the journal is left in place: it may be the only record of the key for a
    /// database that was rekeyed just before the crash.
    async fn resolve_db_meta(&self, pin: &str) -> Result<DbMeta, PosError> {
        let next = match read_db_meta(&db_meta_next_path(&self.data_dir)) {
            Ok(meta) => match verify_db_meta(&meta, &self.pepper) {
                Ok(()) => Some(meta),
                Err(_) => return self.resolve_tampered_journal(pin).await,
            },
            Err(error) if error.code == crate::error::DB_META_MISSING => None,
            Err(error) if error.code == crate::error::DB_META_INVALID => {
                return self.resolve_tampered_journal(pin).await;
            }
            Err(error) => return Err(error),
        };

        let Some(next) = next else {
            return self.read_meta();
        };

        match self.probe_database_key(&next, pin, true).await {
            Ok(()) => {
                promote_db_meta_next(&self.data_dir, &next, &self.pepper)?;
                Ok(next)
            }
            Err(error) if error.code == DB_KEY_INVALID => {
                let current = self.read_meta()?;
                match self.probe_database_key(&current, pin, false).await {
                    Ok(()) => {
                        cleanup_db_meta_next(&self.data_dir)?;
                        Ok(current)
                    }
                    Err(error) if error.code == DB_KEY_INVALID => Err(PosError::new(
                        DB_KEY_INVALID,
                        "the PIN does not open the database with either db-meta file",
                    )),
                    Err(error) => Err(error),
                }
            }
            Err(error) => Err(error),
        }
    }

    async fn resolve_tampered_journal(&self, pin: &str) -> Result<DbMeta, PosError> {
        let current = self.read_meta()?;
        match self.probe_database_key(&current, pin, false).await {
            Ok(()) => {
                cleanup_db_meta_next(&self.data_dir)?;
                Ok(current)
            }
            Err(error) if error.code == DB_KEY_INVALID => Err(PosError::new(
                DB_KEY_INVALID,
                "the PIN does not open the database; the db-meta journal is not trusted",
            )),
            Err(error) => Err(error),
        }
    }

    async fn probe_database_key(
        &self,
        meta: &DbMeta,
        pin: &str,
        durable: bool,
    ) -> Result<(), PosError> {
        let pin_key = derive_pin_key(pin, meta)?;
        let db_key = derive_db_key(pin_key.as_slice(), &self.pepper);
        let database =
            PosDatabase::open_existing(&self.data_dir.join(DATABASE_FILE_NAME), db_key.as_slice())
                .await?;
        if durable && let Err(error) = database.flush().await {
            let _ = database.close().await;
            return Err(error);
        }
        database.close().await
    }

    pub async fn lock(&self) -> Result<(), PosError> {
        let mut session = self.inner.lock().await;
        let Some(inner) = session.take() else {
            return Ok(());
        };
        let SessionInner {
            database,
            auth,
            access_token,
        } = inner;
        drop(auth);
        drop(access_token);
        database.close().await
    }

    pub async fn is_unlocked(&self) -> bool {
        self.inner.lock().await.is_some()
    }

    /// Reads the persisted, MAC-verified PIN lockout without unlocking the DB.
    ///
    /// Missing, unreadable, or tampered lock state degrades to defaults; this
    /// is display state only and never grants access.
    pub fn pin_lockout_view(&self) -> PinLockoutView {
        let state = read_lock_state(&lock_state_path(&self.data_dir))
            .ok()
            .filter(|state| verify_lock_state(state, &self.pepper).is_ok())
            .unwrap_or_default();
        let outcome = outcome_from_state(&state, false);
        PinLockoutView {
            failed_attempts: outcome.failed_attempts,
            attempts_remaining: outcome.attempts_remaining,
            locked_until: outcome
                .locked_until
                .map(|until| until.to_rfc3339_opts(SecondsFormat::Millis, true)),
            support_required: outcome.support_required,
        }
    }

    /// Changes the PIN for an unlocked terminal through a crash-safe journal.
    ///
    /// Ordering: validate the new PIN, read and MAC-verify `lock-state.json`,
    /// resolve any pending journal with the old PIN, prove the old PIN, reset
    /// `lock-state.json`, write and fsync the MACed `db-meta.next.json`, rekey
    /// the live connection, prove the new key opens the database, promote the
    /// journal, and return. Resetting the lock state before the journal closes
    /// the window where a crash after promotion would leave a support lock.
    ///
    /// A failure before promotion leaves `db-meta.next.json` in place. After
    /// promotion the PIN is the new one even if a later step fails. Retry by
    /// calling `change_pin` again (it resolves a pending journal with the PIN
    /// being retried) or, after locking, by calling `unlock`.
    pub async fn change_pin(&self, old_pin: &str, new_pin: &str) -> Result<(), PosError> {
        let session = self.inner.lock().await;
        let inner = session.as_ref().ok_or_else(session_locked)?;
        let now = self.now();

        let mut lock_state = match read_lock_state(&lock_state_path(&self.data_dir)) {
            Ok(state) => {
                verify_lock_state(&state, &self.pepper)?;
                state
            }
            Err(error) if error.code == crate::error::LOCK_STATE_MISSING => LockState::default(),
            Err(error) => return Err(error),
        };
        if lock_state.failed_attempts >= MAX_UNLOCK_ATTEMPTS {
            return Err(PosError::new(
                LOCK_STATE_INVALID,
                "unlock attempts are exhausted; support must reset the terminal before the PIN can change",
            ));
        }
        if let Some(locked_until) = lock_state.locked_until
            && locked_until > now
        {
            return Err(PosError::new(
                PIN_LOCKED,
                format!("PIN changes are locked until {locked_until}"),
            ));
        }

        validate_pin(new_pin)?;

        let current = match self.resolve_db_meta(old_pin).await {
            Ok(current) => current,
            Err(error) if error.code == DB_KEY_INVALID => {
                self.record_failure(&mut lock_state, now)?;
                return Err(error);
            }
            Err(error) => return Err(error),
        };

        let old_pin_key = derive_pin_key(old_pin, &current)?;
        let old_db_key = derive_db_key(old_pin_key.as_slice(), &self.pepper);
        drop(old_pin_key);
        let probe = match PosDatabase::open_existing(
            &self.data_dir.join(DATABASE_FILE_NAME),
            old_db_key.as_slice(),
        )
        .await
        {
            Ok(probe) => probe,
            Err(error) if error.code == DB_KEY_INVALID => {
                self.record_failure(&mut lock_state, now)?;
                return Err(error);
            }
            Err(error) => return Err(error),
        };
        drop(old_db_key);
        probe.close().await?;

        let mut reset = LockState::default();
        reset.sign_mac(&self.pepper)?;
        write_lock_state_atomic(&lock_state_path(&self.data_dir), &reset, &self.pepper)?;

        let next = current.with_fresh_salt(&self.pepper)?;
        let new_pin_key = derive_pin_key(new_pin, &next)?;
        let new_db_key = derive_db_key(new_pin_key.as_slice(), &self.pepper);
        drop(new_pin_key);

        write_db_meta_next(&self.data_dir, &next, &self.pepper)?;
        let rekey_result = inner.database.rekey(new_db_key.as_slice()).await;
        self.finish_pin_change(&next, new_pin, rekey_result).await
    }

    /// Proves the rekeyed database opens with the new key before promoting.
    ///
    /// `sqlite3_rekey_v2` can return `SQLITE_OK` without applying the key or
    /// committing, so the return value alone is not proof. A rekey error is not
    /// proof either: it may have failed during the checkpoint or fsync after a
    /// successful pragma, leaving the new key only in the WAL or OS cache. Only
    /// `rekey == Ok` plus a successful probe may promote. On any rekey error the
    /// journal stays as the recovery record so lock/unlock can finish the
    /// change with whichever PIN now opens the database.
    async fn finish_pin_change(
        &self,
        next: &DbMeta,
        new_pin: &str,
        rekey_result: Result<(), PosError>,
    ) -> Result<(), PosError> {
        if let Err(rekey_error) = rekey_result {
            tracing::warn!(
                code = rekey_error.code,
                retryable = rekey_error.retryable,
                "database rekey failed; keeping the PIN journal for recovery"
            );
            return Err(PosError::retryable(
                REKEY_FAILED,
                "the PIN change did not complete; the new PIN may already be active. Retry the PIN change or lock and unlock with the old or new PIN to finish.",
            ));
        }

        match self.probe_database_key(next, new_pin, false).await {
            Ok(()) => {
                promote_db_meta_next(&self.data_dir, next, &self.pepper)?;
                Ok(())
            }
            Err(error) if error.code == DB_KEY_INVALID => Err(PosError::retryable(
                REKEY_FAILED,
                "the PIN change did not complete; the old PIN may still work. Retry the PIN change or lock and unlock to finish.",
            )),
            Err(error) => Err(error),
        }
    }

    pub(crate) fn data_dir(&self) -> &std::path::Path {
        &self.data_dir
    }

    pub async fn database(&self) -> Result<PosDatabase, PosError> {
        let session = self.inner.lock().await;
        session
            .as_ref()
            .map(|inner| inner.database.clone())
            .ok_or_else(session_locked)
    }

    /// Builds a crate-internal request context for native service calls.
    ///
    /// This is plumbing for code such as local-user refresh and the acting-user
    /// policy. It is deliberately `pub(crate)` and must never be exposed over
    /// IPC: the webview must neither receive the access token nor choose an
    /// acting user. The acting user must come from an [`ActingUser`] policy
    /// constructor, so an arbitrary string cannot cross this boundary.
    /// [`crate::api::RequestContext`] Debug redacts the token.
    pub(crate) async fn request_context(
        &self,
        acting_user: Option<&ActingUser>,
    ) -> Result<crate::api::RequestContext, PosError> {
        let session = self.inner.lock().await;
        let inner = session.as_ref().ok_or_else(session_locked)?;
        let access_token = inner.access_token.clone().ok_or_else(|| {
            PosError::new(
                AUTH_REQUIRED,
                "an access token is required for this request",
            )
        })?;
        let meta = Repositories::new(&inner.database).meta.load_meta().await?;
        let device_id = meta
            .device_id
            .ok_or_else(|| PosError::new(DEVICE_NOT_ENROLLED, "this terminal is not enrolled"))?;

        Ok(crate::api::RequestContext {
            access_token: Some(access_token),
            device_id: Some(device_id),
            acting_user: acting_user.map(|acting| acting.user_id().to_owned()),
            ..crate::api::RequestContext::default()
        })
    }

    /// Signs the canonical bytes of one sale order with the active device key.
    ///
    /// The returned value is the API's three-part per-order form
    /// `v1:<keyId>:<base64url signature>`. Key material never leaves this
    /// method and is never logged.
    pub(crate) async fn sign_order(&self, canonical: &[u8]) -> Result<String, PosError> {
        let session = self.inner.lock().await;
        let inner = session.as_ref().ok_or_else(session_locked)?;
        let identity = load_identity(&inner.database).await?;
        Ok(identity.key.sign(canonical))
    }

    /// Builds the device request context for one signed offline batch.
    ///
    /// `syncOfflineBatch` proves the device itself: the context carries the
    /// nonce proof only and never a bearer or acting-user header.
    pub(crate) async fn batch_context(
        &self,
        batch_hash: &str,
    ) -> Result<crate::api::RequestContext, PosError> {
        let mut session = self.inner.lock().await;
        let inner = session.as_mut().ok_or_else(session_locked)?;
        let identity = load_identity(&inner.database).await?;
        let proof = match nonce::sign_request(
            &self.client,
            &identity.key,
            &identity.device_id,
            DeviceOperation::SyncOfflineBatch,
            batch_hash,
            self.now(),
        )
        .await
        {
            Ok(proof) => proof,
            Err(error) => return Err(self.api_error(inner, error).await),
        };
        Ok(proof.context(None, None, &identity.device_id, identity.key.key_id()))
    }

    pub(crate) fn api_client(&self) -> &ApiClient {
        &self.client
    }

    /// Selects and persists the active cashier for this terminal.
    pub async fn select_local_user(&self, id: &str) -> Result<LocalUser, PosError> {
        let updated_at = self.now_rfc3339();
        super::local_users::select_local_user(&self.database().await?, id, &updated_at).await
    }

    /// Returns the persisted cashier when it is still active.
    pub async fn default_local_user(&self) -> Result<Option<LocalUser>, PosError> {
        super::local_users::default_local_user(&self.database().await?).await
    }

    /// Test-only session installer for service tests without an unlock flow.
    #[cfg(test)]
    pub(crate) async fn install_test_session(
        &self,
        database: PosDatabase,
        user_id: Option<&str>,
        access_token: Option<&str>,
    ) {
        let auth = user_id.map(|user_id| AuthState {
            user_id: Some(user_id.to_owned()),
            updated_at: now_rfc3339(self.now()),
            ..AuthState::default()
        });
        let access_token = access_token.map(|token| Zeroizing::new(token.to_owned()));
        let mut session = self.inner.lock().await;
        *session = Some(SessionInner {
            database,
            auth,
            access_token,
        });
    }

    /// Test-only offline-token window install for command routing tests.
    #[cfg(test)]
    pub(crate) async fn install_test_offline_window(
        &self,
        offline_expires_at: &str,
        grace_until: &str,
    ) {
        let mut session = self.inner.lock().await;
        if let Some(inner) = session.as_mut() {
            inner.auth = Some(AuthState {
                user_id: inner.auth.as_ref().and_then(|auth| auth.user_id.clone()),
                offline_token: Some(Zeroizing::new("offline-test-token".to_owned())),
                offline_expires_at: Some(offline_expires_at.to_owned()),
                grace_until: Some(grace_until.to_owned()),
                updated_at: now_rfc3339(self.now()),
                ..AuthState::default()
            });
        }
    }

    #[cfg(test)]
    pub(crate) async fn install_test_auth(&self, auth: AuthState, access_token: Option<&str>) {
        let access_token = access_token.map(|token| Zeroizing::new(token.to_owned()));
        let mut session = self.inner.lock().await;
        if let Some(inner) = session.as_mut() {
            inner.auth = Some(auth);
            inner.access_token = access_token;
        }
    }

    #[cfg(test)]
    pub(crate) async fn auth_state(&self) -> Result<Option<AuthState>, PosError> {
        let session = self.inner.lock().await;
        session
            .as_ref()
            .map(|inner| inner.auth.clone())
            .ok_or_else(session_locked)
    }

    #[cfg(test)]
    async fn access_token(&self) -> Result<Option<Zeroizing<String>>, PosError> {
        let session = self.inner.lock().await;
        session
            .as_ref()
            .map(|inner| inner.access_token.clone())
            .ok_or_else(session_locked)
    }

    /// Sanitized session state for IPC. This never exposes bearer tokens.
    pub async fn view(&self) -> SessionView {
        let session = self.inner.lock().await;
        let Some(inner) = session.as_ref() else {
            return SessionView::default();
        };
        let meta = Repositories::new(&inner.database)
            .meta
            .load_meta()
            .await
            .ok();
        let auth = inner.auth.as_ref();

        SessionView {
            unlocked: true,
            user_id: auth.and_then(|auth| auth.user_id.clone()),
            device_id: meta.as_ref().and_then(|meta| meta.device_id.clone()),
            device_status: meta
                .as_ref()
                .and_then(|meta| meta.device_status)
                .map(|status| status.as_str().to_owned()),
            access_expires_at: auth.and_then(|auth| auth.access_expires_at.clone()),
            refresh_expires_at: auth.and_then(|auth| auth.refresh_expires_at.clone()),
            offline_expires_at: auth.and_then(|auth| auth.offline_expires_at.clone()),
            grace_until: auth.and_then(|auth| auth.grace_until.clone()),
            server_time: auth.and_then(|auth| auth.server_time.clone()),
            has_access_token: inner.access_token.is_some(),
            has_refresh_token: auth.is_some_and(|auth| auth.refresh_token.is_some()),
            has_offline_token: auth.is_some_and(|auth| auth.offline_token.is_some()),
        }
    }

    pub async fn login(&self, username: &str, password: &str) -> Result<AuthOutcome, PosError> {
        let mut session = self.inner.lock().await;
        let inner = session.as_mut().ok_or_else(session_locked)?;
        let identity = load_identity(&inner.database).await?;
        let proof = match nonce::sign_request(
            &self.client,
            &identity.key,
            &identity.device_id,
            DeviceOperation::Login,
            username,
            self.now(),
        )
        .await
        {
            Ok(proof) => proof,
            Err(error) => return Err(self.api_error(inner, error).await),
        };
        // Login is unauthenticated by design; never forward a stale bearer.
        let context = proof.context(None, None, &identity.device_id, identity.key.key_id());
        let variables = login::Variables {
            input: login::LoginInput {
                username: username.to_owned(),
                password: password.to_owned(),
            },
        };
        let response = match self.client.graphql::<Login>(&context, variables).await {
            Ok(response) => response,
            Err(error) => return Err(self.api_error(inner, error).await),
        };
        let payload = response.login;
        let status = payload
            .device
            .as_ref()
            .map(|device| map_login_status(device.status.clone()))
            .unwrap_or(DeviceStatus::Active);
        let issued = IssuedAuth {
            user_id: payload.user.id,
            access_token: payload.access_token.map(Zeroizing::new),
            access_expires_at: payload.access_expires_at,
            refresh_token: payload.refresh_token.map(Zeroizing::new),
            refresh_expires_at: payload.refresh_expires_at,
            offline_token: payload.offline_token.map(Zeroizing::new),
            offline_expires_at: payload.offline_expires_at,
            grace_until: payload.grace_until,
            server_time: payload.server_time,
            key_set: key_set_json(
                payload
                    .key_set
                    .into_iter()
                    .map(|key| (key.alg, key.kid, key.public_key)),
            ),
        };
        self.apply_auth_response(
            inner,
            &identity.device_id,
            status,
            issued,
            OfflineTokenPolicy::Replace,
        )
        .await
    }

    pub async fn refresh(&self) -> Result<AuthOutcome, PosError> {
        let mut session = self.inner.lock().await;
        let inner = session.as_mut().ok_or_else(session_locked)?;
        self.refresh_inner(inner).await
    }

    async fn refresh_inner(&self, inner: &mut SessionInner) -> Result<AuthOutcome, PosError> {
        let refresh_token = inner
            .auth
            .as_ref()
            .and_then(|auth| auth.refresh_token.clone())
            .ok_or_else(|| PosError::new(AUTH_REQUIRED, "no refresh token is stored"))?;
        let identity = load_identity(&inner.database).await?;
        let proof = match nonce::sign_request(
            &self.client,
            &identity.key,
            &identity.device_id,
            DeviceOperation::Refresh,
            refresh_token.as_str(),
            self.now(),
        )
        .await
        {
            Ok(proof) => proof,
            Err(error) => return Err(self.api_error(inner, error).await),
        };
        let context = proof.context(
            inner.access_token.clone(),
            None,
            &identity.device_id,
            identity.key.key_id(),
        );
        let variables = refresh::Variables {
            input: refresh::RefreshInput {
                refresh_token: refresh_token.as_str().to_owned(),
            },
        };
        let response = match self.client.graphql::<Refresh>(&context, variables).await {
            Ok(response) => response,
            Err(error) => return Err(self.api_error(inner, error).await),
        };
        let payload = response.refresh;
        let status = if payload.access_token.is_some() {
            DeviceStatus::Active
        } else {
            DeviceStatus::Pending
        };
        let issued = IssuedAuth {
            user_id: payload.user.id,
            access_token: payload.access_token.map(Zeroizing::new),
            access_expires_at: payload.access_expires_at,
            refresh_token: payload.refresh_token.map(Zeroizing::new),
            refresh_expires_at: payload.refresh_expires_at,
            offline_token: payload.offline_token.map(Zeroizing::new),
            offline_expires_at: payload.offline_expires_at,
            grace_until: payload.grace_until,
            server_time: payload.server_time,
            key_set: key_set_json(
                payload
                    .key_set
                    .into_iter()
                    .map(|key| (key.alg, key.kid, key.public_key)),
            ),
        };
        self.apply_auth_response(
            inner,
            &identity.device_id,
            status,
            issued,
            OfflineTokenPolicy::Replace,
        )
        .await
    }

    pub async fn upgrade(&self, username: &str, password: &str) -> Result<AuthOutcome, PosError> {
        let mut session = self.inner.lock().await;
        let inner = session.as_mut().ok_or_else(session_locked)?;
        let offline_token = inner
            .auth
            .as_ref()
            .and_then(|auth| auth.offline_token.clone())
            .ok_or_else(|| {
                PosError::new(
                    AUTH_REQUIRED,
                    "no offline token is stored for an offline-session upgrade",
                )
            })?;
        let identity = load_identity(&inner.database).await?;
        let proof = match nonce::sign_request(
            &self.client,
            &identity.key,
            &identity.device_id,
            DeviceOperation::UpgradeOfflineSession,
            offline_token.as_str(),
            self.now(),
        )
        .await
        {
            Ok(proof) => proof,
            Err(error) => return Err(self.api_error(inner, error).await),
        };
        let context = proof.context(
            inner.access_token.clone(),
            Some(offline_token),
            &identity.device_id,
            identity.key.key_id(),
        );
        let variables = upgrade_offline_session::Variables {
            input: upgrade_offline_session::UpgradeOfflineSessionInput {
                username: username.to_owned(),
                password: password.to_owned(),
            },
        };
        let response = match self
            .client
            .graphql::<UpgradeOfflineSession>(&context, variables)
            .await
        {
            Ok(response) => response,
            Err(error) => return Err(self.api_error(inner, error).await),
        };
        let payload = response.upgrade_offline_session;
        let status = if payload.access_token.is_some() {
            DeviceStatus::Active
        } else {
            DeviceStatus::Pending
        };
        let issued = IssuedAuth {
            user_id: payload.user.id,
            access_token: payload.access_token.map(Zeroizing::new),
            access_expires_at: payload.access_expires_at,
            refresh_token: payload.refresh_token.map(Zeroizing::new),
            refresh_expires_at: payload.refresh_expires_at,
            offline_token: payload.offline_token.map(Zeroizing::new),
            offline_expires_at: payload.offline_expires_at,
            grace_until: payload.grace_until,
            server_time: payload.server_time,
            key_set: key_set_json(
                payload
                    .key_set
                    .into_iter()
                    .map(|key| (key.alg, key.kid, key.public_key)),
            ),
        };
        self.apply_auth_response(
            inner,
            &identity.device_id,
            status,
            issued,
            OfflineTokenPolicy::KeepOnMissing,
        )
        .await
    }

    pub async fn logout(&self) -> Result<(), PosError> {
        let mut session = self.inner.lock().await;
        let inner = session.as_mut().ok_or_else(session_locked)?;
        let mut refreshed = false;

        if inner.access_token.is_none() {
            let has_refresh = inner
                .auth
                .as_ref()
                .is_some_and(|auth| auth.refresh_token.is_some());
            let has_offline = inner
                .auth
                .as_ref()
                .is_some_and(|auth| auth.offline_token.is_some());

            if has_refresh {
                match self.refresh_inner(inner).await {
                    Ok(_) => refreshed = true,
                    Err(error) if error.code == BLOCKED => return Err(error),
                    Err(error) => {
                        return Err(logout_pending(format!(
                            "cannot revoke the server session because refresh failed: {}",
                            error.message
                        )));
                    }
                }
            } else if has_offline {
                return Err(logout_pending(
                    "cannot revoke the server session without an access or refresh token",
                ));
            }

            if inner.access_token.is_none() {
                self.clear_local_tokens(inner).await?;
                return Ok(());
            }
        }

        loop {
            let access_token = inner
                .access_token
                .clone()
                .expect("logout has an access token after the credential preflight");
            let device_id = Repositories::new(&inner.database)
                .meta
                .load_meta()
                .await?
                .device_id;
            let context = crate::api::RequestContext {
                access_token: Some(access_token),
                device_id,
                ..crate::api::RequestContext::default()
            };

            match self
                .client
                .graphql::<Logout>(&context, logout::Variables {})
                .await
            {
                Ok(_) => {
                    self.clear_local_tokens(inner).await?;
                    return Ok(());
                }
                Err(error) if error.code == UNAUTHENTICATED && !refreshed => {
                    match self.refresh_inner(inner).await {
                        Ok(_) if inner.access_token.is_none() => {
                            self.clear_local_tokens(inner).await?;
                            return Ok(());
                        }
                        Ok(_) => {
                            refreshed = true;
                            continue;
                        }
                        Err(error) if error.code == BLOCKED => return Err(error),
                        Err(error) => {
                            return Err(logout_pending(format!(
                                "cannot revoke the server session because refresh failed: {}",
                                error.message
                            )));
                        }
                    }
                }
                Err(error) if error.code == UNAUTHENTICATED => {
                    return Err(logout_pending(
                        "the server rejected logout after a successful refresh",
                    ));
                }
                Err(error) if matches!(error.code, DEVICE_REVOKED | USER_DISABLED) => {
                    return Err(self.api_error(inner, error).await);
                }
                Err(error) => return Err(error),
            }
        }
    }

    async fn clear_local_tokens(&self, inner: &mut SessionInner) -> Result<(), PosError> {
        let cleared = AuthState {
            key_set: inner
                .auth
                .as_ref()
                .map(|auth| auth.key_set.clone())
                .unwrap_or_default(),
            server_time: inner
                .auth
                .as_ref()
                .and_then(|auth| auth.server_time.clone()),
            updated_at: now_rfc3339(self.now()),
            ..AuthState::default()
        };
        inner.auth = Some(cleared.clone());
        inner.access_token = None;
        Repositories::new(&inner.database)
            .auth
            .save_auth_state(&cleared)
            .await
    }

    pub async fn rotate_key(&self) -> Result<RotatedKey, PosError> {
        let mut session = self.inner.lock().await;
        let inner = session.as_mut().ok_or_else(session_locked)?;
        let identity = load_identity(&inner.database).await?;
        let access_token = inner.access_token.clone().ok_or_else(|| {
            PosError::new(AUTH_REQUIRED, "device-key rotation requires a session")
        })?;

        let new_key = DeviceKey::generate()?;
        let new_key_id = new_key.key_id().to_owned();
        let new_public_key = new_key.public_key_b64();
        let payload = format!("{new_key_id}:{new_public_key}");
        let proof = match nonce::sign_request(
            &self.client,
            &identity.key,
            &identity.device_id,
            DeviceOperation::RotateDeviceKey,
            &payload,
            self.now(),
        )
        .await
        {
            Ok(proof) => proof,
            Err(error) => return Err(self.api_error(inner, error).await),
        };
        let context = proof.context(
            Some(access_token),
            None,
            &identity.device_id,
            identity.key.key_id(),
        );
        let variables = rotate_device_key::Variables {
            input: rotate_device_key::RotateDeviceKeyInput {
                device_id: identity.device_id.clone(),
                key_id: new_key_id.clone(),
                public_key: new_public_key.clone(),
            },
        };
        if let Err(error) = self
            .client
            .graphql::<RotateDeviceKey>(&context, variables)
            .await
        {
            return Err(self.api_error(inner, error).await);
        }

        let now = proof
            .server_time
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        let accepted_until = (proof.server_time + Duration::days(RETIRED_KEY_WINDOW_DAYS))
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        let old_key_id = identity.key.key_id().to_owned();
        let device_id = identity.device_id;
        let seed_b64 = new_key.seed_b64();
        let insert_key_id = new_key_id.clone();
        let insert_public_key = new_public_key.clone();

        crate::db::repos::call(inner.database.connection(), move |connection| {
            let transaction = connection.transaction()?;
            let retired = transaction.execute(
                "UPDATE device_keys
                 SET status = 'RETIRED', retired_at = ?1, accepted_until = ?2, updated_at = ?1
                 WHERE key_id = ?3 AND device_id = ?4 AND status = 'ACTIVE'",
                params![now, accepted_until, old_key_id, device_id],
            )?;
            if retired != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            transaction.execute(
                "INSERT INTO device_keys (
                    key_id, device_id, key_alg, public_key, private_seed, status,
                    activated_at, created_at, updated_at
                 ) VALUES (?1, ?2, 'ed25519', ?3, ?4, 'ACTIVE', ?5, ?5, ?5)",
                params![
                    insert_key_id,
                    device_id,
                    insert_public_key,
                    seed_b64.as_str(),
                    now
                ],
            )?;
            transaction.commit()
        })
        .await?;

        Ok(RotatedKey {
            key_id: new_key_id,
            public_key_b64: new_public_key,
        })
    }

    pub async fn offline_token(&self) -> Result<Option<VerifiedOfflineToken>, PosError> {
        let session = self.inner.lock().await;
        let inner = session.as_ref().ok_or_else(session_locked)?;
        let Some(auth) = &inner.auth else {
            return Ok(None);
        };
        let Some(token) = &auth.offline_token else {
            return Ok(None);
        };
        let meta = Repositories::new(&inner.database).meta.load_meta().await?;
        if meta.device_status != Some(DeviceStatus::Active) {
            return Ok(None);
        }
        let device_id = meta
            .device_id
            .ok_or_else(|| PosError::new(DEVICE_NOT_ENROLLED, "this terminal is not enrolled"))?;
        verify_offline_token(token, &auth.key_set, &device_id, self.now()).map(Some)
    }

    pub(crate) fn now(&self) -> DateTime<Utc> {
        (self.clock)()
    }

    /// Timestamp from the session clock for service-owned writes.
    pub(crate) fn now_rfc3339(&self) -> String {
        now_rfc3339(self.now())
    }

    fn read_meta(&self) -> Result<DbMeta, PosError> {
        let meta = read_db_meta(&db_meta_path(&self.data_dir))?;
        verify_db_meta(&meta, &self.pepper)?;
        Ok(meta)
    }

    fn record_failure(
        &self,
        lock_state: &mut LockState,
        now: DateTime<Utc>,
    ) -> Result<UnlockOutcome, PosError> {
        lock_state.failed_attempts = lock_state.failed_attempts.saturating_add(1);
        lock_state.locked_until = if lock_state.failed_attempts >= MAX_UNLOCK_ATTEMPTS {
            None
        } else if lock_state.failed_attempts >= LOCKOUT_AFTER_ATTEMPTS {
            Some(now + Duration::minutes(LOCKOUT_MINUTES))
        } else {
            None
        };
        lock_state.mac_b64.clear();
        lock_state.sign_mac(&self.pepper)?;
        write_lock_state_atomic(&lock_state_path(&self.data_dir), lock_state, &self.pepper)?;
        Ok(outcome_from_state(lock_state, false))
    }

    fn support_lock(&self) -> Result<UnlockOutcome, PosError> {
        let mut state = LockState {
            failed_attempts: MAX_UNLOCK_ATTEMPTS,
            locked_until: None,
            mac_b64: String::new(),
        };
        state.sign_mac(&self.pepper)?;
        write_lock_state_atomic(&lock_state_path(&self.data_dir), &state, &self.pepper)?;
        Ok(outcome_from_state(&state, false))
    }

    async fn apply_auth_response(
        &self,
        inner: &mut SessionInner,
        device_id: &str,
        status: DeviceStatus,
        issued: IssuedAuth,
        offline_policy: OfflineTokenPolicy,
    ) -> Result<AuthOutcome, PosError> {
        let repositories = Repositories::new(&inner.database);
        if issued.access_token.is_none() {
            inner.auth = None;
            inner.access_token = None;
            repositories
                .auth
                .delete_auth_state_and_meta(Some(device_id), Some(status), &issued.server_time)
                .await?;
            return Ok(AuthOutcome {
                user_id: Some(issued.user_id),
                device_status: device_status_view(status),
                tokens_issued: false,
                access_expires_at: Some(issued.access_expires_at),
                refresh_expires_at: None,
                offline_expires_at: None,
                grace_until: None,
            });
        }

        let previous = inner.auth.clone().unwrap_or_default();
        let (offline_token, offline_expires_at, grace_until) = match offline_policy {
            OfflineTokenPolicy::Replace => (
                issued.offline_token,
                issued.offline_expires_at,
                issued.grace_until,
            ),
            OfflineTokenPolicy::KeepOnMissing => match issued.offline_token {
                Some(token) => (Some(token), issued.offline_expires_at, issued.grace_until),
                None => (
                    previous.offline_token,
                    previous.offline_expires_at,
                    issued.grace_until.or(previous.grace_until),
                ),
            },
        };
        let key_set = if issued.key_set.is_empty() {
            previous.key_set
        } else {
            issued.key_set
        };
        let state = AuthState {
            user_id: Some(issued.user_id),
            access_token: None,
            access_expires_at: Some(issued.access_expires_at),
            refresh_token: issued.refresh_token,
            refresh_expires_at: issued.refresh_expires_at,
            offline_token,
            offline_expires_at,
            grace_until,
            key_set,
            server_time: Some(issued.server_time.clone()),
            updated_at: issued.server_time.clone(),
        };

        repositories
            .auth
            .save_auth_state_and_meta(
                &state,
                Some(device_id),
                Some(DeviceStatus::Active),
                &issued.server_time,
            )
            .await?;
        inner.auth = Some(state.clone());
        inner.access_token = issued.access_token;

        Ok(AuthOutcome {
            user_id: state.user_id,
            device_status: DeviceStatusView::Active,
            tokens_issued: true,
            access_expires_at: state.access_expires_at,
            refresh_expires_at: state.refresh_expires_at,
            offline_expires_at: state.offline_expires_at,
            grace_until: state.grace_until,
        })
    }

    /// Fails closed when the device account cannot be proven active.
    ///
    /// Clears and persists the local token state without marking the device
    /// revoked, because the failure may be transport or identity related.
    pub(crate) async fn block_unverified_device(&self, cause: PosError) -> PosError {
        let mut session = self.inner.lock().await;
        if let Some(inner) = session.as_mut()
            && let Err(error) = self.clear_local_tokens(inner).await
        {
            tracing::error!(
                code = error.code,
                "failed to clear tokens after an unverified device account"
            );
        }
        PosError::new(
            BLOCKED,
            format!(
                "the device account could not be verified: {}",
                cause.message
            ),
        )
    }

    /// Applies device-auth error policy to one API failure.
    ///
    /// `DEVICE_REVOKED` clears in-memory tokens, persists the revoked device
    /// state, and returns `BLOCKED`; `USER_DISABLED` clears tokens and returns
    /// `BLOCKED`. Other errors pass through unchanged.
    pub(crate) async fn apply_api_error(&self, error: PosError) -> PosError {
        let mut session = self.inner.lock().await;
        let Some(inner) = session.as_mut() else {
            return error;
        };
        self.api_error(inner, error).await
    }

    async fn api_error(&self, inner: &mut SessionInner, error: PosError) -> PosError {
        match error.code {
            DEVICE_REVOKED => {
                let now = now_rfc3339(self.now());
                let device_id = Repositories::new(&inner.database)
                    .meta
                    .load_meta()
                    .await
                    .ok()
                    .and_then(|meta| meta.device_id);
                inner.auth = None;
                inner.access_token = None;
                if let Err(persist_error) = Repositories::new(&inner.database)
                    .auth
                    .delete_auth_state_and_meta(
                        device_id.as_deref(),
                        Some(DeviceStatus::Revoked),
                        &now,
                    )
                    .await
                {
                    tracing::error!(
                        code = persist_error.code,
                        "failed to persist a revoked device state and clear tokens"
                    );
                }
                PosError::new(BLOCKED, error.message)
            }
            USER_DISABLED => {
                inner.auth = None;
                inner.access_token = None;
                if let Err(persist_error) = Repositories::new(&inner.database)
                    .auth
                    .delete_auth_state()
                    .await
                {
                    tracing::error!(
                        code = persist_error.code,
                        "failed to clear tokens for a disabled device account"
                    );
                }
                PosError::new(BLOCKED, error.message)
            }
            _ => error,
        }
    }
}

fn device_status_view(status: DeviceStatus) -> DeviceStatusView {
    match status {
        DeviceStatus::Pending => DeviceStatusView::Pending,
        DeviceStatus::Active => DeviceStatusView::Active,
        DeviceStatus::Revoked => DeviceStatusView::Revoked,
    }
}

impl fmt::Debug for SessionManager {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let unlocked = match self.inner.try_lock() {
            Ok(guard) => Some(guard.is_some()),
            Err(_) => None,
        };
        f.debug_struct("SessionManager")
            .field("data_dir", &self.data_dir)
            .field("pepper", &"[REDACTED]")
            .field("unlocked", &unlocked)
            .finish()
    }
}

/// Verifies a cached-set PASETO v4.public offline token and its time window.
pub fn verify_offline_token(
    token: &str,
    key_set: &[Value],
    expected_device_id: &str,
    now: DateTime<Utc>,
) -> Result<VerifiedOfflineToken, PosError> {
    let untrusted = UntrustedToken::<Public, V4>::try_from(token)
        .map_err(|error| invalid_offline_token(format!("offline token is invalid: {error}")))?;
    let header_claims: OfflineTokenClaims = serde_json::from_slice(untrusted.untrusted_payload())
        .map_err(|error| {
        invalid_offline_token(format!("offline token claims are invalid: {error}"))
    })?;
    let public_key = cached_public_key(key_set, &header_claims.kid)?;
    let public_key = AsymmetricPublicKey::<V4>::from(&public_key)
        .map_err(|error| invalid_offline_token(format!("offline token key is invalid: {error}")))?;
    let trusted = PublicToken::verify(&public_key, &untrusted, None, None).map_err(|error| {
        invalid_offline_token(format!("offline token signature is invalid: {error}"))
    })?;
    let claims: OfflineTokenClaims = serde_json::from_str(trusted.payload()).map_err(|error| {
        invalid_offline_token(format!("offline token claims are invalid: {error}"))
    })?;

    if claims.typ != "offline" {
        return Err(invalid_offline_token("offline token has the wrong type"));
    }
    if claims.device_id != expected_device_id {
        return Err(invalid_offline_token(
            "offline token belongs to another device",
        ));
    }
    if claims.sub.is_empty() || claims.jti.is_empty() {
        return Err(invalid_offline_token("offline token has empty identifiers"));
    }
    if !OFFLINE_TOKEN_SCOPE
        .iter()
        .all(|scope| claims.scope.iter().any(|granted| granted == scope))
    {
        return Err(PosError::new(
            crate::api::error::FORBIDDEN,
            "offline token does not grant the POS scope",
        ));
    }

    let issued_at = parse_offline_time(&claims.iat)?;
    let expires_at = parse_offline_time(&claims.exp)?;
    let grace_until = parse_offline_time(&claims.grace_until)?;
    if grace_until < expires_at || expires_at <= issued_at {
        return Err(invalid_offline_token(
            "offline token time window is invalid",
        ));
    }
    if issued_at.signed_duration_since(now) > crate::time::MAX_CLOCK_SKEW {
        return Err(nonce::clock_skew_error());
    }
    if now >= grace_until {
        return Err(PosError::new(
            GRACE_EXPIRED,
            "offline token is past its grace window",
        ));
    }

    Ok(VerifiedOfflineToken {
        state: if now >= expires_at {
            OfflineTokenState::Grace
        } else {
            OfflineTokenState::Valid
        },
        claims,
    })
}

struct IssuedAuth {
    user_id: String,
    access_token: Option<Zeroizing<String>>,
    access_expires_at: String,
    refresh_token: Option<Zeroizing<String>>,
    refresh_expires_at: Option<String>,
    offline_token: Option<Zeroizing<String>>,
    offline_expires_at: Option<String>,
    grace_until: Option<String>,
    server_time: String,
    key_set: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedPasetoKey {
    alg: String,
    kid: String,
    public_key: String,
}

fn cached_public_key(key_set: &[Value], kid: &str) -> Result<[u8; 32], PosError> {
    for value in key_set {
        let Ok(key) = serde_json::from_value::<CachedPasetoKey>(value.clone()) else {
            continue;
        };
        if key.kid != kid {
            continue;
        }
        if !key.alg.eq_ignore_ascii_case("Ed25519") {
            return Err(invalid_offline_token(
                "offline token uses an unsupported key algorithm",
            ));
        }
        return b64url_decode_array::<32>(&key.public_key)
            .map_err(|_| invalid_offline_token("cached offline key is not raw Ed25519"));
    }

    Err(invalid_offline_token(
        "offline token key id is not in the cached key set",
    ))
}

fn parse_offline_time(value: &str) -> Result<DateTime<Utc>, PosError> {
    DateTime::parse_from_rfc3339(value)
        .map(|time| time.with_timezone(&Utc))
        .map_err(|_| invalid_offline_token("offline token contains an invalid time"))
}

fn invalid_offline_token(message: impl Into<String>) -> PosError {
    PosError::new(INVALID_SIGNATURE, message)
}

fn key_set_json(keys: impl IntoIterator<Item = (String, String, String)>) -> Vec<Value> {
    keys.into_iter()
        .map(|(alg, kid, public_key)| json!({"alg": alg, "kid": kid, "publicKey": public_key}))
        .collect()
}

fn map_login_status(status: login::DeviceStatus) -> DeviceStatus {
    match status {
        login::DeviceStatus::ACTIVE => DeviceStatus::Active,
        login::DeviceStatus::PENDING => DeviceStatus::Pending,
        login::DeviceStatus::REVOKED => DeviceStatus::Revoked,
        login::DeviceStatus::Other(other) => {
            tracing::warn!(status = %other, "unknown device status in login response");
            DeviceStatus::Pending
        }
    }
}

fn outcome_from_state(state: &LockState, unlocked: bool) -> UnlockOutcome {
    UnlockOutcome {
        unlocked,
        failed_attempts: state.failed_attempts,
        attempts_remaining: MAX_UNLOCK_ATTEMPTS.saturating_sub(state.failed_attempts),
        locked_until: state.locked_until,
        support_required: state.failed_attempts >= MAX_UNLOCK_ATTEMPTS,
    }
}

struct DeviceIdentity {
    device_id: String,
    key: DeviceKey,
}

async fn load_identity(database: &PosDatabase) -> Result<DeviceIdentity, PosError> {
    let meta = Repositories::new(database).meta.load_meta().await?;
    let device_id = meta
        .device_id
        .ok_or_else(|| PosError::new(DEVICE_NOT_ENROLLED, "this terminal is not enrolled"))?;

    let device_id_for_query = device_id.clone();
    let row = crate::db::repos::call(database.connection(), move |connection| {
        connection
            .query_row(
                "SELECT key_id, private_seed FROM device_keys
                 WHERE device_id = ?1 AND status = 'ACTIVE'
                 ORDER BY created_at DESC, key_id DESC LIMIT 1",
                params![device_id_for_query],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
    })
    .await?;

    let (key_id, seed_b64) = row.ok_or_else(|| {
        PosError::new(
            DEVICE_KEY_MISSING,
            "no active device key exists for this terminal",
        )
    })?;
    let seed_b64 = Zeroizing::new(seed_b64);
    let key = DeviceKey::from_seed_b64(&seed_b64, key_id)?;

    Ok(DeviceIdentity { device_id, key })
}

fn logout_pending(message: impl Into<String>) -> PosError {
    PosError::retryable(LOGOUT_PENDING, message)
}

fn session_locked() -> PosError {
    PosError::new(SESSION_LOCKED, "terminal session is locked")
}

fn now_rfc3339(now: DateTime<Utc>) -> String {
    now.to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use chrono::TimeZone;
    use serde_json::json;
    use tempfile::TempDir;
    use wiremock::matchers::{body_partial_json, header as header_match, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    use super::*;
    use crate::api::error::{
        API_UNAVAILABLE, CLOCK_SKEW, DEVICE_REVOKED, GRACE_EXPIRED, INVALID_SIGNATURE,
    };
    use crate::config::RuntimeConfig;
    use crate::crypto::{b64url_encode, derive_db_key, derive_pin_key};
    use crate::db::repos::meta::DeviceStatus;
    use crate::error::{
        DB_KEY_INVALID, DB_META_MISSING, DB_MISSING, DB_QUERY_FAILED, LOCK_STATE_INVALID,
        LOGOUT_PENDING, PIN_INVALID, PIN_LOCKED, REKEY_FAILED,
    };
    use crate::metadata::{
        DB_META_FORMAT, HKDF_INFO, HKDF_SHA256, KDF_ARGON2ID, db_meta_next_path,
        promote_db_meta_next, write_db_meta_next,
    };

    const TEST_PEPPER: [u8; 32] = [0x5a; 32];
    const PIN: &str = "123456";
    const NEW_PIN: &str = "654321";
    const DEVICE_ID: &str = "11111111-1111-4111-8111-111111111111";
    const KEY_ID: &str = "key-1";
    const KEY_SEED: [u8; 32] = [0x42; 32];
    const NONCE: &str = "nonce-1";
    const SERVER_TIME: &str = "2026-12-09T10:00:00.000Z";
    const ACCESS_EXPIRES: &str = "2026-12-09T10:20:00.000Z";
    const REFRESH_EXPIRES: &str = "2026-12-16T10:00:00.000Z";
    const OFFLINE_EXPIRES: &str = "2026-12-16T10:00:00.000Z";
    const GRACE_UNTIL: &str = "2026-12-23T10:00:00.000Z";
    const PASETO_SEED: [u8; 32] = [0x24; 32];
    const PASETO_OTHER_SEED: [u8; 32] = [0x25; 32];
    const PASETO_KID: &str = "paseto-1";

    #[derive(Clone)]
    struct TestClock {
        now: Arc<Mutex<DateTime<Utc>>>,
    }

    impl TestClock {
        fn new() -> Self {
            Self {
                now: Arc::new(Mutex::new(
                    Utc.with_ymd_and_hms(2026, 12, 9, 10, 0, 0)
                        .single()
                        .expect("valid time"),
                )),
            }
        }

        fn now(&self) -> DateTime<Utc> {
            *self.now.lock().expect("clock")
        }

        fn advance(&self, duration: Duration) {
            let mut now = self.now.lock().expect("clock");
            *now += duration;
        }
    }

    fn clock_fn(clock: &TestClock) -> ClockFn {
        let clock = clock.clone();
        Arc::new(move || clock.now())
    }

    fn meta() -> DbMeta {
        let mut meta = DbMeta {
            format: DB_META_FORMAT,
            kdf: KDF_ARGON2ID.to_owned(),
            salt_b64: b64url_encode(&[0x11; 32]),
            memory_kib: 64,
            iterations: 1,
            parallelism: 1,
            hkdf: HKDF_SHA256.to_owned(),
            info: HKDF_INFO.to_owned(),
            mac_b64: String::new(),
        };
        meta.sign_mac(&TEST_PEPPER).expect("sign db-meta");
        meta
    }

    fn device_key() -> DeviceKey {
        DeviceKey::from_seed(KEY_SEED, KEY_ID).expect("device key")
    }

    fn runtime_config(server: &MockServer) -> RuntimeConfig {
        RuntimeConfig {
            api_base_url: reqwest::Url::parse(&format!("{}/graphql", server.uri()))
                .expect("graphql url"),
            support_phone: None,
            support_qr: None,
        }
    }

    fn session_manager(
        server: &MockServer,
        directory: &TempDir,
        clock: &TestClock,
    ) -> SessionManager {
        SessionManager::new_with_clock(
            ApiClient::new(runtime_config(server)).expect("client"),
            directory.path(),
            Zeroizing::new(TEST_PEPPER),
            clock_fn(clock),
        )
    }

    fn db_key(meta: &DbMeta) -> Zeroizing<[u8; 32]> {
        let pin_key = derive_pin_key(PIN, meta).expect("pin key");
        derive_db_key(pin_key.as_slice(), &TEST_PEPPER)
    }

    fn key_for(pin: &str, meta: &DbMeta) -> Zeroizing<[u8; 32]> {
        let pin_key = derive_pin_key(pin, meta).expect("pin key");
        derive_db_key(pin_key.as_slice(), &TEST_PEPPER)
    }

    async fn open_database_with(directory: &TempDir, meta: &DbMeta, pin: &str) -> PosDatabase {
        PosDatabase::open_existing(
            &directory.path().join(DATABASE_FILE_NAME),
            key_for(pin, meta).as_slice(),
        )
        .await
        .expect("open database with pin")
    }

    async fn seed_setting(database: &PosDatabase, key: &'static str, value: &'static str) {
        crate::db::repos::call(database.connection(), move |connection| {
            connection.execute(
                "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)",
                params![key, value, SERVER_TIME],
            )?;
            Ok(())
        })
        .await
        .expect("seed setting");
    }

    async fn read_setting(database: &PosDatabase, key: &'static str) -> String {
        crate::db::repos::call(database.connection(), move |connection| {
            connection.query_row(
                "SELECT value FROM settings WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
        })
        .await
        .expect("read setting")
    }

    async fn create_store(directory: &TempDir, auth: Option<AuthState>) -> DeviceKey {
        let meta = meta();
        crate::metadata::write_db_meta_atomic(&db_meta_path(directory.path()), &meta, &TEST_PEPPER)
            .expect("write db-meta");

        let key = device_key();
        let database = PosDatabase::open(
            &directory.path().join(DATABASE_FILE_NAME),
            db_key(&meta).as_slice(),
        )
        .await
        .expect("open database");
        database.migrate().await.expect("migrate");

        let key_id = key.key_id().to_owned();
        let public_key = key.public_key_b64();
        let seed_b64 = key.seed_b64();
        database
            .connection()
            .call(move |connection| -> rusqlite::Result<()> {
                let transaction = connection.transaction()?;
                transaction.execute(
                    "UPDATE meta SET device_id = ?1, device_status = 'ACTIVE', updated_at = ?2
                     WHERE id = 1",
                    params![DEVICE_ID, SERVER_TIME],
                )?;
                transaction.execute(
                    "INSERT INTO device_keys (
                        key_id, device_id, key_alg, public_key, private_seed, status,
                        activated_at, created_at, updated_at
                     ) VALUES (?1, ?2, 'ed25519', ?3, ?4, 'ACTIVE', ?5, ?5, ?5)",
                    params![
                        key_id,
                        DEVICE_ID,
                        public_key,
                        seed_b64.as_str(),
                        SERVER_TIME
                    ],
                )?;
                transaction.commit()?;
                Ok(())
            })
            .await
            .expect("seed device");

        if let Some(auth) = auth {
            Repositories::new(&database)
                .auth
                .save_auth_state(&auth)
                .await
                .expect("seed auth state");
        }
        database.close().await.expect("close database");
        key
    }

    async fn set_stored_device_status(directory: &TempDir, status: DeviceStatus) {
        let meta = meta();
        let database = PosDatabase::open(
            &directory.path().join(DATABASE_FILE_NAME),
            db_key(&meta).as_slice(),
        )
        .await
        .expect("open database");
        Repositories::new(&database)
            .meta
            .set_device_state(Some(DEVICE_ID), Some(status), SERVER_TIME)
            .await
            .expect("set device status");
        database.close().await.expect("close database");
    }

    fn auth_state(refresh: &str, offline: &str, key_set: Vec<Value>) -> AuthState {
        AuthState {
            user_id: Some("user-1".to_owned()),
            access_token: None,
            access_expires_at: Some(ACCESS_EXPIRES.to_owned()),
            refresh_token: Some(Zeroizing::new(refresh.to_owned())),
            refresh_expires_at: Some(REFRESH_EXPIRES.to_owned()),
            offline_token: Some(Zeroizing::new(offline.to_owned())),
            offline_expires_at: Some(OFFLINE_EXPIRES.to_owned()),
            grace_until: Some(GRACE_UNTIL.to_owned()),
            key_set,
            server_time: Some(SERVER_TIME.to_owned()),
            updated_at: SERVER_TIME.to_owned(),
        }
    }

    fn paseto_public_key(seed: [u8; 32]) -> String {
        use ed25519_dalek::SigningKey;
        let signing = SigningKey::from_bytes(&seed);
        crate::crypto::verifying_key_to_b64(&signing.verifying_key())
    }

    fn key_set() -> Vec<Value> {
        vec![json!({
            "alg": "Ed25519",
            "kid": PASETO_KID,
            "publicKey": paseto_public_key(PASETO_SEED),
        })]
    }

    fn sign_offline(seed: [u8; 32], claims: &Value) -> String {
        use ed25519_dalek::SigningKey;
        use pasetors::keys::AsymmetricSecretKey;

        let signing = SigningKey::from_bytes(&seed);
        let public = signing.verifying_key().to_bytes();
        let mut secret = Vec::with_capacity(64);
        secret.extend_from_slice(&seed);
        secret.extend_from_slice(&public);
        let secret = AsymmetricSecretKey::<V4>::from(&secret).expect("paseto secret");
        let payload = serde_json::to_vec(claims).expect("claims json");
        PublicToken::sign(&secret, &payload, None, None).expect("sign offline token")
    }

    fn offline_claims(kid: &str) -> Value {
        json!({
            "typ": "offline",
            "sub": "22222222-2222-4222-8222-222222222222",
            "device_id": DEVICE_ID,
            "device_key_id": KEY_ID,
            "credential_version": 1,
            "scope": OFFLINE_TOKEN_SCOPE,
            "kid": kid,
            "jti": "33333333-3333-4333-8333-333333333333",
            "iat": "2026-12-09T10:00:00.000Z",
            "exp": "2026-12-16T10:00:00.000Z",
            "grace_until": "2026-12-23T10:00:00.000Z"
        })
    }

    async fn mount_nonce(server: &MockServer) {
        Mock::given(method("GET"))
            .and(path("/auth/nonce"))
            .and(header_match("x-device-id", DEVICE_ID))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "nonce": NONCE,
                "serverTime": SERVER_TIME,
                "expiresAt": "2026-12-09T10:02:00.000Z"
            })))
            .mount(server)
            .await;
    }

    async fn mount_graphql(server: &MockServer, operation: &str, body: Value) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_partial_json(json!({"operationName": operation})))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .mount(server)
            .await;
    }

    async fn mount_graphql_error(server: &MockServer, operation: &str, code: &str, status: u16) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_partial_json(json!({"operationName": operation})))
            .respond_with(ResponseTemplate::new(status).set_body_json(json!({
                "data": null,
                "errors": [{
                    "message": "server menolak permintaan",
                    "extensions": {"code": code}
                }]
            })))
            .mount(server)
            .await;
    }

    fn active_login_body() -> Value {
        json!({"data": {"login": auth_payload("access-1", "refresh-1", "offline-1", "ACTIVE")}})
    }

    fn pending_login_body() -> Value {
        json!({"data": {"login": auth_payload_null("PENDING")}})
    }

    fn auth_payload(access: &str, refresh: &str, offline: &str, status: &str) -> Value {
        json!({
            "accessToken": access,
            "refreshToken": refresh,
            "offlineToken": offline,
            "accessExpiresAt": ACCESS_EXPIRES,
            "refreshExpiresAt": REFRESH_EXPIRES,
            "offlineExpiresAt": OFFLINE_EXPIRES,
            "graceUntil": GRACE_UNTIL,
            "serverTime": SERVER_TIME,
            "keySet": key_set(),
            "user": {
                "id": "user-1",
                "username": "owner",
                "name": "Owner",
                "role": "OWNER",
                "isActive": true
            },
            "device": {
                "id": DEVICE_ID,
                "name": "Kasir Depan",
                "platform": "TAURI",
                "status": status
            }
        })
    }

    fn auth_payload_null(status: &str) -> Value {
        json!({
            "accessToken": null,
            "refreshToken": null,
            "offlineToken": null,
            "accessExpiresAt": SERVER_TIME,
            "refreshExpiresAt": null,
            "offlineExpiresAt": null,
            "graceUntil": null,
            "serverTime": SERVER_TIME,
            "keySet": key_set(),
            "user": {
                "id": "user-1",
                "username": "owner",
                "name": "Owner",
                "role": "OWNER",
                "isActive": true
            },
            "device": {
                "id": DEVICE_ID,
                "name": "Kasir Depan",
                "platform": "TAURI",
                "status": status
            }
        })
    }

    fn refresh_body() -> Value {
        json!({"data": {"refresh": auth_payload("access-2", "refresh-2", "offline-2", "ACTIVE")}})
    }

    fn refresh_body_without_offline() -> Value {
        let mut payload = auth_payload("access-2", "refresh-2", "", "ACTIVE");
        payload["offlineToken"] = json!(null);
        payload["offlineExpiresAt"] = json!(null);
        payload["graceUntil"] = json!(null);
        json!({"data": {"refresh": payload}})
    }

    fn upgrade_body(offline: Option<&str>) -> Value {
        let mut payload = auth_payload("access-3", "refresh-3", "offline-3", "ACTIVE");
        payload["offlineToken"] = json!(offline);
        if offline.is_none() {
            payload["offlineExpiresAt"] = json!(null);
            payload["graceUntil"] = json!(GRACE_UNTIL);
        }
        json!({"data": {"upgradeOfflineSession": payload}})
    }

    fn body(request: &wiremock::Request) -> Value {
        serde_json::from_slice(&request.body).expect("request JSON")
    }

    fn header<'a>(request: &'a wiremock::Request, name: &str) -> &'a str {
        request
            .headers
            .get(name)
            .unwrap_or_else(|| panic!("missing header {name}"))
            .to_str()
            .expect("header text")
    }

    fn request_for<'a>(
        requests: &'a [wiremock::Request],
        operation: &str,
    ) -> &'a wiremock::Request {
        requests
            .iter()
            .find(|request| {
                serde_json::from_slice::<Value>(&request.body)
                    .ok()
                    .and_then(|body| body["operationName"].as_str().map(|name| name == operation))
                    .unwrap_or(false)
            })
            .unwrap_or_else(|| panic!("missing {operation} request"))
    }

    fn requests_for<'a>(
        requests: &'a [wiremock::Request],
        operation: &str,
    ) -> Vec<&'a wiremock::Request> {
        requests
            .iter()
            .filter(|request| {
                serde_json::from_slice::<Value>(&request.body)
                    .ok()
                    .and_then(|body| body["operationName"].as_str().map(|name| name == operation))
                    .unwrap_or(false)
            })
            .collect()
    }

    fn assert_signed(request: &wiremock::Request, operation: DeviceOperation, payload: &str) {
        let canonical = nonce::canonical_signature(
            operation,
            DEVICE_ID,
            KEY_ID,
            NONCE,
            "2026-12-09T10:00:00Z",
            payload,
        );
        assert_eq!(
            header(request, "x-device-signature"),
            device_key().sign_header(canonical.as_bytes())
        );
        assert_eq!(header(request, "x-client-time"), "2026-12-09T10:00:00Z");
        assert_eq!(header(request, "x-nonce"), NONCE);
        assert_eq!(header(request, "x-device-id"), DEVICE_ID);
        assert_eq!(header(request, "x-device-key-id"), KEY_ID);
        assert_eq!(header(request, "x-client-platform"), "TAURI");
    }

    async fn stored_auth(manager: &SessionManager) -> AuthState {
        manager
            .auth_state()
            .await
            .expect("auth state")
            .expect("auth state exists")
    }

    #[tokio::test]
    async fn unlock_requires_existing_metadata_and_a_non_empty_database() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);

        let error = manager.unlock(PIN).await.expect_err("missing db-meta");
        assert_eq!(error.code, DB_META_MISSING);

        let meta = meta();
        std::fs::write(
            db_meta_path(directory.path()),
            serde_json::to_vec(&meta).expect("meta"),
        )
        .expect("write db-meta");

        let error = manager.unlock(PIN).await.expect_err("missing database");
        assert_eq!(error.code, DB_MISSING);

        std::fs::write(directory.path().join(DATABASE_FILE_NAME), b"").expect("empty database");
        let error = manager.unlock(PIN).await.expect_err("zero-length database");
        assert_eq!(error.code, DB_KEY_INVALID);
    }

    #[tokio::test]
    async fn wrong_pin_increments_and_persists_attempts_across_restarts() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);

        let first = manager.unlock("000000").await.expect("wrong pin outcome");
        assert!(!first.unlocked);
        assert_eq!(first.failed_attempts, 1);
        assert_eq!(first.attempts_remaining, 9);
        assert!(first.locked_until.is_none());
        assert!(!first.support_required);

        let second = manager.unlock("000000").await.expect("second wrong pin");
        assert_eq!(second.failed_attempts, 2);

        let restarted = session_manager(&server, &directory, &clock);
        let third = restarted.unlock("000000").await.expect("third wrong pin");
        assert_eq!(third.failed_attempts, 3);

        let lock_state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        verify_lock_state(&lock_state, &TEST_PEPPER).expect("lock state MAC");
        assert_eq!(lock_state.failed_attempts, 3);

        let success = restarted.unlock(PIN).await.expect("right pin");
        assert!(success.unlocked);
        assert_eq!(success.failed_attempts, 0);
        let lock_state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        verify_lock_state(&lock_state, &TEST_PEPPER).expect("lock state MAC");
        assert_eq!(lock_state.failed_attempts, 0);
        assert!(lock_state.locked_until.is_none());

        restarted.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn five_failures_lock_for_five_minutes_and_restart_cannot_bypass() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);

        for attempt in 1..=LOCKOUT_AFTER_ATTEMPTS {
            let outcome = manager.unlock("000000").await.expect("wrong pin");
            assert_eq!(outcome.failed_attempts, attempt);
        }
        let locked_until = read_lock_state(&lock_state_path(directory.path()))
            .expect("lock state")
            .locked_until
            .expect("locked until");
        assert_eq!(
            locked_until,
            clock.now() + Duration::minutes(LOCKOUT_MINUTES)
        );

        clock.advance(Duration::seconds(30));
        let restarted = session_manager(&server, &directory, &clock);
        let blocked = restarted.unlock(PIN).await.expect("locked outcome");
        assert!(!blocked.unlocked);
        assert_eq!(blocked.failed_attempts, LOCKOUT_AFTER_ATTEMPTS);
        assert_eq!(blocked.locked_until, Some(locked_until));
        assert!(!restarted.is_unlocked().await);

        clock.advance(Duration::minutes(4) + Duration::seconds(31));
        let unlocked = restarted.unlock(PIN).await.expect("lock expired");
        assert!(unlocked.unlocked);
        assert_eq!(unlocked.failed_attempts, 0);
        restarted.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn ten_failures_require_support_even_after_waiting() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);

        for attempt in 1..=MAX_UNLOCK_ATTEMPTS {
            if attempt > LOCKOUT_AFTER_ATTEMPTS {
                clock.advance(Duration::minutes(LOCKOUT_MINUTES) + Duration::seconds(1));
            }
            let outcome = manager.unlock("000000").await.expect("wrong pin");
            assert_eq!(outcome.failed_attempts, attempt);
        }

        let state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        assert_eq!(state.failed_attempts, MAX_UNLOCK_ATTEMPTS);
        assert!(state.locked_until.is_none());

        clock.advance(Duration::days(1));
        let support = manager.unlock(PIN).await.expect("support lock");
        assert!(!support.unlocked);
        assert!(support.support_required);
        assert_eq!(support.attempts_remaining, 0);
        assert!(!manager.is_unlocked().await);
    }

    #[tokio::test]
    async fn tampered_lock_state_requires_support_and_never_opens_the_database() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);

        let tampered = json!({
            "failed_attempts": 0,
            "locked_until": null,
            "mac_b64": b64url_encode(&[0u8; 32]),
        });
        std::fs::write(
            lock_state_path(directory.path()),
            serde_json::to_vec(&tampered).expect("tampered json"),
        )
        .expect("write tampered lock state");

        let outcome = manager.unlock(PIN).await.expect("tampered outcome");
        assert!(!outcome.unlocked);
        assert!(outcome.support_required);
        assert_eq!(outcome.failed_attempts, MAX_UNLOCK_ATTEMPTS);
        assert!(!manager.is_unlocked().await);

        let state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        verify_lock_state(&state, &TEST_PEPPER).expect("rewritten lock state MAC");
        assert_eq!(state.failed_attempts, MAX_UNLOCK_ATTEMPTS);
    }

    #[tokio::test]
    async fn invalid_lock_state_json_fails_closed_as_support() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);

        std::fs::write(lock_state_path(directory.path()), b"not json")
            .expect("write invalid lock state");

        let outcome = manager.unlock(PIN).await.expect("invalid state outcome");
        assert!(outcome.support_required);
        assert!(!outcome.unlocked);
    }

    #[tokio::test]
    async fn wrong_pepper_fails_before_opening_the_database() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = SessionManager::new_with_clock(
            ApiClient::new(runtime_config(&server)).expect("client"),
            directory.path(),
            Zeroizing::new([0x5b; 32]),
            clock_fn(&clock),
        );

        let error = manager.unlock(PIN).await.expect_err("wrong pepper");
        assert_eq!(error.code, crate::error::DB_META_INVALID);
        assert!(!manager.is_unlocked().await);
        assert!(!lock_state_path(directory.path()).exists());
    }

    #[tokio::test]
    async fn wrong_pin_does_not_open_a_database_keyed_with_another_pin() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);

        let outcome = manager.unlock("654321").await.expect("wrong pin");
        assert!(!outcome.unlocked);
        assert_eq!(outcome.failed_attempts, 1);

        let success = manager.unlock(PIN).await.expect("right pin");
        assert!(success.unlocked);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn change_pin_requires_an_unlocked_session() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);

        let error = manager
            .change_pin(PIN, NEW_PIN)
            .await
            .expect_err("a locked session must reject a PIN change");
        assert_eq!(error.code, SESSION_LOCKED);
        assert!(
            !db_meta_next_path(directory.path()).exists(),
            "a locked session must not write the journal"
        );

        let meta = read_db_meta(&db_meta_path(directory.path())).expect("db-meta");
        verify_db_meta(&meta, &TEST_PEPPER).expect("unchanged db-meta");
        let database = open_database_with(&directory, &meta, PIN).await;
        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn change_pin_rejects_a_wrong_old_pin_without_rekeying() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let meta_before = read_db_meta(&db_meta_path(directory.path())).expect("db-meta");
        let mut pinned = LockState {
            failed_attempts: 3,
            locked_until: None,
            mac_b64: String::new(),
        };
        pinned.sign_mac(&TEST_PEPPER).expect("sign lock state");
        write_lock_state_atomic(&lock_state_path(directory.path()), &pinned, &TEST_PEPPER)
            .expect("write lock state");

        let error = manager
            .change_pin("000000", NEW_PIN)
            .await
            .expect_err("wrong old PIN must be rejected");
        assert_eq!(error.code, DB_KEY_INVALID);

        assert!(
            !db_meta_next_path(directory.path()).exists(),
            "a wrong old PIN must not write the journal"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("db-meta"),
            meta_before,
            "a wrong old PIN must not rewrite db-meta"
        );
        let lock_state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        verify_lock_state(&lock_state, &TEST_PEPPER).expect("lock state MAC");
        assert_eq!(
            lock_state.failed_attempts, 4,
            "change_pin must persist a wrong old-PIN attempt"
        );

        manager.lock().await.expect("lock");
        let outcome = manager.unlock(PIN).await.expect("old PIN still works");
        assert!(outcome.unlocked);
        manager.lock().await.expect("lock");

        let error = PosDatabase::open_existing(
            &directory.path().join(DATABASE_FILE_NAME),
            key_for(NEW_PIN, &meta_before).as_slice(),
        )
        .await
        .expect_err("the new PIN must not open the unchanged database");
        assert_eq!(error.code, DB_KEY_INVALID);
    }

    #[tokio::test]
    async fn change_pin_switches_the_key_and_resets_lock_state() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let database = manager.database().await.expect("database");
        seed_setting(&database, "probe.setting", "before-change").await;
        drop(database);

        let old_meta = read_db_meta(&db_meta_path(directory.path())).expect("old db-meta");
        let mut pinned = LockState {
            failed_attempts: 4,
            locked_until: None,
            mac_b64: String::new(),
        };
        pinned.sign_mac(&TEST_PEPPER).expect("sign lock state");
        write_lock_state_atomic(&lock_state_path(directory.path()), &pinned, &TEST_PEPPER)
            .expect("write lock state");

        manager.change_pin(PIN, NEW_PIN).await.expect("change PIN");

        assert!(
            !db_meta_next_path(directory.path()).exists(),
            "a successful change must promote the journal"
        );
        let new_meta = read_db_meta(&db_meta_path(directory.path())).expect("new db-meta");
        verify_db_meta(&new_meta, &TEST_PEPPER).expect("new db-meta MAC");
        assert_ne!(new_meta.salt_b64, old_meta.salt_b64, "salt must rotate");
        assert_eq!(new_meta.memory_kib, old_meta.memory_kib);
        assert_eq!(new_meta.iterations, old_meta.iterations);
        assert_eq!(new_meta.parallelism, old_meta.parallelism);

        let lock_state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        verify_lock_state(&lock_state, &TEST_PEPPER).expect("lock state MAC");
        assert_eq!(lock_state.failed_attempts, 0);
        assert!(lock_state.locked_until.is_none());

        let database = manager.database().await.expect("live database");
        assert_eq!(
            read_setting(&database, "probe.setting").await,
            "before-change",
            "the live session must keep working after rekey"
        );
        drop(database);

        let error = PosDatabase::open_existing(
            &directory.path().join(DATABASE_FILE_NAME),
            key_for(PIN, &old_meta).as_slice(),
        )
        .await
        .expect_err("the old PIN key must fail after rekey");
        assert_eq!(error.code, DB_KEY_INVALID);

        manager.lock().await.expect("lock");
        let old_outcome = manager.unlock(PIN).await.expect("old PIN outcome");
        assert!(!old_outcome.unlocked);
        let new_outcome = manager.unlock(NEW_PIN).await.expect("new PIN unlocks");
        assert!(new_outcome.unlocked);
        let database = manager.database().await.expect("new session database");
        assert_eq!(
            read_setting(&database, "probe.setting").await,
            "before-change"
        );
        drop(database);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn change_pin_rejects_invalid_new_pins_before_touching_the_database() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");
        let current = read_db_meta(&db_meta_path(directory.path())).expect("db-meta");
        let mut pinned = LockState {
            failed_attempts: 2,
            locked_until: None,
            mac_b64: String::new(),
        };
        pinned.sign_mac(&TEST_PEPPER).expect("sign lock state");
        write_lock_state_atomic(&lock_state_path(directory.path()), &pinned, &TEST_PEPPER)
            .expect("write lock state");

        for invalid in ["", "123", "1234567", "12a45"] {
            let error = manager
                .change_pin(PIN, invalid)
                .await
                .expect_err("invalid new PIN must be rejected");
            assert_eq!(error.code, PIN_INVALID, "PIN {invalid:?}");
            assert!(
                !db_meta_next_path(directory.path()).exists(),
                "an invalid new PIN must not write the journal"
            );
            assert_eq!(
                read_db_meta(&db_meta_path(directory.path())).expect("db-meta"),
                current,
                "an invalid new PIN must not rewrite db-meta"
            );
            let lock_state =
                read_lock_state(&lock_state_path(directory.path())).expect("lock state");
            verify_lock_state(&lock_state, &TEST_PEPPER).expect("lock state MAC");
            assert_eq!(
                lock_state.failed_attempts, 2,
                "invalid PIN validation must run before the lock-state reset"
            );
        }

        manager
            .change_pin(PIN, "1234")
            .await
            .expect("a 4-digit new PIN must be accepted");
        let lock_state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        verify_lock_state(&lock_state, &TEST_PEPPER).expect("lock state MAC");
        assert_eq!(lock_state.failed_attempts, 0);
        manager.lock().await.expect("lock");
        let old_outcome = manager.unlock(PIN).await.expect("old PIN outcome");
        assert!(!old_outcome.unlocked);
        let new_outcome = manager.unlock("1234").await.expect("4-digit PIN unlocks");
        assert!(new_outcome.unlocked);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn change_pin_refuses_a_support_locked_terminal() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");
        let current = read_db_meta(&db_meta_path(directory.path())).expect("db-meta");

        let mut support = LockState {
            failed_attempts: MAX_UNLOCK_ATTEMPTS,
            locked_until: None,
            mac_b64: String::new(),
        };
        support.sign_mac(&TEST_PEPPER).expect("sign support lock");
        write_lock_state_atomic(&lock_state_path(directory.path()), &support, &TEST_PEPPER)
            .expect("write support lock");

        let error = manager
            .change_pin(PIN, NEW_PIN)
            .await
            .expect_err("a support lock must block PIN changes");
        assert_eq!(error.code, LOCK_STATE_INVALID);
        assert!(
            error.message.contains("support"),
            "support message: {}",
            error.message
        );
        assert!(!db_meta_next_path(directory.path()).exists());
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("db-meta"),
            current
        );
        let lock_state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        verify_lock_state(&lock_state, &TEST_PEPPER).expect("support lock survives");
        assert_eq!(lock_state.failed_attempts, MAX_UNLOCK_ATTEMPTS);

        let database = open_database_with(&directory, &current, PIN).await;
        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn change_pin_refuses_a_tampered_lock_state() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");
        let current = read_db_meta(&db_meta_path(directory.path())).expect("db-meta");

        let tampered = json!({
            "failed_attempts": 0,
            "locked_until": null,
            "mac_b64": b64url_encode(&[0u8; 32]),
        });
        let tampered_bytes = serde_json::to_vec(&tampered).expect("tampered lock state");
        std::fs::write(lock_state_path(directory.path()), &tampered_bytes)
            .expect("write tampered lock state");

        let error = manager
            .change_pin(PIN, NEW_PIN)
            .await
            .expect_err("a tampered lock state must fail closed");
        assert_eq!(error.code, LOCK_STATE_INVALID);
        assert!(!db_meta_next_path(directory.path()).exists());
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("db-meta"),
            current
        );
        assert_eq!(
            std::fs::read(lock_state_path(directory.path())).expect("tampered lock state"),
            tampered_bytes,
            "a rejected lock-state file must be left untouched"
        );

        let database = open_database_with(&directory, &current, PIN).await;
        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn change_pin_honors_the_five_minute_lock() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        for _ in 0..LOCKOUT_AFTER_ATTEMPTS {
            let error = manager
                .change_pin("000000", NEW_PIN)
                .await
                .expect_err("a wrong old PIN must fail");
            assert_eq!(error.code, DB_KEY_INVALID);
        }
        let state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        verify_lock_state(&state, &TEST_PEPPER).expect("lock state MAC");
        assert_eq!(state.failed_attempts, LOCKOUT_AFTER_ATTEMPTS);
        assert!(state.locked_until.is_some());

        let meta_before = read_db_meta(&db_meta_path(directory.path())).expect("db-meta");
        let error = manager
            .change_pin(PIN, NEW_PIN)
            .await
            .expect_err("the 5-minute lock must block even a correct old PIN");
        assert_eq!(error.code, PIN_LOCKED);
        assert!(!db_meta_next_path(directory.path()).exists());
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("db-meta"),
            meta_before
        );
        let state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        verify_lock_state(&state, &TEST_PEPPER).expect("lock state MAC");
        assert_eq!(state.failed_attempts, LOCKOUT_AFTER_ATTEMPTS);

        clock.advance(Duration::minutes(LOCKOUT_MINUTES) + Duration::seconds(1));
        manager
            .change_pin(PIN, NEW_PIN)
            .await
            .expect("the change succeeds after the lock expires");
        assert!(!db_meta_next_path(directory.path()).exists());

        manager.lock().await.expect("lock");
        let old_outcome = manager.unlock(PIN).await.expect("old PIN outcome");
        assert!(!old_outcome.unlocked);
        let new_outcome = manager.unlock(NEW_PIN).await.expect("new PIN unlocks");
        assert!(new_outcome.unlocked);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn change_pin_keeps_the_journal_when_the_live_connection_is_closed() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let database = manager.database().await.expect("database");
        database.close().await.expect("close the live connection");

        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let mut pinned = LockState {
            failed_attempts: 2,
            locked_until: None,
            mac_b64: String::new(),
        };
        pinned.sign_mac(&TEST_PEPPER).expect("sign lock state");
        write_lock_state_atomic(&lock_state_path(directory.path()), &pinned, &TEST_PEPPER)
            .expect("write lock state");

        let error = manager
            .change_pin(PIN, NEW_PIN)
            .await
            .expect_err("a closed live connection must fail the rekey");
        assert_eq!(error.code, REKEY_FAILED);
        assert!(error.retryable);
        assert!(
            db_meta_next_path(directory.path()).exists(),
            "the journal must survive a real rekey failure"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("current db-meta"),
            current
        );
        let lock_state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        verify_lock_state(&lock_state, &TEST_PEPPER).expect("lock state MAC");
        assert_eq!(
            lock_state.failed_attempts, 0,
            "the reset must be durable before the rekey"
        );

        manager.lock().await.expect("lock");
        let outcome = manager.unlock(PIN).await.expect("old PIN still unlocks");
        assert!(outcome.unlocked);
        assert!(
            !db_meta_next_path(directory.path()).exists(),
            "unlocking with the old PIN removes the stale journal"
        );
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn change_pin_discards_a_journal_written_before_the_rekey() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let stale = current
            .with_fresh_salt(&TEST_PEPPER)
            .expect("stale db-meta");
        write_db_meta_next(directory.path(), &stale, &TEST_PEPPER).expect("write stale journal");

        manager
            .change_pin(PIN, NEW_PIN)
            .await
            .expect("the old PIN must clean the stale journal and rekey");
        assert!(!db_meta_next_path(directory.path()).exists());
        let promoted = read_db_meta(&db_meta_path(directory.path())).expect("promoted db-meta");
        verify_db_meta(&promoted, &TEST_PEPPER).expect("promoted db-meta MAC");
        assert_ne!(promoted, stale);

        manager.lock().await.expect("lock");
        let old_outcome = manager.unlock(PIN).await.expect("old PIN outcome");
        assert!(!old_outcome.unlocked);
        let new_outcome = manager.unlock(NEW_PIN).await.expect("new PIN unlocks");
        assert!(new_outcome.unlocked);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn change_pin_rejects_the_old_pin_for_a_rekeyed_database_and_keeps_the_journal() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let (current, next) = simulate_completed_rekey_before_promotion(&directory).await;

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager
            .unlock(NEW_PIN)
            .await
            .expect("unlock the rekeyed database");
        std::fs::write(
            db_meta_path(directory.path()),
            serde_json::to_vec(&current).expect("current db-meta"),
        )
        .expect("restore current db-meta");
        write_db_meta_next(directory.path(), &next, &TEST_PEPPER).expect("restore pending journal");

        let error = manager
            .change_pin(PIN, "112233")
            .await
            .expect_err("the old PIN must not open the rekeyed database");
        assert_eq!(error.code, DB_KEY_INVALID);
        let lock_state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        verify_lock_state(&lock_state, &TEST_PEPPER).expect("lock state MAC");
        assert_eq!(lock_state.failed_attempts, 1);
        assert!(
            db_meta_next_path(directory.path()).exists(),
            "the journal must remain the recovery record"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("current db-meta"),
            current
        );

        manager
            .change_pin(NEW_PIN, "112233")
            .await
            .expect("the new PIN resolves the journal and changes again");
        assert!(!db_meta_next_path(directory.path()).exists());

        manager.lock().await.expect("lock");
        let final_outcome = manager.unlock("112233").await.expect("final PIN unlocks");
        assert!(final_outcome.unlocked);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn change_pin_accepts_a_legacy_old_pin_outside_the_current_policy() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        let meta = meta();
        crate::metadata::write_db_meta_atomic(&db_meta_path(directory.path()), &meta, &TEST_PEPPER)
            .expect("write db-meta");
        let database = PosDatabase::open(
            &directory.path().join(DATABASE_FILE_NAME),
            key_for("12", &meta).as_slice(),
        )
        .await
        .expect("open legacy database");
        database.migrate().await.expect("migrate");
        database.close().await.expect("close database");

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let outcome = manager.unlock("12").await.expect("legacy PIN unlocks");
        assert!(outcome.unlocked);

        manager
            .change_pin("12", NEW_PIN)
            .await
            .expect("the old PIN format is not validated");
        manager.lock().await.expect("lock");
        let old_outcome = manager.unlock("12").await.expect("old PIN outcome");
        assert!(!old_outcome.unlocked);
        let new_outcome = manager.unlock(NEW_PIN).await.expect("new PIN unlocks");
        assert!(new_outcome.unlocked);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn lock_state_is_already_reset_when_a_crash_follows_journal_promotion() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;

        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let next = current.with_fresh_salt(&TEST_PEPPER).expect("next db-meta");

        let mut reset = LockState::default();
        reset.sign_mac(&TEST_PEPPER).expect("sign reset");
        write_lock_state_atomic(&lock_state_path(directory.path()), &reset, &TEST_PEPPER)
            .expect("write pre-journal reset");

        write_db_meta_next(directory.path(), &next, &TEST_PEPPER).expect("write journal");
        let database = open_database_with(&directory, &current, PIN).await;
        database
            .rekey(key_for(NEW_PIN, &next).as_slice())
            .await
            .expect("rekey database");
        database.close().await.expect("close database");
        promote_db_meta_next(directory.path(), &next, &TEST_PEPPER).expect("simulate promotion");
        assert!(!db_meta_next_path(directory.path()).exists());

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let outcome = manager
            .unlock(NEW_PIN)
            .await
            .expect("new PIN works after the simulated promotion crash");
        assert!(outcome.unlocked);
        assert_eq!(outcome.failed_attempts, 0);
        assert_eq!(outcome.attempts_remaining, MAX_UNLOCK_ATTEMPTS);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn change_pin_retries_after_a_rekey_completed_before_promotion() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let (current, next) = simulate_completed_rekey_before_promotion(&directory).await;

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager
            .unlock(NEW_PIN)
            .await
            .expect("unlock the rekeyed database");
        // Recreate the on-disk pre-promotion state while the live session keeps
        // the already-rekeyed connection, as after a failed promotion.
        std::fs::write(
            db_meta_path(directory.path()),
            serde_json::to_vec(&current).expect("current db-meta"),
        )
        .expect("restore current db-meta");
        write_db_meta_next(directory.path(), &next, &TEST_PEPPER).expect("restore pending journal");

        manager
            .change_pin(NEW_PIN, "112233")
            .await
            .expect("the retry must resolve the pending journal");
        assert!(
            !db_meta_next_path(directory.path()).exists(),
            "the retry must leave no journal"
        );
        let promoted = read_db_meta(&db_meta_path(directory.path())).expect("promoted db-meta");
        verify_db_meta(&promoted, &TEST_PEPPER).expect("promoted db-meta MAC");
        assert_ne!(promoted, next, "the retry must apply another fresh salt");

        manager.lock().await.expect("lock");
        let old_outcome = manager.unlock(PIN).await.expect("old PIN outcome");
        assert!(!old_outcome.unlocked);
        let new_outcome = manager
            .unlock(NEW_PIN)
            .await
            .expect("intermediate PIN outcome");
        assert!(!new_outcome.unlocked);
        let final_outcome = manager.unlock("112233").await.expect("retry PIN unlocks");
        assert!(final_outcome.unlocked);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn change_pin_persists_an_attempt_when_resolution_fails() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let next = current
            .with_fresh_salt(&TEST_PEPPER)
            .expect("stale journal");
        write_db_meta_next(directory.path(), &next, &TEST_PEPPER).expect("write stale journal");

        let error = manager
            .change_pin("000000", NEW_PIN)
            .await
            .expect_err("the wrong old PIN must fail during resolution");
        assert_eq!(error.code, DB_KEY_INVALID);
        assert!(
            db_meta_next_path(directory.path()).exists(),
            "a journal that neither key opens must be retained"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("db-meta"),
            current
        );
        let lock_state = read_lock_state(&lock_state_path(directory.path())).expect("lock state");
        verify_lock_state(&lock_state, &TEST_PEPPER).expect("lock state MAC");
        assert_eq!(
            lock_state.failed_attempts, 1,
            "resolution failure must persist one attempt"
        );
    }

    async fn simulate_completed_rekey_before_promotion(directory: &TempDir) -> (DbMeta, DbMeta) {
        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let database = open_database_with(directory, &current, PIN).await;
        seed_setting(&database, "probe.setting", "survives-crash").await;

        let next = current.with_fresh_salt(&TEST_PEPPER).expect("next db-meta");
        write_db_meta_next(directory.path(), &next, &TEST_PEPPER).expect("write journal");
        let next_key = key_for(NEW_PIN, &next);
        database
            .rekey(next_key.as_slice())
            .await
            .expect("rekey before the simulated crash");
        database.close().await.expect("close database");

        (current, next)
    }

    #[tokio::test]
    async fn finish_pin_change_keeps_the_journal_when_the_new_key_does_not_open() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let next = current.with_fresh_salt(&TEST_PEPPER).expect("next db-meta");
        write_db_meta_next(directory.path(), &next, &TEST_PEPPER).expect("write journal");

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let error = manager
            .finish_pin_change(&next, NEW_PIN, Ok(()))
            .await
            .expect_err("an unproven rekey must not promote");
        assert_eq!(error.code, REKEY_FAILED);
        assert!(error.retryable);
        assert!(
            error.message.contains("old PIN may still work"),
            "error message: {}",
            error.message
        );
        assert!(
            db_meta_next_path(directory.path()).exists(),
            "the journal must survive a failed key probe"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("current db-meta"),
            current,
            "a failed probe must not promote the journal"
        );

        let outcome = manager.unlock(PIN).await.expect("old PIN still works");
        assert!(outcome.unlocked);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn finish_pin_change_keeps_the_journal_when_rekey_reported_an_error() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let next = current.with_fresh_salt(&TEST_PEPPER).expect("next db-meta");
        write_db_meta_next(directory.path(), &next, &TEST_PEPPER).expect("write journal");
        let database = open_database_with(&directory, &current, PIN).await;
        database
            .rekey(key_for(NEW_PIN, &next).as_slice())
            .await
            .expect("apply the rekey");
        database.close().await.expect("close database");

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let error = manager
            .finish_pin_change(
                &next,
                NEW_PIN,
                Err(PosError::retryable(
                    DB_QUERY_FAILED,
                    "simulated rekey error",
                )),
            )
            .await
            .expect_err("a rekey error must never promote, even when the probe opens");
        assert_eq!(error.code, REKEY_FAILED);
        assert!(error.retryable);
        assert!(
            error.message.contains("new PIN may already be active"),
            "error message: {}",
            error.message
        );
        assert!(
            db_meta_next_path(directory.path()).exists(),
            "the journal is the recovery record after a rekey error"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("current db-meta"),
            current,
            "a rekey error must not promote the journal"
        );

        let resolved = manager
            .resolve_db_meta(NEW_PIN)
            .await
            .expect("recovery promotes the journal durably");
        assert_eq!(resolved, next);
        assert!(!db_meta_next_path(directory.path()).exists());
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("promoted db-meta"),
            next
        );

        let outcome = manager.unlock(NEW_PIN).await.expect("new PIN unlocks");
        assert!(outcome.unlocked);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn finish_pin_change_returns_retryable_rekey_failed_when_rekey_fails() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let next = current.with_fresh_salt(&TEST_PEPPER).expect("next db-meta");
        write_db_meta_next(directory.path(), &next, &TEST_PEPPER).expect("write journal");

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let error = manager
            .finish_pin_change(
                &next,
                NEW_PIN,
                Err(PosError::retryable(
                    DB_QUERY_FAILED,
                    "simulated rekey error",
                )),
            )
            .await
            .expect_err("a rekey failure must not promote");
        assert_eq!(error.code, REKEY_FAILED);
        assert!(
            error.retryable,
            "retryability is required while the journal is retained"
        );
        assert!(db_meta_next_path(directory.path()).exists());
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("current db-meta"),
            current
        );

        let outcome = manager.unlock(PIN).await.expect("old PIN still works");
        assert!(outcome.unlocked);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn finish_pin_change_propagates_non_key_probe_errors() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let next = current.with_fresh_salt(&TEST_PEPPER).expect("next db-meta");
        write_db_meta_next(directory.path(), &next, &TEST_PEPPER).expect("write journal");
        let database = open_database_with(&directory, &current, PIN).await;
        database
            .rekey(key_for(NEW_PIN, &next).as_slice())
            .await
            .expect("rekey database");
        let future_version = crate::db::SUPPORTED_SCHEMA_VERSION + 1;
        database
            .connection()
            .call(move |connection| connection.pragma_update(None, "user_version", future_version))
            .await
            .expect("set future schema version");
        database.close().await.expect("close database");

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let error = manager
            .finish_pin_change(&next, NEW_PIN, Ok(()))
            .await
            .expect_err("schema-too-new must propagate");
        assert_eq!(error.code, crate::error::DB_SCHEMA_TOO_NEW);
        assert!(
            db_meta_next_path(directory.path()).exists(),
            "non-key probe errors must not promote the journal"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("current db-meta"),
            current
        );
    }

    #[tokio::test]
    async fn resolve_db_meta_promotes_the_journal_after_a_crash_between_rekey_and_promotion() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let (current, next) = simulate_completed_rekey_before_promotion(&directory).await;

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let resolved = manager
            .resolve_db_meta(NEW_PIN)
            .await
            .expect("resolve the rekeyed journal");
        assert_eq!(resolved, next);
        assert!(!db_meta_next_path(directory.path()).exists());
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("promoted db-meta"),
            next
        );

        let outcome = manager.unlock(NEW_PIN).await.expect("unlock new PIN");
        assert!(outcome.unlocked);
        let database = manager.database().await.expect("database");
        assert_eq!(
            read_setting(&database, "probe.setting").await,
            "survives-crash"
        );
        drop(database);
        manager.lock().await.expect("lock");

        let old_outcome = manager.unlock(PIN).await.expect("old PIN outcome");
        assert!(!old_outcome.unlocked, "the old PIN must fail");
        assert!(
            !db_meta_next_path(directory.path()).exists(),
            "the promoted journal must stay gone"
        );

        let error = PosDatabase::open_existing(
            &directory.path().join(DATABASE_FILE_NAME),
            key_for(PIN, &current).as_slice(),
        )
        .await
        .expect_err("the old key must not open the rekeyed database");
        assert_eq!(error.code, DB_KEY_INVALID);
    }

    #[tokio::test]
    async fn resolve_db_meta_leaves_the_journal_when_neither_key_opens() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let (current, _next) = simulate_completed_rekey_before_promotion(&directory).await;

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let error = manager
            .resolve_db_meta("999999")
            .await
            .expect_err("a PIN that opens neither key must fail closed");
        assert_eq!(error.code, DB_KEY_INVALID);
        assert!(
            db_meta_next_path(directory.path()).exists(),
            "the journal may be the only record of the rekeyed database's key"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("current db-meta"),
            current,
            "failing closed must not promote the journal"
        );

        let outcome = manager.unlock("999999").await.expect("wrong PIN outcome");
        assert!(!outcome.unlocked);
        assert_eq!(
            outcome.failed_attempts, 1,
            "a failed resolution must record exactly one attempt"
        );
        assert!(db_meta_next_path(directory.path()).exists());
    }

    #[tokio::test]
    async fn unlock_after_a_rekey_crash_uses_the_new_pin_and_promotes_the_journal() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let (_current, next) = simulate_completed_rekey_before_promotion(&directory).await;

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let outcome = manager.unlock(NEW_PIN).await.expect("unlock new PIN");
        assert!(outcome.unlocked);
        assert!(
            !db_meta_next_path(directory.path()).exists(),
            "unlock must promote the rekeyed journal"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("promoted db-meta"),
            next
        );

        let database = manager.database().await.expect("database");
        assert_eq!(
            read_setting(&database, "probe.setting").await,
            "survives-crash"
        );
        drop(database);
        manager.lock().await.expect("lock");

        let old_outcome = manager.unlock(PIN).await.expect("old PIN outcome");
        assert!(!old_outcome.unlocked, "the old PIN must fail");
    }

    #[tokio::test]
    async fn unlock_discards_a_journal_written_before_the_rekey() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;

        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let database = open_database_with(&directory, &current, PIN).await;
        seed_setting(&database, "probe.setting", "survives-stale-journal").await;
        let next = current.with_fresh_salt(&TEST_PEPPER).expect("next db-meta");
        write_db_meta_next(directory.path(), &next, &TEST_PEPPER).expect("write journal");
        database.close().await.expect("close database");

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let outcome = manager.unlock(PIN).await.expect("old PIN unlocks");
        assert!(outcome.unlocked);
        assert!(
            !db_meta_next_path(directory.path()).exists(),
            "the stale journal must be removed"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("current db-meta"),
            current
        );

        let database = manager.database().await.expect("database");
        assert_eq!(
            read_setting(&database, "probe.setting").await,
            "survives-stale-journal"
        );
        drop(database);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn tampered_journal_bytes_are_never_trusted() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;

        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let database = open_database_with(&directory, &current, PIN).await;
        seed_setting(&database, "probe.setting", "survives-tampered-journal").await;
        database.close().await.expect("close database");
        std::fs::write(db_meta_next_path(directory.path()), b"not a db-meta")
            .expect("write invalid journal");

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let outcome = manager.unlock(PIN).await.expect("old PIN unlocks");
        assert!(outcome.unlocked);
        assert!(
            !db_meta_next_path(directory.path()).exists(),
            "invalid journal bytes must be cleaned up, never promoted"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("current db-meta"),
            current
        );

        let database = manager.database().await.expect("database");
        assert_eq!(
            read_setting(&database, "probe.setting").await,
            "survives-tampered-journal"
        );
        drop(database);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn tampered_journal_with_a_bad_mac_fails_closed_for_a_wrong_pin() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;

        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let mut tampered = current
            .with_fresh_salt(&TEST_PEPPER)
            .expect("fresh-salt journal");
        tampered.iterations += 1;
        std::fs::write(
            db_meta_next_path(directory.path()),
            serde_json::to_vec(&tampered).expect("serialize tampered journal"),
        )
        .expect("write tampered journal");

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let wrong = manager.unlock("000000").await.expect("wrong PIN outcome");
        assert!(!wrong.unlocked);
        assert_eq!(wrong.failed_attempts, 1);
        assert!(
            db_meta_next_path(directory.path()).exists(),
            "failing closed must not delete the journal"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("current db-meta"),
            current,
            "a tampered journal must never be promoted"
        );

        let outcome = manager.unlock(PIN).await.expect("right PIN unlocks");
        assert!(outcome.unlocked);
        assert!(
            !db_meta_next_path(directory.path()).exists(),
            "a valid current key must clean up the tampered journal"
        );
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn resolve_db_meta_does_not_probe_without_a_journal() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        std::fs::remove_file(directory.path().join(DATABASE_FILE_NAME))
            .expect("remove database file");

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let meta = manager
            .resolve_db_meta(PIN)
            .await
            .expect("resolution without a journal only reads db-meta");
        assert_eq!(
            meta,
            read_db_meta(&db_meta_path(directory.path())).expect("db-meta")
        );

        let error = manager
            .unlock(PIN)
            .await
            .expect_err("the missing database must be reported by unlock");
        assert_eq!(error.code, DB_MISSING);
    }

    #[tokio::test]
    async fn resolve_db_meta_propagates_non_key_probe_errors() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;

        let current = read_db_meta(&db_meta_path(directory.path())).expect("current db-meta");
        let next = current.with_fresh_salt(&TEST_PEPPER).expect("next db-meta");
        write_db_meta_next(directory.path(), &next, &TEST_PEPPER).expect("write journal");

        let database = open_database_with(&directory, &current, PIN).await;
        database
            .rekey(key_for(NEW_PIN, &next).as_slice())
            .await
            .expect("rekey database");
        let future_version = crate::db::SUPPORTED_SCHEMA_VERSION + 1;
        database
            .connection()
            .call(move |connection| connection.pragma_update(None, "user_version", future_version))
            .await
            .expect("set future schema version");
        database.close().await.expect("close database");

        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let error = manager
            .resolve_db_meta(NEW_PIN)
            .await
            .expect_err("schema-too-new must propagate");
        assert_eq!(error.code, crate::error::DB_SCHEMA_TOO_NEW);
        assert!(
            db_meta_next_path(directory.path()).exists(),
            "non-key errors must not promote the journal"
        );
        assert_eq!(
            read_db_meta(&db_meta_path(directory.path())).expect("current db-meta"),
            current
        );
    }

    #[tokio::test]
    async fn lock_closes_the_database_and_rejects_session_access() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);

        assert!(manager.unlock(PIN).await.expect("unlock").unlocked);
        assert!(manager.is_unlocked().await);
        let database = manager.database().await.expect("database while unlocked");
        database.close().await.expect("close test handle");

        manager.lock().await.expect("lock");
        assert!(!manager.is_unlocked().await);
        for error in [
            manager.database().await.expect_err("database after lock"),
            manager.auth_state().await.expect_err("auth after lock"),
            manager.access_token().await.expect_err("token after lock"),
        ] {
            assert_eq!(error.code, SESSION_LOCKED);
        }
        manager.lock().await.expect("lock is idempotent");
    }

    #[tokio::test]
    async fn login_signs_the_username_and_stores_durable_tokens_only() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Login", active_login_body()).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let outcome = manager
            .login("owner", "admin-password")
            .await
            .expect("login");
        assert!(outcome.tokens_issued);
        assert_eq!(outcome.user_id.as_deref(), Some("user-1"));
        assert_eq!(outcome.device_status, DeviceStatusView::Active);
        assert_eq!(outcome.access_expires_at.as_deref(), Some(ACCESS_EXPIRES));

        let requests = server.received_requests().await.expect("requests");
        let login = request_for(&requests, "Login");
        assert_signed(login, DeviceOperation::Login, "owner");
        assert!(login.headers.get("authorization").is_none());
        assert!(login.headers.get("x-offline-token").is_none());
        let input = body(login)["variables"]["input"].clone();
        assert_eq!(input["username"], "owner");
        assert_eq!(input["password"], "admin-password");

        let stored = stored_auth(&manager).await;
        assert_eq!(stored.user_id.as_deref(), Some("user-1"));
        assert_eq!(
            stored.refresh_token.as_ref().map(|token| token.as_str()),
            Some("refresh-1")
        );
        assert_eq!(
            stored.offline_token.as_ref().map(|token| token.as_str()),
            Some("offline-1")
        );
        assert!(
            stored.access_token.is_none(),
            "access tokens must stay in memory, not in auth_state"
        );
        assert_eq!(stored.key_set, key_set());
        assert_eq!(stored.server_time.as_deref(), Some(SERVER_TIME));
        assert_eq!(
            manager
                .access_token()
                .await
                .expect("access token")
                .as_ref()
                .map(|token| token.as_str()),
            Some("access-1")
        );

        let database = manager.database().await.expect("database");
        let meta = Repositories::new(&database)
            .meta
            .load_meta()
            .await
            .expect("meta");
        assert_eq!(meta.device_status, Some(DeviceStatus::Active));
        drop(database);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn pending_login_returns_and_stores_no_tokens() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Login", pending_login_body()).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let outcome = manager
            .login("owner", "secret")
            .await
            .expect("pending login");
        assert!(!outcome.tokens_issued);
        assert_eq!(outcome.device_status, DeviceStatusView::Pending);
        assert!(manager.access_token().await.expect("token").is_none());
        assert!(manager.auth_state().await.expect("auth state").is_none());

        let database = manager.database().await.expect("database");
        let meta = Repositories::new(&database)
            .meta
            .load_meta()
            .await
            .expect("meta");
        assert_eq!(meta.device_status, Some(DeviceStatus::Pending));
        drop(database);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn pending_login_clears_a_prior_session_and_offline_authorization() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Login", pending_login_body()).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(
            &directory,
            Some(auth_state("refresh-old", "offline-old", key_set())),
        )
        .await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let outcome = manager
            .login("owner", "secret")
            .await
            .expect("pending login");
        assert!(!outcome.tokens_issued);
        assert_eq!(outcome.device_status, DeviceStatusView::Pending);
        assert!(
            manager.auth_state().await.expect("auth state").is_none(),
            "PENDING must clear a prior inactive session"
        );
        assert!(manager.access_token().await.expect("access").is_none());
        assert!(
            manager
                .offline_token()
                .await
                .expect("offline token")
                .is_none(),
            "PENDING must not authorize cached offline tokens"
        );
        let view = manager.view().await;
        assert!(!view.has_access_token);
        assert!(!view.has_refresh_token);
        assert!(!view.has_offline_token);
        assert_eq!(view.device_status.as_deref(), Some("PENDING"));

        let database = manager.database().await.expect("database");
        let meta = Repositories::new(&database)
            .meta
            .load_meta()
            .await
            .expect("meta");
        assert_eq!(meta.device_status, Some(DeviceStatus::Pending));
        drop(database);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn revoked_device_maps_to_blocked() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql_error(&server, "Login", DEVICE_REVOKED, 200).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let error = manager
            .login("owner", "secret")
            .await
            .expect_err("revoked device");
        assert_eq!(error.code, BLOCKED);
        assert!(!error.retryable);
        assert!(manager.access_token().await.expect("token").is_none());
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn revoked_error_clears_prior_tokens_and_persists_revoked_status() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql_error(&server, "Login", DEVICE_REVOKED, 200).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(
            &directory,
            Some(auth_state("refresh-old", "offline-old", key_set())),
        )
        .await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let error = manager
            .login("owner", "secret")
            .await
            .expect_err("revoked device");
        assert_eq!(error.code, BLOCKED);
        assert!(manager.auth_state().await.expect("auth state").is_none());
        assert!(manager.access_token().await.expect("access").is_none());
        assert!(manager.offline_token().await.expect("offline").is_none());

        let database = manager.database().await.expect("database");
        let meta = Repositories::new(&database)
            .meta
            .load_meta()
            .await
            .expect("meta");
        assert_eq!(meta.device_status, Some(DeviceStatus::Revoked));
        drop(database);
        let view = manager.view().await;
        assert_eq!(view.device_status.as_deref(), Some("REVOKED"));
        assert!(!view.has_refresh_token);
        assert!(!view.has_offline_token);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn user_disabled_error_clears_prior_tokens() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql_error(&server, "Login", USER_DISABLED, 200).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(
            &directory,
            Some(auth_state("refresh-old", "offline-old", key_set())),
        )
        .await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let error = manager
            .login("owner", "secret")
            .await
            .expect_err("disabled account");
        assert_eq!(error.code, BLOCKED);
        assert!(manager.auth_state().await.expect("auth state").is_none());
        assert!(manager.access_token().await.expect("access").is_none());

        let database = manager.database().await.expect("database");
        let meta = Repositories::new(&database)
            .meta
            .load_meta()
            .await
            .expect("meta");
        assert_eq!(
            meta.device_status,
            Some(DeviceStatus::Active),
            "a disabled account must not mark the device revoked"
        );
        drop(database);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn login_never_forwards_an_existing_bearer() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Login", active_login_body()).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");
        manager.login("owner", "secret").await.expect("first login");
        manager
            .login("owner", "secret")
            .await
            .expect("second login");

        let requests = server.received_requests().await.expect("requests");
        let logins = requests_for(&requests, "Login");
        assert_eq!(logins.len(), 2);
        for login in logins {
            assert!(
                login.headers.get("authorization").is_none(),
                "login must not forward a bearer token"
            );
        }
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn session_view_is_sanitized_for_ipc() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Login", active_login_body()).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");
        manager.login("owner", "secret").await.expect("login");

        let view = manager.view().await;
        assert!(view.unlocked);
        assert_eq!(view.user_id.as_deref(), Some("user-1"));
        assert_eq!(view.device_id.as_deref(), Some(DEVICE_ID));
        assert_eq!(view.device_status.as_deref(), Some("ACTIVE"));
        assert_eq!(view.access_expires_at.as_deref(), Some(ACCESS_EXPIRES));
        assert_eq!(view.refresh_expires_at.as_deref(), Some(REFRESH_EXPIRES));
        assert_eq!(view.offline_expires_at.as_deref(), Some(OFFLINE_EXPIRES));
        assert_eq!(view.grace_until.as_deref(), Some(GRACE_UNTIL));
        assert_eq!(view.server_time.as_deref(), Some(SERVER_TIME));
        assert!(view.has_access_token);
        assert!(view.has_refresh_token);
        assert!(view.has_offline_token);

        let rendered = format!("{view:?}");
        let json = serde_json::to_string(&view).expect("serialize view");
        for secret in ["access-1", "refresh-1", "offline-1"] {
            assert!(!rendered.contains(secret), "view debug leaked {secret}");
            assert!(!json.contains(secret), "view JSON leaked {secret}");
        }

        manager.lock().await.expect("lock");
        let locked = manager.view().await;
        assert!(!locked.unlocked);
        assert!(locked.user_id.is_none());
        assert!(!locked.has_access_token);
        assert!(!locked.has_refresh_token);
        assert!(!locked.has_offline_token);
    }

    #[tokio::test]
    async fn server_clock_skew_is_surfaced_as_clock_skew() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql_error(&server, "Login", CLOCK_SKEW, 200).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let error = manager
            .login("owner", "secret")
            .await
            .expect_err("clock skew");
        assert_eq!(error.code, CLOCK_SKEW);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn refresh_rotates_and_stores_the_new_offline_token() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Login", active_login_body()).await;
        mount_graphql(&server, "Refresh", refresh_body()).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");
        manager.login("owner", "secret").await.expect("login");

        let outcome = manager.refresh().await.expect("refresh");
        assert!(outcome.tokens_issued);

        let requests = server.received_requests().await.expect("requests");
        let refresh = request_for(&requests, "Refresh");
        assert_signed(refresh, DeviceOperation::Refresh, "refresh-1");
        assert_eq!(
            body(refresh)["variables"]["input"]["refreshToken"],
            "refresh-1"
        );

        let stored = stored_auth(&manager).await;
        assert_eq!(
            stored.refresh_token.as_ref().map(|token| token.as_str()),
            Some("refresh-2")
        );
        assert_eq!(
            stored.offline_token.as_ref().map(|token| token.as_str()),
            Some("offline-2"),
            "TAURI refresh must store the rotated offline token"
        );
        assert_eq!(
            manager
                .access_token()
                .await
                .expect("access")
                .as_ref()
                .map(|token| token.as_str()),
            Some("access-2")
        );
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn refresh_without_a_rotated_offline_token_clears_the_previous_one() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Refresh", refresh_body_without_offline()).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(
            &directory,
            Some(auth_state("refresh-old", "offline-old", key_set())),
        )
        .await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        manager.refresh().await.expect("refresh");

        let stored = stored_auth(&manager).await;
        assert!(
            stored.offline_token.is_none(),
            "refresh rotation must not keep an offline token the server did not reissue"
        );
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn refresh_without_a_stored_token_requires_authentication() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let error = manager.refresh().await.expect_err("no refresh token");
        assert_eq!(error.code, AUTH_REQUIRED);
        let requests = server.received_requests().await.expect("requests");
        assert!(
            requests.is_empty(),
            "refresh without a token must not call the API"
        );
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn upgrade_sends_the_offline_token_header_and_stores_rotation() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(
            &server,
            "UpgradeOfflineSession",
            upgrade_body(Some("offline-3")),
        )
        .await;
        let directory = TempDir::new().expect("temp dir");
        create_store(
            &directory,
            Some(auth_state("refresh-old", "offline-old", key_set())),
        )
        .await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let outcome = manager
            .upgrade("owner", "admin-password")
            .await
            .expect("upgrade");
        assert!(outcome.tokens_issued);

        let requests = server.received_requests().await.expect("requests");
        let upgrade = request_for(&requests, "UpgradeOfflineSession");
        assert_signed(
            upgrade,
            DeviceOperation::UpgradeOfflineSession,
            "offline-old",
        );
        assert_eq!(header(upgrade, "x-offline-token"), "offline-old");
        let input = body(upgrade)["variables"]["input"].clone();
        assert_eq!(input["username"], "owner");
        assert_eq!(input["password"], "admin-password");

        let stored = stored_auth(&manager).await;
        assert_eq!(
            stored.refresh_token.as_ref().map(|token| token.as_str()),
            Some("refresh-3")
        );
        assert_eq!(
            stored.offline_token.as_ref().map(|token| token.as_str()),
            Some("offline-3")
        );
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn grace_only_upgrade_keeps_the_existing_offline_token() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "UpgradeOfflineSession", upgrade_body(None)).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(
            &directory,
            Some(auth_state("refresh-old", "offline-old", key_set())),
        )
        .await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        manager
            .upgrade("owner", "admin-password")
            .await
            .expect("balanced upgrade");

        let stored = stored_auth(&manager).await;
        assert_eq!(
            stored.offline_token.as_ref().map(|token| token.as_str()),
            Some("offline-old"),
            "a grace-only upgrade must not drop the usable offline token"
        );
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn logout_clears_local_tokens_after_revoking_the_session() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Login", active_login_body()).await;
        mount_graphql(&server, "Logout", json!({"data": {"logout": true}})).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");
        manager.login("owner", "secret").await.expect("login");

        manager.logout().await.expect("logout");

        let requests = server.received_requests().await.expect("requests");
        let logout = request_for(&requests, "Logout");
        assert_eq!(header(logout, "authorization"), "Bearer access-1");
        assert!(logout.headers.get("x-nonce").is_none());
        let logged_out = body(logout);
        assert_eq!(logged_out["operationName"], "Logout");

        let stored = stored_auth(&manager).await;
        assert!(stored.access_token.is_none());
        assert!(stored.refresh_token.is_none());
        assert!(stored.offline_token.is_none());
        assert!(manager.access_token().await.expect("access").is_none());
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn logout_keeps_local_tokens_when_server_revocation_fails() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Login", active_login_body()).await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_partial_json(json!({"operationName": "Logout"})))
            .respond_with(ResponseTemplate::new(503))
            .mount(&server)
            .await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");
        manager.login("owner", "secret").await.expect("login");

        let error = manager.logout().await.expect_err("server unavailable");
        assert_eq!(error.code, API_UNAVAILABLE);
        assert!(error.retryable);

        let stored = stored_auth(&manager).await;
        assert_eq!(
            stored.refresh_token.as_ref().map(|token| token.as_str()),
            Some("refresh-1"),
            "failed revocation must keep the refresh token for retry"
        );
        assert_eq!(
            stored.offline_token.as_ref().map(|token| token.as_str()),
            Some("offline-1"),
            "failed revocation must keep the offline token for retry"
        );
        assert_eq!(
            manager
                .access_token()
                .await
                .expect("access")
                .as_ref()
                .map(|token| token.as_str()),
            Some("access-1")
        );
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn logout_after_restart_refreshes_before_revoking() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Refresh", refresh_body()).await;
        mount_graphql(&server, "Logout", json!({"data": {"logout": true}})).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(
            &directory,
            Some(auth_state("refresh-old", "offline-old", key_set())),
        )
        .await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");
        assert!(
            manager.access_token().await.expect("access").is_none(),
            "access tokens do not survive a restart"
        );

        manager.logout().await.expect("logout");

        let requests = server.received_requests().await.expect("requests");
        let refresh = request_for(&requests, "Refresh");
        assert_signed(refresh, DeviceOperation::Refresh, "refresh-old");
        let logout = request_for(&requests, "Logout");
        assert_eq!(
            header(logout, "authorization"),
            "Bearer access-2",
            "logout must use the access token obtained by refresh"
        );

        let stored = stored_auth(&manager).await;
        assert!(stored.refresh_token.is_none());
        assert!(stored.offline_token.is_none());
        assert!(manager.access_token().await.expect("access").is_none());
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn logout_with_an_expired_access_token_refreshes_and_retries() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Login", active_login_body()).await;
        mount_graphql(&server, "Refresh", refresh_body()).await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_partial_json(json!({"operationName": "Logout"})))
            .respond_with(ResponseTemplate::new(401).set_body_json(json!({
                "data": null,
                "errors": [{
                    "message": "Sesi berakhir.",
                    "extensions": {"code": "UNAUTHENTICATED"}
                }]
            })))
            .up_to_n_times(1)
            .with_priority(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_partial_json(json!({"operationName": "Logout"})))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"data": {"logout": true}})),
            )
            .with_priority(2)
            .mount(&server)
            .await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");
        manager.login("owner", "secret").await.expect("login");

        manager.logout().await.expect("logout after refresh retry");

        let requests = server.received_requests().await.expect("requests");
        let logout_requests = requests_for(&requests, "Logout");
        assert_eq!(logout_requests.len(), 2);
        assert_eq!(
            header(logout_requests[0], "authorization"),
            "Bearer access-1"
        );
        assert_eq!(
            header(logout_requests[1], "authorization"),
            "Bearer access-2"
        );
        assert_eq!(
            requests_for(&requests, "Refresh").len(),
            1,
            "the expired bearer must trigger exactly one refresh"
        );

        let stored = stored_auth(&manager).await;
        assert!(stored.refresh_token.is_none());
        assert!(stored.offline_token.is_none());
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn logout_refresh_failure_keeps_tokens_for_retry() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql_error(&server, "Refresh", UNAUTHENTICATED, 200).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(
            &directory,
            Some(auth_state("refresh-old", "offline-old", key_set())),
        )
        .await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let error = manager.logout().await.expect_err("refresh failed");
        assert_eq!(error.code, LOGOUT_PENDING);
        assert!(error.retryable);

        let stored = stored_auth(&manager).await;
        assert_eq!(
            stored.refresh_token.as_ref().map(|token| token.as_str()),
            Some("refresh-old")
        );
        assert_eq!(
            stored.offline_token.as_ref().map(|token| token.as_str()),
            Some("offline-old")
        );
        let requests = server.received_requests().await.expect("requests");
        assert!(
            requests_for(&requests, "Logout").is_empty(),
            "logout must not be sent without a server-revocable session"
        );
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn logout_successful_retry_clears_tokens() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Login", active_login_body()).await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_partial_json(json!({"operationName": "Logout"})))
            .respond_with(ResponseTemplate::new(503))
            .up_to_n_times(1)
            .with_priority(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_partial_json(json!({"operationName": "Logout"})))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"data": {"logout": true}})),
            )
            .with_priority(2)
            .mount(&server)
            .await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");
        manager.login("owner", "secret").await.expect("login");

        let error = manager.logout().await.expect_err("first attempt fails");
        assert_eq!(error.code, API_UNAVAILABLE);
        assert!(
            manager
                .auth_state()
                .await
                .expect("auth state")
                .expect("still authenticated")
                .refresh_token
                .is_some()
        );

        manager.logout().await.expect("retry succeeds");
        let stored = stored_auth(&manager).await;
        assert!(stored.refresh_token.is_none());
        assert!(stored.offline_token.is_none());
        assert!(manager.access_token().await.expect("access").is_none());
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn rotate_key_signs_with_the_old_key_and_persists_the_new_key() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Login", active_login_body()).await;
        mount_graphql(
            &server,
            "RotateDeviceKey",
            json!({"data": {"rotateDeviceKey": {
                "id": DEVICE_ID,
                "name": "Kasir Depan",
                "platform": "TAURI",
                "status": "ACTIVE"
            }}}),
        )
        .await;
        mount_graphql(&server, "Refresh", refresh_body()).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");
        manager.login("owner", "secret").await.expect("login");

        let rotated = manager.rotate_key().await.expect("rotate");
        assert_ne!(rotated.key_id, KEY_ID);
        assert_eq!(rotated.public_key_b64.len(), 43);

        let requests = server.received_requests().await.expect("requests");
        let rotate = request_for(&requests, "RotateDeviceKey");
        let payload = format!("{}:{}", rotated.key_id, rotated.public_key_b64);
        assert_signed(rotate, DeviceOperation::RotateDeviceKey, &payload);
        assert_eq!(header(rotate, "authorization"), "Bearer access-1");
        let input = body(rotate)["variables"]["input"].clone();
        assert_eq!(input["deviceId"], DEVICE_ID);
        assert_eq!(input["keyId"], rotated.key_id);
        assert_eq!(input["publicKey"], rotated.public_key_b64);

        let database = manager.database().await.expect("database");
        let (status, accepted_until): (String, Option<String>) = database
            .connection()
            .call(move |connection| {
                connection.query_row(
                    "SELECT status, accepted_until FROM device_keys WHERE key_id = ?1",
                    params![KEY_ID],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
            })
            .await
            .expect("old key row");
        assert_eq!(status, "RETIRED");
        let accepted_until =
            DateTime::parse_from_rfc3339(accepted_until.as_deref().expect("accepted until"))
                .expect("timestamp")
                .with_timezone(&Utc);
        assert_eq!(
            accepted_until,
            clock.now() + Duration::days(RETIRED_KEY_WINDOW_DAYS)
        );

        let (new_status, device_id): (String, Option<String>) = database
            .connection()
            .call({
                let key_id = rotated.key_id.clone();
                move |connection| {
                    connection.query_row(
                        "SELECT status, device_id FROM device_keys WHERE key_id = ?1",
                        params![key_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                }
            })
            .await
            .expect("new key row");
        assert_eq!(new_status, "ACTIVE");
        assert_eq!(device_id.as_deref(), Some(DEVICE_ID));
        drop(database);

        manager.refresh().await.expect("refresh after rotation");
        let requests = server.received_requests().await.expect("requests");
        let refresh = request_for(&requests, "Refresh");
        let canonical = nonce::canonical_signature(
            DeviceOperation::Refresh,
            DEVICE_ID,
            &rotated.key_id,
            NONCE,
            "2026-12-09T10:00:00Z",
            "refresh-1",
        );
        let signature = header(refresh, "x-device-signature");
        crate::crypto::verify_ed25519(
            &crate::crypto::verifying_key_from_b64(&rotated.public_key_b64)
                .expect("rotated public key"),
            canonical.as_bytes(),
            signature.strip_prefix("v1:").expect("v1 prefix"),
        )
        .expect("requests must use the rotated key");
        manager.lock().await.expect("lock");
    }

    #[test]
    fn offline_token_verification_uses_the_cached_key_set() {
        let token = sign_offline(PASETO_SEED, &offline_claims(PASETO_KID));
        let now = Utc.with_ymd_and_hms(2026, 12, 10, 10, 0, 0).unwrap();

        let verified =
            verify_offline_token(&token, &key_set(), DEVICE_ID, now).expect("valid token");
        assert_eq!(verified.state, OfflineTokenState::Valid);
        assert_eq!(verified.claims.kid, PASETO_KID);
        assert_eq!(verified.claims.device_id, DEVICE_ID);

        let other_only = vec![json!({
            "alg": "Ed25519",
            "kid": "paseto-other",
            "publicKey": paseto_public_key(PASETO_OTHER_SEED),
        })];
        assert_eq!(
            verify_offline_token(&token, &other_only, DEVICE_ID, now)
                .expect_err("unknown kid")
                .code,
            INVALID_SIGNATURE
        );

        let wrong_key = vec![json!({
            "alg": "Ed25519",
            "kid": PASETO_KID,
            "publicKey": paseto_public_key(PASETO_OTHER_SEED),
        })];
        assert_eq!(
            verify_offline_token(&token, &wrong_key, DEVICE_ID, now)
                .expect_err("wrong key")
                .code,
            INVALID_SIGNATURE
        );

        assert_eq!(
            verify_offline_token(&token, &key_set(), "other-device", now)
                .expect_err("other device")
                .code,
            INVALID_SIGNATURE
        );

        let mut tampered = token.into_bytes();
        let last = tampered.len() - 1;
        tampered[last] = if tampered[last] == b'A' { b'B' } else { b'A' };
        let tampered = String::from_utf8(tampered).expect("utf8 token");
        assert_eq!(
            verify_offline_token(&tampered, &key_set(), DEVICE_ID, now)
                .expect_err("tampered token")
                .code,
            INVALID_SIGNATURE
        );
    }

    #[test]
    fn offline_token_verification_handles_expiry_and_clock_skew() {
        let token = sign_offline(PASETO_SEED, &offline_claims(PASETO_KID));
        let before_expiry = Utc.with_ymd_and_hms(2026, 12, 16, 9, 59, 59).unwrap();
        let grace = Utc.with_ymd_and_hms(2026, 12, 16, 10, 0, 1).unwrap();
        assert_eq!(
            verify_offline_token(&token, &key_set(), DEVICE_ID, before_expiry)
                .expect("valid")
                .state,
            OfflineTokenState::Valid
        );
        assert_eq!(
            verify_offline_token(&token, &key_set(), DEVICE_ID, grace)
                .expect("grace")
                .state,
            OfflineTokenState::Grace
        );

        let expired = Utc.with_ymd_and_hms(2026, 12, 23, 10, 0, 1).unwrap();
        assert_eq!(
            verify_offline_token(&token, &key_set(), DEVICE_ID, expired)
                .expect_err("grace expired")
                .code,
            GRACE_EXPIRED
        );

        let skewed = Utc.with_ymd_and_hms(2026, 12, 9, 9, 53, 59).unwrap();
        assert_eq!(
            verify_offline_token(&token, &key_set(), DEVICE_ID, skewed)
                .expect_err("future issue time")
                .code,
            CLOCK_SKEW
        );
    }

    #[tokio::test]
    async fn session_offline_token_loads_the_cached_key_set() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        let token = sign_offline(PASETO_SEED, &offline_claims(PASETO_KID));
        create_store(
            &directory,
            Some(auth_state("refresh-old", &token, key_set())),
        )
        .await;
        let clock = TestClock::new();
        clock.advance(Duration::days(1));
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let verified = manager
            .offline_token()
            .await
            .expect("offline token")
            .expect("offline token exists");
        assert_eq!(verified.state, OfflineTokenState::Valid);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn offline_token_requires_an_active_device_status() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        let token = sign_offline(PASETO_SEED, &offline_claims(PASETO_KID));
        create_store(
            &directory,
            Some(auth_state("refresh-old", &token, key_set())),
        )
        .await;
        set_stored_device_status(&directory, DeviceStatus::Pending).await;
        let clock = TestClock::new();
        clock.advance(Duration::days(1));
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        assert!(
            manager
                .offline_token()
                .await
                .expect("offline token")
                .is_none(),
            "a PENDING device must not use a cached offline token"
        );

        let database = manager.database().await.expect("database");
        Repositories::new(&database)
            .meta
            .set_device_state(Some(DEVICE_ID), Some(DeviceStatus::Active), SERVER_TIME)
            .await
            .expect("reactivate device");
        drop(database);

        let verified = manager
            .offline_token()
            .await
            .expect("offline token")
            .expect("active device token");
        assert_eq!(verified.state, OfflineTokenState::Valid);
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn session_offline_token_absent_returns_none() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        assert!(
            manager
                .offline_token()
                .await
                .expect("offline token")
                .is_none()
        );
        manager.lock().await.expect("lock");
    }

    #[tokio::test]
    async fn login_never_logs_passwords_or_tokens() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_graphql(&server, "Login", active_login_body()).await;
        let directory = TempDir::new().expect("temp dir");
        create_store(&directory, None).await;
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        manager.unlock(PIN).await.expect("unlock");

        let canonical = nonce::canonical_signature(
            DeviceOperation::Login,
            DEVICE_ID,
            KEY_ID,
            NONCE,
            "2026-12-09T10:00:00Z",
            "owner",
        );
        let signature = device_key().sign_header(canonical.as_bytes());
        let capture = LogCapture::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_ansi(false)
            .with_max_level(tracing::Level::DEBUG)
            .finish();
        let _guard = tracing::subscriber::set_default(subscriber);

        manager
            .login("owner", "admin-password")
            .await
            .expect("login");

        let logs = capture.contents();
        assert!(logs.contains("GraphQL request completed"), "logs: {logs}");
        for secret in [
            "admin-password",
            "access-1",
            "refresh-1",
            "offline-1",
            "nonce-1",
            signature.as_str(),
        ] {
            assert!(!logs.contains(secret), "log leaked {secret}: {logs}");
        }
        manager.lock().await.expect("lock");
    }

    #[derive(Clone, Default)]
    struct LogCapture(Arc<Mutex<Vec<u8>>>);

    impl LogCapture {
        fn contents(&self) -> String {
            String::from_utf8(self.0.lock().expect("log buffer").clone()).expect("utf-8 logs")
        }
    }

    impl std::io::Write for LogCapture {
        fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("log buffer").extend_from_slice(buffer);
            Ok(buffer.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'writer> tracing_subscriber::fmt::MakeWriter<'writer> for LogCapture {
        type Writer = Self;

        fn make_writer(&'writer self) -> Self::Writer {
            self.clone()
        }
    }

    #[test]
    fn session_manager_is_send_and_sync_for_tauri_state() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<SessionManager>();
    }

    #[tokio::test]
    async fn debug_redacts_the_pepper() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);

        let rendered = format!("{manager:?}");
        assert!(rendered.contains("[REDACTED]"), "debug: {rendered}");
        assert!(
            !rendered.contains("90, 90"),
            "debug leaked the pepper: {rendered}"
        );
    }

    #[test]
    fn lock_state_file_paths_are_the_documented_names() {
        let directory = TempDir::new().expect("temp dir");
        assert_eq!(
            lock_state_path(directory.path())
                .file_name()
                .and_then(|name| name.to_str()),
            Some("lock-state.json")
        );
        assert_eq!(
            db_meta_path(directory.path())
                .file_name()
                .and_then(|name| name.to_str()),
            Some("db-meta.json")
        );
    }

    #[tokio::test]
    async fn request_context_requires_a_token_and_enrollment_and_redacts_the_token() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        let clock = TestClock::new();
        let manager = session_manager(&server, &directory, &clock);
        let (_database_directory, path) = crate::db::repos::test_support::temp_db();
        let database = crate::db::repos::test_support::open_migrated(&path).await;

        let locked = manager.request_context(None).await.expect_err("no session");
        assert_eq!(locked.code, SESSION_LOCKED);

        manager
            .install_test_session(database.clone(), Some("user-1"), None)
            .await;
        let error = manager
            .request_context(None)
            .await
            .expect_err("no access token");
        assert_eq!(error.code, AUTH_REQUIRED);

        manager
            .install_test_session(database.clone(), Some("user-1"), Some("secret-access"))
            .await;
        let error = manager
            .request_context(None)
            .await
            .expect_err("no device id");
        assert_eq!(error.code, DEVICE_NOT_ENROLLED);

        Repositories::new(&database)
            .meta
            .set_device_state(Some(DEVICE_ID), Some(DeviceStatus::Active), SERVER_TIME)
            .await
            .expect("seed device");

        let context = manager.request_context(None).await.expect("context");
        assert_eq!(context.device_id.as_deref(), Some(DEVICE_ID));
        assert_eq!(
            context.access_token.as_ref().map(|token| token.as_str()),
            Some("secret-access")
        );
        assert!(context.acting_user.is_none());
        let debug = format!("{context:?}");
        assert!(
            !debug.contains("secret-access"),
            "debug leaked the access token: {debug}"
        );
        assert!(debug.contains("[REDACTED]"), "debug: {debug}");

        let acting = ActingUser::for_terminal_read("cashier-1").expect("policy actor");
        let acting = manager
            .request_context(Some(&acting))
            .await
            .expect("acting context");
        assert_eq!(acting.acting_user.as_deref(), Some("cashier-1"));
    }

    /// Compile-level pin: `request_context` accepts only an `ActingUser`, so a
    /// raw string cannot be passed as an acting user.
    fn request_context_with_policy_actor<'a>(
        manager: &'a SessionManager,
        acting_user: Option<&'a ActingUser>,
    ) -> impl std::future::Future<Output = Result<crate::api::RequestContext, PosError>> + 'a {
        manager.request_context(acting_user)
    }

    #[test]
    fn request_context_requires_a_policy_acting_user() {
        let _ = request_context_with_policy_actor;
    }
}
