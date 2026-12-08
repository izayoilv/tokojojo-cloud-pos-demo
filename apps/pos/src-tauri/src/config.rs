//! Runtime configuration and device credentials.
//!
//! The credential directory comes from `POS_DEV_CREDENTIALS_DIR` in debug builds
//! and from `$CREDENTIALS_DIRECTORY` in release builds. Release builds ignore
//! the development override entirely.
//!
//! The directory contains:
//!
//! - `tokojojo-device-pepper` — exactly 32 raw bytes.
//! - `tokojojo-config` — UTF-8 JSON runtime config:
//!
//! ```json
//! {
//!   "api_base_url": "https://pos.example.test/graphql",
//!   "support_phone": "+62 812 0000 0000",
//!   "support_qr": "https://support.example.test/qr"
//! }
//! ```
//!
//! `api_base_url` must be an absolute URL with a host and no embedded
//! credentials, query, or fragment. HTTPS is required except for plain HTTP
//! through the debug-build `POS_DEV_CREDENTIALS_DIR` override. `support_phone`
//! and `support_qr` are optional strings.

use std::env;
use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use reqwest::Url;
use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer};
use zeroize::Zeroizing;

use crate::error::{CONFIG_INVALID, CONFIG_MISSING, PosError};

pub const PEPPER_FILE_NAME: &str = "tokojojo-device-pepper";
pub const CONFIG_FILE_NAME: &str = "tokojojo-config";
pub const DEV_CREDENTIALS_DIR_ENV: &str = "POS_DEV_CREDENTIALS_DIR";
pub const CREDENTIALS_DIRECTORY_ENV: &str = "CREDENTIALS_DIRECTORY";

const PEPPER_LEN: usize = 32;

#[derive(Debug, Clone, Deserialize)]
pub struct RuntimeConfig {
    #[serde(deserialize_with = "deserialize_url")]
    pub api_base_url: Url,
    #[serde(default)]
    pub support_phone: Option<String>,
    #[serde(default)]
    pub support_qr: Option<String>,
}

impl RuntimeConfig {
    pub fn api_origin(&self) -> String {
        let url = &self.api_base_url;
        let host = url.host_str().unwrap_or_default();

        match url.port() {
            Some(port) => format!("{}://{host}:{port}", url.scheme()),
            None => format!("{}://{host}", url.scheme()),
        }
    }
}

pub struct Credentials {
    pub pepper: Zeroizing<[u8; PEPPER_LEN]>,
    pub config: RuntimeConfig,
}

impl fmt::Debug for Credentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Credentials")
            .field("pepper", &"[REDACTED]")
            .field("config", &self.config)
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CredentialSource {
    Dev,
    Production,
}

pub fn load_credentials() -> Result<Credentials, PosError> {
    let dev_override_enabled = cfg!(debug_assertions);
    let dev_dir = if dev_override_enabled {
        env::var(DEV_CREDENTIALS_DIR_ENV).ok()
    } else {
        None
    };

    let (dir, source) = credentials_dir_from(
        dev_dir,
        env::var(CREDENTIALS_DIRECTORY_ENV).ok(),
        dev_override_enabled,
    )?;

    load_credentials_from(&dir, source, dev_override_enabled)
}

fn credentials_dir_from(
    dev_dir: Option<String>,
    production_dir: Option<String>,
    dev_override_enabled: bool,
) -> Result<(PathBuf, CredentialSource), PosError> {
    if dev_override_enabled && let Some(dir) = dev_dir.filter(|dir| !dir.is_empty()) {
        return Ok((PathBuf::from(dir), CredentialSource::Dev));
    }

    if let Some(dir) = production_dir.filter(|dir| !dir.is_empty()) {
        return Ok((PathBuf::from(dir), CredentialSource::Production));
    }

    let message = if dev_override_enabled {
        format!(
            "no credentials directory configured; set {DEV_CREDENTIALS_DIR_ENV} for development or {CREDENTIALS_DIRECTORY_ENV} in production"
        )
    } else {
        format!("no credentials directory configured; set {CREDENTIALS_DIRECTORY_ENV}")
    };

    Err(PosError::new(CONFIG_MISSING, message))
}

fn load_credentials_from(
    dir: &Path,
    source: CredentialSource,
    dev_override_enabled: bool,
) -> Result<Credentials, PosError> {
    let pepper = load_pepper(dir)?;
    let config = load_config(dir, source, dev_override_enabled)?;

    Ok(Credentials { pepper, config })
}

fn load_pepper(dir: &Path) -> Result<Zeroizing<[u8; PEPPER_LEN]>, PosError> {
    let path = dir.join(PEPPER_FILE_NAME);
    let bytes =
        Zeroizing::new(fs::read(&path).map_err(|error| read_error(&path, "device pepper", error))?);

    let pepper: [u8; PEPPER_LEN] = bytes.as_slice().try_into().map_err(|_| {
        PosError::new(
            CONFIG_INVALID,
            format!(
                "device pepper {} must be exactly {PEPPER_LEN} bytes, got {}",
                path.display(),
                bytes.len()
            ),
        )
    })?;

    Ok(Zeroizing::new(pepper))
}

fn load_config(
    dir: &Path,
    source: CredentialSource,
    dev_override_enabled: bool,
) -> Result<RuntimeConfig, PosError> {
    let path = dir.join(CONFIG_FILE_NAME);
    let raw =
        fs::read_to_string(&path).map_err(|error| read_error(&path, "runtime config", error))?;

    let config: RuntimeConfig = serde_json::from_str(&raw).map_err(|error| {
        PosError::new(
            CONFIG_INVALID,
            format!("runtime config {} is invalid: {error}", path.display()),
        )
    })?;

    validate_config(&config, source, dev_override_enabled)?;

    Ok(config)
}

fn read_error(path: &Path, label: &str, error: std::io::Error) -> PosError {
    let code = if error.kind() == ErrorKind::NotFound {
        CONFIG_MISSING
    } else {
        CONFIG_INVALID
    };

    PosError::new(
        code,
        format!("cannot read {label} {}: {error}", path.display()),
    )
}

fn validate_config(
    config: &RuntimeConfig,
    source: CredentialSource,
    dev_override_enabled: bool,
) -> Result<(), PosError> {
    let url = &config.api_base_url;

    match url.scheme() {
        "https" => {}
        "http" if dev_override_enabled && source == CredentialSource::Dev => {}
        "http" => {
            return Err(PosError::new(
                CONFIG_INVALID,
                format!(
                    "api_base_url must use https; plain http requires the debug {DEV_CREDENTIALS_DIR_ENV} override"
                ),
            ));
        }
        scheme => {
            return Err(PosError::new(
                CONFIG_INVALID,
                format!(
                    "api_base_url uses unsupported scheme {scheme:?}; expected https, or http through the debug override"
                ),
            ));
        }
    }

    if url.host_str().is_none_or(str::is_empty) {
        return Err(PosError::new(
            CONFIG_INVALID,
            "api_base_url must include a host",
        ));
    }

    if !url.username().is_empty() || url.password().is_some() {
        return Err(PosError::new(
            CONFIG_INVALID,
            "api_base_url must not embed credentials",
        ));
    }

    if url.query().is_some() || url.fragment().is_some() {
        return Err(PosError::new(
            CONFIG_INVALID,
            "api_base_url must not contain a query or fragment",
        ));
    }

    Ok(())
}

fn deserialize_url<'de, D>(deserializer: D) -> Result<Url, D::Error>
where
    D: Deserializer<'de>,
{
    let raw = String::deserialize(deserializer)?;
    Url::parse(&raw).map_err(DeError::custom)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use tempfile::TempDir;

    use super::*;

    const PEPPER_FILE: &str = "tokojojo-device-pepper";
    const CONFIG_FILE: &str = "tokojojo-config";

    const VALID_CONFIG: &str = r#"{
        "api_base_url": "https://pos.example.test/graphql",
        "support_phone": "+62 812 0000 0000",
        "support_qr": "https://support.example.test/qr"
    }"#;

    fn credentials_dir(pepper: Option<&[u8]>, config: Option<&str>) -> TempDir {
        let dir = tempfile::tempdir().expect("create temp credentials dir");
        if let Some(pepper) = pepper {
            fs::write(dir.path().join(PEPPER_FILE), pepper).expect("write pepper");
        }
        if let Some(config) = config {
            fs::write(dir.path().join(CONFIG_FILE), config).expect("write config");
        }
        dir
    }

    #[test]
    fn loads_valid_dev_credentials() {
        let pepper = [0x5a; 32];
        let dir = credentials_dir(Some(&pepper), Some(VALID_CONFIG));

        let credentials = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect("valid dev credentials must load");

        assert_eq!(*credentials.pepper, pepper);
        assert_eq!(
            credentials.config.api_base_url.as_str(),
            "https://pos.example.test/graphql"
        );
        assert_eq!(
            credentials.config.support_phone.as_deref(),
            Some("+62 812 0000 0000")
        );
        assert_eq!(
            credentials.config.support_qr.as_deref(),
            Some("https://support.example.test/qr")
        );
    }

    #[test]
    fn accepts_https_config_in_production() {
        let dir = credentials_dir(Some(&[1; 32]), Some(VALID_CONFIG));

        let credentials = load_credentials_from(dir.path(), CredentialSource::Production, true)
            .expect("https config must load in production");

        assert_eq!(credentials.config.api_base_url.scheme(), "https");
    }

    #[test]
    fn allows_http_config_in_dev() {
        let config = r#"{"api_base_url": "http://127.0.0.1:4317/graphql"}"#;
        let dir = credentials_dir(Some(&[2; 32]), Some(config));

        let credentials = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect("http config must load in dev");

        assert_eq!(
            credentials.config.api_base_url.as_str(),
            "http://127.0.0.1:4317/graphql"
        );
    }

    #[test]
    fn support_fields_are_optional() {
        let config = r#"{"api_base_url": "https://pos.example.test/graphql"}"#;
        let dir = credentials_dir(Some(&[3; 32]), Some(config));

        let credentials = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect("config without support fields must load");

        assert!(credentials.config.support_phone.is_none());
        assert!(credentials.config.support_qr.is_none());
    }

    #[test]
    fn rejects_missing_pepper() {
        let dir = credentials_dir(None, Some(VALID_CONFIG));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect_err("missing pepper must be rejected");

        assert_eq!(error.code, "CONFIG_MISSING");
        assert!(
            error.message.contains("pepper"),
            "message: {}",
            error.message
        );
    }

    #[test]
    fn rejects_unreadable_pepper_as_invalid() {
        let dir = credentials_dir(None, Some(VALID_CONFIG));
        fs::create_dir(dir.path().join(PEPPER_FILE)).expect("create pepper directory");

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect_err("unreadable pepper must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
    }

    #[test]
    fn rejects_short_pepper() {
        let dir = credentials_dir(Some(&[0; 31]), Some(VALID_CONFIG));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect_err("31-byte pepper must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
        assert!(error.message.contains("31"), "message: {}", error.message);
        assert!(error.message.contains("32"), "message: {}", error.message);
    }

    #[test]
    fn rejects_long_pepper() {
        let dir = credentials_dir(Some(&[0; 33]), Some(VALID_CONFIG));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect_err("33-byte pepper must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
        assert!(error.message.contains("33"), "message: {}", error.message);
    }

    #[test]
    fn rejects_missing_config() {
        let dir = credentials_dir(Some(&[0; 32]), None);

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect_err("missing config must be rejected");

        assert_eq!(error.code, "CONFIG_MISSING");
        assert!(
            error.message.contains("config"),
            "message: {}",
            error.message
        );
    }

    #[test]
    fn rejects_unreadable_config_as_invalid() {
        let dir = credentials_dir(Some(&[0; 32]), None);
        fs::create_dir(dir.path().join(CONFIG_FILE)).expect("create config directory");

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect_err("unreadable config must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
    }

    #[test]
    fn rejects_non_utf8_config_as_invalid() {
        let dir = credentials_dir(Some(&[0; 32]), None);
        fs::write(dir.path().join(CONFIG_FILE), [0xff, 0xfe, 0xfd]).expect("write invalid utf-8");

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect_err("non-UTF-8 config must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
    }

    #[test]
    fn rejects_invalid_config_json() {
        let dir = credentials_dir(Some(&[0; 32]), Some(r#"{"api_base_url":"#));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect_err("invalid JSON must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
    }

    #[test]
    fn rejects_invalid_api_base_url() {
        let config = r#"{"api_base_url": "not a url"}"#;
        let dir = credentials_dir(Some(&[0; 32]), Some(config));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect_err("invalid api_base_url must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
    }

    #[test]
    fn rejects_http_config_in_production() {
        let config = r#"{"api_base_url": "http://pos.example.test/graphql"}"#;
        let dir = credentials_dir(Some(&[0; 32]), Some(config));

        let error = load_credentials_from(dir.path(), CredentialSource::Production, true)
            .expect_err("http config must be rejected in production");

        assert_eq!(error.code, "CONFIG_INVALID");
        assert!(
            error.message.contains("https"),
            "message: {}",
            error.message
        );
    }

    #[test]
    fn release_rejects_http_even_with_dev_source() {
        let config = r#"{"api_base_url": "http://127.0.0.1:4317/graphql"}"#;
        let dir = credentials_dir(Some(&[0; 32]), Some(config));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, false)
            .expect_err("http must be rejected when the debug override is disabled");

        assert_eq!(error.code, "CONFIG_INVALID");
        assert!(
            error.message.contains("https"),
            "message: {}",
            error.message
        );
    }

    #[test]
    fn rejects_non_http_scheme() {
        let config = r#"{"api_base_url": "file:///tmp/graphql"}"#;
        let dir = credentials_dir(Some(&[0; 32]), Some(config));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect_err("non-http scheme must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
    }

    #[test]
    fn rejects_url_query() {
        let config = r#"{"api_base_url": "https://pos.example.test/graphql?tenant=1"}"#;
        let dir = credentials_dir(Some(&[0; 32]), Some(config));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect_err("query must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
        assert!(
            error.message.contains("query"),
            "message: {}",
            error.message
        );
    }

    #[test]
    fn rejects_url_fragment() {
        let config = r#"{"api_base_url": "https://pos.example.test/graphql#debug"}"#;
        let dir = credentials_dir(Some(&[0; 32]), Some(config));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect_err("fragment must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
        assert!(
            error.message.contains("fragment"),
            "message: {}",
            error.message
        );
    }

    #[test]
    fn api_origin_omits_path_query_and_fragment() {
        let config = RuntimeConfig {
            api_base_url: Url::parse("https://pos.example.test:8443/graphql?tenant=1#debug")
                .expect("parse test URL"),
            support_phone: None,
            support_qr: None,
        };

        assert_eq!(config.api_origin(), "https://pos.example.test:8443");
    }

    #[test]
    fn debug_redacts_pepper() {
        let pepper = [0xab; 32];
        let dir = credentials_dir(Some(&pepper), Some(VALID_CONFIG));
        let credentials = load_credentials_from(dir.path(), CredentialSource::Dev, true)
            .expect("valid dev credentials must load");

        let rendered = format!("{credentials:?}");

        assert!(rendered.contains("[REDACTED]"), "debug: {rendered}");
        assert!(
            !rendered.contains(&format!("{pepper:?}")),
            "debug leaked pepper: {rendered}"
        );
    }

    #[test]
    fn dev_credentials_dir_overrides_production() {
        let (dir, source) = credentials_dir_from(
            Some(String::from("/run/dev-credentials")),
            Some(String::from("/run/credentials")),
            true,
        )
        .expect("dev override must resolve");

        assert_eq!(dir, PathBuf::from("/run/dev-credentials"));
        assert_eq!(source, CredentialSource::Dev);
    }

    #[test]
    fn release_ignores_dev_credentials_dir() {
        let (dir, source) = credentials_dir_from(
            Some(String::from("/run/dev-credentials")),
            Some(String::from("/run/credentials")),
            false,
        )
        .expect("production directory must resolve");

        assert_eq!(dir, PathBuf::from("/run/credentials"));
        assert_eq!(source, CredentialSource::Production);
    }

    #[test]
    fn release_rejects_dev_only_credentials() {
        let error = credentials_dir_from(Some(String::from("/run/dev-credentials")), None, false)
            .expect_err("release must ignore the dev-only directory");

        assert_eq!(error.code, "CONFIG_MISSING");
    }

    #[test]
    fn production_credentials_dir_used_when_dev_unset() {
        let (dir, source) =
            credentials_dir_from(None, Some(String::from("/run/credentials")), true)
                .expect("production directory must resolve");

        assert_eq!(dir, PathBuf::from("/run/credentials"));
        assert_eq!(source, CredentialSource::Production);
    }

    #[test]
    fn empty_dev_dir_falls_back_to_production() {
        let (dir, source) = credentials_dir_from(
            Some(String::new()),
            Some(String::from("/run/credentials")),
            true,
        )
        .expect("empty dev directory must be treated as unset");

        assert_eq!(dir, PathBuf::from("/run/credentials"));
        assert_eq!(source, CredentialSource::Production);
    }

    #[test]
    fn requires_a_credentials_directory() {
        let error = credentials_dir_from(None, None, true)
            .expect_err("missing credentials directory must be rejected");

        assert_eq!(error.code, "CONFIG_MISSING");
    }
}
