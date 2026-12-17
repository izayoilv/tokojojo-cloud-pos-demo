//! Kiosk lifecycle: single-instance lock, heartbeat, and graceful shutdown.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use chrono::{SecondsFormat, Utc};
use fs4::FileExt;
use tokio::runtime::Handle;
use tokio::task::JoinHandle;

use crate::db::PosDatabase;
use crate::error::{
    APP_START_FAILED, HEARTBEAT_FAILED, PosError, SINGLE_INSTANCE_LOCKED, STORAGE_FAILED,
};

pub const DEFAULT_DATA_DIR: &str = "/var/lib/tokojojo";
pub const DEFAULT_RUNTIME_DIR: &str = "/run/tokojojo";
pub const DATA_DIR_ENV: &str = "POS_DATA_DIR";
pub const RUNTIME_DIR_ENV: &str = "POS_RUNTIME_DIR";
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(10);

pub const LOCK_FILE_NAME: &str = "pos.lock";
pub const HEARTBEAT_FILE_NAME: &str = "heartbeat";

const HEARTBEAT_TEMP_PREFIX: &str = ".heartbeat-";

pub fn data_dir() -> PathBuf {
    configured_dir(DATA_DIR_ENV, DEFAULT_DATA_DIR)
}

pub fn runtime_dir() -> PathBuf {
    configured_dir(RUNTIME_DIR_ENV, DEFAULT_RUNTIME_DIR)
}

/// Debug builds may point the kiosk paths at a development directory; release
/// builds always use the systemd contract paths.
fn configured_dir(variable: &str, default: &str) -> PathBuf {
    if cfg!(debug_assertions)
        && let Some(value) = std::env::var_os(variable).filter(|value| !value.is_empty())
    {
        return PathBuf::from(value);
    }
    PathBuf::from(default)
}

/// Returns the current Tokio handle, falling back to Tauri's global runtime.
///
/// `tauri::Builder::setup` runs on the main thread where no Tokio context is
/// entered, but Tauri's async runtime is available. Falling back keeps startup
/// panic-free; `Heartbeat::start` maps the absence of both to
/// `APP_START_FAILED` when called without a handle.
pub fn runtime_handle() -> Result<Handle, PosError> {
    match Handle::try_current() {
        Ok(handle) => Ok(handle),
        Err(_) => {
            let handle = tauri::async_runtime::handle();
            Ok(handle.inner().clone())
        }
    }
}

/// Exclusive advisory lock that keeps a second POS process out of the data dir.
#[derive(Debug)]
pub struct KioskGuard {
    _file: File,
    path: PathBuf,
}

impl KioskGuard {
    pub fn acquire(data_dir: impl AsRef<Path>) -> Result<Self, PosError> {
        let path = data_dir.as_ref().join(LOCK_FILE_NAME);
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&path).map_err(|error| {
            PosError::new(
                STORAGE_FAILED,
                format!("cannot open instance lock {}: {error}", path.display()),
            )
        })?;
        secure_file(&file, &path)?;

        match FileExt::try_lock(&file) {
            Ok(()) => Ok(Self { _file: file, path }),
            Err(fs4::TryLockError::WouldBlock) => Err(PosError::new(
                SINGLE_INSTANCE_LOCKED,
                format!(
                    "another POS instance already holds the lock {}",
                    path.display()
                ),
            )),
            Err(fs4::TryLockError::Error(error)) => Err(PosError::new(
                STORAGE_FAILED,
                format!("cannot lock {}: {error}", path.display()),
            )),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Periodic heartbeat file consumed by the kiosk monitor.
#[derive(Debug)]
pub struct Heartbeat {
    path: PathBuf,
    task: Option<JoinHandle<()>>,
}

impl Heartbeat {
    pub fn start(runtime_dir: impl AsRef<Path>, interval: Duration) -> Result<Self, PosError> {
        let runtime = Handle::try_current().map_err(|error| {
            PosError::new(
                APP_START_FAILED,
                format!("no async runtime available for heartbeat: {error}"),
            )
        })?;
        Self::start_with_handle(&runtime, runtime_dir, interval)
    }

    pub fn start_with_handle(
        runtime: &Handle,
        runtime_dir: impl AsRef<Path>,
        interval: Duration,
    ) -> Result<Self, PosError> {
        if interval.is_zero() {
            return Err(PosError::new(
                HEARTBEAT_FAILED,
                "heartbeat interval must be greater than zero",
            ));
        }

        let path = runtime_dir.as_ref().join(HEARTBEAT_FILE_NAME);
        write_heartbeat(&path)?;

        let task_path = path.clone();
        let task = runtime.spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if let Err(error) = write_heartbeat(&task_path) {
                    tracing::warn!(
                        code = error.code,
                        "heartbeat update failed: {}",
                        error.message
                    );
                }
            }
        });

        Ok(Self {
            path,
            task: Some(task),
        })
    }

    /// Aborts and joins the writer before deleting the file, so a refresh that
    /// is already in progress cannot recreate the heartbeat after removal.
    pub async fn remove(mut self) -> Result<(), PosError> {
        self.stop().await;
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(PosError::new(
                HEARTBEAT_FAILED,
                format!("cannot remove heartbeat {}: {error}", self.path.display()),
            )),
        }
    }

    async fn stop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
            if let Err(error) = task.await
                && !error.is_cancelled()
            {
                tracing::warn!("heartbeat task failed while stopping: {error}");
            }
        }
    }
}

impl Drop for Heartbeat {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

fn write_heartbeat(path: &Path) -> Result<(), PosError> {
    let directory = path.parent().ok_or_else(|| {
        PosError::new(
            HEARTBEAT_FAILED,
            format!("heartbeat path {} has no parent directory", path.display()),
        )
    })?;
    let temporary = directory.join(format!(
        "{HEARTBEAT_TEMP_PREFIX}{}.tmp",
        uuid::Uuid::now_v7()
    ));
    let timestamp = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);

    let result = write_heartbeat_file(&temporary, &format!("{timestamp}\n"))
        .and_then(|()| fs::rename(&temporary, path));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }

    result.map_err(|error| {
        PosError::new(
            HEARTBEAT_FAILED,
            format!("cannot write heartbeat {}: {error}", path.display()),
        )
    })
}

fn write_heartbeat_file(path: &Path, contents: &str) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(contents.as_bytes())?;
    secure_file(&file, path)
        .map_err(|error| io::Error::other(format!("cannot secure heartbeat: {error}")))
}

#[cfg(unix)]
fn secure_file(file: &File, path: &Path) -> Result<(), PosError> {
    use std::os::unix::fs::PermissionsExt;

    file.set_permissions(fs::Permissions::from_mode(0o600))
        .map_err(|error| {
            PosError::new(
                STORAGE_FAILED,
                format!("cannot set 0600 permissions on {}: {error}", path.display()),
            )
        })
}

#[cfg(not(unix))]
fn secure_file(_file: &File, _path: &Path) -> Result<(), PosError> {
    Ok(())
}

/// Result of the shutdown sequence; each step runs even if an earlier one fails.
#[derive(Debug)]
pub struct ShutdownReport {
    pub checkpoint: Result<(), PosError>,
    pub close: Result<(), PosError>,
    pub heartbeat: Result<(), PosError>,
}

/// Owns the resources that SIGTERM must release in order.
pub struct PosShutdown {
    database: Option<PosDatabase>,
    heartbeat: Heartbeat,
}

impl PosShutdown {
    pub fn new(database: Option<PosDatabase>, heartbeat: Heartbeat) -> Self {
        Self {
            database,
            heartbeat,
        }
    }

    pub async fn run(self) -> ShutdownReport {
        let checkpoint = match &self.database {
            Some(database) => database.checkpoint().await,
            None => Ok(()),
        };
        if let Err(error) = &checkpoint {
            tracing::error!(
                code = error.code,
                "shutdown checkpoint failed: {}",
                error.message
            );
        }

        let close = match self.database {
            Some(database) => database.close().await,
            None => Ok(()),
        };
        if let Err(error) = &close {
            tracing::error!(
                code = error.code,
                "shutdown close failed: {}",
                error.message
            );
        }

        let heartbeat = self.heartbeat.remove().await;
        if let Err(error) = &heartbeat {
            tracing::error!(
                code = error.code,
                "shutdown heartbeat removal failed: {}",
                error.message
            );
        }

        ShutdownReport {
            checkpoint,
            close,
            heartbeat,
        }
    }
}

/// Owns the single-instance guard, heartbeat, and (from Task 10 on) the database
/// that a clean exit or SIGTERM must shut down.
pub struct KioskLifecycle {
    _guard: KioskGuard,
    heartbeat: Heartbeat,
    database: Option<PosDatabase>,
}

impl KioskLifecycle {
    pub fn start(
        runtime: &Handle,
        data_dir: impl AsRef<Path>,
        runtime_dir: impl AsRef<Path>,
        interval: Duration,
        database: Option<PosDatabase>,
    ) -> Result<Self, PosError> {
        let guard = KioskGuard::acquire(data_dir)?;
        Self::with_guard(runtime, guard, runtime_dir, interval, database)
    }

    pub fn with_guard(
        runtime: &Handle,
        guard: KioskGuard,
        runtime_dir: impl AsRef<Path>,
        interval: Duration,
        database: Option<PosDatabase>,
    ) -> Result<Self, PosError> {
        let heartbeat = Heartbeat::start_with_handle(runtime, runtime_dir, interval)?;
        Ok(Self::new(guard, heartbeat, database))
    }

    pub fn new(guard: KioskGuard, heartbeat: Heartbeat, database: Option<PosDatabase>) -> Self {
        Self {
            _guard: guard,
            heartbeat,
            database,
        }
    }

    pub async fn stop(self) -> ShutdownReport {
        PosShutdown::new(self.database, self.heartbeat).run().await
    }
}

/// Slot shared by the Tauri setup hook, the SIGTERM task, and the normal exit
/// path. Whichever path runs first takes the lifecycle; the other waits for the
/// same shutdown to finish instead of racing it.
#[derive(Clone)]
pub struct KioskLifecycleSlot {
    lifecycle: Arc<Mutex<Option<KioskLifecycle>>>,
    phase: tokio::sync::watch::Sender<ShutdownPhase>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShutdownPhase {
    Starting,
    Ready,
    Stopping,
    Stopped,
}

pub fn lifecycle_slot() -> KioskLifecycleSlot {
    let (phase, _receiver) = tokio::sync::watch::channel(ShutdownPhase::Starting);
    KioskLifecycleSlot {
        lifecycle: Arc::new(Mutex::new(None)),
        phase,
    }
}

pub fn store_lifecycle(slot: &KioskLifecycleSlot, lifecycle: KioskLifecycle) {
    *lifecycle_guard(slot) = Some(lifecycle);
    let _ = slot.phase.send_replace(ShutdownPhase::Ready);
}

pub async fn stop_lifecycle(slot: &KioskLifecycleSlot) -> Option<ShutdownReport> {
    stop_lifecycle_observing_startup(slot, || {}).await
}

/// `on_starting_wait` runs once, after `Starting` is observed and the mutex is
/// released, immediately before the wait for a stored lifecycle. Tests use it
/// as a barrier proving the handler is blocked in the startup window.
async fn stop_lifecycle_observing_startup(
    slot: &KioskLifecycleSlot,
    on_starting_wait: impl FnOnce(),
) -> Option<ShutdownReport> {
    let mut on_starting_wait = Some(on_starting_wait);
    let mut phase = slot.phase.subscribe();
    loop {
        let mut waiting_for_startup = false;
        let lifecycle = {
            let mut guard = lifecycle_guard(slot);
            let current = {
                let phase_ref = phase.borrow_and_update();
                *phase_ref
            };
            match current {
                ShutdownPhase::Stopped => return None,
                ShutdownPhase::Starting => {
                    waiting_for_startup = true;
                    None
                }
                ShutdownPhase::Stopping => None,
                ShutdownPhase::Ready => match guard.take() {
                    Some(lifecycle) => {
                        let _ = slot.phase.send_replace(ShutdownPhase::Stopping);
                        Some(lifecycle)
                    }
                    None => {
                        let _ = slot.phase.send_replace(ShutdownPhase::Stopped);
                        return None;
                    }
                },
            }
        };

        if waiting_for_startup && let Some(observer) = on_starting_wait.take() {
            observer();
        }

        if let Some(lifecycle) = lifecycle {
            let report = lifecycle.stop().await;
            let _ = slot.phase.send_replace(ShutdownPhase::Stopped);
            return Some(report);
        }

        if phase.changed().await.is_err() {
            return None;
        }
    }
}

fn lifecycle_guard(slot: &KioskLifecycleSlot) -> MutexGuard<'_, Option<KioskLifecycle>> {
    match slot.lifecycle.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

pub fn install_shutdown_handler(
    runtime: &Handle,
    slot: KioskLifecycleSlot,
) -> Result<(), PosError> {
    install_shutdown_handler_observing_startup(runtime, slot, || {})
}

fn install_shutdown_handler_observing_startup(
    runtime: &Handle,
    slot: KioskLifecycleSlot,
    on_starting_wait: impl FnOnce() + Send + 'static,
) -> Result<(), PosError> {
    #[cfg(unix)]
    {
        let runtime_guard = runtime.enter();
        let mut signal = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .map_err(|error| {
                PosError::new(
                    APP_START_FAILED,
                    format!("cannot install SIGTERM handler: {error}"),
                )
            })?;
        drop(runtime_guard);

        runtime.spawn(async move {
            let _ = signal.recv().await;
            tracing::info!("SIGTERM received; stopping POS");
            if let Some(report) = stop_lifecycle_observing_startup(&slot, on_starting_wait).await {
                tracing::info!(
                    checkpoint = report.checkpoint.is_ok(),
                    close = report.close.is_ok(),
                    heartbeat = report.heartbeat.is_ok(),
                    "POS shutdown complete"
                );
            }
            std::process::exit(0);
        });

        Ok(())
    }

    #[cfg(not(unix))]
    {
        let _ = (runtime, slot, on_starting_wait);
        Err(PosError::new(
            APP_START_FAILED,
            "SIGTERM handling is only supported on Unix",
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    use chrono::{DateTime, Utc};
    use tempfile::TempDir;

    use super::*;
    use crate::db::repos::test_support::{open_migrated, temp_db};
    use crate::error::{APP_START_FAILED, DB_CLOSED, SINGLE_INSTANCE_LOCKED};

    const CROSS_PROCESS_HELPER: &str = "kiosk::tests::cross_process_lock_helper";
    const CROSS_PROCESS_DIR_ENV: &str = "POS_TEST_LOCK_DIR";
    const SIGTERM_HELPER: &str = "kiosk::tests::sigterm_helper";
    const SIGTERM_ROOT_ENV: &str = "POS_TEST_SIGTERM_ROOT";
    const SIGTERM_STARTUP_HELPER: &str = "kiosk::tests::sigterm_startup_helper";
    const SIGTERM_STARTUP_ROOT_ENV: &str = "POS_TEST_SIGTERM_STARTUP_ROOT";
    const HANDLER_READY_FILE: &str = "handler-ready";
    const HANDLER_WAITING_FILE: &str = "handler-waiting";
    const STARTUP_COMPLETE_FILE: &str = "startup-complete";
    const START_TRIGGER_FILE: &str = "start-trigger";

    fn data_dir() -> TempDir {
        tempfile::tempdir().expect("temp data dir")
    }

    /// The harness spawns helper processes in parallel; a child briefly shares
    /// an inherited open file description between `fork` and `exec`, so a
    /// released `flock` can look contended for a moment. Retry with a bounded
    /// deadline, which still fails on a real leaked guard.
    fn acquire_after_release(path: &Path) -> KioskGuard {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            match KioskGuard::acquire(path) {
                Ok(guard) => return guard,
                Err(error) if error.code == SINGLE_INSTANCE_LOCKED && Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!("lock {} was not released: {error:?}", path.display()),
            }
        }
    }

    fn spawn_helper(helper: &str, env: &str, root: &Path) -> std::process::Child {
        Command::new(std::env::current_exe().expect("test executable"))
            .arg(helper)
            .arg("--exact")
            .arg("--nocapture")
            .env(env, root)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn helper")
    }

    fn wait_for_file(child: &mut std::process::Child, path: &Path) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !path.exists() {
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("timed out waiting for {}", path.display());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn wait_for_exit(child: &mut std::process::Child) -> std::process::ExitStatus {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(status) = child.try_wait().expect("poll helper") {
                return status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("helper did not exit in time");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn send_sigterm(child: &std::process::Child) {
        let status = Command::new("kill")
            .arg("-TERM")
            .arg(child.id().to_string())
            .status()
            .expect("send SIGTERM");
        assert!(status.success(), "kill must deliver SIGTERM");
    }

    fn run_lock_helper(directory: &Path) -> std::process::ExitStatus {
        Command::new(std::env::current_exe().expect("current test executable"))
            .arg(CROSS_PROCESS_HELPER)
            .arg("--exact")
            .arg("--nocapture")
            .env(CROSS_PROCESS_DIR_ENV, directory)
            .output()
            .expect("run cross-process lock helper")
            .status
    }

    #[test]
    fn cross_process_lock_helper() {
        let Ok(directory) = std::env::var(CROSS_PROCESS_DIR_ENV) else {
            return;
        };
        let code = match KioskGuard::acquire(directory) {
            Ok(_) => 0,
            Err(error) if error.code == SINGLE_INSTANCE_LOCKED => 3,
            Err(_) => 4,
        };
        std::process::exit(code);
    }

    #[test]
    fn rejects_a_second_instance_in_the_same_data_dir() {
        let directory = data_dir();
        let _guard = KioskGuard::acquire(directory.path()).expect("first lock");

        let error = KioskGuard::acquire(directory.path()).expect_err("second lock must fail");

        assert_eq!(error.code, SINGLE_INSTANCE_LOCKED);
    }

    #[test]
    fn rejects_a_second_instance_without_touching_in_progress_staging() {
        let directory = tempfile::tempdir().expect("temp data dir");
        let staging = directory
            .path()
            .join(crate::auth::enroll::ENROLLMENT_STAGING_DIR_NAME);
        fs::create_dir_all(&staging).expect("create staging dir");
        fs::write(staging.join("pos.sqlite3"), b"staged").expect("write staged file");
        let _guard = KioskGuard::acquire(directory.path()).expect("first lock");

        let error = KioskGuard::acquire(directory.path()).expect_err("second lock must fail");

        assert_eq!(error.code, SINGLE_INSTANCE_LOCKED);
        assert!(
            staging.join("pos.sqlite3").is_file(),
            "a rejected second instance must not run startup recovery over active staging"
        );
    }

    #[test]
    fn rejects_a_second_process_in_the_same_data_dir() {
        let directory = data_dir();
        let guard = KioskGuard::acquire(directory.path()).expect("first lock");

        let child = run_lock_helper(directory.path());
        assert_eq!(
            child.code(),
            Some(3),
            "another process must observe the held lock"
        );

        drop(guard);
        let child = run_lock_helper(directory.path());
        assert_eq!(
            child.code(),
            Some(0),
            "another process must acquire the released lock"
        );
    }

    #[test]
    fn sigterm_helper() {
        let Ok(root) = std::env::var(SIGTERM_ROOT_ENV) else {
            return;
        };
        let root = PathBuf::from(root);
        let data = root.join("data");
        let runtime_dir = root.join("run");
        fs::create_dir_all(&data).expect("create helper data dir");
        fs::create_dir_all(&runtime_dir).expect("create helper runtime dir");

        let runtime = runtime_handle().expect("resolve async runtime");
        let slot = lifecycle_slot();
        install_shutdown_handler(&runtime, slot.clone()).expect("install helper SIGTERM handler");
        fs::write(root.join(HANDLER_READY_FILE), b"ready").expect("write handler marker");

        let lifecycle =
            KioskLifecycle::start(&runtime, &data, &runtime_dir, HEARTBEAT_INTERVAL, None)
                .expect("start helper lifecycle");
        store_lifecycle(&slot, lifecycle);
        fs::write(root.join(STARTUP_COMPLETE_FILE), b"done").expect("write startup marker");

        loop {
            std::thread::park();
        }
    }

    #[test]
    fn sigterm_startup_helper() {
        let Ok(root) = std::env::var(SIGTERM_STARTUP_ROOT_ENV) else {
            return;
        };
        let root = PathBuf::from(root);
        let data = root.join("data");
        let runtime_dir = root.join("run");
        fs::create_dir_all(&data).expect("create startup helper data dir");
        fs::create_dir_all(&runtime_dir).expect("create startup helper runtime dir");

        let runtime = runtime_handle().expect("resolve async runtime");
        let slot = lifecycle_slot();
        let waiting = root.join(HANDLER_WAITING_FILE);
        install_shutdown_handler_observing_startup(&runtime, slot.clone(), move || {
            fs::write(&waiting, b"waiting").expect("write handler waiting marker");
        })
        .expect("install startup helper SIGTERM handler");
        fs::write(root.join(HANDLER_READY_FILE), b"ready").expect("write handler marker");

        let trigger = root.join(START_TRIGGER_FILE);
        while !trigger.exists() {
            std::thread::sleep(Duration::from_millis(10));
        }

        let lifecycle =
            KioskLifecycle::start(&runtime, &data, &runtime_dir, HEARTBEAT_INTERVAL, None)
                .expect("start delayed helper lifecycle");
        // Publish readiness only after the marker: a handler waiting in
        // `Starting` may exit the process as soon as the slot becomes `Ready`.
        fs::write(root.join(STARTUP_COMPLETE_FILE), b"done").expect("write startup marker");
        store_lifecycle(&slot, lifecycle);

        loop {
            std::thread::park();
        }
    }

    #[test]
    fn sigterm_removes_heartbeat_and_exits_zero() {
        let root = tempfile::tempdir().expect("temp sigterm root");
        let ready = root.path().join(HANDLER_READY_FILE);
        let started = root.path().join(STARTUP_COMPLETE_FILE);
        let heartbeat = root.path().join("run").join(HEARTBEAT_FILE_NAME);
        let mut child = spawn_helper(SIGTERM_HELPER, SIGTERM_ROOT_ENV, root.path());

        wait_for_file(&mut child, &ready);
        wait_for_file(&mut child, &started);
        assert!(heartbeat.exists(), "steady state must have a heartbeat");

        send_sigterm(&child);
        let status = wait_for_exit(&mut child);

        assert_eq!(status.code(), Some(0), "SIGTERM exit: {status:?}");
        assert!(
            !heartbeat.exists(),
            "SIGTERM must remove the heartbeat before exit"
        );
    }

    #[test]
    fn sigterm_before_heartbeat_readiness_waits_and_cleans_up() {
        let root = tempfile::tempdir().expect("temp sigterm startup root");
        let ready = root.path().join(HANDLER_READY_FILE);
        let waiting = root.path().join(HANDLER_WAITING_FILE);
        let started = root.path().join(STARTUP_COMPLETE_FILE);
        let trigger = root.path().join(START_TRIGGER_FILE);
        let heartbeat = root.path().join("run").join(HEARTBEAT_FILE_NAME);
        let mut child = spawn_helper(
            SIGTERM_STARTUP_HELPER,
            SIGTERM_STARTUP_ROOT_ENV,
            root.path(),
        );

        wait_for_file(&mut child, &ready);
        send_sigterm(&child);
        // Blocks until the handler is parked in the `Starting` wait, so startup
        // below deterministically races against that phase.
        wait_for_file(&mut child, &waiting);
        fs::write(&trigger, b"go").expect("trigger delayed startup");
        let status = wait_for_exit(&mut child);

        assert_eq!(status.code(), Some(0), "SIGTERM exit: {status:?}");
        assert!(
            started.exists(),
            "startup must complete after the early SIGTERM"
        );
        assert!(
            !heartbeat.exists(),
            "early SIGTERM must still remove the heartbeat published later"
        );
    }

    #[test]
    fn releases_the_lock_when_the_guard_is_dropped() {
        let directory = data_dir();
        let guard = KioskGuard::acquire(directory.path()).expect("first lock");

        drop(guard);

        acquire_after_release(directory.path());
    }

    #[test]
    fn heartbeat_without_a_runtime_returns_an_error_instead_of_panicking() {
        let directory = data_dir();

        let error = Heartbeat::start(directory.path(), Duration::from_secs(1))
            .expect_err("heartbeat must require a runtime");

        assert_eq!(error.code, APP_START_FAILED);
        assert!(
            !directory.path().join(HEARTBEAT_FILE_NAME).exists(),
            "runtime check must happen before writing the heartbeat"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn creates_lock_and_heartbeat_with_0600_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let data = data_dir();
        let _guard = KioskGuard::acquire(data.path()).expect("lock");
        let lock_mode = fs::metadata(data.path().join(LOCK_FILE_NAME))
            .expect("lock metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(lock_mode, 0o600, "lock mode: {lock_mode:o}");

        let runtime = data_dir();
        let heartbeat =
            Heartbeat::start(runtime.path(), Duration::from_secs(10)).expect("start heartbeat");
        let heartbeat_mode = fs::metadata(runtime.path().join(HEARTBEAT_FILE_NAME))
            .expect("heartbeat metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(heartbeat_mode, 0o600, "heartbeat mode: {heartbeat_mode:o}");

        heartbeat.remove().await.expect("remove heartbeat");
    }

    #[tokio::test]
    async fn writes_a_fresh_heartbeat_and_removes_it_on_clean_exit() {
        let directory = data_dir();
        let heartbeat =
            Heartbeat::start(directory.path(), Duration::from_millis(20)).expect("start heartbeat");
        let path = directory.path().join(HEARTBEAT_FILE_NAME);

        let first_raw = fs::read_to_string(&path).expect("heartbeat file exists");
        let first: DateTime<Utc> = first_raw.trim().parse().expect("RFC 3339 heartbeat");
        let age = Utc::now().signed_duration_since(first);
        assert!(
            age.num_seconds().abs() < 5,
            "heartbeat must be fresh: {age}"
        );

        tokio::time::sleep(Duration::from_millis(80)).await;
        let second_raw = fs::read_to_string(&path).expect("heartbeat updated");
        assert_ne!(first_raw, second_raw, "heartbeat content must refresh");

        heartbeat.remove().await.expect("remove heartbeat");

        assert!(!path.exists(), "clean exit must remove the heartbeat");
        let leftovers: Vec<_> = fs::read_dir(directory.path())
            .expect("read runtime dir")
            .map(|entry| entry.expect("dir entry").file_name())
            .collect();
        assert!(
            leftovers.is_empty(),
            "temporary files must not remain: {leftovers:?}"
        );
    }

    #[tokio::test]
    async fn removal_joins_the_writer_and_cannot_be_undone_by_a_refresh() {
        let directory = data_dir();
        let heartbeat =
            Heartbeat::start(directory.path(), Duration::from_millis(1)).expect("start heartbeat");
        let path = directory.path().join(HEARTBEAT_FILE_NAME);

        tokio::time::sleep(Duration::from_millis(5)).await;
        assert!(path.exists(), "heartbeat must be refreshing before removal");

        heartbeat.remove().await.expect("remove heartbeat");

        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(
            !path.exists(),
            "the joined writer must not recreate the heartbeat"
        );
    }

    #[tokio::test]
    async fn lifecycle_starts_and_stops_the_guard_heartbeat_and_database() {
        let (_database_dir, database_path) = temp_db();
        let database = open_migrated(&database_path).await;
        let probe = database.clone();
        let data = data_dir();
        let runtime = data_dir();
        let runtime_handle = Handle::current();
        let heartbeat_path = runtime.path().join(HEARTBEAT_FILE_NAME);

        let lifecycle = KioskLifecycle::start(
            &runtime_handle,
            data.path(),
            runtime.path(),
            Duration::from_millis(20),
            Some(database),
        )
        .expect("start lifecycle");

        assert!(heartbeat_path.is_file(), "heartbeat must be created");
        let error = KioskGuard::acquire(data.path()).expect_err("lifecycle must hold the lock");
        assert_eq!(error.code, SINGLE_INSTANCE_LOCKED);

        let report = lifecycle.stop().await;

        assert!(
            report.checkpoint.is_ok(),
            "checkpoint: {:?}",
            report.checkpoint
        );
        assert!(report.close.is_ok(), "close: {:?}", report.close);
        assert!(
            report.heartbeat.is_ok(),
            "heartbeat: {:?}",
            report.heartbeat
        );
        assert!(!heartbeat_path.exists(), "clean stop must remove heartbeat");
        acquire_after_release(data.path());
        let error = probe
            .schema_version()
            .await
            .expect_err("database must be closed after lifecycle stop");
        assert_eq!(error.code, DB_CLOSED);
    }

    #[tokio::test]
    async fn concurrent_stop_paths_share_one_shutdown() {
        let data = data_dir();
        let runtime = data_dir();
        let heartbeat_path = runtime.path().join(HEARTBEAT_FILE_NAME);
        let lifecycle = KioskLifecycle::start(
            &Handle::current(),
            data.path(),
            runtime.path(),
            Duration::from_secs(10),
            None,
        )
        .expect("start lifecycle");
        let slot = lifecycle_slot();
        store_lifecycle(&slot, lifecycle);

        let (first, second) = tokio::join!(stop_lifecycle(&slot), stop_lifecycle(&slot));

        assert!(
            first.is_some() ^ second.is_some(),
            "exactly one stop path must perform shutdown"
        );
        assert!(!heartbeat_path.exists(), "shutdown must remove heartbeat");
        acquire_after_release(data.path());
    }

    #[tokio::test]
    async fn stop_waits_for_a_lifecycle_that_is_still_starting() {
        let data = data_dir();
        let runtime = data_dir();
        let heartbeat_path = runtime.path().join(HEARTBEAT_FILE_NAME);
        let slot = lifecycle_slot();
        let (waiting_tx, waiting_rx) = tokio::sync::oneshot::channel();
        let stop_slot = slot.clone();
        let stop = tokio::spawn(async move {
            stop_lifecycle_observing_startup(&stop_slot, move || {
                let _ = waiting_tx.send(());
            })
            .await
        });

        waiting_rx
            .await
            .expect("stop must observe the Starting phase before the lifecycle exists");
        assert!(
            !stop.is_finished(),
            "stop must wait instead of exiting while the lifecycle is starting"
        );

        let lifecycle = KioskLifecycle::start(
            &Handle::current(),
            data.path(),
            runtime.path(),
            Duration::from_secs(10),
            None,
        )
        .expect("start lifecycle");
        store_lifecycle(&slot, lifecycle);

        let report = stop.await.expect("stop task").expect("shutdown report");
        assert!(
            report.checkpoint.is_ok(),
            "checkpoint: {:?}",
            report.checkpoint
        );
        assert!(report.close.is_ok(), "close: {:?}", report.close);
        assert!(
            report.heartbeat.is_ok(),
            "heartbeat: {:?}",
            report.heartbeat
        );
        assert!(
            !heartbeat_path.exists(),
            "shutdown must remove the heartbeat"
        );
        acquire_after_release(data.path());
    }

    #[tokio::test]
    async fn shutdown_removes_heartbeat_even_when_checkpoint_fails() {
        let (_database_dir, database_path) = temp_db();
        let database = open_migrated(&database_path).await;
        let closed = database.clone();
        closed.close().await.expect("close one database handle");

        let runtime = data_dir();
        let heartbeat =
            Heartbeat::start(runtime.path(), Duration::from_secs(10)).expect("start heartbeat");
        let heartbeat_path = runtime.path().join(HEARTBEAT_FILE_NAME);

        let report = PosShutdown::new(Some(database), heartbeat).run().await;

        let checkpoint = report
            .checkpoint
            .as_ref()
            .expect_err("checkpoint must fail on a closed database");
        assert_eq!(checkpoint.code, DB_CLOSED);
        assert!(
            report.heartbeat.is_ok(),
            "heartbeat: {:?}",
            report.heartbeat
        );
        assert!(
            !heartbeat_path.exists(),
            "heartbeat removal must run after a checkpoint failure"
        );
    }

    #[tokio::test]
    async fn shutdown_without_database_only_removes_heartbeat() {
        let runtime = data_dir();
        let heartbeat =
            Heartbeat::start(runtime.path(), Duration::from_secs(10)).expect("start heartbeat");
        let heartbeat_path = runtime.path().join(HEARTBEAT_FILE_NAME);

        let report = PosShutdown::new(None, heartbeat).run().await;

        assert!(report.checkpoint.is_ok());
        assert!(report.close.is_ok());
        assert!(report.heartbeat.is_ok());
        assert!(!heartbeat_path.exists());
    }
}
