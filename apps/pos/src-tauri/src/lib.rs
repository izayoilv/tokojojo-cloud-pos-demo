use serde::Serialize;

pub mod api;
pub mod auth;
pub mod catalog;
pub mod config;
pub mod crypto;
pub mod db;
pub mod error;
pub mod ipc;
pub mod kiosk;
pub mod metadata;
pub mod outbox;
pub mod printing;
pub mod sales;
pub mod shifts;
pub mod sync;
pub mod time;

pub use error::PosError;

#[derive(Serialize)]
struct AppInfo {
    name: &'static str,
    version: &'static str,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        name: "TokoJojo POS",
        version: env!("CARGO_PKG_VERSION"),
    }
}

/// Installs the global tracing subscriber; returns `true` when installed here.
pub fn init_tracing() -> bool {
    tracing_subscriber::fmt()
        .with_writer(std::io::stdout)
        .with_ansi(false)
        .with_target(false)
        .try_init()
        .is_ok()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() -> Result<(), PosError> {
    if !tracing::dispatcher::has_been_set() {
        let _ = init_tracing();
    }

    let credentials = config::load_credentials()?;
    tracing::info!(
        api_origin = %credentials.config.api_origin(),
        "runtime configuration loaded"
    );

    let data_dir = kiosk::data_dir();
    let guard = kiosk::KioskGuard::acquire(&data_dir)?;
    tracing::info!(data_dir = %data_dir.display(), "single-instance lock acquired");

    let lifecycle_slot = kiosk::lifecycle_slot();
    let setup_slot = lifecycle_slot.clone();

    let app = tauri::Builder::default()
        .setup(move |_app| {
            if let Err(error) = start_kiosk(guard, setup_slot) {
                tracing::error!(
                    code = error.code,
                    retryable = error.retryable,
                    "kiosk startup failed: {}",
                    error.message
                );
                std::process::exit(1);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![app_info])
        .build(tauri::generate_context!())
        .map_err(|tauri_error| {
            PosError::new(
                error::APP_START_FAILED,
                format!("Tauri application failed to build: {tauri_error}"),
            )
        })?;

    let exit_code = app.run_return(|_app_handle, _event| {});
    tracing::info!(exit_code, "Tauri event loop exited");

    let _ = finish_lifecycle(&lifecycle_slot);

    if exit_code == 0 {
        Ok(())
    } else {
        Err(PosError::new(
            error::APP_START_FAILED,
            format!("Tauri application exited with code {exit_code}"),
        ))
    }
}

/// Normal-exit counterpart of the SIGTERM path. Kept separate from the Tauri
/// event loop so the shutdown sequence can be tested without a display.
fn finish_lifecycle(slot: &kiosk::KioskLifecycleSlot) -> Option<kiosk::ShutdownReport> {
    let report = tauri::async_runtime::block_on(kiosk::stop_lifecycle(slot));
    if let Some(report) = &report {
        tracing::info!(
            checkpoint = report.checkpoint.is_ok(),
            close = report.close.is_ok(),
            heartbeat = report.heartbeat.is_ok(),
            "POS lifecycle stopped"
        );
    }
    report
}

fn start_kiosk(guard: kiosk::KioskGuard, slot: kiosk::KioskLifecycleSlot) -> Result<(), PosError> {
    let runtime = kiosk::runtime_handle()?;
    kiosk::install_shutdown_handler(&runtime, slot.clone())?;

    let heartbeat = kiosk::Heartbeat::start_with_handle(
        &runtime,
        kiosk::runtime_dir(),
        kiosk::HEARTBEAT_INTERVAL,
    )?;
    let lifecycle = kiosk::KioskLifecycle::new(guard, heartbeat, None);
    kiosk::store_lifecycle(&slot, lifecycle);

    Ok(())
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::db::repos::test_support::{open_migrated, temp_db};
    use crate::error::DB_CLOSED;

    #[test]
    fn finish_lifecycle_removes_heartbeat_and_closes_database() {
        let runtime = tokio::runtime::Runtime::new().expect("test runtime");
        let handle = runtime.handle().clone();
        let (_database_dir, database_path) = temp_db();
        let database = runtime.block_on(open_migrated(&database_path));
        let probe = database.clone();
        let data = tempfile::tempdir().expect("temp data dir");
        let runtime_dir = tempfile::tempdir().expect("temp runtime dir");
        let heartbeat_path = runtime_dir.path().join(kiosk::HEARTBEAT_FILE_NAME);

        let lifecycle = kiosk::KioskLifecycle::start(
            &handle,
            data.path(),
            runtime_dir.path(),
            Duration::from_secs(10),
            Some(database),
        )
        .expect("start lifecycle");
        let slot = kiosk::lifecycle_slot();
        kiosk::store_lifecycle(&slot, lifecycle);
        assert!(heartbeat_path.exists(), "heartbeat must be published");

        let report = finish_lifecycle(&slot).expect("normal-exit cleanup");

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
        assert!(!heartbeat_path.exists(), "cleanup must remove heartbeat");
        let error = runtime
            .block_on(probe.schema_version())
            .expect_err("database must be closed after cleanup");
        assert_eq!(error.code, DB_CLOSED);
    }
}
