use std::collections::HashSet;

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
            upsert_customer_in(connection, &customer)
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

    pub async fn active_customer_ids(&self) -> Result<Vec<String>, PosError> {
        call(&self.connection, |connection| {
            let mut statement =
                connection.prepare("SELECT id FROM customers WHERE is_active = 1 ORDER BY id")?;
            let rows = statement.query_map([], |row| row.get(0))?;
            rows.collect()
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

    pub async fn active_customer_count(&self) -> Result<u32, PosError> {
        call(&self.connection, |connection| {
            let total: i64 = connection.query_row(
                "SELECT count(*) FROM customers WHERE is_active = 1",
                [],
                |row| row.get(0),
            )?;
            Ok(u32::try_from(total.max(0)).unwrap_or(u32::MAX))
        })
        .await
    }

    /// Replaces the active customer snapshot.
    ///
    /// Rows the snapshot no longer contains are deactivated, never deleted,
    /// because queued and historic sales reference them.
    pub async fn replace_active_customers(
        &self,
        customers: &[Customer],
        updated_at: &str,
    ) -> Result<(), PosError> {
        let customers = customers.to_vec();
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            let transaction = connection.transaction()?;
            replace_active_customers_in(&transaction, &customers, &updated_at)?;
            transaction.commit()
        })
        .await
    }

    /// Active customers filtered by a case-insensitive name/phone query.
    ///
    /// SQLite `LIKE` folds case for ASCII only; non-ASCII customer names are
    /// compared case-sensitively.
    pub async fn list_customers(
        &self,
        query: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<Vec<Customer>, PosError> {
        let query = escaped_query(query);
        let limit = to_i64(limit);
        let offset = to_i64(offset);
        call(&self.connection, move |connection| {
            let mut statement = connection.prepare(
                "SELECT id, name, phone, address, notes, is_active,
                        outstanding_receivable, created_at, updated_at
                 FROM customers
                 WHERE is_active = 1
                   AND (?1 IS NULL
                        OR name LIKE '%' || ?1 || '%' ESCAPE '\\'
                        OR phone LIKE '%' || ?1 || '%' ESCAPE '\\')
                 ORDER BY name, id
                 LIMIT ?2 OFFSET ?3",
            )?;
            let rows = statement.query_map(params![query, limit, offset], row_to_customer)?;
            rows.collect()
        })
        .await
    }
}

fn upsert_customer_in(
    connection: &rusqlite::Connection,
    customer: &Customer,
) -> rusqlite::Result<()> {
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
}

fn upsert_customer_if_newer_in(
    connection: &rusqlite::Connection,
    customer: &Customer,
) -> rusqlite::Result<()> {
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
            updated_at = excluded.updated_at
         WHERE excluded.updated_at >= customers.updated_at",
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
}

/// Applies an active customer snapshot inside an existing transaction.
///
/// Rows absent from the snapshot are deactivated, never deleted, because
/// queued and historic sales reference them.
pub(crate) fn replace_active_customers_in(
    connection: &rusqlite::Connection,
    customers: &[Customer],
    updated_at: &str,
) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE customers SET is_active = 0, updated_at = ?1 WHERE is_active = 1",
        params![updated_at],
    )?;
    for customer in customers {
        upsert_customer_in(connection, customer)?;
    }
    Ok(())
}

/// Applies a snapshot without deactivating customers created after the fetch.
///
/// Only rows that were already active when the fetch started are candidates
/// for deactivation. A customer created while the request was in flight is not
/// in that set and keeps its local state.
pub(crate) fn replace_customers_for_snapshot_in(
    connection: &rusqlite::Connection,
    customers: &[Customer],
    candidates: &[String],
    updated_at: &str,
) -> rusqlite::Result<()> {
    let snapshot_ids: HashSet<&str> = customers
        .iter()
        .map(|customer| customer.id.as_str())
        .collect();
    for id in candidates {
        if snapshot_ids.contains(id.as_str()) {
            continue;
        }
        connection.execute(
            "UPDATE customers SET is_active = 0, updated_at = ?1
             WHERE id = ?2 AND is_active = 1",
            params![updated_at, id],
        )?;
    }
    for customer in customers {
        upsert_customer_if_newer_in(connection, customer)?;
    }
    Ok(())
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

    #[tokio::test]
    async fn replacement_deactivates_missing_rows_and_search_filters_active_rows() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .customers
            .upsert_customer(&customer("customer-1", "Budi", true))
            .await
            .expect("seed budi");
        repositories
            .customers
            .upsert_customer(&customer("customer-3", "Agus", false))
            .await
            .expect("seed agus");

        repositories
            .customers
            .replace_active_customers(
                &[Customer {
                    phone: Some("0822111222".to_owned()),
                    ..customer("customer-2", "Siti", true)
                }],
                "2026-12-09T05:00:00.000Z",
            )
            .await
            .expect("replace active snapshot");

        let budi = repositories
            .customers
            .get_customer("customer-1")
            .await
            .expect("get budi")
            .expect("budi retained");
        assert!(!budi.is_active, "missing rows must be deactivated");
        assert_eq!(budi.updated_at, "2026-12-09T05:00:00.000Z");

        let agus = repositories
            .customers
            .get_customer("customer-3")
            .await
            .expect("get agus")
            .expect("agus retained");
        assert!(!agus.is_active);

        let active = repositories
            .customers
            .list_customers(None, 10, 0)
            .await
            .expect("list active");
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, "customer-2");

        assert_eq!(
            repositories
                .customers
                .list_customers(Some("siti"), 10, 0)
                .await
                .expect("search by name")
                .len(),
            1
        );
        assert_eq!(
            repositories
                .customers
                .list_customers(Some("0822111222"), 10, 0)
                .await
                .expect("search by phone")
                .len(),
            1
        );
        assert!(
            repositories
                .customers
                .list_customers(Some("budi"), 10, 0)
                .await
                .expect("inactive search")
                .is_empty()
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn search_treats_like_wildcards_literally() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        for customer in [
            Customer {
                phone: Some("0811_00".to_owned()),
                ..customer("customer-pct", "Budi 100%", true)
            },
            Customer {
                phone: Some("0811200".to_owned()),
                ..customer("customer-plain", "Budi 1000", true)
            },
            Customer {
                phone: Some("0822".to_owned()),
                ..customer("customer-us", "Siti_A", true)
            },
            Customer {
                phone: Some("0823".to_owned()),
                ..customer("customer-axa", "SitiXA", true)
            },
        ] {
            repositories
                .customers
                .upsert_customer(&customer)
                .await
                .expect("seed searchable customer");
        }

        let percent = repositories
            .customers
            .list_customers(Some("%"), 10, 0)
            .await
            .expect("search literal percent");
        assert_eq!(percent.len(), 1);
        assert_eq!(percent[0].id, "customer-pct");

        let phone = repositories
            .customers
            .list_customers(Some("0811_00"), 10, 0)
            .await
            .expect("search phone with underscore");
        assert_eq!(phone.len(), 1);
        assert_eq!(phone[0].id, "customer-pct");

        let name = repositories
            .customers
            .list_customers(Some("Siti_A"), 10, 0)
            .await
            .expect("search name with underscore");
        assert_eq!(name.len(), 1);
        assert_eq!(name[0].id, "customer-us");

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn snapshot_upsert_keeps_a_newer_local_customer_update() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        repositories
            .customers
            .upsert_customer(&Customer {
                name: "Local Update".to_owned(),
                updated_at: "2026-12-09T05:00:00.000Z".to_owned(),
                ..customer("customer-1", "Budi", true)
            })
            .await
            .expect("seed local update");

        database
            .connection()
            .call(|connection| {
                let transaction = connection.transaction()?;
                replace_customers_for_snapshot_in(
                    &transaction,
                    &[Customer {
                        name: "Stale Snapshot".to_owned(),
                        updated_at: "2026-12-09T04:00:00.000Z".to_owned(),
                        ..customer("customer-1", "Budi", true)
                    }],
                    &["customer-1".to_owned()],
                    "2026-12-09T05:30:00.000Z",
                )?;
                transaction.commit()
            })
            .await
            .expect("apply snapshot");

        let stored = repositories
            .customers
            .get_customer("customer-1")
            .await
            .expect("get customer")
            .expect("customer");
        assert_eq!(stored.name, "Local Update");
        assert!(stored.is_active);

        database.close().await.expect("close database");
    }
}
