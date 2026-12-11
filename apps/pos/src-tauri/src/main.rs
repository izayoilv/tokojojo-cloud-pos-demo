// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let tracing_ready = tokojojo_pos_lib::init_tracing();

    if let Err(error) = tokojojo_pos_lib::run() {
        if tracing_ready {
            tracing::error!(
                code = error.code,
                retryable = error.retryable,
                "POS startup failed: {error}"
            );
        } else {
            eprintln!("POS startup failed: {error}");
        }

        std::process::exit(1);
    }
}
