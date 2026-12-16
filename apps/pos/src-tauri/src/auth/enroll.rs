//! First-run device enrollment.

use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use chrono::{SecondsFormat, Utc};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use super::device::DeviceKey;
use super::validate_pin;
use crate::api::error::{API_INVALID_RESPONSE, CONFLICT};
use crate::api::operations::{EnrollDevice, enroll_device as enroll_device_operation};
use crate::api::{ApiClient, RequestContext};
use crate::crypto::{derive_db_key, derive_pin_key};
use crate::db::PosDatabase;
use crate::db::repos::Repositories;
use crate::db::repos::meta::DeviceStatus;
use crate::error::{
    CONFIG_MISSING, DB_KEY_INVALID, DB_META_INVALID, DB_META_MISSING, ENROLLMENT_PIN_MISMATCH,
    ENROLLMENT_RECONCILE, ENROLLMENT_RESET_NOT_ALLOWED, PosError, STORAGE_FAILED,
};
use crate::metadata::{
    DB_META_FILE_NAME, DB_META_NEXT_FILE_NAME, DbMeta, LOCK_STATE_FILE_NAME, db_meta_path,
    read_db_meta, verify_db_meta, write_db_meta_atomic,
};

pub const DATABASE_FILE_NAME: &str = "pos.sqlite3";
/// Settings key persisted at enrollment for `bootstrap` display.
pub const DEVICE_NAME_KEY: &str = "device_name";
pub const ENROLLMENT_MARKER_FILE_NAME: &str = "enrollment.json";
pub const ENROLLMENT_STARTED_FILE_NAME: &str = "enrollment.started";
pub const ENROLLMENT_QUARANTINE_DIR_NAME: &str = "quarantine";

const MAX_ENROLLMENT_MARKER_BYTES: u64 = 4096;
const ENROLLMENT_RESET_FILES: &[&str] = &[
    DATABASE_FILE_NAME,
    "pos.sqlite3-wal",
    "pos.sqlite3-shm",
    "pos.sqlite3-journal",
    DB_META_FILE_NAME,
    DB_META_NEXT_FILE_NAME,
    LOCK_STATE_FILE_NAME,
    ENROLLMENT_STARTED_FILE_NAME,
];

/// Non-secret proof that the device row, key, and API enrollment all completed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnrollmentMarker {
    pub device_id: String,
    pub device_status: String,
    pub completed_at: String,
}

impl EnrollmentMarker {
    fn from_outcome(outcome: &EnrollmentOutcome) -> Self {
        Self {
            device_id: outcome.device_id.clone(),
            device_status: outcome.device_status.as_str().to_owned(),
            completed_at: outcome.server_time.clone(),
        }
    }

    fn is_valid(&self) -> bool {
        !self.device_id.trim().is_empty()
            && matches!(
                self.device_status.as_str(),
                "PENDING" | "ACTIVE" | "REVOKED"
            )
    }
}

pub fn enrollment_marker_path(data_dir: &Path) -> PathBuf {
    data_dir.join(ENROLLMENT_MARKER_FILE_NAME)
}

pub fn enrollment_started_marker_path(data_dir: &Path) -> PathBuf {
    data_dir.join(ENROLLMENT_STARTED_FILE_NAME)
}

pub(crate) fn enrollment_started(data_dir: &Path) -> bool {
    enrollment_started_marker_path(data_dir).is_file()
}

pub(crate) fn write_enrollment_started_marker(data_dir: &Path) -> Result<(), PosError> {
    crate::metadata::write_atomic(&enrollment_started_marker_path(data_dir), b"started\n")
}

pub fn read_enrollment_marker(data_dir: &Path) -> Result<Option<EnrollmentMarker>, PosError> {
    let path = enrollment_marker_path(data_dir);
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(PosError::new(
                STORAGE_FAILED,
                format!(
                    "cannot inspect enrollment marker {}: {error}",
                    path.display()
                ),
            ));
        }
    };
    if metadata.len() > MAX_ENROLLMENT_MARKER_BYTES {
        return Err(PosError::new(
            STORAGE_FAILED,
            format!("enrollment marker {} is too large", path.display()),
        ));
    }
    let bytes = fs::read(&path).map_err(|error| {
        PosError::new(
            STORAGE_FAILED,
            format!("cannot read enrollment marker {}: {error}", path.display()),
        )
    })?;
    serde_json::from_slice(&bytes).map(Some).map_err(|error| {
        PosError::new(
            STORAGE_FAILED,
            format!("enrollment marker {} is invalid: {error}", path.display()),
        )
    })
}

/// True only after the enrollment API, device row, and key binding succeeded.
pub(crate) fn enrollment_complete(data_dir: &Path) -> bool {
    matches!(
        read_enrollment_marker(data_dir),
        Ok(Some(marker)) if marker.is_valid()
    )
}

/// A started enrollment without an `enrollment.json` marker is an incomplete
/// local enrollment. The marker file itself must be absent before reset is
/// allowed, even if its contents would not parse as a valid marker.
pub(crate) fn enrollment_incomplete(data_dir: &Path) -> bool {
    enrollment_started_marker_path(data_dir).is_file() && !enrollment_marker_path(data_dir).exists()
}

#[derive(Debug)]
pub struct EnrollmentReset {
    pub quarantine_dir: PathBuf,
}

pub fn reset_incomplete_enrollment(data_dir: &Path) -> Result<EnrollmentReset, PosError> {
    if !enrollment_started_marker_path(data_dir).is_file() {
        return Err(PosError::new(
            ENROLLMENT_RESET_NOT_ALLOWED,
            "Reset local enrollment hanya tersedia setelah percobaan enrollment lokal dimulai.",
        ));
    }
    if enrollment_marker_path(data_dir).exists() {
        return Err(PosError::new(
            ENROLLMENT_RESET_NOT_ALLOWED,
            "Reset local enrollment ditolak karena enrollment.json sudah ada.",
        ));
    }

    let files: Vec<&str> = ENROLLMENT_RESET_FILES
        .iter()
        .copied()
        .filter(|name| data_dir.join(*name).is_file())
        .collect();
    let quarantine_root = data_dir.join(ENROLLMENT_QUARANTINE_DIR_NAME);
    fs::create_dir_all(&quarantine_root).map_err(|error| {
        PosError::new(
            STORAGE_FAILED,
            format!(
                "cannot create quarantine directory {}: {error}",
                quarantine_root.display()
            ),
        )
    })?;
    let quarantine_dir = create_quarantine_dir(&quarantine_root)?;
    move_reset_files_with(data_dir, &quarantine_dir, &files, |from, to| {
        fs::rename(from, to)
    })?;
    Ok(EnrollmentReset { quarantine_dir })
}

fn create_quarantine_dir(root: &Path) -> Result<PathBuf, PosError> {
    let stamp = Utc::now().format("%Y%m%dT%H%M%S%3fZ").to_string();
    for attempt in 0..100 {
        let name = if attempt == 0 {
            format!("enrollment-reset-{stamp}")
        } else {
            format!("enrollment-reset-{stamp}-{attempt}")
        };
        let candidate = root.join(name);
        let result = {
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(&candidate)
        };
        match result {
            Ok(()) => return Ok(candidate),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(PosError::new(
                    STORAGE_FAILED,
                    format!(
                        "cannot create quarantine directory {}: {error}",
                        candidate.display()
                    ),
                ));
            }
        }
    }
    Err(PosError::new(
        STORAGE_FAILED,
        format!(
            "cannot create a unique quarantine directory under {}",
            root.display()
        ),
    ))
}

fn move_reset_files_with<F>(
    data_dir: &Path,
    quarantine_dir: &Path,
    files: &[&str],
    mut rename: F,
) -> Result<(), PosError>
where
    F: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    let mut moved: Vec<&str> = Vec::new();
    for &name in files {
        let source = data_dir.join(name);
        let destination = quarantine_dir.join(name);
        if let Err(error) = rename(&source, &destination) {
            let mut rollback_errors = Vec::new();
            for &moved_name in moved.iter().rev() {
                let moved_path = quarantine_dir.join(moved_name);
                let original_path = data_dir.join(moved_name);
                if let Err(rollback_error) = rename(&moved_path, &original_path) {
                    rollback_errors.push(format!("{moved_name}: {rollback_error}"));
                }
            }
            if rollback_errors.is_empty() {
                let _ = fs::remove_dir(quarantine_dir);
                return Err(PosError::new(
                    STORAGE_FAILED,
                    format!("cannot move {name} to quarantine: {error}; reset rolled back"),
                ));
            }
            return Err(PosError::new(
                STORAGE_FAILED,
                format!(
                    "cannot move {name} to quarantine: {error}; rollback incomplete: {}",
                    rollback_errors.join("; ")
                ),
            ));
        }
        moved.push(name);
    }
    Ok(())
}

pub(crate) fn write_enrollment_marker(
    data_dir: &Path,
    marker: &EnrollmentMarker,
) -> Result<(), PosError> {
    let bytes = serde_json::to_vec(marker).map_err(|error| {
        PosError::new(
            STORAGE_FAILED,
            format!("cannot serialize the enrollment marker: {error}"),
        )
    })?;
    crate::metadata::write_atomic(&enrollment_marker_path(data_dir), &bytes)
}

pub struct EnrollmentStore {
    data_dir: PathBuf,
    pepper: Option<Zeroizing<[u8; 32]>>,
}

impl EnrollmentStore {
    pub fn new(data_dir: impl Into<PathBuf>, pepper: Option<Zeroizing<[u8; 32]>>) -> Self {
        Self {
            data_dir: data_dir.into(),
            pepper,
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    fn pepper(&self) -> Result<&[u8; 32], PosError> {
        self.pepper.as_deref().ok_or_else(|| {
            PosError::new(
                CONFIG_MISSING,
                "the device pepper is required before device enrollment",
            )
        })
    }
}

impl fmt::Debug for EnrollmentStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EnrollmentStore")
            .field("data_dir", &self.data_dir)
            .field("pepper", &self.pepper.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnrollmentOutcome {
    pub device_id: String,
    pub device_status: DeviceStatus,
    pub key_id: String,
    pub public_key_b64: String,
    pub server_time: String,
}

pub async fn enroll_device(
    client: &ApiClient,
    store: &EnrollmentStore,
    admin_username: &str,
    admin_password: &str,
    device_name: &str,
    pin: &str,
) -> Result<EnrollmentOutcome, PosError> {
    validate_pin(pin)?;
    let pepper = store.pepper()?;
    write_enrollment_started_marker(store.data_dir())?;
    let database = open_or_create_database(store.data_dir(), pepper, pin).await?;

    let result = enroll_against_database(
        client,
        &database,
        admin_username,
        admin_password,
        device_name,
    )
    .await;
    let result = match result {
        Ok(outcome) => Repositories::new(&database)
            .settings
            .set(DEVICE_NAME_KEY, device_name, &outcome.server_time)
            .await
            .map(|()| outcome),
        Err(error) => Err(error),
    };
    let close = database.close().await;

    match result {
        Ok(outcome) => {
            close?;
            write_enrollment_marker(store.data_dir(), &EnrollmentMarker::from_outcome(&outcome))?;
            Ok(outcome)
        }
        Err(error) => {
            if let Err(close_error) = close {
                tracing::warn!(
                    code = close_error.code,
                    "failed to close the database after enrollment failure"
                );
            }
            Err(error)
        }
    }
}

async fn enroll_against_database(
    client: &ApiClient,
    database: &PosDatabase,
    admin_username: &str,
    admin_password: &str,
    device_name: &str,
) -> Result<EnrollmentOutcome, PosError> {
    if let Some(outcome) = load_existing_enrollment(database).await? {
        return Ok(outcome);
    }

    let key = load_or_create_key(database).await?;
    let variables = enroll_device_operation::Variables {
        input: enroll_device_operation::EnrollDeviceInput {
            key_id: key.key_id().to_owned(),
            name: device_name.to_owned(),
            password: admin_password.to_owned(),
            platform: enroll_device_operation::DevicePlatform::TAURI,
            public_key: key.public_key_b64(),
            username: admin_username.to_owned(),
        },
    };

    let response = client
        .graphql::<EnrollDevice>(&RequestContext::default(), variables)
        .await;

    match response {
        Ok(payload) => apply_enrollment(database, &key, payload.enroll_device).await,
        Err(error) => {
            // Enrollment is not idempotent on the server. A lost response can
            // leave an unknown PENDING device, so a duplicate key must be
            // reconciled by an administrator instead of silently rotating the
            // local key and creating another device.
            if error.code == CONFLICT {
                return Err(PosError::new(
                    ENROLLMENT_RECONCILE,
                    format!(
                        "device key {} may already be registered server-side; an administrator \
                         must revoke the pending device and reset local enrollment before retrying \
                         (server: {})",
                        key.key_id(),
                        error.message
                    ),
                ));
            }
            Err(error)
        }
    }
}

async fn open_or_create_database(
    data_dir: &Path,
    pepper: &[u8; 32],
    pin: &str,
) -> Result<PosDatabase, PosError> {
    fs::create_dir_all(data_dir).map_err(|error| {
        PosError::new(
            STORAGE_FAILED,
            format!(
                "cannot create the POS data directory {}: {error}",
                data_dir.display()
            ),
        )
    })?;

    let meta_path = db_meta_path(data_dir);
    let database_path = data_dir.join(DATABASE_FILE_NAME);
    let meta = if meta_path.exists() {
        let meta = read_db_meta(&meta_path)?;
        verify_db_meta(&meta, pepper)?;
        meta
    } else {
        if database_path.exists() {
            return Err(PosError::new(
                DB_META_MISSING,
                format!(
                    "database {} exists without {}",
                    database_path.display(),
                    meta_path.display()
                ),
            ));
        }
        let meta = DbMeta::generate(pepper)?;
        write_db_meta_atomic(&meta_path, &meta, pepper)?;
        meta
    };

    let pin_key = derive_pin_key(pin, &meta)?;
    let db_key = derive_db_key(pin_key.as_slice(), pepper);
    let database = match PosDatabase::open(&database_path, db_key.as_slice()).await {
        Ok(database) => database,
        Err(error) if error.code == DB_KEY_INVALID && enrollment_incomplete(data_dir) => {
            return Err(PosError::new(
                ENROLLMENT_PIN_MISMATCH,
                "PIN tidak cocok dengan database lokal dari percobaan enrollment sebelumnya. \
                 Gunakan PIN yang sama seperti percobaan sebelumnya, atau reset local enrollment.",
            ));
        }
        Err(error) => return Err(error),
    };
    database.migrate().await?;
    Ok(database)
}

async fn load_existing_enrollment(
    database: &PosDatabase,
) -> Result<Option<EnrollmentOutcome>, PosError> {
    let meta = Repositories::new(database).meta.load_meta().await?;
    let Some(device_id) = meta.device_id else {
        return Ok(None);
    };
    let device_status = meta.device_status.ok_or_else(|| {
        PosError::new(DB_META_INVALID, "meta has a device id but no device status")
    })?;

    let device_id_for_query = device_id.clone();
    let (key_id, public_key_b64) =
        crate::db::repos::call(database.connection(), move |connection| {
            connection.query_row(
                "SELECT key_id, public_key FROM device_keys
                 WHERE device_id = ?1
                 ORDER BY created_at DESC LIMIT 1",
                params![device_id_for_query],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .await?;

    Ok(Some(EnrollmentOutcome {
        device_id,
        device_status,
        key_id,
        public_key_b64,
        server_time: meta.updated_at,
    }))
}

async fn load_or_create_key(database: &PosDatabase) -> Result<DeviceKey, PosError> {
    let existing = crate::db::repos::call(database.connection(), |connection| {
        connection
            .query_row(
                "SELECT key_id, private_seed FROM device_keys
                 WHERE device_id IS NULL
                 ORDER BY created_at DESC LIMIT 1",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
    })
    .await?;

    if let Some((key_id, seed_b64)) = existing {
        let seed_b64 = Zeroizing::new(seed_b64);
        return DeviceKey::from_seed_b64(&seed_b64, key_id);
    }

    let key = DeviceKey::generate()?;
    let key_id = key.key_id().to_owned();
    let public_key = key.public_key_b64();
    let seed_b64 = key.seed_b64();
    let now = now_rfc3339();

    crate::db::repos::call(database.connection(), move |connection| {
        connection.execute(
            "INSERT INTO device_keys (
                key_id, key_alg, public_key, private_seed, status, created_at, updated_at
             ) VALUES (?1, 'ed25519', ?2, ?3, 'ACTIVE', ?4, ?4)",
            params![key_id, public_key, seed_b64.as_str(), now],
        )?;
        Ok(())
    })
    .await?;

    Ok(key)
}

async fn apply_enrollment(
    database: &PosDatabase,
    key: &DeviceKey,
    payload: enroll_device_operation::EnrollDeviceEnrollDevice,
) -> Result<EnrollmentOutcome, PosError> {
    if payload.access_token.is_some()
        || payload.refresh_token.is_some()
        || payload.offline_token.is_some()
    {
        return Err(PosError::new(
            API_INVALID_RESPONSE,
            "enrollment returned tokens before the device is ACTIVE",
        ));
    }

    let device = payload.device.ok_or_else(|| {
        PosError::new(
            API_INVALID_RESPONSE,
            "enrollment response did not contain a device",
        )
    })?;
    let device_status = map_device_status(device.status)?;
    let device_id = device.id;
    let key_id = key.key_id().to_owned();
    let public_key_b64 = key.public_key_b64();
    let server_time = payload.server_time;

    let device_id_for_db = device_id.clone();
    let key_id_for_db = key_id.clone();
    let server_time_for_db = server_time.clone();
    crate::db::repos::call(database.connection(), move |connection| {
        let transaction = connection.transaction()?;
        let updated = transaction.execute(
            "UPDATE meta SET device_id = ?1, device_status = ?2, updated_at = ?3
             WHERE id = 1",
            params![device_id_for_db, device_status.as_str(), server_time_for_db],
        )?;
        if updated != 1 {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        let updated = transaction.execute(
            "UPDATE device_keys
             SET device_id = ?1, activated_at = COALESCE(activated_at, ?2), updated_at = ?2
             WHERE key_id = ?3 AND device_id IS NULL",
            params![device_id_for_db, server_time_for_db, key_id_for_db],
        )?;
        if updated != 1 {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        transaction.execute("DELETE FROM auth_state", [])?;
        transaction.commit()
    })
    .await?;

    Ok(EnrollmentOutcome {
        device_id,
        device_status,
        key_id,
        public_key_b64,
        server_time,
    })
}

fn map_device_status(
    status: enroll_device_operation::DeviceStatus,
) -> Result<DeviceStatus, PosError> {
    match status {
        enroll_device_operation::DeviceStatus::ACTIVE => Ok(DeviceStatus::Active),
        enroll_device_operation::DeviceStatus::PENDING => Ok(DeviceStatus::Pending),
        enroll_device_operation::DeviceStatus::REVOKED => Ok(DeviceStatus::Revoked),
        enroll_device_operation::DeviceStatus::Other(other) => Err(PosError::new(
            API_INVALID_RESPONSE,
            format!("enrollment returned an unknown device status {other:?}"),
        )),
    }
}

fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};
    use tempfile::TempDir;
    use wiremock::matchers::{body_partial_json, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    use zeroize::Zeroizing;

    use super::*;
    use crate::api::error::{API_INVALID_RESPONSE, API_UNAVAILABLE, CONFLICT};
    use crate::config::RuntimeConfig;
    use crate::crypto::{b64url_decode, derive_db_key, derive_pin_key};
    use crate::db::PosDatabase;
    use crate::db::repos::Repositories;
    use crate::metadata::{db_meta_path, read_db_meta, verify_db_meta};

    const TEST_PEPPER: [u8; 32] = [0x5a; 32];
    const PIN: &str = "123456";
    const SERVER_TIME: &str = "2026-12-09T10:00:00.000Z";

    fn store(directory: &TempDir) -> EnrollmentStore {
        EnrollmentStore::new(directory.path(), Some(Zeroizing::new(TEST_PEPPER)))
    }

    fn runtime_config(server: &MockServer) -> RuntimeConfig {
        RuntimeConfig {
            api_base_url: reqwest::Url::parse(&format!("{}/graphql", server.uri()))
                .expect("graphql url"),
            support_phone: None,
            support_qr: None,
        }
    }

    fn enrollment_body() -> Value {
        json!({
            "data": {
                "enrollDevice": {
                    "accessToken": null,
                    "refreshToken": null,
                    "offlineToken": null,
                    "serverTime": SERVER_TIME,
                    "keySet": [{
                        "alg": "Ed25519",
                        "kid": "paseto-key-1",
                        "publicKey": "paseto-public-key"
                    }],
                    "user": {
                        "id": "user-1",
                        "username": "owner",
                        "name": "Owner",
                        "role": "OWNER",
                        "isActive": true
                    },
                    "device": {
                        "id": "device-1",
                        "name": "Kasir Depan",
                        "platform": "TAURI",
                        "status": "PENDING"
                    }
                }
            }
        })
    }

    fn mount_enrollment(server: &MockServer) -> impl std::future::Future<Output = ()> + '_ {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_partial_json(json!({"operationName": "EnrollDevice"})))
            .respond_with(ResponseTemplate::new(200).set_body_json(enrollment_body()))
            .mount(server)
    }

    async fn open_database(store: &EnrollmentStore) -> PosDatabase {
        let meta = read_db_meta(&db_meta_path(store.data_dir())).expect("db-meta");
        verify_db_meta(&meta, store.pepper().expect("pepper")).expect("verified db-meta");
        let pin_key = derive_pin_key(PIN, &meta).expect("pin key");
        let db_key = derive_db_key(pin_key.as_slice(), store.pepper().expect("pepper"));

        PosDatabase::open(
            &store.data_dir().join(DATABASE_FILE_NAME),
            db_key.as_slice(),
        )
        .await
        .expect("open enrolled database")
    }

    fn request_input(request: &wiremock::Request) -> Value {
        let body: Value = serde_json::from_slice(&request.body).expect("request JSON");
        body["variables"]["input"].clone()
    }

    #[tokio::test]
    async fn enrollment_posts_the_exact_input_and_stores_pending_without_tokens() {
        let server = MockServer::start().await;
        mount_enrollment(&server).await;
        let directory = TempDir::new().expect("temp dir");
        let store = store(&directory);
        let client = ApiClient::new(runtime_config(&server)).expect("client");

        let outcome = enroll_device(
            &client,
            &store,
            "owner",
            "admin-password",
            "Kasir Depan",
            PIN,
        )
        .await
        .expect("enrollment succeeds");

        assert_eq!(outcome.device_id, "device-1");
        assert_eq!(outcome.device_status, DeviceStatus::Pending);
        assert_eq!(outcome.server_time, SERVER_TIME);
        assert_eq!(outcome.public_key_b64.len(), 43);

        let requests = server.received_requests().await.expect("requests");
        assert_eq!(requests.len(), 1);
        let request = &requests[0];
        let input = request_input(request);

        let mut fields: Vec<&str> = input
            .as_object()
            .expect("input object")
            .keys()
            .map(String::as_str)
            .collect();
        fields.sort_unstable();
        assert_eq!(
            fields,
            [
                "keyId",
                "name",
                "password",
                "platform",
                "publicKey",
                "username"
            ]
        );
        assert_eq!(input["username"], "owner");
        assert_eq!(input["password"], "admin-password");
        assert_eq!(input["name"], "Kasir Depan");
        assert_eq!(input["platform"], "TAURI");
        assert_eq!(input["keyId"], outcome.key_id);
        assert_eq!(input["publicKey"], outcome.public_key_b64);
        assert_eq!(
            b64url_decode(input["publicKey"].as_str().expect("public key"))
                .expect("raw public key")
                .len(),
            32
        );

        assert_eq!(
            request
                .headers
                .get("x-client-platform")
                .expect("platform header"),
            "TAURI"
        );
        assert!(request.headers.get("x-request-id").is_some());
        assert!(request.headers.get("x-nonce").is_none());
        assert!(request.headers.get("authorization").is_none());
        assert!(request.headers.get("x-device-id").is_none());

        let database = open_database(&store).await;
        let repositories = Repositories::new(&database);
        let meta = repositories.meta.load_meta().await.expect("meta");
        assert_eq!(meta.device_id.as_deref(), Some("device-1"));
        assert_eq!(meta.device_status, Some(DeviceStatus::Pending));
        assert_eq!(
            repositories
                .settings
                .get(DEVICE_NAME_KEY)
                .await
                .expect("read device name"),
            Some("Kasir Depan".to_owned()),
            "enrollment must persist the device name for bootstrap"
        );
        assert!(
            enrollment_started(store.data_dir()),
            "the started marker must exist before the database is opened"
        );
        let marker = read_enrollment_marker(store.data_dir())
            .expect("read enrollment marker")
            .expect("marker written after enrollment");
        assert_eq!(marker.device_id, "device-1");
        assert_eq!(marker.device_status, "PENDING");
        assert_eq!(marker.completed_at, SERVER_TIME);
        assert!(
            repositories
                .auth
                .load_auth_state()
                .await
                .expect("auth state")
                .is_none(),
            "PENDING enrollment must not store tokens"
        );

        let (key_id, device_id, public_key, status, activated_at): (
            String,
            Option<String>,
            String,
            String,
            Option<String>,
        ) = database
            .connection()
            .call(|connection| {
                connection.query_row(
                    "SELECT key_id, device_id, public_key, status, activated_at
                     FROM device_keys",
                    [],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                        ))
                    },
                )
            })
            .await
            .expect("device key row");
        assert_eq!(key_id, outcome.key_id);
        assert_eq!(device_id.as_deref(), Some("device-1"));
        assert_eq!(public_key, outcome.public_key_b64);
        assert_eq!(status, "ACTIVE");
        assert_eq!(activated_at.as_deref(), Some(SERVER_TIME));

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn repeated_enrollment_after_pending_does_not_call_the_api_again() {
        let server = MockServer::start().await;
        mount_enrollment(&server).await;
        let directory = TempDir::new().expect("temp dir");
        let store = store(&directory);
        let client = ApiClient::new(runtime_config(&server)).expect("client");

        let first = enroll_device(&client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect("first enrollment");
        let second = enroll_device(&client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect("second enrollment");

        assert_eq!(first, second);
        let requests = server.received_requests().await.expect("requests");
        assert_eq!(
            requests.len(),
            1,
            "an already enrolled device must not be enrolled twice"
        );
    }

    #[tokio::test]
    async fn duplicate_key_conflict_retains_the_key_and_requires_reconciliation() {
        let conflict_server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": null,
                "errors": [{
                    "message": "keyId sudah dipakai perangkat lain.",
                    "extensions": {"code": "CONFLICT"}
                }]
            })))
            .mount(&conflict_server)
            .await;

        let directory = TempDir::new().expect("temp dir");
        let store = store(&directory);
        let client = ApiClient::new(runtime_config(&conflict_server)).expect("client");

        let error = enroll_device(&client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect_err("duplicate key must fail");
        assert_eq!(error.code, ENROLLMENT_RECONCILE);
        assert_ne!(error.code, CONFLICT);
        assert!(!error.retryable);
        assert!(
            error.message.contains("revoke"),
            "operator message must describe reconciliation: {}",
            error.message
        );

        let conflict_requests = conflict_server.received_requests().await.expect("requests");
        assert_eq!(conflict_requests.len(), 1);
        let conflict_request_input = request_input(&conflict_requests[0]);
        let conflict_key = conflict_request_input["keyId"]
            .as_str()
            .expect("key id")
            .to_owned();

        let database = open_database(&store).await;
        let repositories = Repositories::new(&database);
        let meta = repositories.meta.load_meta().await.expect("meta");
        assert!(meta.device_id.is_none());
        assert!(meta.device_status.is_none());
        assert!(
            repositories
                .auth
                .load_auth_state()
                .await
                .expect("auth state")
                .is_none()
        );
        let (key_id, device_id): (String, Option<String>) = database
            .connection()
            .call(|connection| {
                connection.query_row("SELECT key_id, device_id FROM device_keys", [], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
            })
            .await
            .expect("retained key row");
        assert_eq!(
            key_id, conflict_key,
            "a conflicting key must be retained for reconciliation"
        );
        assert!(device_id.is_none());
        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn network_failure_keeps_the_unbound_key_for_retry() {
        let offline_server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&offline_server)
            .await;

        let directory = TempDir::new().expect("temp dir");
        let store = store(&directory);
        let client = ApiClient::new(runtime_config(&offline_server)).expect("client");

        let error = enroll_device(&client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect_err("network failure must fail");
        assert_eq!(error.code, API_UNAVAILABLE);
        assert!(error.retryable);
        assert!(
            enrollment_started(store.data_dir()),
            "a failed new enrollment must keep the started marker"
        );
        assert!(
            read_enrollment_marker(store.data_dir())
                .expect("read marker after failure")
                .is_none(),
            "a failed enrollment must not write the completion marker"
        );
        assert_eq!(
            crate::ipc::boot_pos_state(store.data_dir()),
            crate::sync::state::PosState::Enrollment,
            "an interrupted new enrollment must boot to enrollment"
        );

        let offline_requests = offline_server.received_requests().await.expect("requests");
        let offline_input = request_input(&offline_requests[0]);
        let attempted_key = offline_input["keyId"].as_str().expect("key id").to_owned();

        let database = open_database(&store).await;
        let repositories = Repositories::new(&database);
        let meta = repositories.meta.load_meta().await.expect("meta");
        assert!(meta.device_id.is_none());
        let (key_id, device_id): (String, Option<String>) = database
            .connection()
            .call(|connection| {
                connection.query_row("SELECT key_id, device_id FROM device_keys", [], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
            })
            .await
            .expect("unbound key row");
        assert_eq!(key_id, attempted_key);
        assert!(device_id.is_none());
        database.close().await.expect("close database");

        let success_server = MockServer::start().await;
        mount_enrollment(&success_server).await;
        let client = ApiClient::new(runtime_config(&success_server)).expect("client");
        let outcome = enroll_device(&client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect("retry succeeds");

        assert_eq!(outcome.key_id, attempted_key);
        let success_requests = success_server.received_requests().await.expect("requests");
        assert_eq!(request_input(&success_requests[0])["keyId"], attempted_key);
    }

    #[tokio::test]
    async fn invalid_pin_fails_before_creating_files_or_calling_the_api() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        let store = store(&directory);
        let client = ApiClient::new(runtime_config(&server)).expect("client");

        let error = enroll_device(&client, &store, "owner", "secret", "Kasir", "123")
            .await
            .expect_err("invalid PIN must fail before enrollment");
        assert_eq!(error.code, crate::error::PIN_INVALID);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty()
        );
        assert!(!db_meta_path(directory.path()).exists());
        assert!(!directory.path().join(DATABASE_FILE_NAME).exists());
        assert!(
            !enrollment_started(directory.path()),
            "an invalid PIN must fail before writing the started marker"
        );
    }

    #[tokio::test]
    async fn missing_pepper_fails_before_network_and_before_creating_files() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        let store = EnrollmentStore::new(directory.path(), None);
        let client = ApiClient::new(runtime_config(&server)).expect("client");

        let error = enroll_device(&client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect_err("missing pepper must fail");
        assert_eq!(error.code, CONFIG_MISSING);

        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty()
        );
        assert!(!db_meta_path(directory.path()).exists());
        assert!(!directory.path().join(DATABASE_FILE_NAME).exists());
    }

    #[tokio::test]
    async fn existing_database_without_metadata_fails_closed_before_network() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        std::fs::write(directory.path().join(DATABASE_FILE_NAME), b"existing")
            .expect("existing database file");
        let store = store(&directory);
        let client = ApiClient::new(runtime_config(&server)).expect("client");

        let error = enroll_device(&client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect_err("database without metadata must fail closed");
        assert_eq!(error.code, DB_META_MISSING);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty()
        );
        assert!(!db_meta_path(directory.path()).exists());
    }

    #[tokio::test]
    async fn wrong_pepper_fails_before_network_and_before_opening_the_database() {
        let server = MockServer::start().await;
        let directory = TempDir::new().expect("temp dir");
        let meta = DbMeta::generate(&TEST_PEPPER).expect("db-meta");
        write_db_meta_atomic(&db_meta_path(directory.path()), &meta, &TEST_PEPPER)
            .expect("write db-meta");
        let store = EnrollmentStore::new(directory.path(), Some(Zeroizing::new([0x5b; 32])));
        let client = ApiClient::new(runtime_config(&server)).expect("client");

        let error = enroll_device(&client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect_err("wrong pepper must fail closed");
        assert_eq!(error.code, DB_META_INVALID);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty()
        );
        assert!(!directory.path().join(DATABASE_FILE_NAME).exists());
    }

    #[tokio::test]
    async fn successful_enrollment_clears_a_stale_auth_state() {
        use crate::db::repos::auth::AuthState;

        let failed_server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&failed_server)
            .await;

        let directory = TempDir::new().expect("temp dir");
        let store = store(&directory);
        let client = ApiClient::new(runtime_config(&failed_server)).expect("client");
        enroll_device(&client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect_err("seed a failed enrollment");

        let database = open_database(&store).await;
        let repositories = Repositories::new(&database);
        repositories
            .auth
            .save_auth_state(&AuthState {
                user_id: Some("stale-user".to_owned()),
                access_token: Some(Zeroizing::new("stale-access".to_owned())),
                access_expires_at: Some(SERVER_TIME.to_owned()),
                refresh_token: Some(Zeroizing::new("stale-refresh".to_owned())),
                refresh_expires_at: Some(SERVER_TIME.to_owned()),
                offline_token: Some(Zeroizing::new("stale-offline".to_owned())),
                offline_expires_at: Some(SERVER_TIME.to_owned()),
                grace_until: Some(SERVER_TIME.to_owned()),
                key_set: vec![],
                server_time: Some(SERVER_TIME.to_owned()),
                updated_at: SERVER_TIME.to_owned(),
            })
            .await
            .expect("seed stale auth state");
        assert!(
            repositories
                .auth
                .load_auth_state()
                .await
                .expect("auth state")
                .is_some()
        );
        database.close().await.expect("close database");

        let success_server = MockServer::start().await;
        mount_enrollment(&success_server).await;
        let client = ApiClient::new(runtime_config(&success_server)).expect("client");
        let outcome = enroll_device(&client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect("enrollment succeeds");

        assert_eq!(outcome.device_status, DeviceStatus::Pending);
        let database = open_database(&store).await;
        let repositories = Repositories::new(&database);
        assert!(
            repositories
                .auth
                .load_auth_state()
                .await
                .expect("auth state")
                .is_none(),
            "successful enrollment must clear stale tokens"
        );
        let count: i64 = database
            .connection()
            .call(|connection| {
                connection.query_row("SELECT count(*) FROM auth_state", [], |row| row.get(0))
            })
            .await
            .expect("auth_state count");
        assert_eq!(count, 0);
        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn enrollment_response_with_tokens_is_rejected_and_not_stored() {
        let server = MockServer::start().await;
        let mut body = enrollment_body();
        body["data"]["enrollDevice"]["accessToken"] = json!("unexpected-token");
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .mount(&server)
            .await;

        let directory = TempDir::new().expect("temp dir");
        let store = store(&directory);
        let client = ApiClient::new(runtime_config(&server)).expect("client");

        let error = enroll_device(&client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect_err("tokens must not be accepted before ACTIVE");
        assert_eq!(error.code, API_INVALID_RESPONSE);

        let database = open_database(&store).await;
        let repositories = Repositories::new(&database);
        let meta = repositories.meta.load_meta().await.expect("meta");
        assert!(meta.device_id.is_none());
        assert!(
            repositories
                .auth
                .load_auth_state()
                .await
                .expect("auth state")
                .is_none()
        );
        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn different_pin_after_failed_enrollment_returns_clear_pin_mismatch() {
        let failed_server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&failed_server)
            .await;

        let directory = TempDir::new().expect("temp dir");
        let store = store(&directory);
        let failed_client = ApiClient::new(runtime_config(&failed_server)).expect("client");
        let first = enroll_device(&failed_client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect_err("first enrollment fails");
        assert_eq!(first.code, API_UNAVAILABLE);

        let success_server = MockServer::start().await;
        mount_enrollment(&success_server).await;
        let success_client = ApiClient::new(runtime_config(&success_server)).expect("client");
        let error = enroll_device(
            &success_client,
            &store,
            "owner",
            "secret",
            "Kasir",
            "654321",
        )
        .await
        .expect_err("different PIN must fail clearly");

        assert_eq!(error.code, ENROLLMENT_PIN_MISMATCH);
        assert!(error.message.contains("PIN"));
        assert!(
            error
                .message
                .to_lowercase()
                .contains("reset local enrollment"),
            "message should point to the reset recovery path: {}",
            error.message
        );
        assert!(!error.message.contains("NOTADB"));
        assert!(
            success_server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "a PIN mismatch must fail before contacting the server"
        );
        assert!(!enrollment_complete(store.data_dir()));
    }

    #[tokio::test]
    async fn reset_moves_incomplete_enrollment_to_quarantine_and_allows_new_pin() {
        let failed_server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&failed_server)
            .await;

        let directory = TempDir::new().expect("temp dir");
        let store = store(&directory);
        let failed_client = ApiClient::new(runtime_config(&failed_server)).expect("client");
        enroll_device(&failed_client, &store, "owner", "secret", "Kasir", PIN)
            .await
            .expect_err("seed a failed enrollment");

        let data_dir = store.data_dir();
        std::fs::write(data_dir.join("pos.sqlite3-wal"), b"wal").expect("write wal");
        std::fs::write(data_dir.join("pos.sqlite3-shm"), b"shm").expect("write shm");
        std::fs::write(data_dir.join("db-meta.next.json"), b"{}").expect("write next");
        std::fs::write(data_dir.join("lock-state.json"), b"{}").expect("write lock state");

        let reset = reset_incomplete_enrollment(data_dir).expect("reset succeeds");
        let quarantine_dir = reset.quarantine_dir;
        assert!(quarantine_dir.starts_with(data_dir.join("quarantine")));
        for name in [
            DATABASE_FILE_NAME,
            "pos.sqlite3-wal",
            "pos.sqlite3-shm",
            "db-meta.json",
            "db-meta.next.json",
            "lock-state.json",
            ENROLLMENT_STARTED_FILE_NAME,
        ] {
            assert!(
                quarantine_dir.join(name).is_file(),
                "{name} must be preserved in quarantine"
            );
            assert!(
                !data_dir.join(name).exists(),
                "{name} must be moved out of the data dir"
            );
        }
        assert!(!quarantine_dir.join(ENROLLMENT_MARKER_FILE_NAME).exists());

        // The quarantined database can still be opened with the old PIN and
        // device pepper; the private device key is inside the encrypted DB.
        let meta = read_db_meta(&db_meta_path(&quarantine_dir)).expect("quarantined db-meta");
        verify_db_meta(&meta, &TEST_PEPPER).expect("quarantined db-meta MAC");
        let pin_key = derive_pin_key(PIN, &meta).expect("old pin key");
        let db_key = derive_db_key(pin_key.as_slice(), &TEST_PEPPER);
        let database =
            PosDatabase::open_existing(&quarantine_dir.join(DATABASE_FILE_NAME), db_key.as_slice())
                .await
                .expect("quarantined database opens with the old PIN");
        database.close().await.expect("close quarantined database");

        let success_server = MockServer::start().await;
        mount_enrollment(&success_server).await;
        let success_client = ApiClient::new(runtime_config(&success_server)).expect("client");
        let outcome = enroll_device(
            &success_client,
            &store,
            "owner",
            "secret",
            "Kasir",
            "654321",
        )
        .await
        .expect("enroll with a new PIN after reset");
        assert_eq!(outcome.device_id, "device-1");
        assert!(enrollment_complete(data_dir));
    }

    #[test]
    fn reset_is_rejected_when_enrollment_marker_exists() {
        let directory = TempDir::new().expect("temp dir");
        let data_dir = directory.path();
        write_enrollment_started_marker(data_dir).expect("started marker");
        write_enrollment_marker(
            data_dir,
            &EnrollmentMarker {
                device_id: "device-1".to_owned(),
                device_status: "PENDING".to_owned(),
                completed_at: SERVER_TIME.to_owned(),
            },
        )
        .expect("completion marker");
        std::fs::write(data_dir.join(DATABASE_FILE_NAME), b"db").expect("write db");
        std::fs::write(data_dir.join("db-meta.json"), b"{}").expect("write meta");

        let error = reset_incomplete_enrollment(data_dir).expect_err("reset must be rejected");
        assert_eq!(error.code, ENROLLMENT_RESET_NOT_ALLOWED);
        for name in [
            DATABASE_FILE_NAME,
            "db-meta.json",
            ENROLLMENT_STARTED_FILE_NAME,
            ENROLLMENT_MARKER_FILE_NAME,
        ] {
            assert!(
                data_dir.join(name).is_file(),
                "{name} must remain untouched"
            );
        }
    }

    #[test]
    fn reset_rolls_back_when_a_move_fails_midway() {
        let directory = TempDir::new().expect("temp dir");
        let data_dir = directory.path();
        let quarantine_dir = data_dir.join("quarantine").join("test");
        std::fs::create_dir_all(&quarantine_dir).expect("quarantine dir");
        let files = ["pos.sqlite3", "db-meta.json", "enrollment.started"];
        for name in files {
            std::fs::write(data_dir.join(name), b"data").expect("seed file");
        }

        let mut calls = 0;
        let error = move_reset_files_with(data_dir, &quarantine_dir, &files, |from, to| {
            calls += 1;
            if calls == 2 {
                return Err(std::io::Error::other("simulated move failure"));
            }
            std::fs::rename(from, to)
        })
        .expect_err("second move must fail");

        assert_eq!(error.code, STORAGE_FAILED);
        for name in files {
            assert!(
                data_dir.join(name).is_file(),
                "{name} must be restored after rollback"
            );
            assert!(!quarantine_dir.join(name).exists());
        }
        assert!(!quarantine_dir.exists(), "empty quarantine dir is removed");
    }

    #[test]
    fn debug_redacts_the_pepper() {
        let directory = TempDir::new().expect("temp dir");
        let store = store(&directory);

        let rendered = format!("{store:?}");
        assert!(rendered.contains("[REDACTED]"), "debug: {rendered}");
        assert!(
            !rendered.contains("90, 90"),
            "debug leaked pepper: {rendered}"
        );
    }
}
