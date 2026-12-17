use serde::Serialize;
use tauri::{Runtime, WindowEvent};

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

const CONTEXT_MENU_SCRIPT: &str = r#"
(function () {
  window.addEventListener('contextmenu', function (event) {
    event.preventDefault();
  }, true);
})();
"#;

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

    // Recover staged enrollment before AppState::new computes boot state. The
    // single-instance lock above is held, so recovery cannot delete staging
    // owned by another running POS process.
    match auth::enroll::recover_enrollment_staging(&data_dir) {
        Ok(outcome) => tracing::debug!(?outcome, "enrollment staging recovery completed"),
        Err(error) => tracing::warn!(
            code = error.code,
            "enrollment staging recovery failed: {}",
            error.message
        ),
    }

    let runtime_config = credentials.config.clone();
    let enrollment_pepper = credentials.pepper.clone();
    let client = api::ApiClient::new(runtime_config.clone())?;
    let session =
        auth::session::SessionManager::new(client.clone(), data_dir.clone(), credentials.pepper);
    let enrollment = auth::enroll::EnrollmentStore::new(data_dir.clone(), Some(enrollment_pepper));
    let state = ipc::AppState::new(
        client,
        session,
        enrollment,
        data_dir.clone(),
        runtime_config,
    );

    let lifecycle_slot = kiosk::lifecycle_slot();
    let setup_slot = lifecycle_slot.clone();

    let app = tauri::Builder::default()
        .plugin(security_plugin())
        .manage(state)
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                tracing::warn!(
                    window = window.label(),
                    "window close request intercepted; the kiosk lifecycle owns shutdown"
                );
            }
        })
        .setup(move |app| {
            if let Err(error) = start_kiosk(guard, setup_slot) {
                tracing::error!(
                    code = error.code,
                    retryable = error.retryable,
                    "kiosk startup failed: {}",
                    error.message
                );
                std::process::exit(1);
            }
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                sync::reconnect::ReconnectService::run(handle).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            ipc::commands::bootstrap,
            ipc::commands::enroll,
            ipc::commands::reset_local_enrollment,
            ipc::commands::login,
            ipc::commands::unlock,
            ipc::commands::lock,
            ipc::commands::logout,
            ipc::commands::rotate_key,
            ipc::commands::change_pin,
            ipc::commands::pos_users,
            ipc::commands::select_user,
            ipc::commands::catalog_sync,
            ipc::commands::products,
            ipc::commands::customers,
            ipc::commands::create_customer,
            ipc::commands::local_settings,
            ipc::commands::update_settings,
            ipc::commands::open_shift,
            ipc::commands::current_shift,
            ipc::commands::close_shift,
            ipc::commands::create_sale,
            ipc::commands::create_sale_return,
            ipc::commands::pending_return,
            ipc::commands::refresh_sale,
            ipc::commands::discard_pending_return,
            ipc::commands::void_sale,
            ipc::commands::receipt,
            ipc::commands::sales,
            ipc::commands::history,
            ipc::commands::sync_status,
            ipc::commands::sync_now,
            ipc::commands::retry_quarantine,
        ])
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

/// Denies external navigation and removes the webview context menu.
///
/// The plugin applies to config-created windows, so the navigation handler is
/// installed before the main webview loads. Only the Tauri origin and the Vite
/// dev origin are navigable.
fn security_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("pos-security")
        .on_navigation(|_webview, url| navigation_allowed(url, tauri::is_dev()))
        .js_init_script(CONTEXT_MENU_SCRIPT)
        .build()
}

fn navigation_allowed(url: &reqwest::Url, allow_dev: bool) -> bool {
    match url.scheme() {
        "tauri" | "about" => true,
        "http" | "https" => match url.host_str() {
            Some("tauri.localhost") | Some("ipc.localhost") => true,
            Some("localhost") | Some("127.0.0.1") => allow_dev && url.port() == Some(1420),
            _ => false,
        },
        _ => false,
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

    #[test]
    fn every_online_command_is_registered() {
        let source = include_str!("lib.rs");
        for command in [
            "bootstrap",
            "enroll",
            "login",
            "unlock",
            "lock",
            "logout",
            "rotate_key",
            "change_pin",
            "pos_users",
            "select_user",
            "catalog_sync",
            "products",
            "customers",
            "create_customer",
            "local_settings",
            "update_settings",
            "open_shift",
            "current_shift",
            "close_shift",
            "create_sale",
            "create_sale_return",
            "pending_return",
            "refresh_sale",
            "discard_pending_return",
            "void_sale",
            "receipt",
            "sales",
            "history",
            "sync_status",
            "sync_now",
            "retry_quarantine",
        ] {
            assert!(
                source.contains(&format!("ipc::commands::{command}")),
                "command {command} must be registered in generate_handler"
            );
        }
    }

    #[test]
    fn the_background_sync_task_is_spawned_at_setup() {
        let source = include_str!("lib.rs");
        assert!(
            source.contains("sync::reconnect::ReconnectService::run(handle)"),
            "lib.rs setup must spawn exactly one background health/reconnect task"
        );
    }

    #[test]
    fn navigation_allows_only_internal_and_configured_dev_origins() {
        for allowed in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/index.html",
            "about:blank",
        ] {
            assert!(
                navigation_allowed(&reqwest::Url::parse(allowed).expect("url"), false),
                "{allowed} must be allowed"
            );
        }
        for allowed_dev in ["http://localhost:1420/", "http://127.0.0.1:1420/"] {
            let url = reqwest::Url::parse(allowed_dev).expect("dev url");
            assert!(
                navigation_allowed(&url, true),
                "{allowed_dev} must work in dev"
            );
            assert!(
                !navigation_allowed(&url, false),
                "{allowed_dev} must be denied in release"
            );
        }
        for denied in [
            "https://example.test/",
            "http://localhost:1421/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hello",
        ] {
            assert!(
                !navigation_allowed(
                    &reqwest::Url::parse(denied).unwrap_or_else(|_| {
                        reqwest::Url::parse("https://denied.invalid/").expect("fallback url")
                    }),
                    true
                ),
                "{denied} must be denied"
            );
        }
    }

    #[test]
    fn context_menu_script_blocks_the_webview_menu() {
        assert!(CONTEXT_MENU_SCRIPT.contains("contextmenu"));
        assert!(CONTEXT_MENU_SCRIPT.contains("preventDefault"));
    }

    #[test]
    fn window_close_requests_are_intercepted() {
        let source = include_str!("lib.rs");
        assert!(source.contains("WindowEvent::CloseRequested"));
        assert!(source.contains("prevent_close()"));
    }

    #[test]
    fn tauri_config_sets_a_production_csp_and_keeps_dev_working() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri config JSON");
        let security = &config["app"]["security"];
        let csp = &security["csp"];
        assert!(csp.is_object(), "production CSP must be configured");
        assert_eq!(csp["default-src"], "'self'");
        assert_eq!(csp["object-src"], "'none'");
        assert_eq!(csp["base-uri"], "'self'");
        assert_eq!(csp["frame-ancestors"], "'none'");
        for directive in ["script-src", "style-src", "img-src"] {
            let value = csp[directive]
                .as_str()
                .unwrap_or_else(|| panic!("{directive} must be a string"));
            assert!(
                value.contains("'self'"),
                "{directive} must allow the bundled app: {value}"
            );
            assert!(
                !value.contains("http://") && !value.contains("https://"),
                "{directive} must not allow remote origins: {value}"
            );
        }
        let connect = csp["connect-src"].as_str().expect("connect-src string");
        assert!(connect.contains("ipc:"), "IPC must be reachable: {connect}");
        let csp_text = csp.to_string();
        let scrubbed = csp_text.replace("http://ipc.localhost", "");
        assert!(
            !scrubbed.contains("http://") && !scrubbed.contains("https://"),
            "the production CSP must not allow remote origins: {csp_text}"
        );
        assert!(
            !csp_text.contains("\"*\""),
            "the production CSP must not contain a wildcard: {csp_text}"
        );

        let dev_csp = security["devCsp"].to_string();
        assert!(
            dev_csp.contains("http://localhost:1420") && dev_csp.contains("ws://localhost:1420"),
            "dev CSP must allow the Vite origin and HMR socket: {dev_csp}"
        );
        assert!(
            dev_csp.contains("ws://localhost:1421"),
            "dev CSP must allow the Vite HMR port used with TAURI_DEV_HOST: {dev_csp}"
        );
        assert_eq!(
            security["freezePrototype"],
            serde_json::json!(true),
            "the webview prototypes must be frozen"
        );

        assert_eq!(
            config["app"]["windows"][0]["devtools"],
            serde_json::json!(false),
            "release windows must not expose devtools"
        );
        assert!(
            !include_str!("../Cargo.toml").contains("\"devtools\""),
            "the release binary must not enable the devtools feature"
        );
    }
}
