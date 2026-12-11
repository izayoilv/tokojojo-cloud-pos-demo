use rusqlite::{OptionalExtension, params};

use super::call;
use crate::db::PosDatabase;
use crate::error::PosError;

db_enum! {
    pub enum UserRole {
        Owner => "OWNER",
        Admin => "ADMIN",
        Cashier => "CASHIER",
        Warehouse => "WAREHOUSE",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalUser {
    pub id: String,
    pub username: String,
    pub name: String,
    pub role: UserRole,
    pub is_active: bool,
    pub created_at: String,
    pub updated_at: String,
}

pub struct UsersRepository {
    connection: tokio_rusqlite::Connection,
}

impl UsersRepository {
    pub fn new(database: &PosDatabase) -> Self {
        Self {
            connection: database.connection().clone(),
        }
    }

    pub async fn upsert_user(&self, user: &LocalUser) -> Result<(), PosError> {
        let user = user.clone();
        call(&self.connection, move |connection| {
            connection.execute(
                "INSERT INTO local_users (
                    id, username, name, role, is_active, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT (id) DO UPDATE SET
                    username = excluded.username,
                    name = excluded.name,
                    role = excluded.role,
                    is_active = excluded.is_active,
                    updated_at = excluded.updated_at",
                params![
                    user.id,
                    user.username,
                    user.name,
                    user.role.as_str(),
                    user.is_active,
                    user.created_at,
                    user.updated_at,
                ],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn list_users(&self) -> Result<Vec<LocalUser>, PosError> {
        call(&self.connection, |connection| {
            let mut statement = connection.prepare(
                "SELECT id, username, name, role, is_active, created_at, updated_at
                 FROM local_users ORDER BY name, id",
            )?;
            let rows = statement.query_map([], row_to_user)?;
            rows.collect()
        })
        .await
    }

    pub async fn find_user(&self, id: &str) -> Result<Option<LocalUser>, PosError> {
        let id = id.to_owned();
        call(&self.connection, move |connection| {
            connection
                .query_row(
                    "SELECT id, username, name, role, is_active, created_at, updated_at
                     FROM local_users WHERE id = ?1",
                    params![id],
                    row_to_user,
                )
                .optional()
        })
        .await
    }

    pub async fn set_user_active(
        &self,
        id: &str,
        is_active: bool,
        updated_at: &str,
    ) -> Result<(), PosError> {
        let id = id.to_owned();
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            connection.execute(
                "UPDATE local_users SET is_active = ?2, updated_at = ?3 WHERE id = ?1",
                params![id, is_active, updated_at],
            )?;
            Ok(())
        })
        .await
    }

    /// Reconciles the local mirror with a complete server snapshot.
    ///
    /// Rows in the snapshot are upserted and missing rows are deactivated in one
    /// transaction. Rows are never deleted: queued shifts and sales keep their
    /// `user_id` reference, and `created_at` survives every refresh.
    pub async fn sync_local_users(
        &self,
        users: &[LocalUser],
        updated_at: &str,
    ) -> Result<(), PosError> {
        let users = users.to_vec();
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            let transaction = connection.transaction()?;
            for user in &users {
                transaction.execute(
                    "INSERT INTO local_users (
                        id, username, name, role, is_active, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                     ON CONFLICT (id) DO UPDATE SET
                        username = excluded.username,
                        name = excluded.name,
                        role = excluded.role,
                        is_active = excluded.is_active,
                        updated_at = excluded.updated_at",
                    params![
                        user.id,
                        user.username,
                        user.name,
                        user.role.as_str(),
                        user.is_active,
                        user.created_at,
                        updated_at,
                    ],
                )?;
            }

            // Missing rows are only deactivated. Deletes would break the
            // `user_id` references kept by queued shifts and sales. The
            // snapshot is expected to stay small: the NOT IN list consumes one
            // SQLite parameter per row, so a snapshot beyond the variable limit
            // would need chunking. `username` is UNIQUE and server usernames are
            // immutable and unique; an upsert never moves a username across ids.
            // A cross-id conflict aborts this transaction and leaves the
            // previous mirror intact.
            let sql = if users.is_empty() {
                "UPDATE local_users SET is_active = 0, updated_at = ?1
                 WHERE is_active = 1"
                    .to_owned()
            } else {
                let placeholders = std::iter::repeat_n("?", users.len())
                    .collect::<Vec<_>>()
                    .join(", ");
                format!(
                    "UPDATE local_users SET is_active = 0, updated_at = ?1
                     WHERE is_active = 1 AND id NOT IN ({placeholders})"
                )
            };
            let mut values: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(users.len() + 1);
            values.push(&updated_at);
            for user in &users {
                values.push(&user.id);
            }
            transaction.execute(&sql, values.as_slice())?;

            transaction.commit()
        })
        .await
    }
}

fn row_to_user(row: &rusqlite::Row<'_>) -> rusqlite::Result<LocalUser> {
    Ok(LocalUser {
        id: row.get(0)?,
        username: row.get(1)?,
        name: row.get(2)?,
        role: row.get(3)?,
        is_active: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repos::Repositories;
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};

    fn user(id: &str, username: &str, name: &str, role: UserRole) -> LocalUser {
        LocalUser {
            id: id.to_owned(),
            username: username.to_owned(),
            name: name.to_owned(),
            role,
            is_active: true,
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    #[tokio::test]
    async fn upserts_lists_and_deactivates_users() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .users
            .upsert_user(&user("user-2", "admin", "Admin", UserRole::Admin))
            .await
            .expect("insert admin");
        repositories
            .users
            .upsert_user(&user("user-1", "cashier", "Kasir", UserRole::Cashier))
            .await
            .expect("insert cashier");

        let users = repositories.users.list_users().await.expect("list users");
        assert_eq!(users.len(), 2);
        assert_eq!(users[0].name, "Admin");
        assert_eq!(users[1].username, "cashier");

        let mut cashier = repositories
            .users
            .find_user("user-1")
            .await
            .expect("find user")
            .expect("cashier exists");
        cashier.name = "Kasir Utama".to_owned();
        cashier.role = UserRole::Warehouse;
        cashier.updated_at = "2026-12-09T01:00:00.000Z".to_owned();
        repositories
            .users
            .upsert_user(&cashier)
            .await
            .expect("update cashier");

        let updated = repositories
            .users
            .find_user("user-1")
            .await
            .expect("find updated user")
            .expect("cashier still exists");
        assert_eq!(updated.name, "Kasir Utama");
        assert_eq!(updated.role, UserRole::Warehouse);

        repositories
            .users
            .set_user_active("user-1", false, "2026-12-09T02:00:00.000Z")
            .await
            .expect("deactivate user");

        let deactivated = repositories
            .users
            .find_user("user-1")
            .await
            .expect("find deactivated user")
            .expect("deactivated user exists");
        assert!(!deactivated.is_active);
        assert_eq!(deactivated.updated_at, "2026-12-09T02:00:00.000Z");

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn sync_upserts_snapshot_and_deactivates_missing_users() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        let old_created_at = "2026-01-01T00:00:00.000Z";

        let mut existing = user("user-1", "admin", "Admin Lama", UserRole::Admin);
        existing.created_at = old_created_at.to_owned();
        existing.updated_at = old_created_at.to_owned();
        repositories
            .users
            .upsert_user(&existing)
            .await
            .expect("seed existing user");
        repositories
            .users
            .upsert_user(&user(
                "user-stale",
                "stale",
                "Kasir Lama",
                UserRole::Cashier,
            ))
            .await
            .expect("seed stale user");

        let synced_at = "2026-12-09T03:00:00.000Z";
        let snapshot = vec![
            user("user-1", "admin", "Admin Baru", UserRole::Admin),
            user("user-2", "cashier", "Kasir Baru", UserRole::Cashier),
        ];
        repositories
            .users
            .sync_local_users(&snapshot, synced_at)
            .await
            .expect("sync users");

        let existing = repositories
            .users
            .find_user("user-1")
            .await
            .expect("find existing")
            .expect("existing user remains");
        assert_eq!(existing.name, "Admin Baru");
        assert_eq!(existing.created_at, old_created_at);
        assert_eq!(existing.updated_at, synced_at);
        assert!(existing.is_active);

        let stale = repositories
            .users
            .find_user("user-stale")
            .await
            .expect("find stale")
            .expect("stale user is retained, not deleted");
        assert!(!stale.is_active);
        assert_eq!(stale.updated_at, synced_at);

        let new_user = repositories
            .users
            .find_user("user-2")
            .await
            .expect("find new")
            .expect("new user inserted");
        assert!(new_user.is_active);
        assert_eq!(new_user.created_at, TIMESTAMP);
        assert_eq!(new_user.updated_at, synced_at);

        assert_eq!(
            repositories
                .users
                .list_users()
                .await
                .expect("list users")
                .len(),
            3,
            "reconciliation must deactivate, never delete"
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn empty_snapshot_deactivates_every_user() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        repositories
            .users
            .upsert_user(&user("user-1", "one", "Satu", UserRole::Cashier))
            .await
            .expect("seed first user");
        repositories
            .users
            .upsert_user(&user("user-2", "two", "Dua", UserRole::Admin))
            .await
            .expect("seed second user");

        repositories
            .users
            .sync_local_users(&[], "2026-12-09T04:00:00.000Z")
            .await
            .expect("sync empty snapshot");

        let users = repositories.users.list_users().await.expect("list users");
        assert_eq!(users.len(), 2, "rows are deactivated, not deleted");
        assert!(users.iter().all(|user| !user.is_active));
        assert!(
            users
                .iter()
                .all(|user| user.updated_at == "2026-12-09T04:00:00.000Z")
        );

        database.close().await.expect("close database");
    }
}
