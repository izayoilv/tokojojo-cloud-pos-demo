//! Kiosk lifecycle: single-instance lock, heartbeat, and graceful shutdown.

use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::{SecondsFormat, Utc};
use fs4::FileExt;
use tokio::task::JoinHandle;

use crate::db::PosDatabase;
use crate::error::{
    APP_START_FAILED, HEARTBEAT_FAILED, PosError, SINGLE_INSTANCE_LOCKED, STORAGE_FAILED,
};

pub const LOCK_FILE_NAME: &str = "pos.lock";
pub const HEARTBEAT_FILE_NAME: &str = "heartbeat";

const HEARTBEAT_TEMP_PREFIX: &str = ".heartbeat-";

/// Exclusive advisory lock that keeps a second POS process out of the data dir.
#[derive(Debug)]
pub struct KioskGuard {
    _file: File,
    path: PathBuf,
}

impl KioskGuard {
    pub fn acquire(data_dir: impl AsRef<Path>) -> Result<Self, PosError> {
        let path = data_dir.as_ref().join(LOCK_FILE_NAME);
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|error| {
                PosError::new(
                    STORAGE_FAILED,
                    format!("cannot open instance lock {}: {error}", path.display()),
                )
            })?;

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
pub struct Heartbeat {
    path: PathBuf,
    task: Option<JoinHandle<()>>,
}

impl Heartbeat {
    pub fn start(runtime_dir: impl AsRef<Path>, interval: Duration) -> Result<Self, PosError> {
        if interval.is_zero() {
            return Err(PosError::new(
                HEARTBEAT_FAILED,
                "heartbeat interval must be greater than zero",
            ));
        }

        let path = runtime_dir.as_ref().join(HEARTBEAT_FILE_NAME);
        write_heartbeat(&path)?;

        let task_path = path.clone();
        let task = tokio::spawn(async move {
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

    pub fn remove(mut self) -> Result<(), PosError> {
        self.stop();
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(PosError::new(
                HEARTBEAT_FAILED,
                format!("cannot remove heartbeat {}: {error}", self.path.display()),
            )),
        }
    }

    fn stop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

impl Drop for Heartbeat {
    fn drop(&mut self) {
        self.stop();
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

    let result =
        fs::write(&temporary, format!("{timestamp}\n")).and_then(|()| fs::rename(&temporary, path));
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

/// Result of the shutdown sequence; each step runs even if an earlier one fails.
#[derive(Debug)]
pub struct ShutdownReport {
    pub checkpoint: Result<(), PosError>,
    pub close: Result<(), PosError>,
    pub heartbeat: Result<(), PosError>,
}

/// Owns the resources that SIGTERM must release in order.
pub struct PosShutdown {
    database: PosDatabase,
    heartbeat: Heartbeat,
}

impl PosShutdown {
    pub fn new(database: PosDatabase, heartbeat: Heartbeat) -> Self {
        Self {
            database,
            heartbeat,
        }
    }

    pub async fn run(self) -> ShutdownReport {
        let checkpoint = self.database.checkpoint().await;
        if let Err(error) = &checkpoint {
            tracing::error!(
                code = error.code,
                "shutdown checkpoint failed: {}",
                error.message
            );
        }

        let close = self.database.close().await;
        if let Err(error) = &close {
            tracing::error!(
                code = error.code,
                "shutdown close failed: {}",
                error.message
            );
        }

        let heartbeat = self.heartbeat.remove();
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

pub fn install_shutdown_handler(
    database: PosDatabase,
    heartbeat: Heartbeat,
) -> Result<(), PosError> {
    #[cfg(unix)]
    {
        let mut signal = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .map_err(|error| {
                PosError::new(
                    APP_START_FAILED,
                    format!("cannot install SIGTERM handler: {error}"),
                )
            })?;

        tokio::spawn(async move {
            let _ = signal.recv().await;
            tracing::info!("SIGTERM received; stopping POS");
            PosShutdown::new(database, heartbeat).run().await;
            std::process::exit(0);
        });

        Ok(())
    }

    #[cfg(not(unix))]
    {
        let _ = (database, heartbeat);
        Err(PosError::new(
            APP_START_FAILED,
            "SIGTERM handling is only supported on Unix",
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::Duration;

    use chrono::{DateTime, Utc};
    use tempfile::TempDir;

    use super::*;
    use crate::db::repos::test_support::{open_migrated, temp_db};
    use crate::error::{DB_CLOSED, SINGLE_INSTANCE_LOCKED};

    fn data_dir() -> TempDir {
        tempfile::tempdir().expect("temp data dir")
    }

    #[test]
    fn rejects_a_second_instance_in_the_same_data_dir() {
        let directory = data_dir();
        let _guard = KioskGuard::acquire(directory.path()).expect("first lock");

        let error = KioskGuard::acquire(directory.path()).expect_err("second lock must fail");

        assert_eq!(error.code, SINGLE_INSTANCE_LOCKED);
    }

    #[test]
    fn releases_the_lock_when_the_guard_is_dropped() {
        let directory = data_dir();
        let guard = KioskGuard::acquire(directory.path()).expect("first lock");

        drop(guard);

        KioskGuard::acquire(directory.path()).expect("lock must be released");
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

        heartbeat.remove().expect("remove heartbeat");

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
    async fn shutdown_checkpoints_and_closes_the_database_then_removes_heartbeat() {
        let (_database_dir, database_path) = temp_db();
        let database = open_migrated(&database_path).await;
        let probe = database.clone();

        let runtime = data_dir();
        let heartbeat =
            Heartbeat::start(runtime.path(), Duration::from_secs(10)).expect("start heartbeat");
        let heartbeat_path = runtime.path().join(HEARTBEAT_FILE_NAME);

        let report = PosShutdown::new(database, heartbeat).run().await;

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
        assert!(!heartbeat_path.exists());
        assert_eq!(report.heartbeat, Ok(()));

        let error = probe
            .schema_version()
            .await
            .expect_err("database must be closed after shutdown");
        assert_eq!(error.code, DB_CLOSED);
    }
}
