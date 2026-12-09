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

    if let Some(report) = tauri::async_runtime::block_on(kiosk::stop_lifecycle(&lifecycle_slot)) {
        tracing::info!(
            checkpoint = report.checkpoint.is_ok(),
            close = report.close.is_ok(),
            heartbeat = report.heartbeat.is_ok(),
            "POS lifecycle stopped"
        );
    }

    if exit_code == 0 {
        Ok(())
    } else {
        Err(PosError::new(
            error::APP_START_FAILED,
            format!("Tauri application exited with code {exit_code}"),
        ))
    }
}

fn start_kiosk(guard: kiosk::KioskGuard, slot: kiosk::KioskLifecycleSlot) -> Result<(), PosError> {
    let runtime = kiosk::runtime_handle()?;
    let lifecycle = kiosk::KioskLifecycle::with_guard(
        &runtime,
        guard,
        kiosk::runtime_dir(),
        kiosk::HEARTBEAT_INTERVAL,
        None,
    )?;
    kiosk::store_lifecycle(&slot, lifecycle);

    if let Err(error) = kiosk::install_shutdown_handler(&runtime, slot.clone()) {
        let _ = tauri::async_runtime::block_on(kiosk::stop_lifecycle(&slot));
        return Err(error);
    }

    Ok(())
}
