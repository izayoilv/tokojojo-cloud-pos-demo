//! Tamper-evident `db-meta.json` and `lock-state.json` files.
//!
//! `mac_b64` is HMAC-SHA256 keyed by the device pepper over the RFC 8785 JCS
//! canonical JSON of every other field. Missing files, malformed salts, invalid
//! KDF parameters, unknown fields, and MAC mismatches fail closed. The
//! `db-meta.next.json` journal exists for crash-safe PIN changes: it is written
//! and fsynced before a rekey and promoted afterwards. It is resolved only after
//! PIN entry by `SessionManager::resolve_db_meta`, never during pre-PIN startup.

use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use argon2::Params;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::crypto::{
    MAX_SALT_LEN, MIN_SALT_LEN, PIN_KEY_LEN, b64url_decode, b64url_encode, generate_salt,
    hmac_sha256, jcs_canonicalize, verify_hmac_sha256,
};
use crate::error::{
    DB_META_INVALID, DB_META_MISSING, LOCK_STATE_INVALID, LOCK_STATE_MISSING, PosError,
    STORAGE_FAILED,
};

pub const DB_META_FILE_NAME: &str = "db-meta.json";
pub const DB_META_NEXT_FILE_NAME: &str = "db-meta.next.json";
pub const LOCK_STATE_FILE_NAME: &str = "lock-state.json";

pub const DB_META_FORMAT: u32 = 1;
pub const KDF_ARGON2ID: &str = "argon2id";
pub const HKDF_SHA256: &str = "sha256";
pub const HKDF_INFO: &str = "tokojojo-sqlcipher-v1";

pub const DEFAULT_MEMORY_KIB: u32 = 65_536;
pub const DEFAULT_ITERATIONS: u32 = 3;
pub const DEFAULT_PARALLELISM: u32 = 1;

pub const MAX_DB_META_BYTES: u64 = 16 * 1024;
pub const MAX_LOCK_STATE_BYTES: u64 = 16 * 1024;

const MAX_SALT_B64_CHARS: usize = 43;

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DbMeta {
    pub format: u32,
    pub kdf: String,
    pub salt_b64: String,
    pub memory_kib: u32,
    pub iterations: u32,
    pub parallelism: u32,
    pub hkdf: String,
    pub info: String,
    pub mac_b64: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LockState {
    pub failed_attempts: u32,
    pub locked_until: Option<DateTime<Utc>>,
    pub mac_b64: String,
}

pub fn db_meta_path(dir: &Path) -> PathBuf {
    dir.join(DB_META_FILE_NAME)
}

pub fn db_meta_next_path(dir: &Path) -> PathBuf {
    dir.join(DB_META_NEXT_FILE_NAME)
}

pub fn lock_state_path(dir: &Path) -> PathBuf {
    dir.join(LOCK_STATE_FILE_NAME)
}

pub fn verify_db_meta(meta: &DbMeta, pepper: &[u8; 32]) -> Result<(), PosError> {
    meta.verify_mac(pepper)
}

pub fn write_db_meta_atomic(path: &Path, meta: &DbMeta, pepper: &[u8; 32]) -> Result<(), PosError> {
    verify_db_meta(meta, pepper)?;

    let bytes = jcs_canonicalize(meta).map_err(|error| {
        PosError::new(
            DB_META_INVALID,
            format!("cannot serialize db-meta: {}", error.message),
        )
    })?;
    if bytes.len() as u64 > MAX_DB_META_BYTES {
        return Err(meta_invalid(format!(
            "serialized db-meta exceeds the {MAX_DB_META_BYTES}-byte limit"
        )));
    }
    write_atomic(path, &bytes)
}

/// Reads and parses `db-meta.json` without verifying its MAC.
///
/// Call [`verify_db_meta`] with the device pepper before trusting the contents.
pub fn read_db_meta(path: &Path) -> Result<DbMeta, PosError> {
    let raw = read_limited(
        path,
        MAX_DB_META_BYTES,
        DB_META_MISSING,
        DB_META_INVALID,
        "db-meta",
    )?;

    serde_json::from_slice(&raw).map_err(|error| {
        PosError::new(
            DB_META_INVALID,
            format!("db-meta {} is invalid: {error}", path.display()),
        )
    })
}

pub fn verify_lock_state(state: &LockState, pepper: &[u8; 32]) -> Result<(), PosError> {
    state.verify_mac(pepper)
}

pub fn write_lock_state_atomic(
    path: &Path,
    state: &LockState,
    pepper: &[u8; 32],
) -> Result<(), PosError> {
    verify_lock_state(state, pepper)?;

    let bytes = jcs_canonicalize(state).map_err(|error| {
        PosError::new(
            LOCK_STATE_INVALID,
            format!("cannot serialize lock state: {}", error.message),
        )
    })?;
    if bytes.len() as u64 > MAX_LOCK_STATE_BYTES {
        return Err(lock_state_invalid(format!(
            "serialized lock state exceeds the {MAX_LOCK_STATE_BYTES}-byte limit"
        )));
    }
    write_atomic(path, &bytes)
}

/// Reads and parses `lock-state.json` without verifying its MAC.
///
/// Call [`verify_lock_state`] with the device pepper before trusting it.
pub fn read_lock_state(path: &Path) -> Result<LockState, PosError> {
    let raw = read_limited(
        path,
        MAX_LOCK_STATE_BYTES,
        LOCK_STATE_MISSING,
        LOCK_STATE_INVALID,
        "lock state",
    )?;

    serde_json::from_slice(&raw).map_err(|error| {
        PosError::new(
            LOCK_STATE_INVALID,
            format!("lock state {} is invalid: {error}", path.display()),
        )
    })
}

pub fn write_db_meta_next(
    dir: &Path,
    meta: &DbMeta,
    pepper: &[u8; 32],
) -> Result<PathBuf, PosError> {
    let path = db_meta_next_path(dir);
    write_db_meta_atomic(&path, meta, pepper)?;
    Ok(path)
}

/// Promotes a verified journal over `db-meta.json`.
///
/// The journal is read and MAC-verified again before the rename, and it must
/// equal the exact `expected` metadata whose key the caller just proved. Any
/// mismatch returns `DB_META_INVALID` and leaves both files in place, closing
/// the probe-to-rename race. The caller must still prove the new key opens and
/// durably flushes the DB before calling this.
pub fn promote_db_meta_next(
    dir: &Path,
    expected: &DbMeta,
    pepper: &[u8; 32],
) -> Result<(), PosError> {
    let next = db_meta_next_path(dir);
    let current = db_meta_path(dir);

    let meta = read_db_meta(&next)?;
    verify_db_meta(&meta, pepper)?;
    if &meta != expected {
        return Err(meta_invalid(
            "db-meta journal does not match the metadata proven by the key probe",
        ));
    }

    fs::rename(&next, &current).map_err(|error| {
        if error.kind() == ErrorKind::NotFound {
            PosError::new(
                DB_META_MISSING,
                format!("db-meta journal {} does not exist", next.display()),
            )
        } else {
            storage_error("cannot promote db-meta journal", &next, error)
        }
    })?;

    sync_dir(dir)
}

pub fn cleanup_db_meta_next(dir: &Path) -> Result<(), PosError> {
    let next = db_meta_next_path(dir);

    match fs::remove_file(&next) {
        Ok(()) => sync_dir(dir),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(storage_error("cannot remove db-meta journal", &next, error)),
    }
}

impl DbMeta {
    pub fn generate(pepper: &[u8; 32]) -> Result<Self, PosError> {
        let salt = generate_salt()?;
        let mut meta = Self {
            format: DB_META_FORMAT,
            kdf: KDF_ARGON2ID.to_owned(),
            salt_b64: b64url_encode(&salt),
            memory_kib: DEFAULT_MEMORY_KIB,
            iterations: DEFAULT_ITERATIONS,
            parallelism: DEFAULT_PARALLELISM,
            hkdf: HKDF_SHA256.to_owned(),
            info: HKDF_INFO.to_owned(),
            mac_b64: String::new(),
        };
        meta.sign_mac(pepper)?;
        meta.validate()?;
        Ok(meta)
    }

    /// Rotates the salt while carrying forward the verified KDF/HKDF parameters.
    ///
    /// PIN changes must not silently change an established database's Argon2
    /// cost; only enrollment uses [`DbMeta::generate`]'s OS defaults.
    pub fn with_fresh_salt(&self, pepper: &[u8; 32]) -> Result<Self, PosError> {
        self.verify_mac(pepper)?;

        let salt = generate_salt()?;
        let mut meta = Self {
            format: self.format,
            kdf: self.kdf.clone(),
            salt_b64: b64url_encode(&salt),
            memory_kib: self.memory_kib,
            iterations: self.iterations,
            parallelism: self.parallelism,
            hkdf: self.hkdf.clone(),
            info: self.info.clone(),
            mac_b64: String::new(),
        };
        meta.sign_mac(pepper)?;
        meta.validate()?;
        Ok(meta)
    }

    /// Validates the metadata structure, supported KDF/HKDF values, salt encoding,
    /// and Argon2 parameters. This does not check the MAC.
    pub fn validate(&self) -> Result<(), PosError> {
        if self.format != DB_META_FORMAT {
            return Err(meta_invalid(format!(
                "unsupported db-meta format {}; expected {DB_META_FORMAT}",
                self.format
            )));
        }
        if self.kdf != KDF_ARGON2ID {
            return Err(meta_invalid(format!(
                "unsupported db-meta kdf {:?}; expected {KDF_ARGON2ID:?}",
                self.kdf
            )));
        }
        if self.hkdf != HKDF_SHA256 {
            return Err(meta_invalid(format!(
                "unsupported db-meta hkdf {:?}; expected {HKDF_SHA256:?}",
                self.hkdf
            )));
        }
        if self.info != HKDF_INFO {
            return Err(meta_invalid(format!(
                "unsupported db-meta HKDF info {:?}; expected {HKDF_INFO:?}",
                self.info
            )));
        }

        if self.salt_b64.len() > MAX_SALT_B64_CHARS {
            return Err(meta_invalid(format!(
                "db-meta salt_b64 exceeds the {MAX_SALT_B64_CHARS}-character limit"
            )));
        }

        let salt = b64url_decode(&self.salt_b64)
            .map_err(|_| meta_invalid("db-meta salt_b64 is not canonical base64url"))?;
        if !(MIN_SALT_LEN..=MAX_SALT_LEN).contains(&salt.len()) {
            return Err(meta_invalid(format!(
                "db-meta salt must be {MIN_SALT_LEN}..={MAX_SALT_LEN} bytes, got {}",
                salt.len()
            )));
        }

        Params::new(
            self.memory_kib,
            self.iterations,
            self.parallelism,
            Some(PIN_KEY_LEN),
        )
        .map_err(|error| meta_invalid(format!("invalid Argon2id parameters: {error}")))?;

        Ok(())
    }

    pub fn verify_mac(&self, pepper: &[u8; 32]) -> Result<(), PosError> {
        self.validate()?;

        let canonical = self.unsigned_jcs()?;
        verify_hmac_sha256(pepper, &canonical, &self.mac_b64)
            .map_err(|error| meta_invalid(error.message))
    }

    pub fn sign_mac(&mut self, pepper: &[u8; 32]) -> Result<(), PosError> {
        let canonical = self.unsigned_jcs()?;
        let mac = hmac_sha256(pepper, &canonical).map_err(|error| meta_invalid(error.message))?;
        self.mac_b64 = b64url_encode(&mac);
        Ok(())
    }

    fn unsigned_jcs(&self) -> Result<Vec<u8>, PosError> {
        unsigned_jcs(self, "db-meta", meta_invalid)
    }
}

impl LockState {
    pub fn verify_mac(&self, pepper: &[u8; 32]) -> Result<(), PosError> {
        let canonical = self.unsigned_jcs()?;
        verify_hmac_sha256(pepper, &canonical, &self.mac_b64)
            .map_err(|error| lock_state_invalid(error.message))
    }

    pub fn sign_mac(&mut self, pepper: &[u8; 32]) -> Result<(), PosError> {
        let canonical = self.unsigned_jcs()?;
        let mac =
            hmac_sha256(pepper, &canonical).map_err(|error| lock_state_invalid(error.message))?;
        self.mac_b64 = b64url_encode(&mac);
        Ok(())
    }

    fn unsigned_jcs(&self) -> Result<Vec<u8>, PosError> {
        unsigned_jcs(self, "lock state", lock_state_invalid)
    }
}

fn unsigned_jcs<T: Serialize>(
    value: &T,
    label: &str,
    invalid: impl Fn(String) -> PosError,
) -> Result<Vec<u8>, PosError> {
    let mut value = serde_json::to_value(value)
        .map_err(|error| invalid(format!("cannot serialize {label}: {error}")))?;
    let object = value
        .as_object_mut()
        .ok_or_else(|| invalid(format!("{label} did not serialize as a JSON object")))?;
    object.remove("mac_b64");

    jcs_canonicalize(&value).map_err(|error| invalid(error.message))
}

fn meta_invalid(message: impl Into<String>) -> PosError {
    PosError::new(DB_META_INVALID, message)
}

fn lock_state_invalid(message: impl Into<String>) -> PosError {
    PosError::new(LOCK_STATE_INVALID, message)
}

fn storage_error(action: &str, path: &Path, error: io::Error) -> PosError {
    PosError::new(
        STORAGE_FAILED,
        format!("{action} {}: {error}", path.display()),
    )
}

fn read_error(path: &Path, missing_code: &'static str, label: &str, error: io::Error) -> PosError {
    let code = if error.kind() == ErrorKind::NotFound {
        missing_code
    } else {
        STORAGE_FAILED
    };
    PosError::new(
        code,
        format!("cannot read {label} {}: {error}", path.display()),
    )
}

fn read_limited(
    path: &Path,
    max_bytes: u64,
    missing_code: &'static str,
    invalid_code: &'static str,
    label: &str,
) -> Result<Vec<u8>, PosError> {
    let file = File::open(path).map_err(|error| read_error(path, missing_code, label, error))?;
    let mut limited = file.take(max_bytes + 1);
    let mut raw = Vec::new();
    limited
        .read_to_end(&mut raw)
        .map_err(|error| storage_error("cannot read", path, error))?;

    if raw.len() as u64 > max_bytes {
        return Err(PosError::new(
            invalid_code,
            format!(
                "{label} {} exceeds the {max_bytes}-byte limit",
                path.display()
            ),
        ));
    }

    Ok(raw)
}

pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), PosError> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    let mut temp_name = OsString::from(".");
    temp_name.push(path.file_name().unwrap_or_default());
    temp_name.push(format!(
        ".tmp-{}-{}",
        std::process::id(),
        TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let temp_path = parent.join(temp_name);

    let result = write_atomic_inner(path, parent, &temp_path, bytes);
    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

fn write_atomic_inner(
    path: &Path,
    parent: &Path,
    temp_path: &Path,
    bytes: &[u8],
) -> Result<(), PosError> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }

    let mut file = options
        .open(temp_path)
        .map_err(|error| storage_error("cannot create temporary file", temp_path, error))?;
    file.write_all(bytes)
        .map_err(|error| storage_error("cannot write temporary file", temp_path, error))?;
    file.sync_all()
        .map_err(|error| storage_error("cannot fsync temporary file", temp_path, error))?;
    drop(file);

    fs::rename(temp_path, path)
        .map_err(|error| storage_error("cannot replace file", path, error))?;
    sync_dir(parent)
}

pub(crate) fn sync_dir(dir: &Path) -> Result<(), PosError> {
    File::open(dir)
        .and_then(|file| file.sync_all())
        .map_err(|error| storage_error("cannot fsync directory", dir, error))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use chrono::TimeZone;
    use tempfile::TempDir;

    use super::*;
    use crate::crypto::{SALT_LEN, b64url_decode, b64url_encode, derive_pin_key};
    use crate::error::{
        DB_META_INVALID, DB_META_MISSING, LOCK_STATE_INVALID, LOCK_STATE_MISSING, STORAGE_FAILED,
    };

    const TEST_PEPPER: [u8; 32] = [0x5a; 32];
    const TEST_SALT: [u8; 32] = [0x11; 32];

    type MetaCase = (&'static str, fn(&mut DbMeta));

    fn unsigned_meta(memory_kib: u32, iterations: u32, salt: &[u8]) -> DbMeta {
        DbMeta {
            format: DB_META_FORMAT,
            kdf: KDF_ARGON2ID.to_owned(),
            salt_b64: b64url_encode(salt),
            memory_kib,
            iterations,
            parallelism: DEFAULT_PARALLELISM,
            hkdf: HKDF_SHA256.to_owned(),
            info: HKDF_INFO.to_owned(),
            mac_b64: String::new(),
        }
    }

    fn signed_meta() -> DbMeta {
        let mut meta = unsigned_meta(64, 1, &TEST_SALT);
        meta.sign_mac(&TEST_PEPPER).expect("sign metadata");
        meta
    }

    fn signed_state() -> LockState {
        let mut state = LockState {
            failed_attempts: 3,
            locked_until: Some(
                Utc.with_ymd_and_hms(2026, 12, 9, 12, 30, 0)
                    .single()
                    .expect("valid time"),
            ),
            mac_b64: String::new(),
        };
        state.sign_mac(&TEST_PEPPER).expect("sign lock state");
        state
    }

    fn directory_listing(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .expect("read temp dir")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect()
    }

    #[test]
    fn generated_metadata_uses_os_parameters_and_random_salt() {
        let first = DbMeta::generate(&TEST_PEPPER).expect("generate");
        let second = DbMeta::generate(&TEST_PEPPER).expect("generate again");

        assert_eq!(first.format, DB_META_FORMAT);
        assert_eq!(first.kdf, KDF_ARGON2ID);
        assert_eq!(first.memory_kib, DEFAULT_MEMORY_KIB);
        assert_eq!(first.memory_kib, 65_536);
        assert_eq!(first.iterations, DEFAULT_ITERATIONS);
        assert_eq!(first.iterations, 3);
        assert_eq!(first.parallelism, 1);
        assert_eq!(first.hkdf, HKDF_SHA256);
        assert_eq!(first.info, HKDF_INFO);
        assert_ne!(first.salt_b64, second.salt_b64);
        assert_eq!(
            b64url_decode(&first.salt_b64).expect("salt encoding").len(),
            32
        );
        first.verify_mac(&TEST_PEPPER).expect("MAC");
        first.validate().expect("valid metadata");
    }

    #[test]
    fn db_meta_fresh_salt_rotates_only_the_salt() {
        let original = signed_meta();
        let fresh = original
            .with_fresh_salt(&TEST_PEPPER)
            .expect("fresh-salt metadata");

        assert_ne!(fresh.salt_b64, original.salt_b64);
        assert_eq!(
            b64url_decode(&fresh.salt_b64).expect("fresh salt").len(),
            SALT_LEN
        );
        assert_eq!(fresh.format, original.format);
        assert_eq!(fresh.kdf, original.kdf);
        assert_eq!(fresh.memory_kib, original.memory_kib);
        assert_eq!(fresh.iterations, original.iterations);
        assert_eq!(fresh.parallelism, original.parallelism);
        assert_eq!(fresh.hkdf, original.hkdf);
        assert_eq!(fresh.info, original.info);
        fresh.verify_mac(&TEST_PEPPER).expect("fresh MAC");
        assert_eq!(
            fresh
                .verify_mac(&[0x5b; 32])
                .expect_err("wrong pepper must fail")
                .code,
            DB_META_INVALID
        );
    }

    #[test]
    fn db_meta_mac_accepts_unchanged_metadata() {
        let meta = signed_meta();

        meta.verify_mac(&TEST_PEPPER).expect("MAC");
        verify_db_meta(&meta, &TEST_PEPPER).expect("verified metadata");
    }

    #[test]
    fn db_meta_mac_rejects_each_changed_field() {
        let original = signed_meta();

        let mutations: [MetaCase; 9] = [
            ("format", |meta| meta.format = 2),
            ("kdf", |meta| meta.kdf = "argon2i".to_owned()),
            ("salt_b64", |meta| {
                meta.salt_b64 = b64url_encode(&[0x22u8; 32])
            }),
            ("memory_kib", |meta| meta.memory_kib += 1),
            ("iterations", |meta| meta.iterations += 1),
            ("parallelism", |meta| meta.parallelism += 1),
            ("hkdf", |meta| meta.hkdf = "sha512".to_owned()),
            ("info", |meta| meta.info = "other-info".to_owned()),
            ("mac_b64", |meta| meta.mac_b64 = b64url_encode(&[0u8; 32])),
        ];

        for (field, mutate) in mutations {
            let mut meta = original.clone();
            mutate(&mut meta);
            let error =
                verify_db_meta(&meta, &TEST_PEPPER).expect_err("changed metadata must be rejected");
            assert_eq!(error.code, DB_META_INVALID, "field: {field}");
        }
    }

    #[test]
    fn db_meta_rejects_wrong_pepper() {
        let meta = signed_meta();

        assert_eq!(
            verify_db_meta(&meta, &[0x5b; 32])
                .expect_err("wrong pepper")
                .code,
            DB_META_INVALID
        );
    }

    #[test]
    fn db_meta_rejects_invalid_or_missing_mac() {
        for invalid in ["", "not-base64!", "AA", &b64url_encode(&[0u8; 31])] {
            let mut meta = signed_meta();
            meta.mac_b64 = invalid.to_owned();
            assert_eq!(
                verify_db_meta(&meta, &TEST_PEPPER)
                    .expect_err("invalid MAC must fail")
                    .code,
                DB_META_INVALID
            );
        }
    }

    #[test]
    fn db_meta_rejects_invalid_salt() {
        for salt in [&[][..], &[0u8; 8][..], &[0u8; 33][..]] {
            let mut meta = unsigned_meta(64, 1, salt);
            meta.sign_mac(&TEST_PEPPER).expect("sign invalid salt");

            assert_eq!(
                verify_db_meta(&meta, &TEST_PEPPER)
                    .expect_err("invalid salt must fail")
                    .code,
                DB_META_INVALID
            );
            assert_eq!(
                derive_pin_key("123456", &meta)
                    .expect_err("derive with invalid salt")
                    .code,
                DB_META_INVALID
            );
        }

        let mut meta = unsigned_meta(64, 1, &TEST_SALT);
        meta.salt_b64 = "not base64!".to_owned();
        meta.sign_mac(&TEST_PEPPER).expect("sign invalid encoding");
        assert_eq!(
            verify_db_meta(&meta, &TEST_PEPPER)
                .expect_err("invalid salt encoding")
                .code,
            DB_META_INVALID
        );

        let mut oversized = unsigned_meta(64, 1, &TEST_SALT);
        oversized.salt_b64 = "A".repeat(44);
        oversized
            .sign_mac(&TEST_PEPPER)
            .expect("sign oversized salt");
        let error = verify_db_meta(&oversized, &TEST_PEPPER)
            .expect_err("oversized salt encoding must fail before decoding");
        assert_eq!(error.code, DB_META_INVALID);
        assert!(
            error.message.contains("43-character"),
            "message: {}",
            error.message
        );
        assert_eq!(
            derive_pin_key("123456", &oversized)
                .expect_err("derive with oversized salt")
                .code,
            DB_META_INVALID
        );
    }

    #[test]
    fn db_meta_rejects_unsupported_format_kdf_hkdf_info_and_parameters() {
        let cases: [MetaCase; 6] = [
            ("format", |meta| meta.format = 99),
            ("kdf", |meta| meta.kdf = "scrypt".to_owned()),
            ("hkdf", |meta| meta.hkdf = "sha512".to_owned()),
            ("info", |meta| meta.info = "other".to_owned()),
            ("memory", |meta| meta.memory_kib = 1),
            ("iterations", |meta| meta.iterations = 0),
        ];

        for (label, mutate) in cases {
            let mut meta = unsigned_meta(64, 1, &TEST_SALT);
            mutate(&mut meta);
            meta.sign_mac(&TEST_PEPPER)
                .expect("sign unsupported metadata");

            assert_eq!(
                verify_db_meta(&meta, &TEST_PEPPER)
                    .expect_err("unsupported metadata must fail")
                    .code,
                DB_META_INVALID,
                "case: {label}"
            );
        }
    }

    #[test]
    fn db_meta_mac_is_independent_of_json_field_order() {
        let meta = signed_meta();
        let reordered = format!(
            r#"{{"mac_b64":"{}","info":"{}","hkdf":"{}","parallelism":{},"iterations":{},"memory_kib":{},"salt_b64":"{}","kdf":"{}","format":{}}}"#,
            meta.mac_b64,
            meta.info,
            meta.hkdf,
            meta.parallelism,
            meta.iterations,
            meta.memory_kib,
            meta.salt_b64,
            meta.kdf,
            meta.format,
        );

        let parsed: DbMeta = serde_json::from_str(&reordered).expect("parse reordered");
        verify_db_meta(&parsed, &TEST_PEPPER).expect("canonical MAC");
    }

    #[test]
    fn db_meta_rejects_unknown_json_fields() {
        let meta = signed_meta();
        let raw = serde_json::to_string(&meta).expect("serialize");
        let with_extra = raw.replacen('{', r#"{"extra":true,"#, 1);

        let error = serde_json::from_str::<DbMeta>(&with_extra)
            .expect_err("unknown fields must be rejected");
        assert!(error.to_string().contains("unknown field"), "{error}");
    }

    #[test]
    fn db_meta_write_read_round_trip() {
        let dir = TempDir::new().expect("temp dir");
        let path = db_meta_path(dir.path());
        let meta = signed_meta();

        write_db_meta_atomic(&path, &meta, &TEST_PEPPER).expect("write");
        let loaded = read_db_meta(&path).expect("read");

        assert_eq!(loaded, meta);
        verify_db_meta(&loaded, &TEST_PEPPER).expect("verify loaded");
        assert_eq!(directory_listing(dir.path()), vec![DB_META_FILE_NAME]);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).expect("metadata").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn db_meta_read_fails_closed_when_missing_or_invalid() {
        let dir = TempDir::new().expect("temp dir");
        let path = db_meta_path(dir.path());

        assert_eq!(
            read_db_meta(&path).expect_err("missing").code,
            DB_META_MISSING
        );

        fs::write(&path, b"{").expect("write invalid json");
        assert_eq!(
            read_db_meta(&path).expect_err("invalid").code,
            DB_META_INVALID
        );

        fs::write(&path, b"").expect("write empty");
        assert_eq!(
            read_db_meta(&path).expect_err("empty").code,
            DB_META_INVALID
        );

        fs::write(&path, [0xff, 0xfe, 0xfd]).expect("write non-utf8");
        assert_eq!(
            read_db_meta(&path).expect_err("non-utf8").code,
            DB_META_INVALID
        );

        fs::write(&path, vec![b' '; MAX_DB_META_BYTES as usize + 1]).expect("write oversized file");
        let error = read_db_meta(&path).expect_err("oversized file");
        assert_eq!(error.code, DB_META_INVALID);
        assert!(
            error.message.contains("16384-byte limit"),
            "message: {}",
            error.message
        );
    }

    #[test]
    fn db_meta_journal_promotes_without_touching_current_until_requested() {
        let dir = TempDir::new().expect("temp dir");
        let current = signed_meta();
        write_db_meta_atomic(&db_meta_path(dir.path()), &current, &TEST_PEPPER)
            .expect("write current");

        let mut next = unsigned_meta(128, 2, &[0x44u8; 32]);
        next.sign_mac(&TEST_PEPPER).expect("sign next");
        let next_path = write_db_meta_next(dir.path(), &next, &TEST_PEPPER).expect("write journal");

        assert_eq!(next_path, db_meta_next_path(dir.path()));
        assert!(next_path.exists());
        assert_eq!(
            read_db_meta(&db_meta_path(dir.path())).expect("read current"),
            current
        );
        assert_eq!(read_db_meta(&next_path).expect("read journal"), next);
        verify_db_meta(
            &read_db_meta(&next_path).expect("read journal"),
            &TEST_PEPPER,
        )
        .expect("verify journal");

        promote_db_meta_next(dir.path(), &next, &TEST_PEPPER).expect("promote");

        assert!(!next_path.exists());
        assert_eq!(
            read_db_meta(&db_meta_path(dir.path())).expect("read promoted"),
            next
        );
        assert_eq!(directory_listing(dir.path()), vec![DB_META_FILE_NAME]);
    }

    #[test]
    fn db_meta_journal_cleanup_removes_only_the_journal() {
        let dir = TempDir::new().expect("temp dir");
        let current = signed_meta();
        write_db_meta_atomic(&db_meta_path(dir.path()), &current, &TEST_PEPPER)
            .expect("write current");

        let mut next = unsigned_meta(128, 2, &[0x44u8; 32]);
        next.sign_mac(&TEST_PEPPER).expect("sign next");
        write_db_meta_next(dir.path(), &next, &TEST_PEPPER).expect("write journal");

        cleanup_db_meta_next(dir.path()).expect("cleanup");
        assert!(!db_meta_next_path(dir.path()).exists());
        assert_eq!(
            read_db_meta(&db_meta_path(dir.path())).expect("current survives"),
            current
        );

        cleanup_db_meta_next(dir.path()).expect("cleanup is idempotent");
    }

    #[test]
    fn db_meta_journal_promote_fails_closed_without_journal() {
        let dir = TempDir::new().expect("temp dir");

        let expected = signed_meta();
        assert_eq!(
            promote_db_meta_next(dir.path(), &expected, &TEST_PEPPER)
                .expect_err("missing journal")
                .code,
            DB_META_MISSING
        );
        assert!(!db_meta_path(dir.path()).exists());
    }

    #[test]
    fn db_meta_write_rejects_unsigned_or_tampered_metadata() {
        let dir = TempDir::new().expect("temp dir");
        let path = db_meta_path(dir.path());

        let unsigned = unsigned_meta(64, 1, &TEST_SALT);
        assert_eq!(
            write_db_meta_atomic(&path, &unsigned, &TEST_PEPPER)
                .expect_err("unsigned metadata")
                .code,
            DB_META_INVALID
        );
        assert!(!path.exists());

        let mut tampered = signed_meta();
        tampered.iterations += 1;
        assert_eq!(
            write_db_meta_atomic(&path, &tampered, &TEST_PEPPER)
                .expect_err("tampered metadata")
                .code,
            DB_META_INVALID
        );
        assert!(!path.exists());
    }

    #[test]
    fn db_meta_journal_write_rejects_unsigned_metadata() {
        let dir = TempDir::new().expect("temp dir");
        let unsigned = unsigned_meta(64, 1, &TEST_SALT);

        assert_eq!(
            write_db_meta_next(dir.path(), &unsigned, &TEST_PEPPER)
                .expect_err("unsigned journal")
                .code,
            DB_META_INVALID
        );
        assert!(!db_meta_next_path(dir.path()).exists());
    }

    #[test]
    fn db_meta_journal_promote_rejects_tampered_journal() {
        let dir = TempDir::new().expect("temp dir");
        let current = signed_meta();
        write_db_meta_atomic(&db_meta_path(dir.path()), &current, &TEST_PEPPER)
            .expect("write current");

        let mut next = unsigned_meta(128, 2, &[0x44u8; 32]);
        next.sign_mac(&TEST_PEPPER).expect("sign next");
        let next_path = write_db_meta_next(dir.path(), &next, &TEST_PEPPER).expect("write journal");

        let mut tampered = next.clone();
        tampered.iterations += 1;
        fs::write(
            &next_path,
            serde_json::to_vec(&tampered).expect("serialize tampered journal"),
        )
        .expect("tamper journal");

        assert_eq!(
            promote_db_meta_next(dir.path(), &next, &TEST_PEPPER)
                .expect_err("tampered journal")
                .code,
            DB_META_INVALID
        );
        assert_eq!(
            read_db_meta(&db_meta_path(dir.path())).expect("current survives"),
            current
        );
        assert!(next_path.exists());
    }

    #[test]
    fn db_meta_journal_promote_rejects_a_different_mac_valid_journal() {
        let dir = TempDir::new().expect("temp dir");
        let current = signed_meta();
        write_db_meta_atomic(&db_meta_path(dir.path()), &current, &TEST_PEPPER)
            .expect("write current");

        let mut expected = unsigned_meta(128, 2, &[0x44u8; 32]);
        expected.sign_mac(&TEST_PEPPER).expect("sign expected");

        let mut actual = unsigned_meta(256, 3, &[0x55u8; 32]);
        actual.sign_mac(&TEST_PEPPER).expect("sign actual");
        let next_path =
            write_db_meta_next(dir.path(), &actual, &TEST_PEPPER).expect("write journal");

        assert_eq!(
            promote_db_meta_next(dir.path(), &expected, &TEST_PEPPER)
                .expect_err("a swapped journal must not be promoted")
                .code,
            DB_META_INVALID
        );
        assert_eq!(
            read_db_meta(&db_meta_path(dir.path())).expect("current survives"),
            current
        );
        assert_eq!(read_db_meta(&next_path).expect("journal survives"), actual);
    }

    #[test]
    fn db_meta_write_reports_storage_failures() {
        let dir = TempDir::new().expect("temp dir");
        let missing_parent = dir.path().join("missing").join(DB_META_FILE_NAME);

        assert_eq!(
            write_db_meta_atomic(&missing_parent, &signed_meta(), &TEST_PEPPER)
                .expect_err("missing parent")
                .code,
            STORAGE_FAILED
        );
    }

    #[test]
    fn lock_state_mac_accepts_unchanged_and_rejects_tampering() {
        let state = signed_state();
        verify_lock_state(&state, &TEST_PEPPER).expect("unchanged");

        let mut changed_attempts = state.clone();
        changed_attempts.failed_attempts += 1;
        assert_eq!(
            verify_lock_state(&changed_attempts, &TEST_PEPPER)
                .expect_err("attempts changed")
                .code,
            LOCK_STATE_INVALID
        );

        let mut changed_until = state.clone();
        changed_until.locked_until = None;
        assert_eq!(
            verify_lock_state(&changed_until, &TEST_PEPPER)
                .expect_err("locked_until changed")
                .code,
            LOCK_STATE_INVALID
        );

        assert_eq!(
            verify_lock_state(&state, &[0x5b; 32])
                .expect_err("wrong pepper")
                .code,
            LOCK_STATE_INVALID
        );

        let mut bad_mac = state.clone();
        bad_mac.mac_b64 = b64url_encode(&[0u8; 32]);
        assert_eq!(
            verify_lock_state(&bad_mac, &TEST_PEPPER)
                .expect_err("bad MAC")
                .code,
            LOCK_STATE_INVALID
        );
    }

    #[test]
    fn lock_state_without_lockout_is_maced_and_tamper_evident() {
        let mut state = LockState::default();
        state.sign_mac(&TEST_PEPPER).expect("sign default");
        verify_lock_state(&state, &TEST_PEPPER).expect("verify default");

        let mut locked = state.clone();
        locked.locked_until = Some(
            Utc.with_ymd_and_hms(2026, 12, 9, 13, 0, 0)
                .single()
                .expect("valid time"),
        );
        assert_eq!(
            verify_lock_state(&locked, &TEST_PEPPER)
                .expect_err("locking must invalidate the MAC")
                .code,
            LOCK_STATE_INVALID
        );
    }

    #[test]
    fn lock_state_write_read_round_trip() {
        let dir = TempDir::new().expect("temp dir");
        let path = lock_state_path(dir.path());
        let state = signed_state();

        write_lock_state_atomic(&path, &state, &TEST_PEPPER).expect("write");
        let loaded = read_lock_state(&path).expect("read");

        assert_eq!(loaded, state);
        verify_lock_state(&loaded, &TEST_PEPPER).expect("verify loaded");
        assert_eq!(directory_listing(dir.path()), vec![LOCK_STATE_FILE_NAME]);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).expect("metadata").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn lock_state_write_rejects_unsigned_or_tampered_state() {
        let dir = TempDir::new().expect("temp dir");
        let path = lock_state_path(dir.path());

        let unsigned = LockState::default();
        assert_eq!(
            write_lock_state_atomic(&path, &unsigned, &TEST_PEPPER)
                .expect_err("unsigned lock state")
                .code,
            LOCK_STATE_INVALID
        );
        assert!(!path.exists());

        let mut tampered = signed_state();
        tampered.failed_attempts += 1;
        assert_eq!(
            write_lock_state_atomic(&path, &tampered, &TEST_PEPPER)
                .expect_err("tampered lock state")
                .code,
            LOCK_STATE_INVALID
        );
        assert!(!path.exists());
    }

    #[test]
    fn lock_state_read_fails_closed_when_missing_or_invalid() {
        let dir = TempDir::new().expect("temp dir");
        let path = lock_state_path(dir.path());

        assert_eq!(
            read_lock_state(&path).expect_err("missing").code,
            LOCK_STATE_MISSING
        );

        fs::write(&path, b"not json").expect("write invalid");
        assert_eq!(
            read_lock_state(&path).expect_err("invalid").code,
            LOCK_STATE_INVALID
        );

        fs::write(&path, vec![b' '; MAX_LOCK_STATE_BYTES as usize + 1])
            .expect("write oversized state");
        let error = read_lock_state(&path).expect_err("oversized state");
        assert_eq!(error.code, LOCK_STATE_INVALID);
        assert!(
            error.message.contains("16384-byte limit"),
            "message: {}",
            error.message
        );
    }
}
