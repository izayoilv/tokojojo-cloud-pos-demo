use std::process::Command;

#[test]
fn fatal_config_exits_non_zero_without_panicking() {
    let dir = tempfile::tempdir().expect("create empty credentials dir");

    let output = Command::new(env!("CARGO_BIN_EXE_tokojojo-pos"))
        .env("POS_DEV_CREDENTIALS_DIR", dir.path())
        .env_remove("CREDENTIALS_DIRECTORY")
        .output()
        .expect("run POS binary");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    assert!(
        !output.status.success(),
        "binary must exit non-zero, stdout: {stdout}, stderr: {stderr}"
    );
    assert_eq!(
        output.status.code(),
        Some(1),
        "binary must exit with status 1, stdout: {stdout}, stderr: {stderr}"
    );
    assert!(
        stdout.contains("CONFIG_MISSING"),
        "stdout must contain the config error code, stdout: {stdout}, stderr: {stderr}"
    );
    assert!(
        !stderr.contains("panicked") && !stdout.contains("panicked"),
        "startup must not panic, stdout: {stdout}, stderr: {stderr}"
    );
}
