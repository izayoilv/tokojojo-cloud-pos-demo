//! Persisted return attempts.
//!
//! A row exists from before the API call until the return succeeds or fails
//! definitively. The client key and exact payload survive a restart so a retry
//! can replay the server return or be rejected as an edited payload.

use rusqlite::{OptionalExtension, params};

use super::call;
use crate::db::PosDatabase;
use crate::error::PosError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingReturnRow {
    pub sale_id: String,
    pub client_return_id: String,
    pub payload_json: String,
    pub created_at: String,
    pub updated_at: String,
}

pub struct ReturnsRepository {
    connection: tokio_rusqlite::Connection,
}

impl ReturnsRepository {
    pub fn new(database: &PosDatabase) -> Self {
        Self {
            connection: database.connection().clone(),
        }
    }

    pub async fn load_pending(&self, sale_id: &str) -> Result<Option<PendingReturnRow>, PosError> {
        let sale_id = sale_id.to_owned();
        call(&self.connection, move |connection| {
            connection
                .query_row(
                    "SELECT sale_id, client_return_id, payload_json, created_at, updated_at
                     FROM pending_returns WHERE sale_id = ?1",
                    params![sale_id],
                    |row| {
                        Ok(PendingReturnRow {
                            sale_id: row.get(0)?,
                            client_return_id: row.get(1)?,
                            payload_json: row.get(2)?,
                            created_at: row.get(3)?,
                            updated_at: row.get(4)?,
                        })
                    },
                )
                .optional()
        })
        .await
    }

    /// Inserts a new attempt; returns false when another attempt already owns
    /// the sale row. The caller reloads and compares fingerprints.
    pub async fn insert_pending(&self, row: &PendingReturnRow) -> Result<bool, PosError> {
        let row = row.clone();
        call(&self.connection, move |connection| {
            let changed = connection.execute(
                "INSERT INTO pending_returns (
                    sale_id, client_return_id, payload_json, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (sale_id) DO NOTHING",
                params![
                    row.sale_id,
                    row.client_return_id,
                    row.payload_json,
                    row.created_at,
                    row.updated_at,
                ],
            )?;
            Ok(changed == 1)
        })
        .await
    }

    pub async fn delete_pending(&self, sale_id: &str) -> Result<bool, PosError> {
        let sale_id = sale_id.to_owned();
        call(&self.connection, move |connection| {
            let changed = connection.execute(
                "DELETE FROM pending_returns WHERE sale_id = ?1",
                params![sale_id],
            )?;
            Ok(changed == 1)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repos::Repositories;
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};

    fn pending(sale_id: &str, key: &str, payload: &str) -> PendingReturnRow {
        PendingReturnRow {
            sale_id: sale_id.to_owned(),
            client_return_id: key.to_owned(),
            payload_json: payload.to_owned(),
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    async fn seed_sale(database: &crate::db::PosDatabase, sale_id: &str) {
        let sale_id = sale_id.to_owned();
        database
            .connection()
            .call(move |connection| -> rusqlite::Result<()> {
                connection.execute(
                    "INSERT INTO shifts (
                        client_shift_id, user_id, username, user_name, status,
                        source, opening_cash, opened_at, created_at, updated_at
                     ) VALUES (
                        'shift-1', 'user-1', 'kasir', 'Budi', 'OPEN',
                        'ONLINE', '100000', ?1, ?1, ?1
                     )",
                    rusqlite::params![TIMESTAMP],
                )?;
                connection.execute(
                    "INSERT INTO sales (
                        client_order_id, client_seq, shift_id, user_id, username,
                        user_name, settlement, source, subtotal, discount,
                        total_amount, client_created_at, created_at, updated_at
                     ) VALUES (
                        ?1, 1, 'shift-1', 'user-1', 'kasir', 'Budi', 'CASH',
                        'ONLINE', '5000', '0', '5000', ?2, ?2, ?2
                     )",
                    rusqlite::params![sale_id, TIMESTAMP],
                )?;
                Ok(())
            })
            .await
            .expect("seed sale");
    }

    #[tokio::test]
    async fn inserts_loads_and_deletes_a_pending_return() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        seed_sale(&database, "sale-1").await;

        let row = pending(
            "sale-1",
            "018f5a2e-0000-7000-8000-0000000000aa",
            r#"{"saleId":"sale-1","items":[],"reason":"rusak"}"#,
        );
        assert!(
            repositories
                .returns
                .insert_pending(&row)
                .await
                .expect("insert")
        );
        assert_eq!(
            repositories
                .returns
                .load_pending("sale-1")
                .await
                .expect("load"),
            Some(row.clone())
        );

        let duplicate = pending(
            "sale-1",
            "018f5a2e-0000-7000-8000-0000000000bb",
            r#"{"saleId":"sale-1","items":[],"reason":"lain"}"#,
        );
        assert!(
            !repositories
                .returns
                .insert_pending(&duplicate)
                .await
                .expect("conflicting insert")
        );
        assert_eq!(
            repositories
                .returns
                .load_pending("sale-1")
                .await
                .expect("load"),
            Some(row)
        );

        assert!(
            repositories
                .returns
                .delete_pending("sale-1")
                .await
                .expect("delete")
        );
        assert_eq!(
            repositories
                .returns
                .load_pending("sale-1")
                .await
                .expect("load"),
            None
        );
        assert!(
            !repositories
                .returns
                .delete_pending("sale-1")
                .await
                .expect("delete missing")
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn deleting_a_sale_cascades_the_pending_return() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        seed_sale(&database, "sale-1").await;
        repositories
            .returns
            .insert_pending(&pending(
                "sale-1",
                "018f5a2e-0000-7000-8000-0000000000aa",
                r#"{"saleId":"sale-1","items":[],"reason":"rusak"}"#,
            ))
            .await
            .expect("insert pending");

        database
            .connection()
            .call(|connection| {
                connection.execute("DELETE FROM sales WHERE client_order_id = 'sale-1'", [])
            })
            .await
            .expect("delete sale");
        assert_eq!(
            repositories
                .returns
                .load_pending("sale-1")
                .await
                .expect("load"),
            None
        );

        database.close().await.expect("close database");
    }
}
