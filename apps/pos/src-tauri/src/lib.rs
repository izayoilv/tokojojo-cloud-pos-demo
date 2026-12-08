use serde::Serialize;

pub mod api;
pub mod auth;
pub mod catalog;
pub mod config;
pub mod error;
pub mod ipc;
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

fn init_tracing() {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_target(false)
        .try_init()
        .ok();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() -> Result<(), PosError> {
    init_tracing();

    let credentials = config::load_credentials()?;
    tracing::info!(
        api_base_url = %credentials.config.api_base_url,
        "runtime configuration loaded"
    );

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![app_info])
        .run(tauri::generate_context!())
        .map_err(|tauri_error| {
            PosError::new(
                error::APP_START_FAILED,
                format!("Tauri application failed: {tauri_error}"),
            )
        })
}
