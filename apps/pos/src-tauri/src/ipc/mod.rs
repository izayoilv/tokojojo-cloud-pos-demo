//! Tauri commands, events, and IPC DTOs.

pub mod commands;
pub mod dto;
pub mod events;

pub use dto::*;

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::api::ApiClient;
use crate::auth::acting::is_sales_role;
use crate::auth::enroll::{
    DATABASE_FILE_NAME, DEVICE_NAME_KEY, EnrollmentStore, enrollment_complete, enrollment_started,
};
use crate::auth::local_users::view_from_local;
use crate::auth::session::SessionManager;
use crate::config::RuntimeConfig;
use crate::db::repos::Repositories;
use crate::error::PosError;
use crate::metadata::db_meta_path;
use crate::shifts::service::shift_view;
use crate::sync::state::{PosEvent, PosState};

#[derive(Debug, Clone, PartialEq, Eq)]
struct TerminalState {
    pos_state: PosState,
    reason: Option<String>,
}

/// Shared Tauri state for the terminal.
///
/// It owns the HTTP client, the unlocked session, the enrollment store, the
/// runtime configuration, and the terminal state machine. Individual commands
/// access it through accessors so the webview never receives a handle.
pub struct AppState {
    client: ApiClient,
    session: SessionManager,
    enrollment: EnrollmentStore,
    data_dir: PathBuf,
    config: RuntimeConfig,
    terminal: Mutex<TerminalState>,
    sync_wake: tokio::sync::Notify,
    sync_serial: tokio::sync::Mutex<()>,
    sync_backoff: tokio::sync::Mutex<Option<tokio::time::Instant>>,
    enrollment_serial: tokio::sync::Mutex<()>,
}

impl AppState {
    pub fn new(
        client: ApiClient,
        session: SessionManager,
        enrollment: EnrollmentStore,
        data_dir: impl Into<PathBuf>,
        config: RuntimeConfig,
    ) -> Self {
        let data_dir = data_dir.into();
        let pos_state = boot_pos_state(&data_dir);
        Self {
            client,
            session,
            enrollment,
            data_dir,
            config,
            terminal: Mutex::new(TerminalState {
                pos_state,
                reason: initial_reason(pos_state).map(str::to_owned),
            }),
            sync_wake: tokio::sync::Notify::new(),
            sync_serial: tokio::sync::Mutex::new(()),
            sync_backoff: tokio::sync::Mutex::new(None),
            enrollment_serial: tokio::sync::Mutex::new(()),
        }
    }

    /// Wakes the background sync task after an unlock, login, or manual sync.
    ///
    /// `notify_one` stores one permit when the task is not sleeping yet, so a
    /// wake that races the loop is not lost.
    pub(crate) fn notify_sync(&self) {
        self.sync_wake.notify_one();
    }

    pub(crate) async fn wait_for_sync_wake(&self) {
        self.sync_wake.notified().await;
    }

    /// Serializes manual and background sync passes. Held only while a pass
    /// runs, never while waiting for one.
    pub(crate) async fn sync_guard(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.sync_serial.lock().await
    }

    /// Serializes device enrollment and local enrollment reset so reset cannot
    /// move the database or metadata while enrollment is in flight.
    pub(crate) async fn enrollment_guard(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.enrollment_serial.lock().await
    }

    /// Delays the next background sync pass after an application-level
    /// backpressure response. Transport failures are owned by the health
    /// monitor instead.
    pub(crate) async fn record_sync_backoff(&self, delay: std::time::Duration) {
        let mut backoff = self.sync_backoff.lock().await;
        *backoff = Some(tokio::time::Instant::now() + delay);
    }

    pub(crate) async fn clear_sync_backoff(&self) {
        *self.sync_backoff.lock().await = None;
    }

    /// Returns the remaining backoff, clearing an expired deadline.
    pub(crate) async fn sync_backoff_remaining(&self) -> Option<std::time::Duration> {
        let mut backoff = self.sync_backoff.lock().await;
        let deadline = backoff.as_ref()?;
        let now = tokio::time::Instant::now();
        if *deadline > now {
            Some(*deadline - now)
        } else {
            *backoff = None;
            None
        }
    }

    pub(crate) fn client(&self) -> &ApiClient {
        &self.client
    }

    pub(crate) fn session(&self) -> &SessionManager {
        &self.session
    }

    pub(crate) fn enrollment(&self) -> &EnrollmentStore {
        &self.enrollment
    }

    pub(crate) fn config(&self) -> &RuntimeConfig {
        &self.config
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn pos_state(&self) -> PosState {
        self.terminal().pos_state
    }

    pub fn connection(&self) -> ConnectionState {
        connection_for(self.pos_state())
    }

    pub fn reason(&self) -> Option<String> {
        self.terminal().reason
    }

    pub(crate) fn set_state(&self, pos_state: PosState, reason: Option<&str>) {
        let mut terminal = self
            .terminal
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        terminal.pos_state = pos_state;
        terminal.reason = reason.map(str::to_owned);
    }

    pub(crate) fn apply(&self, event: PosEvent, reason: Option<&str>) -> PosState {
        let mut terminal = self
            .terminal
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let next = terminal.pos_state.transition(event);
        if next != terminal.pos_state {
            terminal.pos_state = next;
            terminal.reason = reason.map(str::to_owned);
        }
        terminal.pos_state
    }

    fn terminal(&self) -> TerminalState {
        self.terminal
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub async fn auth_view(&self) -> AuthSessionView {
        self.session.view().await.into()
    }

    pub async fn app_session(&self) -> Result<Option<SessionView>, PosError> {
        let database = self.session.database().await?;
        let Some(user) = self.session.default_local_user().await? else {
            return Ok(None);
        };
        let shift = Repositories::new(&database)
            .shifts
            .current_shift(&user.id)
            .await?;
        Ok(Some(SessionView {
            user: view_from_local(&user),
            shift: shift.as_ref().map(shift_view).transpose()?,
        }))
    }

    pub async fn active_local_users(&self) -> Result<Vec<PosUserView>, PosError> {
        let database = self.session.database().await?;
        let users = Repositories::new(&database).users.list_users().await?;
        Ok(users
            .iter()
            .filter(|user| user.is_active && is_sales_role(user.role))
            .map(view_from_local)
            .collect())
    }

    pub async fn device_name(&self) -> Result<Option<String>, PosError> {
        let database = self.session.database().await?;
        Repositories::new(&database)
            .settings
            .get(DEVICE_NAME_KEY)
            .await
    }

    pub async fn catalog_counts(&self) -> Result<(u32, u32), PosError> {
        let database = self.session.database().await?;
        let repositories = Repositories::new(&database);
        let products = repositories.catalog.active_product_count().await?;
        let customers = repositories.customers.active_customer_count().await?;
        Ok((products, customers))
    }

    /// Real local sync status from the queue, batch items, meta, and auth view.
    ///
    /// A locked terminal has no database handle, so the queue counts stay zero
    /// and the connection is reported as locked rather than guessed.
    pub async fn sync_status(&self) -> Result<SyncStatusView, PosError> {
        let auth = self.auth_view().await;
        let mut status = SyncStatusView {
            connection: self.connection(),
            last_sync_at: None,
            pending: 0,
            accepted: 0,
            duplicate: 0,
            flagged: 0,
            rejected: 0,
            quarantine_count: 0,
            quarantine: Vec::new(),
            rejected_items: Vec::new(),
            queue_warning: false,
            queue_blocked: false,
            device_status: auth.device_status,
            server_time: auth.server_time,
            offline_expires_at: auth.offline_expires_at,
            grace_until: auth.grace_until,
        };
        if !auth.unlocked {
            return Ok(status);
        }

        let database = self.session.database().await?;
        let repositories = Repositories::new(&database);
        let meta = repositories.meta.load_meta().await?;
        let queue = repositories.outbox.sync_status().await?;
        status.last_sync_at = meta.last_sync_at;
        status.pending = to_u32(queue.pending);
        status.accepted = to_u32(queue.accepted);
        status.duplicate = to_u32(queue.duplicate);
        status.flagged = to_u32(queue.flagged);
        status.rejected = to_u32(queue.rejected);
        status.quarantine_count = to_u32(queue.quarantine_count);
        status.quarantine = queue
            .quarantine
            .into_iter()
            .map(|issue| crate::ipc::dto::QuarantineItemView {
                item_type: issue.item_type,
                item_id: issue.item_id,
                reason: issue.reason,
            })
            .collect();
        status.rejected_items = queue
            .rejected_items
            .into_iter()
            .map(|issue| crate::ipc::dto::RejectedItemView {
                item_id: issue.item_id,
                code: issue.code,
                message: issue.message,
            })
            .collect();
        let limits = crate::outbox::limits::check(&repositories, self.data_dir()).await?;
        status.queue_warning = limits.warn;
        status.queue_blocked = limits.blocked;
        Ok(status)
    }
}

fn to_u32(value: i64) -> u32 {
    u32::try_from(value.max(0)).unwrap_or(u32::MAX)
}

/// Startup mapping for a locked terminal.
///
/// A completion marker wins, a started marker without completion is a failed
/// new enrollment, and a database with db-meta but neither marker is a legacy
/// enrolled terminal. The PIN-change journal does not affect this decision.
pub(crate) fn boot_pos_state(data_dir: &Path) -> PosState {
    let database_present = data_dir.join(DATABASE_FILE_NAME).is_file();
    let completed = enrollment_complete(data_dir);
    let started = enrollment_started(data_dir);
    let device_enrolled = if completed {
        database_present
    } else if started {
        false
    } else {
        database_present && db_meta_path(data_dir).is_file()
    };
    PosState::Boot.transition(PosEvent::Boot {
        database_present,
        device_enrolled,
    })
}

fn initial_reason(pos_state: PosState) -> Option<&'static str> {
    match pos_state {
        PosState::Enrollment => Some("no database or device enrollment"),
        PosState::Lock => Some("terminal locked"),
        _ => None,
    }
}

/// Webview-facing connection derived from the terminal state. Health probes
/// own the online/offline transitions; this mapping never invents one.
pub fn connection_for(pos_state: PosState) -> ConnectionState {
    match pos_state {
        PosState::Online | PosState::OnlineSyncing => ConnectionState::Online,
        PosState::Offline => ConnectionState::Offline,
        PosState::Grace => ConnectionState::Grace,
        _ => ConnectionState::Locked,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn boot_maps_to_enrollment_without_database_or_enrollment_marker() {
        let directory = tempfile::tempdir().expect("temp data dir");
        assert_eq!(boot_pos_state(directory.path()), PosState::Enrollment);

        std::fs::write(directory.path().join(DATABASE_FILE_NAME), b"db")
            .expect("write database marker");
        assert_eq!(
            boot_pos_state(directory.path()),
            PosState::Enrollment,
            "a database without enrollment metadata is a partial enrollment"
        );

        std::fs::write(crate::metadata::db_meta_path(directory.path()), b"{}")
            .expect("write meta marker");
        assert_eq!(
            boot_pos_state(directory.path()),
            PosState::Lock,
            "a legacy database with db-meta and no markers must boot to lock"
        );

        crate::auth::enroll::write_enrollment_started_marker(directory.path())
            .expect("write started marker");
        assert_eq!(
            boot_pos_state(directory.path()),
            PosState::Enrollment,
            "a started marker without a completion marker is a failed new enrollment"
        );

        crate::auth::enroll::write_enrollment_marker(
            directory.path(),
            &crate::auth::enroll::EnrollmentMarker {
                device_id: "device-1".to_owned(),
                device_status: "PENDING".to_owned(),
                completed_at: "2026-12-09T10:00:00.000Z".to_owned(),
            },
        )
        .expect("write enrollment marker");
        assert_eq!(boot_pos_state(directory.path()), PosState::Lock);

        std::fs::write(
            crate::metadata::db_meta_next_path(directory.path()),
            b"{\"pending\":true}",
        )
        .expect("write db-meta journal");
        assert_eq!(
            boot_pos_state(directory.path()),
            PosState::Lock,
            "the PIN-change journal must not change the enrollment decision"
        );
    }

    #[test]
    fn connection_mapping_keeps_operational_states_honest() {
        for (state, expected) in [
            (PosState::Boot, ConnectionState::Locked),
            (PosState::Enrollment, ConnectionState::Locked),
            (PosState::Pending, ConnectionState::Locked),
            (PosState::Lock, ConnectionState::Locked),
            (PosState::Online, ConnectionState::Online),
            (PosState::OnlineSyncing, ConnectionState::Online),
            (PosState::Offline, ConnectionState::Offline),
            (PosState::Grace, ConnectionState::Grace),
            (PosState::HardLock, ConnectionState::Locked),
            (PosState::AuthRequired, ConnectionState::Locked),
            (PosState::Blocked, ConnectionState::Locked),
        ] {
            assert_eq!(connection_for(state), expected, "state {state:?}");
        }
    }
}
