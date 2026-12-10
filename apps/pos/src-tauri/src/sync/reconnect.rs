//! Background health probing and the reconnect/sync pass.
//!
//! One task owns the health hysteresis. Sync only runs while unlocked, pauses
//! on locked/auth/blocked/pending states, and wakes immediately after unlock.
//! A reconnect refreshes the offline token, drains the outbox, fetches missing
//! invoices, and pulls catalog/stock/settings only after the queue is empty.

use tauri::{AppHandle, Manager};

use crate::api::HealthStatus;
use crate::api::error::{
    API_UNAVAILABLE, CLOCK_SKEW, FORBIDDEN, INTERNAL_SERVER_ERROR, INVALID_NONCE,
    INVALID_SIGNATURE, NETWORK_ERROR, RATE_LIMITED, UNAUTHENTICATED,
};
use crate::auth::session::{AuthOutcome, SessionManager};
use crate::catalog::{CatalogService, CatalogSyncOptions};
use crate::db::repos::Repositories;
use crate::error::{AUTH_REQUIRED, BLOCKED, PosError};
use crate::ipc::AppState;
use crate::ipc::dto::{AuthSessionView, SyncStatusView};
use crate::ipc::events;
use crate::outbox::service::OutboxService;
use crate::sync::batch::MAX_BATCH_ORDERS;
use crate::sync::health::{Connectivity, HealthMonitor, HealthTransition, ONLINE_INTERVAL};
use crate::sync::state::{
    OfflineAuthorization, PosEvent, PosState, apply_offline_token_expiry, sync_allowed,
};

/// Batches drained in one pass before yielding to the next health tick.
pub const MAX_DRAIN_BATCHES: usize = 256;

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
            let wait = {
                let state = app.state::<AppState>();
                if sync_allowed(state.session().is_unlocked().await, state.pos_state()) {
                    monitor.next_interval()
                } else {
                    ONLINE_INTERVAL
                }
            };
            let notified = async {
                let state = app.state::<AppState>();
                state.wait_for_sync_wake().await;
            };
            tokio::select! {
                _ = notified => {}
                _ = tokio::time::sleep(wait) => {}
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
            Probe::Success => match monitor.record_success() {
                HealthTransition::Reconnecting => {
                    let pass = Self::run_sync_pass(state, SyncTrigger::Reconnect).await?;
                    Ok(TickOutcome {
                        paused: false,
                        pass: Some(pass),
                    })
                }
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
            },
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
        if !sync_allowed(session.is_unlocked().await, state.pos_state()) {
            return Ok(outcome);
        }
        if let Some(batch) = OutboxService::build_or_resume(session, MAX_BATCH_ORDERS).await? {
            let _upload = match OutboxService::upload_batch(session, &batch).await {
                Ok(upload) => upload,
                Err(error) => return Err(handle_pass_error(state, error).await),
            };
            outcome.batches += 1;
            // Result application lands with reconciliation. Do not re-upload
            // the same in-flight batch in this pass.
        }

        let database = session.database().await?;
        let repositories = Repositories::new(&database);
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

fn is_connectivity_failure(error: &PosError) -> bool {
    error.retryable
        || matches!(
            error.code,
            NETWORK_ERROR | API_UNAVAILABLE | INTERNAL_SERVER_ERROR | RATE_LIMITED
        )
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
    let database = state.session().database().await?;
    let repositories = Repositories::new(&database);
    Ok(repositories.outbox.pending_count().await? > 0)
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
        return true;
    };
    expires_at <= now + chrono::Duration::seconds(60)
}

async fn handle_refresh_error(state: &AppState, error: PosError) -> PosError {
    let error = state.session().apply_api_error(error).await;
    if error.code == BLOCKED {
        state.set_state(PosState::Blocked, Some("device blocked"));
    } else if is_connectivity_failure(&error) {
        state.apply(PosEvent::ConnectionLost, Some("the server is unreachable"));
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
    use crate::db::repos::outbox::SyncItemType;
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};
    use crate::ipc::AppState;
    use crate::ipc::dto::ConnectionState;

    const DEVICE_USER: &str = "device-user";
    const ACCESS_TOKEN: &str = "access-token";
    const ACCESS_EXPIRES: &str = "2026-12-09T10:20:00.000Z";
    const REFRESHED_EXPIRES: &str = "2026-12-16T10:00:00.000Z";
    const REFRESHED_GRACE: &str = "2026-12-23T10:00:00.000Z";
    const DEVICE_ID: &str = "11111111-1111-4111-8111-111111111111";
    const KEY_ID: &str = "key-1";
    const SERVER_TIME: &str = "2026-12-09T10:00:00.000Z";
    const PRODUCT_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e73";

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
                    "sku": "SKU-1",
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
    async fn offline_expiry_progresses_without_health_changes() {
        let server = MockServer::start().await;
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

        assert!(apply_offline_authorization(&fixture.state).await);
        assert_eq!(fixture.state.pos_state(), PosState::Grace);

        fixture.clock.advance(Duration::hours(3));
        assert!(apply_offline_authorization(&fixture.state).await);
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

        let outcome = ReconnectService::tick(&fixture.state, &mut monitor)
            .await
            .expect("paused tick");
        assert!(outcome.paused);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "a locked terminal must not probe the network"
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
    async fn sync_now_does_not_flip_connectivity_on_failure() {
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
        fixture.state.set_state(PosState::Offline, None);

        let error = ReconnectService::sync_now(&fixture.state)
            .await
            .expect_err("network failure");
        assert!(error.retryable);
        assert_eq!(fixture.state.pos_state(), PosState::Offline);
        assert_eq!(fixture.state.connection(), ConnectionState::Offline);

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
}
