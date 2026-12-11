use rusqlite::{OptionalExtension, params};

use super::call;
use crate::db::PosDatabase;
use crate::error::PosError;

db_enum! {
    pub enum StockLocation {
        Store => "STORE",
        Warehouse => "WAREHOUSE",
    }
}

db_enum! {
    pub enum StockStatus {
        Ok => "OK",
        Low => "LOW",
        Out => "OUT",
    }
}

db_enum! {
    pub enum MovementType {
        Adjustment => "ADJUSTMENT",
        Opname => "OPNAME",
        Purchase => "PURCHASE",
        PurchaseCancel => "PURCHASE_CANCEL",
        Return => "RETURN",
        Sale => "SALE",
        SaleVoid => "SALE_VOID",
        TransferIn => "TRANSFER_IN",
        TransferOut => "TRANSFER_OUT",
    }
}

db_enum! {
    pub enum ReferenceType {
        Manual => "MANUAL",
        Opname => "OPNAME",
        Purchase => "PURCHASE",
        Return => "RETURN",
        Sale => "SALE",
        Transfer => "TRANSFER",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StockBalance {
    pub product_id: String,
    pub location: StockLocation,
    pub qty: String,
    pub min_qty: Option<String>,
    pub status: StockStatus,
    pub is_negative: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StockMovement {
    pub id: String,
    pub sale_id: Option<String>,
    pub product_id: String,
    pub location: StockLocation,
    pub movement_type: MovementType,
    pub qty_change: String,
    pub reference_type: ReferenceType,
    pub reference_id: Option<String>,
    pub flagged: bool,
    pub flag_reason: Option<String>,
    pub notes: Option<String>,
    pub created_by_user_id: Option<String>,
    pub created_at: String,
}

pub struct StockRepository {
    connection: tokio_rusqlite::Connection,
}

impl StockRepository {
    pub fn new(database: &PosDatabase) -> Self {
        Self {
            connection: database.connection().clone(),
        }
    }

    pub async fn set_stock_balance(&self, balance: &StockBalance) -> Result<(), PosError> {
        let balance = balance.clone();
        call(&self.connection, move |connection| {
            upsert_balance_in(connection, &balance)
        })
        .await
    }

    pub async fn get_stock_balance(
        &self,
        product_id: &str,
        location: StockLocation,
    ) -> Result<Option<StockBalance>, PosError> {
        let product_id = product_id.to_owned();
        call(&self.connection, move |connection| {
            connection
                .query_row(
                    "SELECT product_id, location, qty, min_qty, status, is_negative, updated_at
                     FROM stock_balances WHERE product_id = ?1 AND location = ?2",
                    params![product_id, location.as_str()],
                    row_to_balance,
                )
                .optional()
        })
        .await
    }

    pub async fn list_stock_balances(&self) -> Result<Vec<StockBalance>, PosError> {
        call(&self.connection, |connection| {
            let mut statement = connection.prepare(
                "SELECT product_id, location, qty, min_qty, status, is_negative, updated_at
                 FROM stock_balances ORDER BY product_id, location",
            )?;
            let rows = statement.query_map([], row_to_balance)?;
            rows.collect()
        })
        .await
    }

    /// Replaces every cached balance with a complete server snapshot.
    pub async fn replace_balances(&self, balances: &[StockBalance]) -> Result<(), PosError> {
        let balances = balances.to_vec();
        call(&self.connection, move |connection| {
            let transaction = connection.transaction()?;
            replace_balances_in(&transaction, &balances)?;
            transaction.commit()
        })
        .await
    }
}

/// Replaces the whole balance table inside an existing transaction.
pub(crate) fn replace_balances_in(
    connection: &rusqlite::Connection,
    balances: &[StockBalance],
) -> rusqlite::Result<()> {
    connection.execute("DELETE FROM stock_balances", [])?;
    for balance in balances {
        upsert_balance_in(connection, balance)?;
    }
    Ok(())
}

pub(crate) fn upsert_balance_in(
    connection: &rusqlite::Connection,
    balance: &StockBalance,
) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO stock_balances (
            product_id, location, qty, min_qty, status, is_negative, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (product_id, location) DO UPDATE SET
            qty = excluded.qty,
            min_qty = excluded.min_qty,
            status = excluded.status,
            is_negative = excluded.is_negative,
            updated_at = excluded.updated_at",
        params![
            balance.product_id,
            balance.location.as_str(),
            balance.qty,
            balance.min_qty,
            balance.status.as_str(),
            balance.is_negative,
            balance.updated_at,
        ],
    )?;
    Ok(())
}

fn row_to_balance(row: &rusqlite::Row<'_>) -> rusqlite::Result<StockBalance> {
    Ok(StockBalance {
        product_id: row.get(0)?,
        location: row.get(1)?,
        qty: row.get(2)?,
        min_qty: row.get(3)?,
        status: row.get(4)?,
        is_negative: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repos::Repositories;
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, seed_catalog, temp_db};

    fn balance(qty: &str, status: StockStatus) -> StockBalance {
        StockBalance {
            product_id: "product-1".to_owned(),
            location: StockLocation::Store,
            qty: qty.to_owned(),
            min_qty: Some("2".to_owned()),
            status,
            is_negative: false,
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    #[tokio::test]
    async fn upserts_reads_and_updates_stock_balances() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        seed_catalog(&database).await;
        let repositories = Repositories::new(&database);

        repositories
            .stock
            .set_stock_balance(&balance("10", StockStatus::Ok))
            .await
            .expect("insert store balance");
        repositories
            .stock
            .set_stock_balance(&StockBalance {
                location: StockLocation::Warehouse,
                qty: "4".to_owned(),
                ..balance("4", StockStatus::Low)
            })
            .await
            .expect("insert warehouse balance");

        let store = repositories
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("get store balance")
            .expect("store balance exists");
        assert_eq!(store.qty, "10");
        assert_eq!(store.status, StockStatus::Ok);

        repositories
            .stock
            .set_stock_balance(&StockBalance {
                qty: "8".to_owned(),
                status: StockStatus::Low,
                updated_at: "2026-12-09T03:00:00.000Z".to_owned(),
                ..balance("8", StockStatus::Low)
            })
            .await
            .expect("update store balance");

        let updated = repositories
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("get updated balance")
            .expect("updated balance exists");
        assert_eq!(updated.qty, "8");
        assert_eq!(updated.status, StockStatus::Low);
        assert_eq!(updated.updated_at, "2026-12-09T03:00:00.000Z");

        let all = repositories
            .stock
            .list_stock_balances()
            .await
            .expect("list balances");
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].location, StockLocation::Store);
        assert_eq!(all[1].location, StockLocation::Warehouse);

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn replacing_balances_drops_rows_absent_from_the_snapshot() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        seed_catalog(&database).await;
        let repositories = Repositories::new(&database);

        repositories
            .stock
            .set_stock_balance(&balance("10", StockStatus::Ok))
            .await
            .expect("insert store balance");

        repositories
            .stock
            .replace_balances(&[StockBalance {
                location: StockLocation::Warehouse,
                qty: "4".to_owned(),
                updated_at: "2026-12-09T06:00:00.000Z".to_owned(),
                ..balance("4", StockStatus::Low)
            }])
            .await
            .expect("replace balances");

        let all = repositories
            .stock
            .list_stock_balances()
            .await
            .expect("list replaced balances");
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].location, StockLocation::Warehouse);
        assert_eq!(all[0].qty, "4");

        database.close().await.expect("close database");
    }
}
