use rusqlite::{OptionalExtension, params};

use super::call;
use super::customers::Customer;
use super::meta::CacheState;
use super::stock::StockBalance;
use crate::db::PosDatabase;
use crate::error::PosError;

db_enum! {
    pub enum CatalogEntityType {
        Category => "CATEGORY",
        Product => "PRODUCT",
        Supplier => "SUPPLIER",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogCategory {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogProduct {
    pub id: String,
    pub sku: String,
    pub name: String,
    pub category_id: String,
    pub base_unit: String,
    pub avg_cost: Option<String>,
    pub is_active: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogProductUnit {
    pub id: String,
    pub product_id: String,
    pub unit_name: String,
    pub conversion_qty: String,
    pub selling_price: String,
    pub barcode: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogProductEntry {
    pub product: CatalogProduct,
    pub units: Vec<CatalogProductUnit>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogTombstone {
    pub entity_type: CatalogEntityType,
    pub entity_id: String,
    pub deleted_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogSnapshot {
    pub categories: Vec<CatalogCategory>,
    pub products: Vec<CatalogProductEntry>,
    pub tombstones: Vec<CatalogTombstone>,
}

/// Everything one complete catalog sync writes in a single transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogSyncWrite {
    pub catalog: CatalogSnapshot,
    pub stock_balances: Vec<StockBalance>,
    pub customers: Vec<Customer>,
    /// Active customer ids captured before the fetch started.
    pub customer_candidates: Vec<String>,
    pub store_settings_json: String,
    pub receipt_settings_json: String,
    pub cache_state: CacheState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CatalogApplyOutcome {
    Applied,
    DeferredPendingSales,
}

pub struct CatalogRepository {
    connection: tokio_rusqlite::Connection,
}

impl CatalogRepository {
    pub fn new(database: &PosDatabase) -> Self {
        Self {
            connection: database.connection().clone(),
        }
    }

    pub async fn upsert_catalog(&self, snapshot: &CatalogSnapshot) -> Result<(), PosError> {
        let snapshot = snapshot.clone();
        call(&self.connection, move |connection| {
            let transaction = connection.transaction()?;
            apply_catalog_snapshot_in(&transaction, &snapshot)?;
            transaction.commit()
        })
        .await
    }

    pub async fn list_categories(&self) -> Result<Vec<CatalogCategory>, PosError> {
        call(&self.connection, |connection| {
            let mut statement = connection.prepare(
                "SELECT id, name, created_at, updated_at
                 FROM catalog_categories ORDER BY name, id",
            )?;
            let rows = statement.query_map([], row_to_category)?;
            rows.collect()
        })
        .await
    }

    pub async fn active_product_count(&self) -> Result<u32, PosError> {
        call(&self.connection, |connection| {
            let total: i64 = connection.query_row(
                "SELECT count(*) FROM catalog_products WHERE is_active = 1",
                [],
                |row| row.get(0),
            )?;
            Ok(u32::try_from(total.max(0)).unwrap_or(u32::MAX))
        })
        .await
    }

    /// Applies a complete server snapshot atomically, or defers it while any
    /// sale outbox item is still pending.
    ///
    /// Catalog, stock, customers, settings, and cache metadata commit together
    /// or not at all, so a failed write can never expose a half-refreshed
    /// mirror. Full delta/reconciliation of pending stock movements after a
    /// crashed sync batch belongs to the sync orchestrator; this guard only
    /// prevents the pull from clobbering the live mirror.
    pub async fn apply_catalog_sync(
        &self,
        write: &CatalogSyncWrite,
    ) -> Result<CatalogApplyOutcome, PosError> {
        let write = write.clone();
        call(&self.connection, move |connection| {
            let pending_sales: i64 = connection.query_row(
                "SELECT count(*) FROM sync_queue
                 WHERE item_type = 'SALE' AND status IN ('PENDING', 'BATCHED')",
                [],
                |row| row.get(0),
            )?;
            if pending_sales > 0 {
                return Ok(CatalogApplyOutcome::DeferredPendingSales);
            }

            let transaction = connection.transaction()?;
            apply_catalog_snapshot_in(&transaction, &write.catalog)?;
            super::stock::replace_balances_in(&transaction, &write.stock_balances)?;
            super::customers::replace_customers_for_snapshot_in(
                &transaction,
                &write.customers,
                &write.customer_candidates,
                &write.cache_state.updated_at,
            )?;
            super::settings::set_many_in(
                &transaction,
                &[
                    (
                        super::settings::STORE_SETTINGS_KEY,
                        write.store_settings_json.as_str(),
                    ),
                    (
                        super::settings::RECEIPT_SETTINGS_KEY,
                        write.receipt_settings_json.as_str(),
                    ),
                ],
                &write.cache_state.updated_at,
            )?;
            super::meta::set_cache_state_in(&transaction, &write.cache_state)?;
            transaction.commit()?;
            Ok(CatalogApplyOutcome::Applied)
        })
        .await
    }

    /// Active products filtered by a case-insensitive name/SKU/barcode query.
    ///
    /// SQLite `LIKE` folds case for ASCII only; non-ASCII product names are
    /// compared case-sensitively.
    pub async fn list_products(
        &self,
        query: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<Vec<CatalogProductEntry>, PosError> {
        let query = escaped_query(query);
        let limit = to_i64(limit);
        let offset = to_i64(offset);
        call(&self.connection, move |connection| {
            let mut statement = connection.prepare(
                "SELECT id, sku, name, category_id, base_unit, avg_cost, is_active,
                        created_at, updated_at
                 FROM catalog_products
                 WHERE is_active = 1
                   AND (?1 IS NULL
                        OR name LIKE '%' || ?1 || '%' ESCAPE '\\'
                        OR sku LIKE '%' || ?1 || '%' ESCAPE '\\'
                        OR EXISTS (
                            SELECT 1 FROM catalog_product_units unit
                            WHERE unit.product_id = catalog_products.id
                              AND unit.barcode LIKE '%' || ?1 || '%' ESCAPE '\\'
                        ))
                 ORDER BY name, id
                 LIMIT ?2 OFFSET ?3",
            )?;
            let products = statement
                .query_map(params![query, limit, offset], row_to_product)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            entries_with_units(connection, products)
        })
        .await
    }

    /// One product with its units, active or not, for post-close references.
    pub async fn get_product(&self, id: &str) -> Result<Option<CatalogProductEntry>, PosError> {
        let id = id.to_owned();
        call(&self.connection, move |connection| {
            let product = connection
                .query_row(
                    "SELECT id, sku, name, category_id, base_unit, avg_cost, is_active,
                            created_at, updated_at
                     FROM catalog_products WHERE id = ?1",
                    params![id],
                    row_to_product,
                )
                .optional()?;
            match product {
                Some(product) => {
                    let units = load_units(connection, &product.id)?;
                    Ok(Some(CatalogProductEntry { product, units }))
                }
                None => Ok(None),
            }
        })
        .await
    }

    pub async fn list_product_units(
        &self,
        product_id: &str,
    ) -> Result<Vec<CatalogProductUnit>, PosError> {
        let product_id = product_id.to_owned();
        call(&self.connection, move |connection| {
            let mut statement = connection.prepare(
                "SELECT id, product_id, unit_name, conversion_qty, selling_price, barcode,
                        created_at, updated_at
                 FROM catalog_product_units WHERE product_id = ?1
                 ORDER BY unit_name, id",
            )?;
            let rows = statement.query_map(params![product_id], row_to_unit)?;
            rows.collect()
        })
        .await
    }
}

/// Applies tombstones, categories, and product units inside a transaction.
fn apply_catalog_snapshot_in(
    connection: &rusqlite::Connection,
    snapshot: &CatalogSnapshot,
) -> rusqlite::Result<()> {
    for tombstone in &snapshot.tombstones {
        match tombstone.entity_type {
            CatalogEntityType::Category => {
                connection.execute(
                    "DELETE FROM catalog_categories WHERE id = ?1",
                    params![tombstone.entity_id],
                )?;
            }
            CatalogEntityType::Product => {
                connection.execute(
                    "DELETE FROM catalog_products WHERE id = ?1",
                    params![tombstone.entity_id],
                )?;
            }
            CatalogEntityType::Supplier => {}
        }
    }

    for category in &snapshot.categories {
        connection.execute(
            "INSERT INTO catalog_categories (id, name, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (id) DO UPDATE SET
                name = excluded.name,
                updated_at = excluded.updated_at",
            params![
                category.id,
                category.name,
                category.created_at,
                category.updated_at,
            ],
        )?;
    }

    // Units are cleared for every snapshot product before any insert. Barcodes
    // are globally unique, so a barcode moving from product A to B would
    // otherwise depend on processing order.
    for entry in &snapshot.products {
        connection.execute(
            "DELETE FROM catalog_product_units WHERE product_id = ?1",
            params![entry.product.id],
        )?;
    }

    for entry in &snapshot.products {
        let product = &entry.product;
        connection.execute(
            "INSERT INTO catalog_products (
                id, sku, name, category_id, base_unit, avg_cost, is_active,
                created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT (id) DO UPDATE SET
                sku = excluded.sku,
                name = excluded.name,
                category_id = excluded.category_id,
                base_unit = excluded.base_unit,
                avg_cost = excluded.avg_cost,
                is_active = excluded.is_active,
                updated_at = excluded.updated_at",
            params![
                product.id,
                product.sku,
                product.name,
                product.category_id,
                product.base_unit,
                product.avg_cost,
                product.is_active,
                product.created_at,
                product.updated_at,
            ],
        )?;

        for unit in &entry.units {
            connection.execute(
                "INSERT INTO catalog_product_units (
                    id, product_id, unit_name, conversion_qty, selling_price,
                    barcode, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    unit.id,
                    unit.product_id,
                    unit.unit_name,
                    unit.conversion_qty,
                    unit.selling_price,
                    unit.barcode,
                    unit.created_at,
                    unit.updated_at,
                ],
            )?;
        }
    }

    Ok(())
}

fn entries_with_units(
    connection: &rusqlite::Connection,
    products: Vec<CatalogProduct>,
) -> rusqlite::Result<Vec<CatalogProductEntry>> {
    let mut entries = Vec::with_capacity(products.len());
    for product in products {
        let units = load_units(connection, &product.id)?;
        entries.push(CatalogProductEntry { product, units });
    }
    Ok(entries)
}

fn load_units(
    connection: &rusqlite::Connection,
    product_id: &str,
) -> rusqlite::Result<Vec<CatalogProductUnit>> {
    let mut statement = connection.prepare(
        "SELECT id, product_id, unit_name, conversion_qty, selling_price, barcode,
                created_at, updated_at
         FROM catalog_product_units WHERE product_id = ?1
         ORDER BY unit_name, id",
    )?;
    let rows = statement.query_map(params![product_id], row_to_unit)?;
    rows.collect()
}

/// Escapes SQL `LIKE` metacharacters so a search matches them literally.
///
/// SQLite `LIKE` is ASCII-only for case folding; non-ASCII case may not match.
fn escaped_query(query: Option<&str>) -> Option<String> {
    query
        .map(str::trim)
        .filter(|query| !query.is_empty())
        .map(|query| {
            let mut escaped = String::with_capacity(query.len());
            for character in query.chars() {
                if matches!(character, '\\' | '%' | '_') {
                    escaped.push('\\');
                }
                escaped.push(character);
            }
            escaped
        })
}

fn to_i64(value: usize) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn row_to_category(row: &rusqlite::Row<'_>) -> rusqlite::Result<CatalogCategory> {
    Ok(CatalogCategory {
        id: row.get(0)?,
        name: row.get(1)?,
        created_at: row.get(2)?,
        updated_at: row.get(3)?,
    })
}

fn row_to_product(row: &rusqlite::Row<'_>) -> rusqlite::Result<CatalogProduct> {
    Ok(CatalogProduct {
        id: row.get(0)?,
        sku: row.get(1)?,
        name: row.get(2)?,
        category_id: row.get(3)?,
        base_unit: row.get(4)?,
        avg_cost: row.get(5)?,
        is_active: row.get(6)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
    })
}

fn row_to_unit(row: &rusqlite::Row<'_>) -> rusqlite::Result<CatalogProductUnit> {
    Ok(CatalogProductUnit {
        id: row.get(0)?,
        product_id: row.get(1)?,
        unit_name: row.get(2)?,
        conversion_qty: row.get(3)?,
        selling_price: row.get(4)?,
        barcode: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repos::Repositories;
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, seed_catalog, temp_db};

    fn category(id: &str, name: &str) -> CatalogCategory {
        CatalogCategory {
            id: id.to_owned(),
            name: name.to_owned(),
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn unit(id: &str, name: &str, price: &str) -> CatalogProductUnit {
        CatalogProductUnit {
            id: id.to_owned(),
            product_id: "product-1".to_owned(),
            unit_name: name.to_owned(),
            conversion_qty: "1".to_owned(),
            selling_price: price.to_owned(),
            barcode: None,
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn product(name: &str, units: Vec<CatalogProductUnit>) -> CatalogProductEntry {
        CatalogProductEntry {
            product: CatalogProduct {
                id: "product-1".to_owned(),
                sku: "SKU-1".to_owned(),
                name: name.to_owned(),
                category_id: "category-1".to_owned(),
                base_unit: "pcs".to_owned(),
                avg_cost: Some("2500".to_owned()),
                is_active: true,
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            },
            units,
        }
    }

    #[tokio::test]
    async fn applies_snapshot_and_reconciles_product_units() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .catalog
            .upsert_catalog(&CatalogSnapshot {
                categories: vec![category("category-1", "Minuman")],
                products: vec![product(
                    "Teh",
                    vec![
                        unit("unit-1", "pcs", "5000"),
                        unit("unit-2", "box", "50000"),
                    ],
                )],
                tombstones: vec![],
            })
            .await
            .expect("apply initial snapshot");

        let categories = repositories
            .catalog
            .list_categories()
            .await
            .expect("list categories");
        assert_eq!(categories.len(), 1);
        assert_eq!(categories[0].name, "Minuman");

        let stored_product = repositories
            .catalog
            .get_product("product-1")
            .await
            .expect("get product")
            .expect("product exists");
        assert_eq!(stored_product.product.name, "Teh");
        assert_eq!(stored_product.product.avg_cost.as_deref(), Some("2500"));
        assert_eq!(stored_product.units.len(), 2);

        let units = repositories
            .catalog
            .list_product_units("product-1")
            .await
            .expect("list units");
        assert_eq!(units.len(), 2);

        repositories
            .catalog
            .upsert_catalog(&CatalogSnapshot {
                categories: vec![category("category-1", "Minuman Dingin")],
                products: vec![product("Teh Manis", vec![unit("unit-2", "box", "48000")])],
                tombstones: vec![],
            })
            .await
            .expect("apply updated snapshot");

        let products = repositories
            .catalog
            .list_products(None, 10, 0)
            .await
            .expect("list products");
        assert_eq!(products.len(), 1);
        assert_eq!(products[0].product.name, "Teh Manis");

        let units = repositories
            .catalog
            .list_product_units("product-1")
            .await
            .expect("list reconciled units");
        assert_eq!(units.len(), 1, "removed units must disappear");
        assert_eq!(units[0].id, "unit-2");
        assert_eq!(units[0].selling_price, "48000");

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn tombstones_remove_products_units_and_categories() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        seed_catalog(&database).await;

        repositories
            .catalog
            .upsert_catalog(&CatalogSnapshot {
                categories: vec![],
                products: vec![],
                tombstones: vec![CatalogTombstone {
                    entity_type: CatalogEntityType::Product,
                    entity_id: "product-1".to_owned(),
                    deleted_at: TIMESTAMP.to_owned(),
                }],
            })
            .await
            .expect("apply product tombstone");

        assert!(
            repositories
                .catalog
                .list_products(None, 10, 0)
                .await
                .expect("list products")
                .is_empty()
        );
        assert!(
            repositories
                .catalog
                .list_product_units("product-1")
                .await
                .expect("list units")
                .is_empty()
        );

        repositories
            .catalog
            .upsert_catalog(&CatalogSnapshot {
                categories: vec![],
                products: vec![],
                tombstones: vec![CatalogTombstone {
                    entity_type: CatalogEntityType::Category,
                    entity_id: "category-1".to_owned(),
                    deleted_at: TIMESTAMP.to_owned(),
                }],
            })
            .await
            .expect("apply category tombstone");

        assert!(
            repositories
                .catalog
                .list_categories()
                .await
                .expect("list categories")
                .is_empty()
        );

        database.close().await.expect("close database");
    }

    fn entry(
        id: &str,
        sku: &str,
        name: &str,
        is_active: bool,
        barcode: Option<&str>,
    ) -> CatalogProductEntry {
        CatalogProductEntry {
            product: CatalogProduct {
                id: id.to_owned(),
                sku: sku.to_owned(),
                name: name.to_owned(),
                category_id: "category-1".to_owned(),
                base_unit: "pcs".to_owned(),
                avg_cost: None,
                is_active,
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            },
            units: vec![CatalogProductUnit {
                id: format!("{id}-unit"),
                product_id: id.to_owned(),
                unit_name: "pcs".to_owned(),
                conversion_qty: "1".to_owned(),
                selling_price: "5000".to_owned(),
                barcode: barcode.map(str::to_owned),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            }],
        }
    }

    #[tokio::test]
    async fn list_products_searches_name_sku_and_barcode_and_hides_inactive_rows() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .catalog
            .upsert_catalog(&CatalogSnapshot {
                categories: vec![category("category-1", "Minuman")],
                products: vec![
                    entry("product-teh", "SKU-TEH", "Teh Manis", true, Some("8990001")),
                    entry("product-kopi", "SKU-KOPI", "Kopi", true, None),
                    entry("product-roti", "SKU-ROTI", "Roti", false, Some("8990002")),
                ],
                tombstones: vec![],
            })
            .await
            .expect("seed products");

        let by_name = repositories
            .catalog
            .list_products(Some("teh"), 10, 0)
            .await
            .expect("search by name");
        assert_eq!(by_name.len(), 1);
        assert_eq!(by_name[0].product.id, "product-teh");
        assert_eq!(by_name[0].units.len(), 1);

        let by_sku = repositories
            .catalog
            .list_products(Some("sku-kopi"), 10, 0)
            .await
            .expect("search by sku");
        assert_eq!(by_sku.len(), 1);
        assert_eq!(by_sku[0].product.id, "product-kopi");

        let by_barcode = repositories
            .catalog
            .list_products(Some("8990001"), 10, 0)
            .await
            .expect("search by barcode");
        assert_eq!(by_barcode.len(), 1);
        assert_eq!(by_barcode[0].product.id, "product-teh");

        let active = repositories
            .catalog
            .list_products(None, 10, 0)
            .await
            .expect("list active products");
        let ids: Vec<&str> = active
            .iter()
            .map(|entry| entry.product.id.as_str())
            .collect();
        assert_eq!(ids, vec!["product-kopi", "product-teh"]);

        let second_page = repositories
            .catalog
            .list_products(None, 1, 1)
            .await
            .expect("paged products");
        assert_eq!(second_page.len(), 1);
        assert_eq!(second_page[0].product.id, "product-teh");

        assert!(
            repositories
                .catalog
                .list_products(Some("roti"), 10, 0)
                .await
                .expect("inactive search")
                .is_empty(),
            "inactive products must not be returned by the local reader"
        );

        let single = repositories
            .catalog
            .get_product("product-teh")
            .await
            .expect("get entry")
            .expect("entry exists");
        assert_eq!(single.product.sku, "SKU-TEH");
        assert_eq!(single.units[0].barcode.as_deref(), Some("8990001"));

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn applies_a_snapshot_that_moves_a_barcode_between_products() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .catalog
            .upsert_catalog(&CatalogSnapshot {
                categories: vec![category("category-1", "Minuman")],
                products: vec![
                    entry("product-a", "SKU-A", "Produk A", true, Some("BC-1")),
                    entry("product-b", "SKU-B", "Produk B", true, Some("BC-2")),
                ],
                tombstones: vec![],
            })
            .await
            .expect("seed initial barcodes");

        repositories
            .catalog
            .upsert_catalog(&CatalogSnapshot {
                categories: vec![],
                products: vec![
                    entry("product-a", "SKU-A", "Produk A", true, Some("BC-2")),
                    entry("product-b", "SKU-B", "Produk B", true, Some("BC-1")),
                ],
                tombstones: vec![],
            })
            .await
            .expect("moving a barcode between products must apply");

        let product_a = repositories
            .catalog
            .get_product("product-a")
            .await
            .expect("get product a")
            .expect("product a exists");
        assert_eq!(product_a.units[0].barcode.as_deref(), Some("BC-2"));
        let product_b = repositories
            .catalog
            .get_product("product-b")
            .await
            .expect("get product b")
            .expect("product b exists");
        assert_eq!(product_b.units[0].barcode.as_deref(), Some("BC-1"));

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn search_treats_like_wildcards_literally() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .catalog
            .upsert_catalog(&CatalogSnapshot {
                categories: vec![category("category-1", "Minuman")],
                products: vec![
                    entry("product-pct", "SKU-PCT", "Diskon 50%", true, None),
                    entry("product-plain", "SKU-PLAIN", "Diskon 5000", true, None),
                    entry("product-us", "SKU-US", "A_B", true, Some("BC_1")),
                    entry("product-axb", "SKU-AXB", "AXB", true, Some("BCX1")),
                ],
                tombstones: vec![],
            })
            .await
            .expect("seed searchable products");

        let percent = repositories
            .catalog
            .list_products(Some("%"), 10, 0)
            .await
            .expect("search literal percent");
        assert_eq!(percent.len(), 1);
        assert_eq!(percent[0].product.id, "product-pct");

        let underscore = repositories
            .catalog
            .list_products(Some("_"), 10, 0)
            .await
            .expect("search literal underscore");
        assert_eq!(underscore.len(), 1);
        assert_eq!(underscore[0].product.id, "product-us");

        let name = repositories
            .catalog
            .list_products(Some("A_B"), 10, 0)
            .await
            .expect("search name with underscore");
        assert_eq!(name.len(), 1);
        assert_eq!(name[0].product.id, "product-us");

        let barcode = repositories
            .catalog
            .list_products(Some("BC_1"), 10, 0)
            .await
            .expect("search barcode with underscore");
        assert_eq!(barcode.len(), 1);
        assert_eq!(barcode[0].product.id, "product-us");

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn ignores_supplier_tombstones() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        seed_catalog(&database).await;

        repositories
            .catalog
            .upsert_catalog(&CatalogSnapshot {
                categories: vec![],
                products: vec![],
                tombstones: vec![CatalogTombstone {
                    entity_type: CatalogEntityType::Supplier,
                    entity_id: "supplier-1".to_owned(),
                    deleted_at: TIMESTAMP.to_owned(),
                }],
            })
            .await
            .expect("apply supplier tombstone");

        assert_eq!(
            repositories
                .catalog
                .list_products(None, 10, 0)
                .await
                .expect("list products")
                .len(),
            1
        );

        database.close().await.expect("close database");
    }
}
