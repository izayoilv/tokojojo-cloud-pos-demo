pub mod migrations;
pub mod repos;

use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio_rusqlite::Connection;
use zeroize::Zeroizing;

use crate::crypto::DB_KEY_LEN;
use crate::error::{
    DB_CLOSED, DB_KEY_INVALID, DB_MIGRATION_FAILED, DB_MISSING, DB_OPEN_FAILED, DB_QUERY_FAILED,
    DB_SCHEMA_TOO_NEW, PosError, STORAGE_FAILED,
};

pub const SUPPORTED_SCHEMA_VERSION: i64 = migrations::SUPPORTED_SCHEMA_VERSION;

const BUSY_TIMEOUT_MILLIS: u64 = 5_000;
const SYNCHRONOUS_FULL: i64 = 2;

#[derive(Clone, Debug)]
pub struct PosDatabase {
    connection: Connection,
    path: PathBuf,
}

impl PosDatabase {
    pub async fn open(path: &Path, db_key: &[u8]) -> Result<Self, PosError> {
        Self::open_connection(path, db_key, true).await
    }

    /// Opens an existing encrypted database without ever creating a file.
    ///
    /// A missing file is `DB_MISSING`; a zero-length file or a wrong key is
    /// `DB_KEY_INVALID`. Only enrollment may use [`PosDatabase::open`], which
    /// creates the file.
    pub async fn open_existing(path: &Path, db_key: &[u8]) -> Result<Self, PosError> {
        let metadata = std::fs::metadata(path).map_err(|error| {
            let code = if error.kind() == std::io::ErrorKind::NotFound {
                DB_MISSING
            } else {
                DB_OPEN_FAILED
            };
            PosError::new(
                code,
                format!("cannot open database {}: {error}", path.display()),
            )
        })?;

        if metadata.len() == 0 {
            return Err(PosError::new(
                DB_KEY_INVALID,
                format!(
                    "database {} is empty; the PIN or key is invalid",
                    path.display()
                ),
            ));
        }

        Self::open_connection(path, db_key, false).await
    }

    async fn open_connection(path: &Path, db_key: &[u8], create: bool) -> Result<Self, PosError> {
        if db_key.len() != DB_KEY_LEN {
            return Err(PosError::new(
                DB_KEY_INVALID,
                format!(
                    "database key must be {DB_KEY_LEN} bytes, got {}",
                    db_key.len()
                ),
            ));
        }

        let connection = if create {
            ensure_database_file(path)?;
            Connection::open(path).await
        } else {
            Connection::open_with_flags(
                path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
                    | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .await
        }
        .map_err(map_open_error)?;
        let key = Zeroizing::new(db_key.to_vec());
        let setup = connection
            .call(move |connection| -> rusqlite::Result<()> {
                let key_hex = Zeroizing::new(hex::encode(key.as_slice()));
                let key_pragma =
                    Zeroizing::new(format!("PRAGMA key = \"x'{}'\";", key_hex.as_str()));
                connection.execute_batch("PRAGMA cipher_log_level = NONE;")?;
                connection.execute_batch(key_pragma.as_str())?;
                connection.pragma_update(None, "cipher_memory_security", "ON")?;
                connection.pragma_update(None, "journal_mode", "WAL")?;
                connection.pragma_update(None, "synchronous", SYNCHRONOUS_FULL)?;
                connection.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MILLIS))?;
                connection.pragma_update(None, "foreign_keys", 1)?;
                connection.query_row("SELECT count(*) FROM sqlite_master", [], |_row| Ok(()))?;
                Ok(())
            })
            .await;

        if let Err(error) = setup {
            let _ = connection.close().await;
            return Err(match error {
                tokio_rusqlite::Error::Error(error) => map_open_error(error),
                tokio_rusqlite::Error::ConnectionClosed => closed_error(),
                tokio_rusqlite::Error::Close((_, error)) => PosError::new(
                    DB_OPEN_FAILED,
                    format!("database setup failed: {}", redact_sql_error(&error)),
                ),
                _ => PosError::new(DB_OPEN_FAILED, "database setup failed"),
            });
        }

        let database = Self {
            connection,
            path: path.to_path_buf(),
        };
        if let Err(error) = database.ensure_schema_supported().await {
            let _ = database.close().await;
            return Err(error);
        }

        Ok(database)
    }

    pub async fn migrate(&self) -> Result<(), PosError> {
        self.ensure_schema_supported().await?;
        self.connection
            .call(|connection| {
                migrations::migrations()
                    .to_latest(connection)
                    .map_err(|error| {
                        PosError::new(
                            DB_MIGRATION_FAILED,
                            format!("database migration failed: {error}"),
                        )
                    })
            })
            .await
            .map_err(map_call_error)
    }

    pub async fn schema_version(&self) -> Result<i64, PosError> {
        self.connection
            .call(|connection| {
                connection
                    .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .map_err(|error| query_error("read schema version", error))
            })
            .await
            .map_err(map_call_error)
    }

    pub async fn ensure_schema_supported(&self) -> Result<(), PosError> {
        let version = self.schema_version().await?;
        if version > SUPPORTED_SCHEMA_VERSION {
            return Err(PosError::new(
                DB_SCHEMA_TOO_NEW,
                format!(
                    "database schema version {version} is newer than supported version \
                     {SUPPORTED_SCHEMA_VERSION}"
                ),
            ));
        }
        Ok(())
    }

    pub async fn checkpoint(&self) -> Result<(), PosError> {
        self.connection
            .call(|connection| {
                let busy: i64 = connection
                    .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
                    .map_err(|error| query_error("checkpoint database", error))?;
                if busy != 0 {
                    return Err(PosError::retryable(
                        DB_QUERY_FAILED,
                        "database checkpoint is busy",
                    ));
                }
                Ok(())
            })
            .await
            .map_err(map_call_error)
    }

    /// Re-encrypts the database with a new raw 32-byte key.
    ///
    /// SQLCipher requires `PRAGMA rekey` on an already-keyed, readable
    /// database. Its `rekey-delete-and-query-wal-2` regression test is
    /// functional WAL coverage, not a crash test. Because `sqlite3_rekey_v2`
    /// can report success without applying the new key, callers must prove the
    /// new key opens the database before promoting `db-meta.next.json`.
    ///
    /// `pub(crate)` is a code-review boundary, not an IPC barrier. This method
    /// is not an IPC surface; only [`crate::auth::SessionManager::change_pin`]
    /// may call it, and only through the PIN-change journal protocol.
    pub(crate) async fn rekey(&self, new_key: &[u8]) -> Result<(), PosError> {
        if new_key.len() != DB_KEY_LEN {
            return Err(PosError::new(
                DB_KEY_INVALID,
                format!(
                    "database key must be {DB_KEY_LEN} bytes, got {}",
                    new_key.len()
                ),
            ));
        }

        let key = Zeroizing::new(new_key.to_vec());
        self.connection
            .call(move |connection| {
                let key_hex = Zeroizing::new(hex::encode(key.as_slice()));
                let rekey_pragma =
                    Zeroizing::new(format!("PRAGMA rekey = \"x'{}'\";", key_hex.as_str()));
                connection.execute_batch(rekey_pragma.as_str())
            })
            .await
            .map_err(map_rekey_error)?;

        self.flush().await
    }

    /// Durably flushes the WAL into the main database file.
    ///
    /// A PIN journal must not be promoted until the re-encrypted pages are on
    /// stable storage. The checkpoint reports busy as a retryable error; the
    /// caller then keeps `db-meta.next.json` as the recovery record.
    pub(crate) async fn flush(&self) -> Result<(), PosError> {
        self.checkpoint().await?;
        sync_database_file(&self.path)
    }

    pub async fn close(self) -> Result<(), PosError> {
        self.connection.close().await.map_err(map_close_error)
    }

    /// Returns the live connection for repository queries.
    ///
    /// Callers must never invoke `rusqlite::Connection::key` or any passphrase
    /// keying/rekeying API on this connection. All key setting and rekeying go
    /// through `open_connection` and [`PosDatabase::rekey`], which use the raw
    /// 32-byte key blob form.
    pub fn connection(&self) -> &Connection {
        &self.connection
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

fn ensure_database_file(path: &Path) -> Result<(), PosError> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path).map_err(|error| {
        PosError::new(
            DB_OPEN_FAILED,
            format!("failed to create database file: {error}"),
        )
    })?;
    drop(file);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(
            |error| {
                PosError::new(
                    DB_OPEN_FAILED,
                    format!("failed to secure database file: {error}"),
                )
            },
        )?;
    }
    Ok(())
}

fn map_open_error(error: rusqlite::Error) -> PosError {
    let message = redact_sql_error(&error);
    let mapped = if is_not_a_database(&error) {
        PosError::new(
            DB_KEY_INVALID,
            format!("database key is invalid (NOTADB): {message}"),
        )
    } else {
        PosError::new(
            DB_OPEN_FAILED,
            format!("failed to open database: {message}"),
        )
    };
    tracing::warn!(
        code = mapped.code,
        retryable = mapped.retryable,
        "database open failed: {}",
        mapped.message
    );
    mapped
}

fn is_not_a_database(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(code, _)
            if code.code == rusqlite::ErrorCode::NotADatabase
    )
}

fn query_error(context: &str, error: rusqlite::Error) -> PosError {
    PosError::new(DB_QUERY_FAILED, format!("{context} failed: {error}"))
}

fn closed_error() -> PosError {
    PosError::new(DB_CLOSED, "database connection is closed")
}

fn map_call_error(error: tokio_rusqlite::Error<PosError>) -> PosError {
    match error {
        tokio_rusqlite::Error::Error(error) => error,
        tokio_rusqlite::Error::ConnectionClosed => closed_error(),
        tokio_rusqlite::Error::Close((_, error)) => query_error("close database", error),
        _ => PosError::new(DB_QUERY_FAILED, "database operation failed"),
    }
}

fn map_close_error(error: tokio_rusqlite::Error<rusqlite::Error>) -> PosError {
    match error {
        tokio_rusqlite::Error::Error(error) => query_error("close database", error),
        tokio_rusqlite::Error::ConnectionClosed => closed_error(),
        tokio_rusqlite::Error::Close((_, error)) => query_error("close database", error),
        _ => PosError::new(DB_QUERY_FAILED, "failed to close database"),
    }
}

fn map_rekey_error(error: tokio_rusqlite::Error<rusqlite::Error>) -> PosError {
    match error {
        tokio_rusqlite::Error::Error(error) => {
            let message = redact_sql_error(&error);
            let retryable = matches!(
                &error,
                rusqlite::Error::SqliteFailure(code, _)
                    if matches!(
                        code.code,
                        rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                    )
            );
            if retryable {
                PosError::retryable(DB_QUERY_FAILED, format!("database rekey failed: {message}"))
            } else {
                PosError::new(DB_QUERY_FAILED, format!("database rekey failed: {message}"))
            }
        }
        tokio_rusqlite::Error::ConnectionClosed => closed_error(),
        tokio_rusqlite::Error::Close((_, error)) => PosError::new(
            DB_QUERY_FAILED,
            format!("database rekey failed: {}", redact_sql_error(&error)),
        ),
        _ => PosError::new(DB_QUERY_FAILED, "database rekey failed"),
    }
}

/// Formats a rusqlite error without SQL input details.
///
/// `rusqlite::Error::SqlInputError` Display embeds the full SQL string and its
/// `msg` may quote the offending token. For `PRAGMA key/rekey = "x'<64 hex>'"`
/// a prepare error must not copy any of that into a `PosError` or log line.
fn redact_sql_error(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqlInputError {
            error: sqlite_error,
            ..
        } => format!("SQL input error ({sqlite_error})"),
        other => other.to_string(),
    }
}

fn sync_database_file(path: &Path) -> Result<(), PosError> {
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .and_then(|file| file.sync_all())
        .map_err(|error| {
            PosError::new(
                STORAGE_FAILED,
                format!("cannot fsync database {}: {error}", path.display()),
            )
        })
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use tempfile::TempDir;

    use super::*;
    use crate::error::{
        DB_KEY_INVALID, DB_MISSING, DB_OPEN_FAILED, DB_QUERY_FAILED, DB_SCHEMA_TOO_NEW,
    };

    const TEST_KEY: [u8; 32] = [0x42; 32];
    const OTHER_KEY: [u8; 32] = [0x24; 32];
    const TIMESTAMP: &str = "2026-12-09T00:00:00.000Z";

    fn temp_db() -> (TempDir, PathBuf) {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("pos.sqlite3");
        (directory, path)
    }

    async fn open_migrated(path: &Path) -> PosDatabase {
        let database = PosDatabase::open(path, &TEST_KEY)
            .await
            .expect("open database");
        database.migrate().await.expect("migrate database");
        database
    }

    fn insert_shift(
        connection: &rusqlite::Connection,
        id: &str,
        status: &str,
    ) -> rusqlite::Result<bool> {
        connection
            .execute(
                "INSERT INTO shifts (
                    client_shift_id, user_id, username, user_name, status, source,
                    opening_cash, opened_at, created_at, updated_at
                 ) VALUES (?1, 'user-1', 'cashier', 'Kasir', ?2, 'OFFLINE', '0',
                           ?3, ?3, ?3)",
                rusqlite::params![id, status, TIMESTAMP],
            )
            .map(|_| ())
            .map(|()| true)
            .or_else(|error| match error {
                rusqlite::Error::SqliteFailure(
                    rusqlite::ffi::Error {
                        code: rusqlite::ErrorCode::ConstraintViolation,
                        ..
                    },
                    _,
                ) => Ok(false),
                other => Err(other),
            })
    }

    #[tokio::test]
    async fn opens_reads_and_writes_sqlcipher_database() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;

        database
            .connection()
            .call(|connection| {
                connection.execute(
                    "UPDATE meta SET device_id = ?1, updated_at = ?2 WHERE id = 1",
                    rusqlite::params!["device-1", TIMESTAMP],
                )
            })
            .await
            .expect("write to encrypted database");
        database.close().await.expect("close database");

        let database = PosDatabase::open(&path, &TEST_KEY)
            .await
            .expect("reopen database");
        let device_id: Option<String> = database
            .connection()
            .call(|connection| {
                connection.query_row("SELECT device_id FROM meta WHERE id = 1", [], |row| {
                    row.get(0)
                })
            })
            .await
            .expect("read from encrypted database");
        assert_eq!(device_id.as_deref(), Some("device-1"));
    }

    #[tokio::test]
    async fn applies_required_pragmas() {
        let (_directory, path) = temp_db();
        let database = PosDatabase::open(&path, &TEST_KEY)
            .await
            .expect("open database");

        let pragmas = database
            .connection()
            .call(
                |connection| -> rusqlite::Result<(String, i64, i64, i64, String)> {
                    let journal_mode: String =
                        connection.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
                    let synchronous: i64 =
                        connection.query_row("PRAGMA synchronous", [], |row| row.get(0))?;
                    let foreign_keys: i64 =
                        connection.query_row("PRAGMA foreign_keys", [], |row| row.get(0))?;
                    let busy_timeout: i64 =
                        connection.query_row("PRAGMA busy_timeout", [], |row| row.get(0))?;
                    let memory_security: String =
                        connection
                            .query_row("PRAGMA cipher_memory_security", [], |row| row.get(0))?;
                    Ok((
                        journal_mode,
                        synchronous,
                        foreign_keys,
                        busy_timeout,
                        memory_security,
                    ))
                },
            )
            .await
            .expect("read pragmas");

        assert_eq!(pragmas.0.to_ascii_lowercase(), "wal");
        assert_eq!(pragmas.1, 2, "synchronous must be FULL");
        assert_eq!(pragmas.2, 1, "foreign keys must be enabled");
        assert_eq!(pragmas.3, 5000, "busy timeout must be 5000 ms");
        assert_eq!(pragmas.4, "1", "cipher memory security must be enabled");
    }

    #[tokio::test]
    async fn disables_sqlcipher_core_logging() {
        let (_directory, path) = temp_db();
        let database = PosDatabase::open(&path, &TEST_KEY)
            .await
            .expect("open database");

        let log_level: String = database
            .connection()
            .call(|connection| {
                connection.query_row("PRAGMA cipher_log_level", [], |row| row.get(0))
            })
            .await
            .expect("read cipher log level");
        assert!(
            log_level.eq_ignore_ascii_case("none") || log_level == "0",
            "SQLCipher C logging must be disabled, got {log_level}"
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn rejects_wrong_key_as_notadb() {
        let (_directory, path) = temp_db();
        open_migrated(&path).await.close().await.expect("close");

        let error = PosDatabase::open(&path, &OTHER_KEY)
            .await
            .expect_err("wrong key must fail");
        assert_eq!(error.code, DB_KEY_INVALID);
        assert!(
            error.message.contains("NOTADB"),
            "unexpected message: {}",
            error.message
        );
        assert!(
            !error.message.contains(&hex::encode(OTHER_KEY)),
            "error message must not leak key material: {}",
            error.message
        );
    }

    #[tokio::test]
    async fn open_existing_never_creates_a_missing_database() {
        let (_directory, path) = temp_db();

        let error = PosDatabase::open_existing(&path, &TEST_KEY)
            .await
            .expect_err("missing database must fail closed");

        assert_eq!(error.code, DB_MISSING);
        assert!(
            !path.exists(),
            "opening an existing database must not create a blank file"
        );
    }

    #[tokio::test]
    async fn open_existing_rejects_a_zero_length_database_as_a_wrong_key() {
        let (_directory, path) = temp_db();
        std::fs::write(&path, b"").expect("write zero-length database");

        let error = PosDatabase::open_existing(&path, &TEST_KEY)
            .await
            .expect_err("zero-length database must fail closed");

        assert_eq!(error.code, DB_KEY_INVALID);
        assert_eq!(
            std::fs::metadata(&path).expect("metadata").len(),
            0,
            "a rejected zero-length database must not be initialized"
        );
    }

    #[tokio::test]
    async fn open_existing_opens_only_with_the_matching_key() {
        let (_directory, path) = temp_db();
        open_migrated(&path).await.close().await.expect("close");

        let error = PosDatabase::open_existing(&path, &OTHER_KEY)
            .await
            .expect_err("wrong key must fail");
        assert_eq!(error.code, DB_KEY_INVALID);

        let database = PosDatabase::open_existing(&path, &TEST_KEY)
            .await
            .expect("right key must open");
        assert_eq!(
            database.schema_version().await.expect("schema version"),
            SUPPORTED_SCHEMA_VERSION
        );
        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn rekey_changes_the_database_key() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;

        database.rekey(&OTHER_KEY).await.expect("rekey database");
        database.close().await.expect("close database");

        let error = PosDatabase::open_existing(&path, &TEST_KEY)
            .await
            .expect_err("the old key must fail after rekey");
        assert_eq!(error.code, DB_KEY_INVALID);

        let database = PosDatabase::open_existing(&path, &OTHER_KEY)
            .await
            .expect("the new key must open the rekeyed database");
        assert_eq!(
            database.schema_version().await.expect("schema version"),
            SUPPORTED_SCHEMA_VERSION
        );
        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn rekey_rejects_keys_that_are_not_32_bytes() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;

        for length in [0usize, 16, 31, 33, 64] {
            let key = vec![0x11; length];
            let error = database
                .rekey(&key)
                .await
                .expect_err("invalid rekey length must fail");
            assert_eq!(error.code, DB_KEY_INVALID);
        }

        database.close().await.expect("close database");
        let database = PosDatabase::open_existing(&path, &TEST_KEY)
            .await
            .expect("a rejected rekey must leave the old key intact");
        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn rekey_preserves_existing_rows() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;

        database
            .connection()
            .call(|connection| {
                connection.execute(
                    "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)",
                    rusqlite::params!["probe.setting", "42", TIMESTAMP],
                )?;
                Ok::<_, rusqlite::Error>(())
            })
            .await
            .expect("insert setting");

        database.rekey(&OTHER_KEY).await.expect("first rekey");
        database.rekey(&TEST_KEY).await.expect("second rekey");
        database.checkpoint().await.expect("checkpoint");
        database.close().await.expect("close database");

        let database = PosDatabase::open_existing(&path, &TEST_KEY)
            .await
            .expect("reopen rekeyed database");
        let value: String = database
            .connection()
            .call(|connection| {
                connection.query_row(
                    "SELECT value FROM settings WHERE key = ?1",
                    rusqlite::params!["probe.setting"],
                    |row| row.get(0),
                )
            })
            .await
            .expect("read setting after rekeys");
        assert_eq!(value, "42");
        database.close().await.expect("close database");
    }

    #[test]
    fn sql_input_errors_never_include_key_material() {
        let key_hex = hex::encode(TEST_KEY);
        let sql_error = || rusqlite::Error::SqlInputError {
            error: rusqlite::ffi::Error::new(1),
            msg: format!("near \"x'{key_hex}'\": syntax error"),
            sql: format!("PRAGMA key = \"x'{}'\";", key_hex),
            offset: 0,
        };

        let open_error = map_open_error(sql_error());
        assert_eq!(open_error.code, DB_OPEN_FAILED);
        assert!(
            open_error.message.contains("SQL input error"),
            "generic message expected: {}",
            open_error.message
        );
        assert!(
            !open_error.message.contains(&key_hex),
            "open error leaked key material: {}",
            open_error.message
        );

        let rekey_error = map_rekey_error(tokio_rusqlite::Error::Error(sql_error()));
        assert_eq!(rekey_error.code, DB_QUERY_FAILED);
        assert!(
            !rekey_error.message.contains(&key_hex),
            "rekey error leaked key material: {}",
            rekey_error.message
        );
    }

    #[tokio::test]
    async fn uses_raw_key_semantics_not_passphrase() {
        let (_directory, path) = temp_db();
        open_migrated(&path).await.close().await.expect("close");

        let connection = rusqlite::Connection::open(&path).expect("open raw-key database");
        connection
            .key(None::<&str>, TEST_KEY, false)
            .expect("set passphrase key");
        let error = connection
            .query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))
            .expect_err("the same bytes as a passphrase must not open a raw-key database");
        assert!(
            matches!(
                error,
                rusqlite::Error::SqliteFailure(code, _)
                    if code.code == rusqlite::ErrorCode::NotADatabase
            ),
            "unexpected error: {error}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn creates_database_file_with_0600_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;

        let mode = std::fs::metadata(&path)
            .expect("database metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "unexpected database mode: {mode:o}");

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn applies_initial_schema_and_seeds_meta() {
        let (_directory, path) = temp_db();
        let database = PosDatabase::open(&path, &TEST_KEY)
            .await
            .expect("open database");
        assert_eq!(database.schema_version().await.expect("schema version"), 0);

        database.migrate().await.expect("migrate database");

        assert_eq!(
            database.schema_version().await.expect("schema version"),
            SUPPORTED_SCHEMA_VERSION
        );

        let tables: Vec<String> = database
            .connection()
            .call(|connection| {
                let mut statement = connection.prepare(
                    "SELECT name FROM sqlite_master
                     WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
                     ORDER BY name",
                )?;
                let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()
            })
            .await
            .expect("list tables");

        let expected = [
            "audit_log",
            "auth_state",
            "catalog_categories",
            "catalog_product_units",
            "catalog_products",
            "customers",
            "device_keys",
            "local_users",
            "meta",
            "sale_items",
            "sale_payments",
            "sales",
            "settings",
            "shifts",
            "stock_balances",
            "stock_movements",
            "sync_batch_items",
            "sync_batches",
            "sync_queue",
        ];
        for table in expected {
            assert!(
                tables.iter().any(|name| name == table),
                "missing table {table}: {tables:?}"
            );
        }

        let (device_id, device_status, client_seq, customers_complete, stock_complete) = database
            .connection()
            .call(|connection| {
                connection.query_row(
                    "SELECT device_id, device_status, client_seq, customers_complete,
                            stock_complete
                     FROM meta WHERE id = 1",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, Option<String>>(0)?,
                            row.get::<_, Option<String>>(1)?,
                            row.get::<_, i64>(2)?,
                            row.get::<_, i64>(3)?,
                            row.get::<_, i64>(4)?,
                        ))
                    },
                )
            })
            .await
            .expect("read seeded meta");

        assert!(device_id.is_none());
        assert!(device_status.is_none());
        assert_eq!(client_seq, 0);
        assert_eq!(customers_complete, 0);
        assert_eq!(stock_complete, 0);
    }

    #[tokio::test]
    async fn forward_migrates_the_return_mirror_from_version_one() {
        use rusqlite_migration::{M, Migrations};

        let (_directory, path) = temp_db();
        let database = PosDatabase::open(&path, &TEST_KEY)
            .await
            .expect("open database");
        database
            .connection()
            .call(|connection| -> rusqlite::Result<()> {
                Migrations::new(vec![M::up(migrations::INITIAL_SCHEMA)])
                    .to_latest(connection)
                    .map_err(|error| {
                        rusqlite::Error::ToSqlConversionFailure(Box::new(std::io::Error::other(
                            error.to_string(),
                        )))
                    })
            })
            .await
            .expect("apply version one");
        assert_eq!(database.schema_version().await.expect("version"), 1);

        database.migrate().await.expect("forward migrate");
        assert_eq!(
            database.schema_version().await.expect("version"),
            SUPPORTED_SCHEMA_VERSION
        );

        let (sales_columns, item_columns) = database
            .connection()
            .call(
                |connection| -> rusqlite::Result<(Vec<String>, Vec<String>)> {
                    let sales = table_columns(connection, "sales")?;
                    let items = table_columns(connection, "sale_items")?;
                    Ok((sales, items))
                },
            )
            .await
            .expect("read columns");
        for column in [
            "refunded_amount",
            "voided_at",
            "void_reason",
            "returns_json",
            "mirror_refresh_pending",
        ] {
            assert!(
                sales_columns.iter().any(|name| name == column),
                "missing sales.{column}"
            );
        }
        assert!(
            item_columns.iter().any(|name| name == "server_item_id"),
            "missing sale_items.server_item_id"
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn forward_migrates_pending_returns() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let columns = database
            .connection()
            .call(|connection| -> rusqlite::Result<Vec<String>> {
                table_columns(connection, "pending_returns")
            })
            .await
            .expect("pending_returns table");
        for column in [
            "sale_id",
            "client_return_id",
            "payload_json",
            "created_at",
            "updated_at",
        ] {
            assert!(
                columns.iter().any(|name| name == column),
                "missing pending_returns.{column}"
            );
        }
        database.close().await.expect("close database");
    }

    fn table_columns(
        connection: &rusqlite::Connection,
        table: &str,
    ) -> rusqlite::Result<Vec<String>> {
        let mut statement = connection.prepare(&format!("PRAGMA table_info({table})"))?;
        let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
        rows.collect()
    }

    #[tokio::test]
    async fn migrations_are_idempotent_and_data_survives_reopen() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;

        database
            .connection()
            .call(|connection| {
                connection.execute(
                    "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)",
                    rusqlite::params!["receipt.auto_print", "true", TIMESTAMP],
                )
            })
            .await
            .expect("insert setting");

        database.migrate().await.expect("second migrate");
        database.checkpoint().await.expect("checkpoint");
        database.close().await.expect("close database");

        let database = PosDatabase::open(&path, &TEST_KEY)
            .await
            .expect("reopen database");
        assert_eq!(
            database.schema_version().await.expect("schema version"),
            SUPPORTED_SCHEMA_VERSION
        );

        let value: String = database
            .connection()
            .call(|connection| {
                connection.query_row(
                    "SELECT value FROM settings WHERE key = ?1",
                    rusqlite::params!["receipt.auto_print"],
                    |row| row.get(0),
                )
            })
            .await
            .expect("read setting");
        assert_eq!(value, "true");
    }

    #[tokio::test]
    async fn rejects_schema_newer_than_binary() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let future_version = SUPPORTED_SCHEMA_VERSION + 1;

        database
            .connection()
            .call(move |connection| connection.pragma_update(None, "user_version", future_version))
            .await
            .expect("set future schema version");
        database.close().await.expect("close database");

        let error = PosDatabase::open(&path, &TEST_KEY)
            .await
            .expect_err("future schema must be refused");
        assert_eq!(error.code, DB_SCHEMA_TOO_NEW);
        assert!(
            error.message.contains(&future_version.to_string()),
            "unexpected message: {}",
            error.message
        );
    }

    #[tokio::test]
    async fn rejects_keys_that_are_not_32_bytes() {
        let (_directory, path) = temp_db();

        for length in [0usize, 16, 31, 33, 64] {
            let key = vec![0x11; length];
            let error = PosDatabase::open(&path, &key)
                .await
                .expect_err("invalid key length must fail");
            assert_eq!(error.code, DB_KEY_INVALID);
        }

        assert!(
            !path.exists(),
            "invalid keys must not create a database file"
        );
    }

    #[tokio::test]
    async fn enforces_foreign_keys_and_catalog_cascades() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;

        let missing_parent = database
            .connection()
            .call(|connection| -> rusqlite::Result<bool> {
                Ok(connection
                    .execute(
                        "INSERT INTO catalog_product_units (
                            id, product_id, unit_name, conversion_qty, selling_price,
                            created_at, updated_at
                         ) VALUES ('unit-missing', 'product-missing', 'pcs', '1', '10',
                                   ?1, ?1)",
                        rusqlite::params![TIMESTAMP],
                    )
                    .is_err())
            })
            .await
            .expect("foreign key probe");
        assert!(missing_parent, "orphan product unit must be rejected");

        database
            .connection()
            .call(|connection| -> rusqlite::Result<()> {
                connection.execute(
                    "INSERT INTO catalog_categories (id, name, created_at, updated_at)
                     VALUES ('category-1', 'Minuman', ?1, ?1)",
                    rusqlite::params![TIMESTAMP],
                )?;
                connection.execute(
                    "INSERT INTO catalog_products (
                        id, sku, name, category_id, base_unit, is_active,
                        created_at, updated_at
                     ) VALUES ('product-1', 'SKU-1', 'Teh', 'category-1', 'pcs', 1, ?1, ?1)",
                    rusqlite::params![TIMESTAMP],
                )?;
                connection.execute(
                    "INSERT INTO catalog_product_units (
                        id, product_id, unit_name, conversion_qty, selling_price,
                        created_at, updated_at
                     ) VALUES ('unit-1', 'product-1', 'pcs', '1', '10', ?1, ?1)",
                    rusqlite::params![TIMESTAMP],
                )?;
                connection.execute("DELETE FROM catalog_categories WHERE id = 'category-1'", [])?;
                Ok(())
            })
            .await
            .expect("catalog cascade");

        let (products, units) = database
            .connection()
            .call(|connection| -> rusqlite::Result<(i64, i64)> {
                let products =
                    connection.query_row("SELECT count(*) FROM catalog_products", [], |row| {
                        row.get(0)
                    })?;
                let units = connection.query_row(
                    "SELECT count(*) FROM catalog_product_units",
                    [],
                    |row| row.get(0),
                )?;
                Ok((products, units))
            })
            .await
            .expect("catalog counts");
        assert_eq!(products, 0, "category delete must cascade to products");
        assert_eq!(units, 0, "product delete must cascade to product units");
    }

    #[tokio::test]
    async fn allows_only_one_open_shift_per_user() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;

        let (first, second, closed) = database
            .connection()
            .call(|connection| -> rusqlite::Result<(bool, bool, bool)> {
                let first = insert_shift(connection, "shift-1", "OPEN")?;
                let second = insert_shift(connection, "shift-2", "OPEN")?;
                let closed = insert_shift(connection, "shift-3", "CLOSED")?;
                Ok((first, second, closed))
            })
            .await
            .expect("insert shifts");

        assert!(first);
        assert!(!second, "second open shift for the same user must fail");
        assert!(closed, "a closed shift must not block a new open shift");
    }

    #[test]
    fn initial_migrations_validate() {
        migrations::migrations()
            .validate()
            .expect("initial migrations must validate");
    }
}
