//! Background health probing and the reconnect/sync pass.
//!
//! One task owns the health hysteresis. Sync only runs while unlocked, pauses
//! on locked/auth/blocked/pending states, and wakes immediately after unlock.
//! A reconnect refreshes the offline token, drains the outbox, fetches missing
//! invoices, and pulls catalog/stock/settings only after the queue is empty.

use tauri::{AppHandle, Manager};

use crate::api::HealthStatus;
use crate::api::error::{
    CLOCK_SKEW, FORBIDDEN, INVALID_NONCE, INVALID_SIGNATURE, NETWORK_ERROR, QUEUE_LIMIT,
    UNAUTHENTICATED,
};
use crate::auth::session::{AuthOutcome, SessionManager};
use crate::catalog::{CatalogService, CatalogSyncOptions};
use crate::db::repos::Repositories;
use crate::error::{AUTH_REQUIRED, BLOCKED, PosError};
use crate::ipc::AppState;
use crate::ipc::dto::{AuthSessionView, SyncStatusView};
use crate::ipc::events;
use crate::outbox::service::OutboxService;
use crate::sync::batch::MAX_BATCH_ITEMS;
use crate::sync::health::{Connectivity, HealthMonitor, HealthTransition, ONLINE_INTERVAL};
use crate::sync::reconcile::{INVOICE_RETRY_LIMIT, ReconcileService};
use crate::sync::state::{
    OfflineAuthorization, PosEvent, PosState, apply_offline_token_expiry, sync_allowed,
};

/// Batches drained in one pass before yielding to the next health tick.
pub const MAX_DRAIN_BATCHES: usize = 256;

/// Delay before the next pass after application-level backpressure.
pub const PASS_BACKOFF: std::time::Duration = std::time::Duration::from_secs(10);

/// Refresh an online access token this long before it expires.
const ACCESS_REFRESH_WINDOW_SECONDS: i64 = 300;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncTrigger {
    /// Health hysteresis reconnected the terminal.
    Reconnect,
    /// An operator pressed sync.
    Manual,
    /// Periodic retry while online work remains.
    Pending,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SyncPassOutcome {
    pub batches: usize,
    pub invoices: u32,
    pub catalog_pulled: bool,
    pub completed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TickOutcome {
    pub paused: bool,
    pub pass: Option<SyncPassOutcome>,
}

pub struct ReconnectService;

impl ReconnectService {
    /// Runs the background health/reconnect loop until the app exits.
    pub async fn run(app: AppHandle) {
        let mut monitor = HealthMonitor::default();
        loop {
            {
                let state = app.state::<AppState>();
                Self::wait_for_next_tick(&state, &monitor).await;
            }

            let state = app.state::<AppState>();
            let previous_state = events::state_event(&state);
            let previous_auth = state.auth_view().await;
            let previous_sync = state.sync_status().await.ok();
            if let Err(error) = Self::tick(&state, &mut monitor).await {
                tracing::warn!(
                    code = error.code,
                    retryable = error.retryable,
                    "background sync pass failed: {}",
                    error.message
                );
            }
            emit_changes(&app, &state, previous_state, previous_auth, previous_sync).await;
        }
    }

    /// Waits for the next health interval, an explicit wake, or an active pass
    /// backoff, whichever comes first.
    pub(crate) async fn wait_for_next_tick(state: &AppState, monitor: &HealthMonitor) {
        let operational =
            state.session().is_unlocked().await && sync_allowed(true, state.pos_state());
        let mut wait = if operational {
            monitor.next_interval()
        } else {
            ONLINE_INTERVAL
        };
        if operational && let Some(backoff) = state.sync_backoff_remaining().await {
            wait = wait.min(backoff);
        }
        tokio::select! {
            _ = state.wait_for_sync_wake() => {}
            _ = tokio::time::sleep(wait) => {}
        }
    }

    /// One probe plus any state/expiry updates and sync work that is due.
    pub async fn tick(
        state: &AppState,
        monitor: &mut HealthMonitor,
    ) -> Result<TickOutcome, PosError> {
        if !state.session().is_unlocked().await {
            return Ok(TickOutcome {
                paused: true,
                pass: None,
            });
        }
        if !sync_allowed(true, state.pos_state()) {
            return Ok(TickOutcome {
                paused: true,
                pass: None,
            });
        }

        apply_offline_authorization(state).await;
        align_monitor(state.pos_state(), monitor);

        match probe(state).await {
            Probe::AuthOutcome => Ok(TickOutcome::default()),
            Probe::Success => {
                let was_offline = monitor.connectivity() == Connectivity::Offline;
                match monitor.record_success() {
                    HealthTransition::Reconnecting => {
                        let pass = Self::run_sync_pass(state, SyncTrigger::Reconnect).await?;
                        Ok(TickOutcome {
                            paused: false,
                            pass: Some(pass),
                        })
                    }
                    _ if was_offline => Ok(TickOutcome::default()),
                    _ => {
                        let pass = if should_run_online_pass(state).await? {
                            Some(Self::run_sync_pass(state, SyncTrigger::Pending).await?)
                        } else {
                            None
                        };
                        Ok(TickOutcome {
                            paused: false,
                            pass,
                        })
                    }
                }
            }
            Probe::Failure => {
                if monitor.record_failure() == HealthTransition::WentOffline {
                    state.apply(PosEvent::ConnectionLost, Some("the server is unreachable"));
                }
                Ok(TickOutcome::default())
            }
        }
    }

    /// Runs one immediate sync pass when unlocked, then returns the live status.
    pub async fn sync_now(state: &AppState) -> Result<SyncStatusView, PosError> {
        if state.session().is_unlocked().await && sync_allowed(true, state.pos_state()) {
            Self::run_sync_pass(state, SyncTrigger::Manual).await?;
        }
        state.sync_status().await
    }

    /// Refresh (when needed), drain every resumable batch, retry invoices, and
    /// pull catalog/stock/settings once the queue is empty.
    pub async fn run_sync_pass(
        state: &AppState,
        trigger: SyncTrigger,
    ) -> Result<SyncPassOutcome, PosError> {
        let _guard = state.sync_guard().await;
        let session = state.session();
        if !sync_allowed(session.is_unlocked().await, state.pos_state()) {
            return Ok(SyncPassOutcome::default());
        }

        if needs_refresh(state, session, trigger).await {
            match session.refresh().await {
                Ok(AuthOutcome {
                    tokens_issued: true,
                    ..
                }) => {}
                Ok(_) => {
                    state.apply(PosEvent::RefreshInvalid, Some("device sign-in required"));
                    return Err(PosError::new(
                        AUTH_REQUIRED,
                        "refresh returned no tokens; the device account must sign in again",
                    ));
                }
                Err(error) => return Err(handle_refresh_error(state, error).await),
            }
            state.apply(PosEvent::Reconnected, Some("reconnected; syncing"));
        }

        let mut outcome = SyncPassOutcome::default();
        let database = session.database().await?;
        let repositories = Repositories::new(&database);
        let mut max_items = MAX_BATCH_ITEMS;
        loop {
            if !sync_allowed(session.is_unlocked().await, state.pos_state()) {
                return Ok(outcome);
            }
            let Some(batch) = OutboxService::build_or_resume(session, max_items).await? else {
                break;
            };
            let upload = match OutboxService::upload_batch(session, &batch).await {
                Ok(upload) => upload,
                Err(error) if error.code == QUEUE_LIMIT => {
                    repositories
                        .outbox
                        .release_batch_for_retry(
                            &batch.client_batch_id,
                            QUEUE_LIMIT,
                            &error.message,
                            &session.now_rfc3339(),
                        )
                        .await?;
                    if max_items <= 1 {
                        return Err(handle_pass_error(state, error).await);
                    }
                    max_items = (max_items / 2).max(1);
                    continue;
                }
                Err(error) => return Err(handle_pass_error(state, error).await),
            };
            let applied = match ReconcileService::apply(session, &upload.client_batch_id).await {
                Ok(applied) => applied,
                Err(error) => return Err(handle_pass_error(state, error).await),
            };
            outcome.batches += 1;
            outcome.invoices = outcome.invoices.saturating_add(applied.invoices_fetched);
            if outcome.batches >= MAX_DRAIN_BATCHES {
                break;
            }
        }

        match ReconcileService::retry_missing_invoices(session, INVOICE_RETRY_LIMIT).await {
            Ok(fetched) => outcome.invoices = outcome.invoices.saturating_add(fetched),
            Err(error) => return Err(handle_pass_error(state, error).await),
        }

        let pending = repositories.outbox.pending_count().await?;
        if pending == 0 {
            let catalog =
                match CatalogService::sync(state.client(), session, CatalogSyncOptions::default())
                    .await
                {
                    Ok(catalog) => catalog,
                    Err(error) => return Err(handle_pass_error(state, error).await),
                };
            if !catalog.applied {
                tracing::warn!(
                    warnings = ?catalog.warnings,
                    "catalog sync kept the previous mirror"
                );
            }
            repositories
                .meta
                .set_last_sync_at(&session.now_rfc3339())
                .await?;
            outcome.catalog_pulled = true;
            outcome.completed = true;
            state.apply(PosEvent::SyncCompleted, Some("sync completed"));
        }

        state.clear_sync_backoff().await;
        Ok(outcome)
    }
}

/// Re-evaluates the offline token window on every tick, even without a health
/// change. Only OFFLINE/GRACE can move; returns whether the state changed.
pub async fn apply_offline_authorization(state: &AppState) -> bool {
    let current = state.pos_state();
    if !matches!(current, PosState::Offline | PosState::Grace) {
        return false;
    }
    let auth = state.auth_view().await;
    let authorization = offline_authorization(&auth, state.session().now());
    let reason = match authorization {
        OfflineAuthorization::Valid => "offline authorization is valid",
        OfflineAuthorization::Grace => "offline authorization is in its grace window",
        OfflineAuthorization::HardLock => "offline authorization expired",
    };
    state.apply(PosEvent::AuthorizationChanged(authorization), Some(reason));
    state.pos_state() != current
}

fn offline_authorization(
    auth: &AuthSessionView,
    now: chrono::DateTime<chrono::Utc>,
) -> OfflineAuthorization {
    if !auth.has_offline {
        return OfflineAuthorization::HardLock;
    }
    let (Some(offline_expires_at), Some(grace_until)) = (
        auth.offline_expires_at.as_deref().and_then(parse_timestamp),
        auth.grace_until.as_deref().and_then(parse_timestamp),
    ) else {
        return OfflineAuthorization::HardLock;
    };
    apply_offline_token_expiry(now, offline_expires_at, grace_until)
}

fn parse_timestamp(value: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|timestamp| timestamp.with_timezone(&chrono::Utc))
}

enum Probe {
    Success,
    Failure,
    AuthOutcome,
}

async fn probe(state: &AppState) -> Probe {
    match state.client().health().await {
        Ok(health) if health.status == HealthStatus::Ok => Probe::Success,
        Ok(_) => Probe::Failure,
        Err(error) if is_auth_outcome(error.code) => Probe::AuthOutcome,
        Err(_) => Probe::Failure,
    }
}

fn is_auth_outcome(code: &str) -> bool {
    matches!(
        code,
        UNAUTHENTICATED | FORBIDDEN | crate::error::AUTH_REQUIRED | crate::error::BLOCKED
    )
}

/// Only a transport failure owns a connectivity transition. A reachable server
/// applying backpressure (`QUEUE_LIMIT`, `RATE_LIMITED`, 5xx) is a pass-level
/// backoff and must leave the terminal state alone.
fn is_connectivity_failure(error: &PosError) -> bool {
    error.code == NETWORK_ERROR
}

fn align_monitor(pos_state: PosState, monitor: &mut HealthMonitor) {
    match pos_state {
        PosState::Offline | PosState::Grace | PosState::HardLock
            if monitor.connectivity() == Connectivity::Online =>
        {
            *monitor = HealthMonitor::new(Connectivity::Offline);
        }
        PosState::Online | PosState::OnlineSyncing
            if monitor.connectivity() == Connectivity::Offline =>
        {
            *monitor = HealthMonitor::new(Connectivity::Online);
        }
        _ => {}
    }
}

async fn should_run_online_pass(state: &AppState) -> Result<bool, PosError> {
    if state.pos_state() == PosState::OnlineSyncing {
        return Ok(true);
    }
    let view = state.session().view().await;
    if !view.has_access_token || access_expiring(&view, state.session().now()) {
        return Ok(true);
    }
    let database = state.session().database().await?;
    let repositories = Repositories::new(&database);
    if repositories.outbox.pending_count().await? > 0 {
        return Ok(true);
    }
    Ok(!repositories
        .sales
        .list_synced_sales_missing_invoice(1)
        .await?
        .is_empty())
}

async fn needs_refresh(state: &AppState, session: &SessionManager, trigger: SyncTrigger) -> bool {
    let view = session.view().await;
    trigger != SyncTrigger::Pending
        || matches!(
            state.pos_state(),
            PosState::Offline | PosState::Grace | PosState::HardLock
        )
        || !view.has_access_token
        || access_expiring(&view, session.now())
}

fn access_expiring(
    view: &crate::auth::session::SessionView,
    now: chrono::DateTime<chrono::Utc>,
) -> bool {
    let Some(expires_at) = view.access_expires_at.as_deref().and_then(parse_timestamp) else {
        return false;
    };
    expires_at <= now + chrono::Duration::seconds(ACCESS_REFRESH_WINDOW_SECONDS)
}

async fn handle_refresh_error(state: &AppState, error: PosError) -> PosError {
    let error = state.session().apply_api_error(error).await;
    if error.code == BLOCKED {
        state.set_state(PosState::Blocked, Some("device blocked"));
    } else if is_connectivity_failure(&error) {
        state.apply(PosEvent::ConnectionLost, Some("the server is unreachable"));
    } else if error.retryable {
        state.record_sync_backoff(PASS_BACKOFF).await;
    } else if !matches!(error.code, INVALID_NONCE | INVALID_SIGNATURE | CLOCK_SKEW) {
        state.apply(PosEvent::RefreshInvalid, Some("device sign-in required"));
    }
    error
}

async fn handle_pass_error(state: &AppState, error: PosError) -> PosError {
    let error = state.session().apply_api_error(error).await;
    if error.code == BLOCKED {
        state.set_state(PosState::Blocked, Some("device blocked"));
    } else if is_connectivity_failure(&error) {
        state.apply(
            PosEvent::ConnectionLost,
            Some("sync was interrupted by a network failure"),
        );
    } else if error.retryable {
        state.record_sync_backoff(PASS_BACKOFF).await;
    }
    error
}

async fn emit_changes(
    app: &AppHandle,
    state: &AppState,
    previous_state: events::StateEvent,
    previous_auth: AuthSessionView,
    previous_sync: Option<SyncStatusView>,
) {
    if events::state_event(state) != previous_state {
        events::emit_state(app, state);
    }
    if state.auth_view().await != previous_auth {
        events::emit_auth(app, state).await;
    }
    if let Ok(status) = state.sync_status().await
        && previous_sync.as_ref() != Some(&status)
    {
        events::emit_sync(app, state).await;
    }
}

#[cfg(test)]
mod tests {
    //! Reconnect loop tests.

    use std::sync::{Arc, Mutex};

    use chrono::{DateTime, Duration, TimeZone, Utc};
    use serde_json::{Value, json};
    use wiremock::matchers::{body_partial_json, body_string_contains, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    use zeroize::Zeroizing;

    use super::*;
    use crate::api::ApiClient;
    use crate::auth::device::DeviceKey;
    use crate::auth::enroll::EnrollmentStore;
    use crate::auth::session::SessionManager;
    use crate::config::RuntimeConfig;
    use crate::db::PosDatabase;
    use crate::db::repos::Repositories;
    use crate::db::repos::auth::AuthState;
    use crate::db::repos::meta::DeviceStatus;
    use crate::db::repos::outbox::{SyncItemType, requeue_in};
    use crate::db::repos::sales::{
        LocalSale, LocalSaleItem, LocalSalePayment, PaymentMethod, SaleSettlement, SaleSource,
        SaleStatus, SaleWrite,
    };
    use crate::db::repos::shifts::{LocalShift, ShiftSource, ShiftStatus};
    use crate::db::repos::stock::{StockBalance, StockLocation, StockStatus};
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};
    use crate::ipc::AppState;
    use crate::ipc::dto::ConnectionState;

    const DEVICE_USER: &str = "device-user";
    const ACCESS_TOKEN: &str = "access-token";
    const ACCESS_EXPIRES: &str = "2026-12-09T10:20:00.000Z";
    const EXPIRING_ACCESS_EXPIRES: &str = "2026-12-09T10:04:00.000Z";
    const REFRESHED_EXPIRES: &str = "2026-12-16T10:00:00.000Z";
    const REFRESHED_GRACE: &str = "2026-12-23T10:00:00.000Z";
    const DEVICE_ID: &str = "11111111-1111-4111-8111-111111111111";
    const KEY_ID: &str = "key-1";
    const SERVER_TIME: &str = "2026-12-09T10:00:00.000Z";
    const SHIFT_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e70";
    const CASHIER_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e71";
    const SALE_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e72";
    const PRODUCT_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e73";
    const UNIT_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e74";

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
                        .expect("fixed test time"),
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

        fn function(&self) -> Arc<dyn Fn() -> DateTime<Utc> + Send + Sync> {
            let clock = self.clone();
            Arc::new(move || clock.now())
        }
    }

    struct Fixture {
        _directory: tempfile::TempDir,
        database: PosDatabase,
        state: AppState,
        clock: TestClock,
    }

    impl Fixture {
        async fn shutdown(self) {
            let _ = self.state.session().lock().await;
            let _ = self.database.close().await;
        }
    }

    fn runtime_config(server: &MockServer) -> RuntimeConfig {
        RuntimeConfig {
            api_base_url: reqwest::Url::parse(&format!("{}/graphql", server.uri()))
                .expect("graphql url"),
            support_phone: None,
            support_qr: None,
        }
    }

    async fn fixture(
        server: &MockServer,
        auth: Option<AuthState>,
        access_token: Option<&str>,
    ) -> Fixture {
        let (directory, path) = temp_db();
        let database = open_migrated(&path).await;
        Repositories::new(&database)
            .meta
            .set_device_state(Some(DEVICE_ID), Some(DeviceStatus::Active), TIMESTAMP)
            .await
            .expect("seed device meta");
        let key = DeviceKey::from_seed([0x42; 32], KEY_ID).expect("device key");
        let public_key = key.public_key_b64();
        let seed = key.seed_b64();
        crate::db::repos::call(database.connection(), move |connection| {
            connection.execute(
                "INSERT INTO device_keys (
                key_id, device_id, key_alg, public_key, private_seed, status,
                activated_at, created_at, updated_at
             ) VALUES (?1, ?2, 'ed25519', ?3, ?4, 'ACTIVE', ?5, ?5, ?5)",
                rusqlite::params![KEY_ID, DEVICE_ID, public_key, seed.as_str(), TIMESTAMP],
            )?;
            Ok(())
        })
        .await
        .expect("seed device key");

        let config = runtime_config(server);
        let client = ApiClient::new(config.clone()).expect("client");
        let clock = TestClock::new();
        let manager = SessionManager::new_with_clock(
            client.clone(),
            directory.path(),
            Zeroizing::new([0x42; 32]),
            clock.function(),
        );
        manager
            .install_test_session(database.clone(), Some(DEVICE_USER), access_token)
            .await;
        if let Some(auth) = auth {
            manager.install_test_auth(auth, access_token).await;
        }
        let state = AppState::new(
            client,
            manager,
            EnrollmentStore::new(directory.path(), Some(Zeroizing::new([0x42; 32]))),
            directory.path(),
            config,
        );
        Fixture {
            _directory: directory,
            database,
            state,
            clock,
        }
    }

    fn auth_state(
        offline_expires_at: &str,
        grace_until: &str,
        access_expires_at: Option<&str>,
    ) -> AuthState {
        AuthState {
            user_id: Some(DEVICE_USER.to_owned()),
            access_token: None,
            access_expires_at: access_expires_at.map(str::to_owned),
            refresh_token: Some(Zeroizing::new("refresh-1".to_owned())),
            refresh_expires_at: Some("2026-12-16T10:00:00.000Z".to_owned()),
            offline_token: Some(Zeroizing::new("offline-1".to_owned())),
            offline_expires_at: Some(offline_expires_at.to_owned()),
            grace_until: Some(grace_until.to_owned()),
            key_set: Vec::new(),
            server_time: Some(SERVER_TIME.to_owned()),
            updated_at: SERVER_TIME.to_owned(),
        }
    }

    async fn mount_health(server: &MockServer, status: u16) {
        Mock::given(method("GET"))
            .and(path("/healthz"))
            .respond_with(ResponseTemplate::new(status).set_body_json(json!({
                "status": if status == 200 { "ok" } else { "unavailable" },
                "time": SERVER_TIME,
                "version": "0.1.0"
            })))
            .mount(server)
            .await;
    }

    async fn mount_nonce(server: &MockServer) {
        Mock::given(method("GET"))
            .and(path("/auth/nonce"))
            .and(header("x-device-id", DEVICE_ID))
            .and(header("x-device-key-id", KEY_ID))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "nonce": "nonce-1",
                "serverTime": SERVER_TIME,
                "expiresAt": "2026-12-09T10:02:00.000Z"
            })))
            .mount(server)
            .await;
    }

    fn refreshed_payload() -> Value {
        json!({
            "accessToken": "access-2",
            "refreshToken": "refresh-2",
            "offlineToken": "offline-2",
            "accessExpiresAt": ACCESS_EXPIRES,
            "refreshExpiresAt": REFRESHED_EXPIRES,
            "offlineExpiresAt": REFRESHED_EXPIRES,
            "graceUntil": REFRESHED_GRACE,
            "serverTime": SERVER_TIME,
            "keySet": [],
            "user": {
                "id": DEVICE_USER,
                "username": "owner",
                "name": "Owner",
                "role": "OWNER",
                "isActive": true
            },
            "device": {
                "id": DEVICE_ID,
                "name": "Kasir Depan",
                "platform": "TAURI",
                "status": "ACTIVE"
            }
        })
    }

    async fn mount_refresh_ok(server: &MockServer) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation Refresh"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"data": {"refresh": refreshed_payload()}})),
            )
            .mount(server)
            .await;
    }

    async fn mount_refresh_error(server: &MockServer, code: &str) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation Refresh"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": null,
                "errors": [{"message": "refresh ditolak", "extensions": {"code": code}}]
            })))
            .mount(server)
            .await;
    }

    async fn mount_refresh_unavailable(server: &MockServer) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation Refresh"))
            .respond_with(ResponseTemplate::new(503).set_body_json(json!({
                "error": {"code": "API_UNAVAILABLE", "message": "coba lagi"}
            })))
            .mount(server)
            .await;
    }

    async fn refresh_requests(server: &MockServer) -> usize {
        server
            .received_requests()
            .await
            .expect("requests")
            .iter()
            .filter(|request| String::from_utf8_lossy(&request.body).contains("mutation Refresh"))
            .count()
    }

    fn page_info(total: i64) -> Value {
        json!({"page": 1, "pageSize": 100, "total": total, "totalPages": if total > 0 { 1 } else { 0 }})
    }

    async fn mount_query(server: &MockServer, marker: &str, data: Value) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains(marker))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data": data})))
            .mount(server)
            .await;
    }

    async fn mount_catalog(server: &MockServer, store_items: Value, warehouse_items: Value) {
        mount_query(
            server,
            "query CatalogSync",
            json!({"catalogSync": {
                "serverTime": SERVER_TIME,
                "categories": [{
                    "id": "category-1",
                    "name": "Minuman",
                    "createdAt": TIMESTAMP,
                    "updatedAt": TIMESTAMP
                }],
                "products": [{
                    "id": PRODUCT_ID,
                    "sku": "SKU-CATALOG",
                    "name": "Teh",
                    "categoryId": "category-1",
                    "baseUnit": "pcs",
                    "isActive": true,
                    "units": [],
                    "createdAt": TIMESTAMP,
                    "updatedAt": TIMESTAMP
                }],
                "tombstones": []
            }}),
        )
        .await;
        for (location, items) in [("STORE", store_items), ("WAREHOUSE", warehouse_items)] {
            let total = items.as_array().map_or(0, |items| items.len() as i64);
            Mock::given(method("POST"))
                .and(path("/graphql"))
                .and(body_string_contains("query StockBalances"))
                .and(body_partial_json(
                    json!({"variables": {"filter": {"location": location}}}),
                ))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "data": {"stockBalances": {
                        "items": items,
                        "pageInfo": page_info(total)
                    }}
                })))
                .mount(server)
                .await;
        }
        mount_query(
            server,
            "query Customers",
            json!({"customers": {"items": [], "pageInfo": page_info(0)}}),
        )
        .await;
        mount_query(
            server,
            "query StoreSettings",
            json!({"storeSettings": {
                "storeName": "Toko Jojo",
                "tagline": null,
                "address": null,
                "city": null,
                "phone": null,
                "npwp": null,
                "defaultLocation": "STORE",
                "lowStockGuidance": null,
                "updatedAt": SERVER_TIME
            }}),
        )
        .await;
        mount_query(
            server,
            "query ReceiptSettings",
            json!({"receiptSettings": {
                "paperSize": "MM58",
                "showPrice": true,
                "footerText": null,
                "autoPrint": false,
                "updatedAt": SERVER_TIME
            }}),
        )
        .await;
    }

    async fn mount_catalog_error(server: &MockServer) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query CatalogSync"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": null,
                "errors": [{"message": "katalog ditolak", "extensions": {"code": "FORBIDDEN"}}]
            })))
            .mount(server)
            .await;
    }

    fn local_shift() -> LocalShift {
        LocalShift {
            client_shift_id: SHIFT_ID.to_owned(),
            server_id: None,
            user_id: CASHIER_ID.to_owned(),
            username: "kasir".to_owned(),
            user_name: "Budi".to_owned(),
            status: ShiftStatus::Closed,
            source: ShiftSource::Offline,
            opening_cash: "100000".to_owned(),
            expected_cash: Some("105000".to_owned()),
            actual_cash: Some("105000".to_owned()),
            opened_at: TIMESTAMP.to_owned(),
            opened_at_client: Some(SERVER_TIME.to_owned()),
            closed_at: Some(TIMESTAMP.to_owned()),
            closed_at_client: Some(SERVER_TIME.to_owned()),
            sync_state: crate::db::repos::SyncState::Pending,
            sync_error_code: None,
            sync_error_message: None,
            server_received_at: None,
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn local_shift_for(id: &str) -> LocalShift {
        let mut shift = local_shift();
        shift.client_shift_id = id.to_owned();
        shift
    }

    fn sale_write() -> SaleWrite {
        let items = vec![LocalSaleItem {
            id: "item-1".to_owned(),
            sale_id: SALE_ID.to_owned(),
            line_no: 1,
            product_id: PRODUCT_ID.to_owned(),
            product_unit_id: UNIT_ID.to_owned(),
            sku: "SKU-1".to_owned(),
            product_name: "Teh".to_owned(),
            unit_name: "pcs".to_owned(),
            qty: "1".to_owned(),
            qty_base: "1".to_owned(),
            unit_price: "5000".to_owned(),
            discount: "0".to_owned(),
            subtotal: "5000".to_owned(),
            server_item_id: None,
            created_at: TIMESTAMP.to_owned(),
        }];
        let payments = vec![LocalSalePayment {
            id: "payment-1".to_owned(),
            sale_id: SALE_ID.to_owned(),
            line_no: 1,
            method: PaymentMethod::Cash,
            amount: "5000".to_owned(),
            cash_received: Some("5000".to_owned()),
            change: Some("0".to_owned()),
            payment_ref: None,
            paid_at: TIMESTAMP.to_owned(),
            shift_id: Some(SHIFT_ID.to_owned()),
            received_by_user_id: Some(CASHIER_ID.to_owned()),
            created_at: TIMESTAMP.to_owned(),
        }];
        SaleWrite {
            sale: LocalSale {
                client_order_id: SALE_ID.to_owned(),
                server_id: None,
                invoice_no: None,
                client_seq: 1,
                shift_id: SHIFT_ID.to_owned(),
                user_id: CASHIER_ID.to_owned(),
                username: "kasir".to_owned(),
                user_name: "Budi".to_owned(),
                customer_id: None,
                customer_name: None,
                settlement: SaleSettlement::Cash,
                source: SaleSource::Offline,
                status: SaleStatus::Completed,
                subtotal: "5000".to_owned(),
                discount: "0".to_owned(),
                total_amount: "5000".to_owned(),
                refunded_amount: "0".to_owned(),
                voided_at: None,
                void_reason: None,
                returns_json: "[]".to_owned(),
                mirror_refresh_pending: false,
                signature: Some("test-signature".to_owned()),
                sync_state: crate::db::repos::SyncState::Pending,
                sync_error_code: None,
                sync_error_message: None,
                client_created_at: SERVER_TIME.to_owned(),
                created_at: TIMESTAMP.to_owned(),
                server_received_at: None,
                updated_at: TIMESTAMP.to_owned(),
            },
            items,
            payments,
            movements: vec![],
            balances: vec![],
        }
    }

    fn queued_sale(id: &str, seq: i64) -> SaleWrite {
        let mut write = sale_write();
        write.sale.client_order_id = id.to_owned();
        write.sale.client_seq = seq;
        write.items[0].id = format!("item-{id}");
        write.items[0].sale_id = id.to_owned();
        write.payments[0].id = format!("payment-{id}");
        write.payments[0].sale_id = id.to_owned();
        write
    }

    fn queued_sale_for_shift(id: &str, seq: i64, shift_id: &str) -> SaleWrite {
        let mut write = queued_sale(id, seq);
        write.sale.shift_id = shift_id.to_owned();
        write.payments[0].shift_id = Some(shift_id.to_owned());
        write
    }

    async fn seed_queued_sale(fixture: &Fixture) {
        let repositories = Repositories::new(&fixture.database);
        repositories
            .shifts
            .save_shift(&local_shift())
            .await
            .expect("save shift");
        let shift_id = SHIFT_ID.to_owned();
        fixture
            .database
            .connection()
            .call(move |connection| {
                requeue_in(
                    connection,
                    SyncItemType::Shift,
                    &shift_id,
                    TIMESTAMP,
                    TIMESTAMP,
                )
            })
            .await
            .expect("queue shift");
        repositories
            .sales
            .insert_sale_with_items_and_outbox(&sale_write())
            .await
            .expect("insert queued sale");
    }

    async fn mount_batch_ok(server: &MockServer) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation SyncOfflineBatch"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {"syncOfflineBatch": {
                    "batchId": "server-batch-1",
                    "shifts": [{
                        "clientId": SHIFT_ID,
                        "code": null,
                        "message": null,
                        "serverId": SHIFT_ID,
                        "status": "ACCEPTED"
                    }],
                    "orders": [{
                        "clientId": SALE_ID,
                        "code": null,
                        "message": null,
                        "serverId": "server-sale-1",
                        "status": "ACCEPTED"
                    }]
                }}
            })))
            .mount(server)
            .await;
    }

    async fn mount_invoice(server: &MockServer, invoice_no: &str) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Sale"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {"sale": {
                    "id": "server-sale-1",
                    "invoiceNo": invoice_no,
                    "clientOrderId": SALE_ID,
                    "receivedAt": SERVER_TIME,
                    "status": "COMPLETED",
                    "totalAmount": "5000",
                    "voidedAt": null,
                    "voidReason": null,
                    "items": [],
                    "returns": []
                }}
            })))
            .mount(server)
            .await;
    }

    #[tokio::test]
    async fn three_health_failures_take_the_terminal_offline() {
        let server = MockServer::start().await;
        mount_health(&server, 503).await;
        let fixture = fixture(&server, None, Some(ACCESS_TOKEN)).await;
        fixture.state.set_state(PosState::Online, None);
        let mut monitor = HealthMonitor::default();

        for expected in [PosState::Online, PosState::Online, PosState::Offline] {
            let outcome = ReconnectService::tick(&fixture.state, &mut monitor)
                .await
                .expect("health tick");
            assert!(!outcome.paused);
            assert_eq!(fixture.state.pos_state(), expected);
        }
        assert_eq!(monitor.connectivity(), Connectivity::Offline);
        assert_eq!(monitor.next_interval(), std::time::Duration::from_secs(5));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn auth_401_health_outcomes_are_not_connectivity_failures() {
        let server = MockServer::start().await;
        mount_health(&server, 401).await;
        let fixture = fixture(&server, None, Some(ACCESS_TOKEN)).await;
        fixture.state.set_state(PosState::Online, None);
        let mut monitor = HealthMonitor::default();

        for _ in 0..3 {
            ReconnectService::tick(&fixture.state, &mut monitor)
                .await
                .expect("auth outcome tick");
        }

        assert_eq!(fixture.state.pos_state(), PosState::Online);
        assert_eq!(monitor.connectivity(), Connectivity::Online);
        assert_eq!(monitor.next_interval(), std::time::Duration::from_secs(30));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn two_health_successes_enter_online_syncing() {
        let server = MockServer::start().await;
        mount_health(&server, 200).await;
        mount_nonce(&server).await;
        mount_refresh_ok(&server).await;
        mount_catalog_error(&server).await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            None,
        )
        .await;
        fixture.state.set_state(PosState::Offline, None);
        let mut monitor = HealthMonitor::default();

        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("first success");
        assert_eq!(fixture.state.pos_state(), PosState::Offline);

        let error = ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect_err("catalog drift is reported");
        assert_eq!(error.code, crate::api::error::FORBIDDEN);
        assert_eq!(fixture.state.pos_state(), PosState::OnlineSyncing);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn refresh_rotates_tokens_and_recovers_hard_lock() {
        let server = MockServer::start().await;
        mount_health(&server, 200).await;
        mount_nonce(&server).await;
        mount_refresh_ok(&server).await;
        mount_catalog(&server, json!([]), json!([])).await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                "2026-12-01T10:00:00.000Z",
                "2026-12-02T10:00:00.000Z",
                Some(ACCESS_EXPIRES),
            )),
            None,
        )
        .await;
        fixture.state.set_state(PosState::HardLock, None);
        let mut monitor = HealthMonitor::default();

        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("first success");
        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("reconnect pass");

        assert_eq!(fixture.state.pos_state(), PosState::Online);
        let auth = fixture
            .state
            .session()
            .auth_state()
            .await
            .expect("auth state")
            .expect("stored auth");
        assert_eq!(
            auth.refresh_token.as_deref().map(String::as_str),
            Some("refresh-2")
        );
        assert_eq!(
            auth.offline_token.as_deref().map(String::as_str),
            Some("offline-2")
        );
        assert_eq!(auth.offline_expires_at.as_deref(), Some(REFRESHED_EXPIRES));
        let meta = Repositories::new(&fixture.database)
            .meta
            .load_meta()
            .await
            .expect("meta");
        assert_eq!(meta.last_sync_at.as_deref(), Some(SERVER_TIME));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn invalid_refresh_requires_authentication() {
        let server = MockServer::start().await;
        mount_health(&server, 200).await;
        mount_nonce(&server).await;
        mount_refresh_error(&server, "UNAUTHENTICATED").await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            None,
        )
        .await;
        fixture.state.set_state(PosState::Offline, None);
        let mut monitor = HealthMonitor::default();

        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("first success");
        let error = ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect_err("refresh rejected");
        assert_eq!(error.code, crate::api::error::UNAUTHENTICATED);
        assert_eq!(fixture.state.pos_state(), PosState::AuthRequired);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn refresh_network_failure_stays_offline() {
        let server = MockServer::start().await;
        mount_health(&server, 200).await;
        mount_nonce(&server).await;
        mount_refresh_unavailable(&server).await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            None,
        )
        .await;
        fixture.state.set_state(PosState::Offline, None);
        let mut monitor = HealthMonitor::default();

        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("first success");
        let error = ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect_err("network failure");
        assert!(error.retryable);
        assert_eq!(fixture.state.pos_state(), PosState::Offline);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn revoked_device_blocks_and_clears_tokens() {
        let server = MockServer::start().await;
        mount_health(&server, 200).await;
        mount_nonce(&server).await;
        mount_refresh_error(&server, "DEVICE_REVOKED").await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            None,
        )
        .await;
        fixture.state.set_state(PosState::Offline, None);
        let mut monitor = HealthMonitor::default();

        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("first success");
        let error = ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect_err("device revoked");
        assert_eq!(error.code, BLOCKED);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        assert!(
            fixture
                .state
                .session()
                .auth_state()
                .await
                .expect("auth state")
                .is_none(),
            "revocation must clear stored tokens"
        );
        assert_eq!(
            fixture.state.auth_view().await.device_status,
            Some(crate::ipc::dto::DeviceStatus::Revoked)
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn disabled_device_account_blocks_and_clears_tokens() {
        let server = MockServer::start().await;
        mount_health(&server, 200).await;
        mount_nonce(&server).await;
        mount_refresh_error(&server, "USER_DISABLED").await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            None,
        )
        .await;
        fixture.state.set_state(PosState::Offline, None);
        let mut monitor = HealthMonitor::default();

        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("first success");
        let error = ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect_err("device account disabled");
        assert_eq!(error.code, BLOCKED);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        assert!(
            fixture
                .state
                .session()
                .auth_state()
                .await
                .expect("auth state")
                .is_none(),
            "a disabled device account must clear stored tokens"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn offline_expiry_progresses_without_health_changes() {
        let server = MockServer::start().await;
        mount_health(&server, 503).await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                "2026-12-09T09:00:00.000Z",
                "2026-12-09T11:00:00.000Z",
                Some(ACCESS_EXPIRES),
            )),
            None,
        )
        .await;
        fixture.state.set_state(PosState::Offline, None);
        let mut monitor = HealthMonitor::default();

        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("offline tick");
        assert_eq!(fixture.state.pos_state(), PosState::Grace);

        fixture.clock.advance(Duration::hours(3));
        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("grace tick");
        assert_eq!(fixture.state.pos_state(), PosState::HardLock);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn sync_pauses_while_locked_and_probes_after_state_change() {
        let server = MockServer::start().await;
        mount_health(&server, 200).await;
        let fixture = fixture(&server, None, Some(ACCESS_TOKEN)).await;
        fixture
            .state
            .set_state(PosState::Lock, Some("terminal locked"));
        let mut monitor = HealthMonitor::default();

        for paused in [
            PosState::Boot,
            PosState::Enrollment,
            PosState::Pending,
            PosState::Lock,
            PosState::AuthRequired,
            PosState::Blocked,
        ] {
            fixture.state.set_state(paused, Some("paused"));
            let outcome = ReconnectService::tick(&fixture.state, &mut monitor)
                .await
                .expect("paused tick");
            assert!(outcome.paused, "{paused:?} must pause sync");
        }
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "a paused terminal must not probe the network"
        );

        fixture.state.set_state(PosState::Online, None);
        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("resumed tick");
        assert_eq!(
            server
                .received_requests()
                .await
                .expect("requests")
                .iter()
                .filter(|request| request.url.path() == "/healthz")
                .count(),
            1
        );

        fixture.state.notify_sync();
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            fixture.state.wait_for_sync_wake(),
        )
        .await
        .expect("a pending wake must resume the loop immediately");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn sync_now_does_not_flip_connectivity_on_application_backpressure() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_refresh_unavailable(&server).await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            None,
        )
        .await;
        fixture.state.set_state(PosState::Online, None);

        let error = ReconnectService::sync_now(&fixture.state)
            .await
            .expect_err("application backpressure");
        assert!(error.retryable);
        assert_eq!(fixture.state.pos_state(), PosState::Online);
        assert_eq!(fixture.state.connection(), ConnectionState::Online);
        assert!(
            fixture.state.sync_backoff_remaining().await.is_some(),
            "application backpressure must schedule a later pass, not an offline state"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn sync_now_runs_a_pass_and_returns_the_live_status() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_refresh_ok(&server).await;
        mount_catalog(&server, json!([]), json!([])).await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            None,
        )
        .await;
        fixture.state.set_state(PosState::Online, None);

        let status = ReconnectService::sync_now(&fixture.state)
            .await
            .expect("manual sync");
        assert_eq!(status.connection, ConnectionState::Online);
        assert!(status.last_sync_at.is_some());
        assert_eq!(fixture.state.pos_state(), PosState::Online);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn first_health_success_does_not_sync_pending_work() {
        let server = MockServer::start().await;
        mount_health(&server, 200).await;
        mount_nonce(&server).await;
        mount_refresh_ok(&server).await;
        mount_batch_ok(&server).await;
        mount_invoice(&server, "INV-1").await;
        mount_catalog(&server, json!([]), json!([])).await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            None,
        )
        .await;
        fixture.state.set_state(PosState::Offline, None);
        seed_queued_sale(&fixture).await;
        let mut monitor = HealthMonitor::default();

        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("first success");
        assert_eq!(
            fixture.state.pos_state(),
            PosState::Offline,
            "one successful probe must not bypass the two-success hysteresis"
        );
        let requests = server.received_requests().await.expect("requests");
        assert!(
            requests
                .iter()
                .all(|request| request.url.path() == "/healthz"),
            "the first success must not refresh or sync"
        );

        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("reconnect pass");
        assert_eq!(fixture.state.pos_state(), PosState::Online);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .iter()
                .any(|request| String::from_utf8_lossy(&request.body)
                    .contains("mutation SyncOfflineBatch")),
            "the second success must drain the queued batch"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn queue_limit_releases_the_batch_and_retries_with_a_smaller_cap() {
        let server = MockServer::start().await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            Some(ACCESS_TOKEN),
        )
        .await;
        fixture.state.set_state(PosState::Online, None);
        seed_queued_sale(&fixture).await;
        let repositories = Repositories::new(&fixture.database);
        for index in 0..50 {
            let id = format!("01939a4c-6a5b-7c3d-8e4f-2{index:011x}");
            repositories
                .sales
                .insert_sale_with_items_and_outbox(&queued_sale(&id, index + 2))
                .await
                .expect("insert queued sale");
        }
        fixture
            .database
            .connection()
            .call(|connection| {
                connection.execute("UPDATE sales SET invoice_no = 'INV-SEEDED'", [])?;
                Ok::<(), rusqlite::Error>(())
            })
            .await
            .expect("pre-seed invoices to skip invoice retries");

        let observed = Arc::new(Mutex::new(Vec::<usize>::new()));
        let observed_for_mock = observed.clone();
        mount_nonce(&server).await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation SyncOfflineBatch"))
            .respond_with(move |request: &wiremock::Request| {
                let body: Value = serde_json::from_slice(&request.body).expect("request json");
                let orders = body
                    .pointer("/variables/input/orders")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let shifts = body
                    .pointer("/variables/input/shifts")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                observed_for_mock
                    .lock()
                    .expect("observed")
                    .push(orders.len());
                if orders.len() >= 50 {
                    return ResponseTemplate::new(200).set_body_json(json!({
                        "data": null,
                        "errors": [{
                            "message": "terlalu banyak",
                            "extensions": {"code": "QUEUE_LIMIT"}
                        }]
                    }));
                }
                let shift_results: Vec<Value> = shifts
                    .iter()
                    .map(|shift| {
                        json!({
                            "clientId": shift["id"],
                            "status": "ACCEPTED",
                            "serverId": shift["id"],
                            "code": null,
                            "message": null
                        })
                    })
                    .collect();
                let order_results: Vec<Value> = orders
                    .iter()
                    .map(|order| {
                        let client_id = order["clientOrderId"].as_str().expect("client order id");
                        json!({
                            "clientId": client_id,
                            "status": "ACCEPTED",
                            "serverId": format!("server-{client_id}"),
                            "code": null,
                            "message": null
                        })
                    })
                    .collect();
                let batch_id = orders
                    .first()
                    .and_then(|order| order["clientOrderId"].as_str())
                    .unwrap_or("empty");
                ResponseTemplate::new(200).set_body_json(json!({
                    "data": {"syncOfflineBatch": {
                        "batchId": format!("server-batch-{batch_id}"),
                        "shifts": shift_results,
                        "orders": order_results
                    }}
                }))
            })
            .mount(&server)
            .await;
        mount_catalog(&server, json!([]), json!([])).await;

        let outcome = ReconnectService::run_sync_pass(&fixture.state, SyncTrigger::Pending)
            .await
            .expect("queue-limit recovery pass");
        assert!(outcome.completed);
        assert_eq!(fixture.state.pos_state(), PosState::Online);
        assert_eq!(
            observed.lock().expect("observed").as_slice(),
            &[50, 25, 25, 1],
            "the rejected 50-order batch must be released before smaller retries"
        );

        let first_batch_id: String = fixture
            .database
            .connection()
            .call(|connection| {
                connection.query_row(
                    "SELECT client_batch_id FROM sync_batches ORDER BY rowid LIMIT 1",
                    [],
                    |row| row.get(0),
                )
            })
            .await
            .expect("first batch id");
        let first_batch = repositories
            .outbox
            .get_batch(&first_batch_id)
            .await
            .expect("first batch")
            .expect("first batch row");
        assert_eq!(
            first_batch.status,
            crate::db::repos::outbox::SyncBatchStatus::Quarantined
        );
        assert_eq!(first_batch.last_error_code.as_deref(), Some("QUEUE_LIMIT"));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn queue_limit_halving_applies_to_shift_heavy_batches() {
        let server = MockServer::start().await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            Some(ACCESS_TOKEN),
        )
        .await;
        fixture.state.set_state(PosState::Online, None);
        let repositories = Repositories::new(&fixture.database);
        for index in 0..30 {
            let shift_id = format!("01939a4c-6a5b-7c3d-8e4f-3{index:011x}");
            let sale_id = format!("01939a4c-6a5b-7c3d-8e4f-4{index:011x}");
            repositories
                .shifts
                .save_shift(&local_shift_for(&shift_id))
                .await
                .expect("save shift");
            let queued_shift = shift_id.clone();
            fixture
                .database
                .connection()
                .call(move |connection| {
                    requeue_in(
                        connection,
                        SyncItemType::Shift,
                        &queued_shift,
                        TIMESTAMP,
                        TIMESTAMP,
                    )
                })
                .await
                .expect("queue shift");
            repositories
                .sales
                .insert_sale_with_items_and_outbox(&queued_sale_for_shift(
                    &sale_id,
                    index + 1,
                    &shift_id,
                ))
                .await
                .expect("insert queued sale");
        }
        fixture
            .database
            .connection()
            .call(|connection| {
                connection.execute("UPDATE sales SET invoice_no = 'INV-SEEDED'", [])?;
                Ok::<(), rusqlite::Error>(())
            })
            .await
            .expect("pre-seed invoices to skip invoice retries");

        let observed = Arc::new(Mutex::new(Vec::<(usize, usize)>::new()));
        let observed_for_mock = observed.clone();
        mount_nonce(&server).await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation SyncOfflineBatch"))
            .respond_with(move |request: &wiremock::Request| {
                let body: Value = serde_json::from_slice(&request.body).expect("request json");
                let orders = body
                    .pointer("/variables/input/orders")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let shifts = body
                    .pointer("/variables/input/shifts")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                observed_for_mock
                    .lock()
                    .expect("observed")
                    .push((shifts.len(), orders.len()));
                if shifts.len() > 20 || orders.len() > 20 {
                    return ResponseTemplate::new(200).set_body_json(json!({
                        "data": null,
                        "errors": [{
                            "message": "terlalu banyak",
                            "extensions": {"code": "QUEUE_LIMIT"}
                        }]
                    }));
                }
                let shift_results: Vec<Value> = shifts
                    .iter()
                    .map(|shift| {
                        json!({
                            "clientId": shift["id"],
                            "status": "ACCEPTED",
                            "serverId": shift["id"],
                            "code": null,
                            "message": null
                        })
                    })
                    .collect();
                let order_results: Vec<Value> = orders
                    .iter()
                    .map(|order| {
                        let client_id = order["clientOrderId"].as_str().expect("client order id");
                        json!({
                            "clientId": client_id,
                            "status": "ACCEPTED",
                            "serverId": format!("server-{client_id}"),
                            "code": null,
                            "message": null
                        })
                    })
                    .collect();
                let batch_key = shifts
                    .first()
                    .and_then(|shift| shift["id"].as_str())
                    .or_else(|| {
                        orders
                            .first()
                            .and_then(|order| order["clientOrderId"].as_str())
                    })
                    .unwrap_or("empty");
                ResponseTemplate::new(200).set_body_json(json!({
                    "data": {"syncOfflineBatch": {
                        "batchId": format!("server-batch-{batch_key}"),
                        "shifts": shift_results,
                        "orders": order_results
                    }}
                }))
            })
            .mount(&server)
            .await;
        mount_catalog(&server, json!([]), json!([])).await;

        let outcome = ReconnectService::run_sync_pass(&fixture.state, SyncTrigger::Pending)
            .await
            .expect("shift-driven queue-limit recovery");
        assert!(outcome.completed);
        assert_eq!(fixture.state.pos_state(), PosState::Online);
        assert_eq!(outcome.batches, 3, "12 + 12 + 6 accepted shift batches");
        assert_eq!(
            observed.lock().expect("observed").as_slice(),
            &[(30, 30), (25, 25), (12, 12), (12, 12), (6, 6)],
            "the shared cap must shrink shifts and orders together"
        );
        assert!(
            repositories
                .outbox
                .sync_status()
                .await
                .expect("sync status")
                .pending
                == 0
        );

        let batches: Vec<(String, Option<String>)> = fixture
            .database
            .connection()
            .call(|connection| {
                let mut statement = connection
                    .prepare("SELECT status, last_error_code FROM sync_batches ORDER BY rowid")?;
                statement
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect()
            })
            .await
            .expect("batch statuses");
        assert_eq!(
            batches
                .iter()
                .filter(|(status, code)| {
                    status == "QUARANTINED" && code.as_deref() == Some("QUEUE_LIMIT")
                })
                .count(),
            2,
            "the two oversized shared-cap batches must be released as QUEUE_LIMIT"
        );
        assert_eq!(
            batches
                .iter()
                .filter(|(status, _)| status == "COMPLETED")
                .count(),
            3
        );

        fixture.shutdown().await;
    }

    // Manual ticks use the fixed session clock; no wall-clock sleep is needed.
    // Tokio paused time is avoided here because reqwest's timers auto-advance
    // while the mock request is in flight.
    #[tokio::test]
    async fn idle_online_refreshes_an_expiring_access_token_once() {
        let server = MockServer::start().await;
        mount_health(&server, 200).await;
        mount_nonce(&server).await;
        mount_refresh_ok(&server).await;
        mount_catalog(&server, json!([]), json!([])).await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(EXPIRING_ACCESS_EXPIRES),
            )),
            Some(ACCESS_TOKEN),
        )
        .await;
        fixture.state.set_state(PosState::Online, None);
        let mut monitor = HealthMonitor::default();

        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("idle refresh tick");
        assert_eq!(fixture.state.pos_state(), PosState::Online);
        assert_eq!(
            server
                .received_requests()
                .await
                .expect("requests")
                .iter()
                .filter(|request| request.url.path() == "/healthz")
                .count(),
            1,
            "the health probe must reach the mock before the refresh assertion"
        );
        assert_eq!(refresh_requests(&server).await, 1);
        assert!(
            fixture
                .state
                .sync_status()
                .await
                .expect("sync status")
                .last_sync_at
                .is_some()
        );

        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("fresh-token tick");
        assert_eq!(
            refresh_requests(&server).await,
            1,
            "a fresh token must not trigger another refresh"
        );

        fixture.shutdown().await;
    }

    #[tokio::test(start_paused = true)]
    async fn access_refresh_window_is_five_minutes() {
        let now = parse_timestamp(SERVER_TIME).expect("now");
        let mut view = crate::auth::session::SessionView {
            has_access_token: true,
            access_expires_at: Some(EXPIRING_ACCESS_EXPIRES.to_owned()),
            ..crate::auth::session::SessionView::default()
        };
        assert!(
            access_expiring(&view, now),
            "a token expiring in four minutes must be refreshed"
        );
        view.access_expires_at = Some("2026-12-09T10:06:00.000Z".to_owned());
        assert!(
            !access_expiring(&view, now),
            "a token outside the five-minute window must not refresh"
        );
    }

    #[tokio::test]
    async fn idle_online_with_a_fresh_token_does_not_refresh() {
        let server = MockServer::start().await;
        mount_health(&server, 200).await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            Some(ACCESS_TOKEN),
        )
        .await;
        fixture.state.set_state(PosState::Online, None);
        let mut monitor = HealthMonitor::default();

        ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("fresh idle tick");
        assert_eq!(fixture.state.pos_state(), PosState::Online);
        assert_eq!(refresh_requests(&server).await, 0);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn queued_work_refreshes_an_expiring_access_token() {
        let server = MockServer::start().await;
        mount_nonce(&server).await;
        mount_refresh_ok(&server).await;
        mount_batch_ok(&server).await;
        mount_invoice(&server, "INV-1").await;
        mount_catalog(&server, json!([]), json!([])).await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(EXPIRING_ACCESS_EXPIRES),
            )),
            Some(ACCESS_TOKEN),
        )
        .await;
        fixture.state.set_state(PosState::Online, None);
        seed_queued_sale(&fixture).await;

        let outcome = ReconnectService::run_sync_pass(&fixture.state, SyncTrigger::Pending)
            .await
            .expect("queued refresh pass");
        assert!(outcome.completed);
        assert_eq!(outcome.batches, 1);
        assert_eq!(refresh_requests(&server).await, 1);
        assert_eq!(fixture.state.pos_state(), PosState::Online);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn catalog_is_not_pulled_while_rows_remain() {
        let server = MockServer::start().await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            Some(ACCESS_TOKEN),
        )
        .await;
        fixture.state.set_state(PosState::Online, None);
        Repositories::new(&fixture.database)
            .outbox
            .insert_outbox_item(&crate::db::repos::outbox::NewOutboxItem {
                item_type: SyncItemType::Sale,
                item_id: "missing-sale".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("queue an unbatchable row");

        let outcome = ReconnectService::run_sync_pass(&fixture.state, SyncTrigger::Pending)
            .await
            .expect("sync pass");
        assert!(!outcome.completed);
        assert!(!outcome.catalog_pulled);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .iter()
                .all(
                    |request| !String::from_utf8_lossy(&request.body).contains("query CatalogSync")
                ),
            "catalog must wait for an empty outbox"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn a_batch_drains_before_catalog_and_refreshes_inventory_once() {
        let server = MockServer::start().await;
        let fixture = fixture(
            &server,
            Some(auth_state(
                REFRESHED_EXPIRES,
                REFRESHED_GRACE,
                Some(ACCESS_EXPIRES),
            )),
            Some(ACCESS_TOKEN),
        )
        .await;
        fixture.state.set_state(PosState::Online, None);
        seed_queued_sale(&fixture).await;
        crate::db::repos::test_support::seed_catalog(&fixture.database).await;
        Repositories::new(&fixture.database)
            .stock
            .set_stock_balance(&StockBalance {
                product_id: "product-1".to_owned(),
                location: StockLocation::Store,
                qty: "20".to_owned(),
                min_qty: Some("1".to_owned()),
                status: StockStatus::Ok,
                is_negative: false,
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed local stock before the catalog refresh");
        mount_nonce(&server).await;
        mount_batch_ok(&server).await;
        mount_invoice(&server, "INV-1").await;
        mount_catalog(
            &server,
            json!([{
                "productId": "product-1",
                "location": "STORE",
                "qty": "9",
                "minQty": "1",
                "status": "OK",
                "isNegative": false
            }]),
            json!([]),
        )
        .await;

        let outcome = ReconnectService::run_sync_pass(&fixture.state, SyncTrigger::Pending)
            .await
            .expect("drain pass");
        assert_eq!(outcome.batches, 1);
        assert!(outcome.catalog_pulled);
        assert!(outcome.completed);
        assert_eq!(fixture.state.pos_state(), PosState::Online);

        let repositories = Repositories::new(&fixture.database);
        let sale = repositories
            .sales
            .get_sale(SALE_ID)
            .await
            .expect("sale")
            .expect("sale row");
        assert_eq!(sale.sync_state, crate::db::repos::SyncState::Synced);
        assert_eq!(sale.server_id.as_deref(), Some("server-sale-1"));
        assert_eq!(sale.invoice_no.as_deref(), Some("INV-1"));
        let balances = repositories
            .stock
            .list_stock_balances()
            .await
            .expect("stock");
        assert_eq!(
            balances
                .iter()
                .find(|balance| balance.product_id == "product-1")
                .expect("refreshed balance")
                .qty,
            "9",
            "the server snapshot must replace, not double, the local stock"
        );
        assert!(
            repositories
                .outbox
                .sync_status()
                .await
                .expect("sync status")
                .pending
                == 0
        );

        let requests = server.received_requests().await.expect("requests");
        let position = |marker: &str| {
            requests
                .iter()
                .position(|request| String::from_utf8_lossy(&request.body).contains(marker))
                .unwrap_or_else(|| panic!("missing {marker} request"))
        };
        assert!(
            position("mutation SyncOfflineBatch") < position("query CatalogSync"),
            "batch upload must finish before catalog sync"
        );

        fixture.shutdown().await;
    }
}
