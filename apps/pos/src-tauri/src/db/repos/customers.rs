use rusqlite::{OptionalExtension, params};

use super::call;
use crate::db::PosDatabase;
use crate::error::PosError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Customer {
    pub id: String,
    pub name: String,
    pub phone: Option<String>,
    pub address: Option<String>,
    pub notes: Option<String>,
    pub is_active: bool,
    pub outstanding_receivable: String,
    pub created_at: String,
    pub updated_at: String,
}

pub struct CustomersRepository {
    connection: tokio_rusqlite::Connection,
}

impl CustomersRepository {
    pub fn new(database: &PosDatabase) -> Self {
        Self {
            connection: database.connection().clone(),
        }
    }

    pub async fn upsert_customer(&self, customer: &Customer) -> Result<(), PosError> {
        let customer = customer.clone();
        call(&self.connection, move |connection| {
            connection.execute(
                "INSERT INTO customers (
                    id, name, phone, address, notes, is_active, outstanding_receivable,
                    created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT (id) DO UPDATE SET
                    name = excluded.name,
                    phone = excluded.phone,
                    address = excluded.address,
                    notes = excluded.notes,
                    is_active = excluded.is_active,
                    outstanding_receivable = excluded.outstanding_receivable,
                    updated_at = excluded.updated_at",
                params![
                    customer.id,
                    customer.name,
                    customer.phone,
                    customer.address,
                    customer.notes,
                    customer.is_active,
                    customer.outstanding_receivable,
                    customer.created_at,
                    customer.updated_at,
                ],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn get_customer(&self, id: &str) -> Result<Option<Customer>, PosError> {
        let id = id.to_owned();
        call(&self.connection, move |connection| {
            connection
                .query_row(
                    "SELECT id, name, phone, address, notes, is_active,
                            outstanding_receivable, created_at, updated_at
                     FROM customers WHERE id = ?1",
                    params![id],
                    row_to_customer,
                )
                .optional()
        })
        .await
    }

    pub async fn list_active_customers(&self) -> Result<Vec<Customer>, PosError> {
        call(&self.connection, |connection| {
            let mut statement = connection.prepare(
                "SELECT id, name, phone, address, notes, is_active,
                        outstanding_receivable, created_at, updated_at
                 FROM customers WHERE is_active = 1 ORDER BY name, id",
            )?;
            let rows = statement.query_map([], row_to_customer)?;
            rows.collect()
        })
        .await
    }
}

fn row_to_customer(row: &rusqlite::Row<'_>) -> rusqlite::Result<Customer> {
    Ok(Customer {
        id: row.get(0)?,
        name: row.get(1)?,
        phone: row.get(2)?,
        address: row.get(3)?,
        notes: row.get(4)?,
        is_active: row.get(5)?,
        outstanding_receivable: row.get(6)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repos::Repositories;
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};

    fn customer(id: &str, name: &str, is_active: bool) -> Customer {
        Customer {
            id: id.to_owned(),
            name: name.to_owned(),
            phone: Some("08123456789".to_owned()),
            address: Some("Jl. Merdeka 1".to_owned()),
            notes: None,
            is_active,
            outstanding_receivable: "0".to_owned(),
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    #[tokio::test]
    async fn upserts_reads_and_lists_active_customers() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .customers
            .upsert_customer(&customer("customer-1", "Budi", true))
            .await
            .expect("insert active customer");
        repositories
            .customers
            .upsert_customer(&customer("customer-2", "Siti", false))
            .await
            .expect("insert inactive customer");

        let active = repositories
            .customers
            .list_active_customers()
            .await
            .expect("list active customers");
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].name, "Budi");

        repositories
            .customers
            .upsert_customer(&Customer {
                name: "Budi Santoso".to_owned(),
                outstanding_receivable: "25000".to_owned(),
                updated_at: "2026-12-09T04:00:00.000Z".to_owned(),
                ..customer("customer-1", "Budi", true)
            })
            .await
            .expect("update customer");

        let updated = repositories
            .customers
            .get_customer("customer-1")
            .await
            .expect("get customer")
            .expect("customer exists");
        assert_eq!(updated.name, "Budi Santoso");
        assert_eq!(updated.outstanding_receivable, "25000");
        assert_eq!(updated.updated_at, "2026-12-09T04:00:00.000Z");

        repositories
            .customers
            .upsert_customer(&Customer {
                is_active: false,
                ..customer("customer-1", "Budi Santoso", true)
            })
            .await
            .expect("deactivate customer");

        assert!(
            repositories
                .customers
                .list_active_customers()
                .await
                .expect("list active customers after deactivation")
                .is_empty()
        );

        database.close().await.expect("close database");
    }
}
