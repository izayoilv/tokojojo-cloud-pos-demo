use rusqlite::{OptionalExtension, params};

use super::call;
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

            for tombstone in &snapshot.tombstones {
                match tombstone.entity_type {
                    CatalogEntityType::Category => {
                        transaction.execute(
                            "DELETE FROM catalog_categories WHERE id = ?1",
                            params![tombstone.entity_id],
                        )?;
                    }
                    CatalogEntityType::Product => {
                        transaction.execute(
                            "DELETE FROM catalog_products WHERE id = ?1",
                            params![tombstone.entity_id],
                        )?;
                    }
                    CatalogEntityType::Supplier => {}
                }
            }

            for category in &snapshot.categories {
                transaction.execute(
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

            for entry in &snapshot.products {
                let product = &entry.product;
                transaction.execute(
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

                transaction.execute(
                    "DELETE FROM catalog_product_units WHERE product_id = ?1",
                    params![product.id],
                )?;
                for unit in &entry.units {
                    transaction.execute(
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

            transaction.commit()?;
            Ok(())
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

    pub async fn list_products(&self) -> Result<Vec<CatalogProduct>, PosError> {
        call(&self.connection, |connection| {
            let mut statement = connection.prepare(
                "SELECT id, sku, name, category_id, base_unit, avg_cost, is_active,
                        created_at, updated_at
                 FROM catalog_products ORDER BY name, id",
            )?;
            let rows = statement.query_map([], row_to_product)?;
            rows.collect()
        })
        .await
    }

    pub async fn get_product(&self, id: &str) -> Result<Option<CatalogProduct>, PosError> {
        let id = id.to_owned();
        call(&self.connection, move |connection| {
            connection
                .query_row(
                    "SELECT id, sku, name, category_id, base_unit, avg_cost, is_active,
                            created_at, updated_at
                     FROM catalog_products WHERE id = ?1",
                    params![id],
                    row_to_product,
                )
                .optional()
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
        assert_eq!(stored_product.name, "Teh");
        assert_eq!(stored_product.avg_cost.as_deref(), Some("2500"));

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
            .list_products()
            .await
            .expect("list products");
        assert_eq!(products.len(), 1);
        assert_eq!(products[0].name, "Teh Manis");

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
                .list_products()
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
                .list_products()
                .await
                .expect("list products")
                .len(),
            1
        );

        database.close().await.expect("close database");
    }
}
