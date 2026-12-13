macro_rules! db_enum {
    (
        $(#[$meta:meta])*
        $vis:vis enum $name:ident {
            $($variant:ident => $value:literal),+ $(,)?
        }
    ) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        $vis enum $name {
            $($variant),+
        }

        impl $name {
            pub const fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $value),+
                }
            }
        }

        impl rusqlite::types::FromSql for $name {
            fn column_result(
                value: rusqlite::types::ValueRef<'_>,
            ) -> rusqlite::types::FromSqlResult<Self> {
                let raw = value.as_str()?;
                match raw {
                    $($value => Ok(Self::$variant),)+
                    other => Err(rusqlite::types::FromSqlError::Other(
                        format!("unexpected {} value: {other}", stringify!($name)).into(),
                    )),
                }
            }
        }
    };
}

db_enum! {
    pub enum SyncState {
        Pending => "PENDING",
        Synced => "SYNCED",
        Quarantined => "QUARANTINED",
    }
}

pub mod auth;
pub mod catalog;
pub mod customers;
pub mod meta;
pub mod outbox;
pub mod returns;
pub mod sales;
pub mod settings;
pub mod shifts;
pub mod stock;
pub mod users;

use crate::db::PosDatabase;
use crate::error::{DB_CLOSED, DB_QUERY_FAILED, PosError};

/// Transactional repositories over the encrypted local database.
pub struct Repositories {
    pub users: users::UsersRepository,
    pub catalog: catalog::CatalogRepository,
    pub stock: stock::StockRepository,
    pub customers: customers::CustomersRepository,
    pub shifts: shifts::ShiftsRepository,
    pub sales: sales::SalesRepository,
    pub returns: returns::ReturnsRepository,
    pub auth: auth::AuthRepository,
    pub outbox: outbox::OutboxRepository,
    pub meta: meta::MetaRepository,
    pub settings: settings::SettingsRepository,
}

impl Repositories {
    pub fn new(database: &PosDatabase) -> Self {
        Self {
            users: users::UsersRepository::new(database),
            catalog: catalog::CatalogRepository::new(database),
            stock: stock::StockRepository::new(database),
            customers: customers::CustomersRepository::new(database),
            shifts: shifts::ShiftsRepository::new(database),
            sales: sales::SalesRepository::new(database),
            returns: returns::ReturnsRepository::new(database),
            auth: auth::AuthRepository::new(database),
            outbox: outbox::OutboxRepository::new(database),
            meta: meta::MetaRepository::new(database),
            settings: settings::SettingsRepository::new(database),
        }
    }
}

pub(crate) async fn call<T, F>(
    connection: &tokio_rusqlite::Connection,
    function: F,
) -> Result<T, PosError>
where
    F: FnOnce(&mut rusqlite::Connection) -> rusqlite::Result<T> + Send + 'static,
    T: Send + 'static,
{
    connection.call(function).await.map_err(map_call_error)
}

fn map_call_error(error: tokio_rusqlite::Error<rusqlite::Error>) -> PosError {
    match error {
        tokio_rusqlite::Error::Error(error) => {
            PosError::new(DB_QUERY_FAILED, format!("database query failed: {error}"))
        }
        tokio_rusqlite::Error::ConnectionClosed => {
            PosError::new(DB_CLOSED, "database connection is closed")
        }
        _ => PosError::new(DB_QUERY_FAILED, "database query failed"),
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::path::{Path, PathBuf};

    use tempfile::TempDir;

    use super::Repositories;
    use super::catalog::{
        CatalogCategory, CatalogProduct, CatalogProductEntry, CatalogProductUnit, CatalogSnapshot,
    };
    use crate::db::PosDatabase;

    pub(crate) const TEST_KEY: [u8; 32] = [0x42; 32];
    pub(crate) const TIMESTAMP: &str = "2026-12-09T00:00:00.000Z";

    pub(crate) fn temp_db() -> (TempDir, PathBuf) {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("pos.sqlite3");
        (directory, path)
    }

    pub(crate) async fn open_migrated(path: &Path) -> PosDatabase {
        let database = PosDatabase::open(path, &TEST_KEY)
            .await
            .expect("open database");
        database.migrate().await.expect("migrate database");
        database
    }

    pub(crate) async fn seed_catalog(database: &PosDatabase) {
        let repositories = Repositories::new(database);
        let snapshot = CatalogSnapshot {
            categories: vec![CatalogCategory {
                id: "category-1".to_owned(),
                name: "Minuman".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            }],
            products: vec![CatalogProductEntry {
                product: CatalogProduct {
                    id: "product-1".to_owned(),
                    sku: "SKU-1".to_owned(),
                    name: "Teh".to_owned(),
                    category_id: "category-1".to_owned(),
                    base_unit: "pcs".to_owned(),
                    avg_cost: None,
                    is_active: true,
                    created_at: TIMESTAMP.to_owned(),
                    updated_at: TIMESTAMP.to_owned(),
                },
                units: vec![CatalogProductUnit {
                    id: "unit-1".to_owned(),
                    product_id: "product-1".to_owned(),
                    unit_name: "pcs".to_owned(),
                    conversion_qty: "1".to_owned(),
                    selling_price: "5000".to_owned(),
                    barcode: None,
                    created_at: TIMESTAMP.to_owned(),
                    updated_at: TIMESTAMP.to_owned(),
                }],
            }],
            tombstones: vec![],
        };

        repositories
            .catalog
            .upsert_catalog(&snapshot)
            .await
            .expect("seed catalog");
    }
}
