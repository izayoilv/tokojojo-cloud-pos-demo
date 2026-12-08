use std::env;
use std::fmt;
use std::fs;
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
    let (dir, source) = credentials_dir_from(
        env::var(DEV_CREDENTIALS_DIR_ENV).ok(),
        env::var(CREDENTIALS_DIRECTORY_ENV).ok(),
    )?;

    load_credentials_from(&dir, source)
}

fn credentials_dir_from(
    dev_dir: Option<String>,
    production_dir: Option<String>,
) -> Result<(PathBuf, CredentialSource), PosError> {
    if let Some(dir) = dev_dir.filter(|dir| !dir.is_empty()) {
        return Ok((PathBuf::from(dir), CredentialSource::Dev));
    }

    if let Some(dir) = production_dir.filter(|dir| !dir.is_empty()) {
        return Ok((PathBuf::from(dir), CredentialSource::Production));
    }

    Err(PosError::new(
        CONFIG_MISSING,
        format!(
            "no credentials directory configured; set {DEV_CREDENTIALS_DIR_ENV} for development or {CREDENTIALS_DIRECTORY_ENV} in production"
        ),
    ))
}

fn load_credentials_from(dir: &Path, source: CredentialSource) -> Result<Credentials, PosError> {
    let pepper = load_pepper(dir)?;
    let config = load_config(dir, source)?;

    Ok(Credentials { pepper, config })
}

fn load_pepper(dir: &Path) -> Result<Zeroizing<[u8; PEPPER_LEN]>, PosError> {
    let path = dir.join(PEPPER_FILE_NAME);
    let bytes = Zeroizing::new(fs::read(&path).map_err(|error| {
        PosError::new(
            CONFIG_MISSING,
            format!("cannot read device pepper {}: {error}", path.display()),
        )
    })?);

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

fn load_config(dir: &Path, source: CredentialSource) -> Result<RuntimeConfig, PosError> {
    let path = dir.join(CONFIG_FILE_NAME);
    let raw = fs::read_to_string(&path).map_err(|error| {
        PosError::new(
            CONFIG_MISSING,
            format!("cannot read runtime config {}: {error}", path.display()),
        )
    })?;

    let config: RuntimeConfig = serde_json::from_str(&raw).map_err(|error| {
        PosError::new(
            CONFIG_INVALID,
            format!("runtime config {} is invalid: {error}", path.display()),
        )
    })?;

    validate_config(&config, source)?;

    Ok(config)
}

fn validate_config(config: &RuntimeConfig, source: CredentialSource) -> Result<(), PosError> {
    let url = &config.api_base_url;

    match (source, url.scheme()) {
        (_, "https") | (CredentialSource::Dev, "http") => {}
        (CredentialSource::Production, "http") => {
            return Err(PosError::new(
                CONFIG_INVALID,
                "api_base_url must use https in production",
            ));
        }
        (_, scheme) => {
            return Err(PosError::new(
                CONFIG_INVALID,
                format!(
                    "api_base_url uses unsupported scheme {scheme:?}; expected https, or http in development"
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

        let credentials = load_credentials_from(dir.path(), CredentialSource::Dev)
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

        let credentials = load_credentials_from(dir.path(), CredentialSource::Production)
            .expect("https config must load in production");

        assert_eq!(credentials.config.api_base_url.scheme(), "https");
    }

    #[test]
    fn allows_http_config_in_dev() {
        let config = r#"{"api_base_url": "http://127.0.0.1:4317/graphql"}"#;
        let dir = credentials_dir(Some(&[2; 32]), Some(config));

        let credentials = load_credentials_from(dir.path(), CredentialSource::Dev)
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

        let credentials = load_credentials_from(dir.path(), CredentialSource::Dev)
            .expect("config without support fields must load");

        assert!(credentials.config.support_phone.is_none());
        assert!(credentials.config.support_qr.is_none());
    }

    #[test]
    fn rejects_missing_pepper() {
        let dir = credentials_dir(None, Some(VALID_CONFIG));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev)
            .expect_err("missing pepper must be rejected");

        assert_eq!(error.code, "CONFIG_MISSING");
        assert!(
            error.message.contains("pepper"),
            "message: {}",
            error.message
        );
    }

    #[test]
    fn rejects_short_pepper() {
        let dir = credentials_dir(Some(&[0; 31]), Some(VALID_CONFIG));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev)
            .expect_err("31-byte pepper must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
        assert!(error.message.contains("31"), "message: {}", error.message);
        assert!(error.message.contains("32"), "message: {}", error.message);
    }

    #[test]
    fn rejects_long_pepper() {
        let dir = credentials_dir(Some(&[0; 33]), Some(VALID_CONFIG));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev)
            .expect_err("33-byte pepper must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
        assert!(error.message.contains("33"), "message: {}", error.message);
    }

    #[test]
    fn rejects_missing_config() {
        let dir = credentials_dir(Some(&[0; 32]), None);

        let error = load_credentials_from(dir.path(), CredentialSource::Dev)
            .expect_err("missing config must be rejected");

        assert_eq!(error.code, "CONFIG_MISSING");
        assert!(
            error.message.contains("config"),
            "message: {}",
            error.message
        );
    }

    #[test]
    fn rejects_invalid_config_json() {
        let dir = credentials_dir(Some(&[0; 32]), Some(r#"{"api_base_url":"#));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev)
            .expect_err("invalid JSON must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
    }

    #[test]
    fn rejects_invalid_api_base_url() {
        let config = r#"{"api_base_url": "not a url"}"#;
        let dir = credentials_dir(Some(&[0; 32]), Some(config));

        let error = load_credentials_from(dir.path(), CredentialSource::Dev)
            .expect_err("invalid api_base_url must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
    }

    #[test]
    fn rejects_http_config_in_production() {
        let config = r#"{"api_base_url": "http://pos.example.test/graphql"}"#;
        let dir = credentials_dir(Some(&[0; 32]), Some(config));

        let error = load_credentials_from(dir.path(), CredentialSource::Production)
            .expect_err("http config must be rejected in production");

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

        let error = load_credentials_from(dir.path(), CredentialSource::Dev)
            .expect_err("non-http scheme must be rejected");

        assert_eq!(error.code, "CONFIG_INVALID");
    }

    #[test]
    fn dev_credentials_dir_overrides_production() {
        let (dir, source) = credentials_dir_from(
            Some(String::from("/run/dev-credentials")),
            Some(String::from("/run/credentials")),
        )
        .expect("dev override must resolve");

        assert_eq!(dir, PathBuf::from("/run/dev-credentials"));
        assert_eq!(source, CredentialSource::Dev);
    }

    #[test]
    fn production_credentials_dir_used_when_dev_unset() {
        let (dir, source) = credentials_dir_from(None, Some(String::from("/run/credentials")))
            .expect("production directory must resolve");

        assert_eq!(dir, PathBuf::from("/run/credentials"));
        assert_eq!(source, CredentialSource::Production);
    }

    #[test]
    fn empty_dev_dir_falls_back_to_production() {
        let (dir, source) =
            credentials_dir_from(Some(String::new()), Some(String::from("/run/credentials")))
                .expect("empty dev directory must be treated as unset");

        assert_eq!(dir, PathBuf::from("/run/credentials"));
        assert_eq!(source, CredentialSource::Production);
    }

    #[test]
    fn requires_a_credentials_directory() {
        let error = credentials_dir_from(None, None)
            .expect_err("missing credentials directory must be rejected");

        assert_eq!(error.code, "CONFIG_MISSING");
    }
}
