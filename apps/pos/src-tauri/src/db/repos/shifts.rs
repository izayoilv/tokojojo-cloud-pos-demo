use std::str::FromStr;

use rusqlite::{OptionalExtension, params};
use rust_decimal::Decimal;

use super::outbox::requeue_in;
use super::{SyncState, call};
use crate::db::PosDatabase;
use crate::error::PosError;

db_enum! {
    pub enum ShiftStatus {
        Open => "OPEN",
        Closed => "CLOSED",
    }
}

db_enum! {
    pub enum ShiftSource {
        Online => "ONLINE",
        Offline => "OFFLINE",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalShift {
    pub client_shift_id: String,
    pub server_id: Option<String>,
    pub user_id: String,
    pub username: String,
    pub user_name: String,
    pub status: ShiftStatus,
    pub source: ShiftSource,
    pub opening_cash: String,
    pub expected_cash: Option<String>,
    pub actual_cash: Option<String>,
    pub opened_at: String,
    pub opened_at_client: Option<String>,
    pub closed_at: Option<String>,
    pub closed_at_client: Option<String>,
    pub sync_state: SyncState,
    pub sync_error_code: Option<String>,
    pub sync_error_message: Option<String>,
    pub server_received_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

pub struct ShiftsRepository {
    connection: tokio_rusqlite::Connection,
}

impl ShiftsRepository {
    pub fn new(database: &PosDatabase) -> Self {
        Self {
            connection: database.connection().clone(),
        }
    }

    /// Persists a server-side shift mirror without touching the outbox.
    pub async fn save_shift(&self, shift: &LocalShift) -> Result<(), PosError> {
        let shift = shift.clone();
        call(&self.connection, move |connection| {
            upsert_shift_in(connection, &shift)
        })
        .await
    }

    /// Inserts an offline shift and queues it for sync in one transaction.
    pub async fn open_local_shift(&self, shift: &LocalShift) -> Result<(), PosError> {
        let shift = shift.clone();
        call(&self.connection, move |connection| {
            let transaction = connection.transaction()?;
            insert_shift(&transaction, &shift)?;
            requeue_in(
                &transaction,
                super::outbox::SyncItemType::Shift,
                &shift.client_shift_id,
                &shift.created_at,
                &shift.updated_at,
            )?;
            transaction.commit()?;
            Ok(())
        })
        .await
    }

    /// Updates an offline shift and keeps it queued for sync in one transaction.
    pub async fn close_local_shift(&self, shift: &LocalShift) -> Result<(), PosError> {
        let shift = shift.clone();
        call(&self.connection, move |connection| {
            let transaction = connection.transaction()?;
            let changed = update_shift(&transaction, &shift)?;
            if changed != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            requeue_in(
                &transaction,
                super::outbox::SyncItemType::Shift,
                &shift.client_shift_id,
                &shift.created_at,
                &shift.updated_at,
            )?;
            transaction.commit()?;
            Ok(())
        })
        .await
    }

    /// Closes an OPEN local shift and computes expected cash atomically.
    ///
    /// The returned expected cash is `opening_cash + CASH payments of completed
    /// sales in the shift`, summed with checked `Decimal` inside the same
    /// transaction that writes the close and requeues the SHIFT item. A stale
    /// or absent `expected_cash` on `shift` is ignored.
    pub async fn close_local_shift_computing_cash(
        &self,
        shift: &LocalShift,
    ) -> Result<String, PosError> {
        let shift = shift.clone();
        call(&self.connection, move |connection| {
            // IMMEDIATE locks the write before the cash read, so a sale cannot
            // commit between the expected-cash sum and the close write.
            let transaction =
                connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let opening_cash: Option<String> = transaction
                .query_row(
                    "SELECT opening_cash FROM shifts
                     WHERE client_shift_id = ?1 AND status = 'OPEN'",
                    params![shift.client_shift_id],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(opening_cash) = opening_cash else {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            };
            let expected_cash =
                expected_cash_in(&transaction, &shift.client_shift_id, &opening_cash)?;
            let changed = transaction.execute(
                "UPDATE shifts SET
                    status = 'CLOSED',
                    expected_cash = ?2,
                    actual_cash = ?3,
                    closed_at = ?4,
                    closed_at_client = ?5,
                    sync_state = 'PENDING',
                    sync_error_code = NULL,
                    sync_error_message = NULL,
                    updated_at = ?6
                 WHERE client_shift_id = ?1 AND status = 'OPEN'",
                params![
                    &shift.client_shift_id,
                    &expected_cash,
                    &shift.actual_cash,
                    &shift.closed_at,
                    &shift.closed_at_client,
                    &shift.updated_at,
                ],
            )?;
            if changed != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            requeue_in(
                &transaction,
                super::outbox::SyncItemType::Shift,
                &shift.client_shift_id,
                &shift.created_at,
                &shift.updated_at,
            )?;
            transaction.commit()?;
            Ok(expected_cash)
        })
        .await
    }

    pub async fn current_shift(&self, user_id: &str) -> Result<Option<LocalShift>, PosError> {
        let user_id = user_id.to_owned();
        call(&self.connection, move |connection| {
            connection
                .query_row(
                    &format!(
                        "SELECT {} FROM shifts WHERE user_id = ?1 AND status = 'OPEN'",
                        SHIFT_COLUMNS
                    ),
                    params![user_id],
                    row_to_shift,
                )
                .optional()
        })
        .await
    }

    pub async fn get_shift(&self, client_shift_id: &str) -> Result<Option<LocalShift>, PosError> {
        let client_shift_id = client_shift_id.to_owned();
        call(&self.connection, move |connection| {
            connection
                .query_row(
                    &format!(
                        "SELECT {} FROM shifts WHERE client_shift_id = ?1",
                        SHIFT_COLUMNS
                    ),
                    params![client_shift_id],
                    row_to_shift,
                )
                .optional()
        })
        .await
    }

    /// Finds a shift by the server id.
    ///
    /// Synced offline shifts keep their offline `client_shift_id`, so the
    /// server id is the only stable identity for a refresh.
    pub async fn get_shift_by_server_id(
        &self,
        server_id: &str,
    ) -> Result<Option<LocalShift>, PosError> {
        let server_id = server_id.to_owned();
        call(&self.connection, move |connection| {
            connection
                .query_row(
                    &format!("SELECT {} FROM shifts WHERE server_id = ?1", SHIFT_COLUMNS),
                    params![server_id],
                    row_to_shift,
                )
                .optional()
        })
        .await
    }
}

const SHIFT_COLUMNS: &str = "client_shift_id, server_id, user_id, username, user_name, status,
     source, opening_cash, expected_cash, actual_cash, opened_at, opened_at_client,
     closed_at, closed_at_client, sync_state, sync_error_code, sync_error_message,
     server_received_at, created_at, updated_at";

/// Sums opening cash and the CASH part of completed sales for one shift.
///
/// Only `CASH` payment rows contribute; partial DEBT contributes its CASH part
/// and DEBT is never a payment method. The sum uses checked `Decimal`.
fn expected_cash_in(
    connection: &rusqlite::Connection,
    shift_id: &str,
    opening_cash: &str,
) -> rusqlite::Result<String> {
    let mut total = decimal_amount("opening cash", opening_cash)?;
    if total < Decimal::ZERO {
        return Err(conversion_error(
            "stored opening cash must not be negative".to_owned(),
        ));
    }
    let mut statement = connection.prepare(
        "SELECT p.amount FROM sale_payments p
         JOIN sales s ON s.client_order_id = p.sale_id
         WHERE s.shift_id = ?1
           AND s.status = 'COMPLETED'
           AND p.method = 'CASH'
         ORDER BY s.client_seq, p.line_no",
    )?;
    let rows = statement.query_map(params![shift_id], |row| row.get::<_, String>(0))?;
    for raw in rows {
        let amount = decimal_amount("payment amount", &raw?)?;
        total = total.checked_add(amount).ok_or_else(|| {
            conversion_error("the stored expected cash sum overflowed".to_owned())
        })?;
    }
    Ok(crate::sales::totals::money_string(total))
}

fn decimal_amount(label: &str, value: &str) -> rusqlite::Result<Decimal> {
    Decimal::from_str(value)
        .map_err(|error| conversion_error(format!("stored {label} is not a decimal: {error}")))
}

fn conversion_error(message: String) -> rusqlite::Error {
    rusqlite::Error::ToSqlConversionFailure(Box::new(std::io::Error::other(message)))
}

fn upsert_shift_in(connection: &rusqlite::Connection, shift: &LocalShift) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO shifts (
            client_shift_id, server_id, user_id, username, user_name, status, source,
            opening_cash, expected_cash, actual_cash, opened_at, opened_at_client,
            closed_at, closed_at_client, sync_state, sync_error_code, sync_error_message,
            server_received_at, created_at, updated_at
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
            ?17, ?18, ?19, ?20
         )
         ON CONFLICT (client_shift_id) DO UPDATE SET
            server_id = excluded.server_id,
            user_id = excluded.user_id,
            username = excluded.username,
            user_name = excluded.user_name,
            status = excluded.status,
            source = excluded.source,
            opening_cash = excluded.opening_cash,
            expected_cash = excluded.expected_cash,
            actual_cash = excluded.actual_cash,
            opened_at = excluded.opened_at,
            opened_at_client = excluded.opened_at_client,
            closed_at = excluded.closed_at,
            closed_at_client = excluded.closed_at_client,
            sync_state = excluded.sync_state,
            sync_error_code = excluded.sync_error_code,
            sync_error_message = excluded.sync_error_message,
            server_received_at = excluded.server_received_at,
            updated_at = excluded.updated_at",
        params![
            shift.client_shift_id,
            shift.server_id,
            shift.user_id,
            shift.username,
            shift.user_name,
            shift.status.as_str(),
            shift.source.as_str(),
            shift.opening_cash,
            shift.expected_cash,
            shift.actual_cash,
            shift.opened_at,
            shift.opened_at_client,
            shift.closed_at,
            shift.closed_at_client,
            shift.sync_state.as_str(),
            shift.sync_error_code,
            shift.sync_error_message,
            shift.server_received_at,
            shift.created_at,
            shift.updated_at,
        ],
    )?;
    Ok(())
}

fn insert_shift(connection: &rusqlite::Connection, shift: &LocalShift) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO shifts (
            client_shift_id, server_id, user_id, username, user_name, status, source,
            opening_cash, expected_cash, actual_cash, opened_at, opened_at_client,
            closed_at, closed_at_client, sync_state, sync_error_code, sync_error_message,
            server_received_at, created_at, updated_at
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
            ?17, ?18, ?19, ?20
         )",
        params![
            shift.client_shift_id,
            shift.server_id,
            shift.user_id,
            shift.username,
            shift.user_name,
            shift.status.as_str(),
            shift.source.as_str(),
            shift.opening_cash,
            shift.expected_cash,
            shift.actual_cash,
            shift.opened_at,
            shift.opened_at_client,
            shift.closed_at,
            shift.closed_at_client,
            shift.sync_state.as_str(),
            shift.sync_error_code,
            shift.sync_error_message,
            shift.server_received_at,
            shift.created_at,
            shift.updated_at,
        ],
    )?;
    Ok(())
}

fn update_shift(connection: &rusqlite::Connection, shift: &LocalShift) -> rusqlite::Result<usize> {
    connection.execute(
        "UPDATE shifts SET
            server_id = ?2,
            user_id = ?3,
            username = ?4,
            user_name = ?5,
            status = ?6,
            source = ?7,
            opening_cash = ?8,
            expected_cash = ?9,
            actual_cash = ?10,
            opened_at = ?11,
            opened_at_client = ?12,
            closed_at = ?13,
            closed_at_client = ?14,
            sync_state = ?15,
            sync_error_code = ?16,
            sync_error_message = ?17,
            server_received_at = ?18,
            updated_at = ?19
         WHERE client_shift_id = ?1",
        params![
            shift.client_shift_id,
            shift.server_id,
            shift.user_id,
            shift.username,
            shift.user_name,
            shift.status.as_str(),
            shift.source.as_str(),
            shift.opening_cash,
            shift.expected_cash,
            shift.actual_cash,
            shift.opened_at,
            shift.opened_at_client,
            shift.closed_at,
            shift.closed_at_client,
            shift.sync_state.as_str(),
            shift.sync_error_code,
            shift.sync_error_message,
            shift.server_received_at,
            shift.updated_at,
        ],
    )
}

fn row_to_shift(row: &rusqlite::Row<'_>) -> rusqlite::Result<LocalShift> {
    Ok(LocalShift {
        client_shift_id: row.get(0)?,
        server_id: row.get(1)?,
        user_id: row.get(2)?,
        username: row.get(3)?,
        user_name: row.get(4)?,
        status: row.get(5)?,
        source: row.get(6)?,
        opening_cash: row.get(7)?,
        expected_cash: row.get(8)?,
        actual_cash: row.get(9)?,
        opened_at: row.get(10)?,
        opened_at_client: row.get(11)?,
        closed_at: row.get(12)?,
        closed_at_client: row.get(13)?,
        sync_state: row.get(14)?,
        sync_error_code: row.get(15)?,
        sync_error_message: row.get(16)?,
        server_received_at: row.get(17)?,
        created_at: row.get(18)?,
        updated_at: row.get(19)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repos::Repositories;
    use crate::db::repos::outbox::SyncItemType;
    use crate::db::repos::sales::{
        LocalSale, LocalSalePayment, PaymentMethod, SaleSettlement, SaleSource, SaleStatus,
        SaleWrite,
    };
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, seed_catalog, temp_db};

    fn shift(id: &str, user_id: &str) -> LocalShift {
        LocalShift {
            client_shift_id: id.to_owned(),
            server_id: None,
            user_id: user_id.to_owned(),
            username: "cashier".to_owned(),
            user_name: "Kasir".to_owned(),
            status: ShiftStatus::Open,
            source: ShiftSource::Offline,
            opening_cash: "100000".to_owned(),
            expected_cash: None,
            actual_cash: None,
            opened_at: TIMESTAMP.to_owned(),
            opened_at_client: Some(TIMESTAMP.to_owned()),
            closed_at: None,
            closed_at_client: None,
            sync_state: SyncState::Pending,
            sync_error_code: None,
            sync_error_message: None,
            server_received_at: None,
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    #[tokio::test]
    async fn opens_and_closes_local_shift_with_outbox_round_trip() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        seed_catalog(&database).await;
        let repositories = Repositories::new(&database);

        repositories
            .shifts
            .open_local_shift(&shift("shift-1", "user-1"))
            .await
            .expect("open local shift");

        let open = repositories
            .shifts
            .current_shift("user-1")
            .await
            .expect("current shift")
            .expect("open shift exists");
        assert_eq!(open.client_shift_id, "shift-1");
        assert_eq!(open.status, ShiftStatus::Open);
        assert_eq!(open.opening_cash, "100000");

        let queued = repositories
            .outbox
            .list_pending(10)
            .await
            .expect("list pending");
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].item_type, SyncItemType::Shift);
        assert_eq!(queued[0].item_id, "shift-1");

        let duplicate = repositories
            .shifts
            .open_local_shift(&shift("shift-2", "user-1"))
            .await;
        assert!(
            duplicate.is_err(),
            "a second open shift for the same user must fail"
        );

        repositories
            .shifts
            .open_local_shift(&shift("shift-3", "user-2"))
            .await
            .expect("open shift for another user");

        let mut closed = open;
        closed.status = ShiftStatus::Closed;
        closed.expected_cash = Some("250000".to_owned());
        closed.actual_cash = Some("249000".to_owned());
        closed.closed_at = Some("2026-12-09T08:00:00.000Z".to_owned());
        closed.closed_at_client = Some("2026-12-09T08:00:00.000Z".to_owned());
        closed.updated_at = "2026-12-09T08:00:00.000Z".to_owned();
        repositories
            .shifts
            .close_local_shift(&closed)
            .await
            .expect("close local shift");

        let stored = repositories
            .shifts
            .get_shift("shift-1")
            .await
            .expect("get shift")
            .expect("closed shift exists");
        assert_eq!(stored.status, ShiftStatus::Closed);
        assert_eq!(stored.expected_cash.as_deref(), Some("250000"));
        assert_eq!(stored.actual_cash.as_deref(), Some("249000"));
        assert_eq!(
            stored.closed_at.as_deref(),
            Some("2026-12-09T08:00:00.000Z")
        );
        assert_eq!(stored.sync_state, SyncState::Pending);

        assert!(
            repositories
                .shifts
                .current_shift("user-1")
                .await
                .expect("current shift after close")
                .is_none()
        );

        let queued = repositories
            .outbox
            .list_pending(10)
            .await
            .expect("list pending after close");
        assert_eq!(queued.len(), 2, "both shifts stay queued once");
        assert_eq!(queued[0].item_id, "shift-1");
        assert_eq!(queued[1].item_id, "shift-3");

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn saves_online_shift_mirror_without_outbox() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        let mut online = shift("shift-online", "user-1");
        online.server_id = Some("server-shift-1".to_owned());
        online.source = ShiftSource::Online;
        online.sync_state = SyncState::Synced;
        online.server_received_at = Some(TIMESTAMP.to_owned());
        repositories
            .shifts
            .save_shift(&online)
            .await
            .expect("save online shift");

        assert_eq!(
            repositories
                .outbox
                .pending_count()
                .await
                .expect("pending count"),
            0
        );
        let stored = repositories
            .shifts
            .get_shift("shift-online")
            .await
            .expect("get online shift")
            .expect("online shift exists");
        assert_eq!(stored.server_id.as_deref(), Some("server-shift-1"));
        assert_eq!(stored.source, ShiftSource::Online);
        assert_eq!(stored.sync_state, SyncState::Synced);

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn gets_a_shift_by_server_id() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);

        let mut online = shift("shift-online", "user-1");
        online.server_id = Some("server-shift-1".to_owned());
        online.source = ShiftSource::Online;
        online.sync_state = SyncState::Synced;
        repositories
            .shifts
            .save_shift(&online)
            .await
            .expect("save online shift");

        let found = repositories
            .shifts
            .get_shift_by_server_id("server-shift-1")
            .await
            .expect("get by server id")
            .expect("shift exists");
        assert_eq!(found.client_shift_id, "shift-online");
        assert_eq!(found.server_id.as_deref(), Some("server-shift-1"));
        assert!(
            repositories
                .shifts
                .get_shift_by_server_id("missing-server-id")
                .await
                .expect("missing server id")
                .is_none()
        );

        database.close().await.expect("close database");
    }

    fn sale_write(
        order_id: &str,
        client_seq: i64,
        settlement: SaleSettlement,
        cash: Option<&str>,
    ) -> SaleWrite {
        let created_at = TIMESTAMP.to_owned();
        let payments = cash
            .map(|amount| {
                vec![LocalSalePayment {
                    id: format!("{order_id}-payment-1"),
                    sale_id: order_id.to_owned(),
                    line_no: 1,
                    method: PaymentMethod::Cash,
                    amount: amount.to_owned(),
                    cash_received: Some(amount.to_owned()),
                    change: Some("0".to_owned()),
                    payment_ref: None,
                    paid_at: created_at.clone(),
                    shift_id: Some("shift-1".to_owned()),
                    received_by_user_id: Some("user-1".to_owned()),
                    created_at: created_at.clone(),
                }]
            })
            .unwrap_or_default();
        SaleWrite {
            sale: LocalSale {
                client_order_id: order_id.to_owned(),
                server_id: None,
                invoice_no: None,
                client_seq,
                shift_id: "shift-1".to_owned(),
                user_id: "user-1".to_owned(),
                username: "cashier".to_owned(),
                user_name: "Kasir".to_owned(),
                customer_id: (settlement == SaleSettlement::Debt).then(|| "customer-1".to_owned()),
                customer_name: (settlement == SaleSettlement::Debt).then(|| "Sari".to_owned()),
                settlement,
                source: SaleSource::Offline,
                status: SaleStatus::Completed,
                subtotal: "10000".to_owned(),
                discount: "0".to_owned(),
                total_amount: "10000".to_owned(),
                refunded_amount: "0".to_owned(),
                voided_at: None,
                void_reason: None,
                returns_json: "[]".to_owned(),
                mirror_refresh_pending: false,
                signature: Some("v1:key-1:signature".to_owned()),
                sync_state: SyncState::Pending,
                sync_error_code: None,
                sync_error_message: None,
                client_created_at: created_at.clone(),
                created_at: created_at.clone(),
                server_received_at: None,
                updated_at: created_at.clone(),
            },
            items: vec![],
            payments,
            movements: vec![],
            balances: vec![],
        }
    }

    #[tokio::test]
    async fn close_computing_cash_ignores_stale_expected_and_requeues_atomically() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        repositories
            .shifts
            .open_local_shift(&shift("shift-1", "user-1"))
            .await
            .expect("open shift");
        repositories
            .customers
            .upsert_customer(&crate::db::repos::customers::Customer {
                id: "customer-1".to_owned(),
                name: "Sari".to_owned(),
                phone: None,
                address: None,
                notes: None,
                is_active: true,
                outstanding_receivable: "0".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed customer");
        repositories
            .sales
            .insert_sale_with_items_and_outbox(&sale_write(
                "sale-cash",
                1,
                SaleSettlement::Cash,
                Some("5000"),
            ))
            .await
            .expect("cash sale");
        repositories
            .sales
            .insert_sale_with_items_and_outbox(&sale_write(
                "sale-partial-debt",
                2,
                SaleSettlement::Debt,
                Some("3000"),
            ))
            .await
            .expect("partial debt sale");
        repositories
            .sales
            .insert_sale_with_items_and_outbox(&sale_write(
                "sale-full-debt",
                3,
                SaleSettlement::Debt,
                None,
            ))
            .await
            .expect("full debt sale");

        let mut closed = shift("shift-1", "user-1");
        closed.status = ShiftStatus::Closed;
        closed.expected_cash = Some("1".to_owned());
        closed.actual_cash = Some("108000".to_owned());
        closed.closed_at = Some(TIMESTAMP.to_owned());
        closed.closed_at_client = Some(TIMESTAMP.to_owned());
        closed.updated_at = TIMESTAMP.to_owned();

        let expected = repositories
            .shifts
            .close_local_shift_computing_cash(&closed)
            .await
            .expect("close shift");
        assert_eq!(
            expected, "108000",
            "opening 100000 + cash 5000 + partial-debt cash 3000; DEBT ignored"
        );

        let stored = repositories
            .shifts
            .get_shift("shift-1")
            .await
            .expect("get shift")
            .expect("closed shift");
        assert_eq!(stored.status, ShiftStatus::Closed);
        assert_eq!(stored.expected_cash.as_deref(), Some("108000"));
        assert_eq!(stored.actual_cash.as_deref(), Some("108000"));
        assert_eq!(stored.closed_at.as_deref(), Some(TIMESTAMP));
        assert_eq!(stored.sync_state, SyncState::Pending);
        let queue = repositories.outbox.list_pending(10).await.expect("queue");
        assert_eq!(
            queue
                .iter()
                .filter(|item| {
                    item.item_type == SyncItemType::Shift && item.item_id == "shift-1"
                })
                .count(),
            1,
            "the close keeps exactly one queued SHIFT item"
        );
        assert_eq!(
            queue
                .iter()
                .filter(|item| item.item_type == SyncItemType::Sale)
                .count(),
            3,
            "SALE rows are untouched"
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn close_computing_cash_rolls_back_the_update_when_requeue_fails() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        repositories
            .shifts
            .open_local_shift(&shift("shift-1", "user-1"))
            .await
            .expect("open shift");
        database
            .connection()
            .call(|connection| {
                connection.execute_batch(
                    "CREATE TRIGGER fail_shift_requeue
                     BEFORE UPDATE ON sync_queue
                     WHEN OLD.item_type = 'SHIFT'
                     BEGIN
                         SELECT RAISE(ABORT, 'requeue blocked');
                     END;",
                )
            })
            .await
            .expect("seed failing trigger");

        let mut closed = shift("shift-1", "user-1");
        closed.status = ShiftStatus::Closed;
        closed.expected_cash = Some("100000".to_owned());
        closed.actual_cash = Some("100000".to_owned());
        closed.closed_at = Some(TIMESTAMP.to_owned());
        closed.closed_at_client = Some(TIMESTAMP.to_owned());
        let error = repositories
            .shifts
            .close_local_shift_computing_cash(&closed)
            .await
            .expect_err("requeue failure must fail the close");
        assert_eq!(error.code, crate::error::DB_QUERY_FAILED);

        let stored = repositories
            .shifts
            .get_shift("shift-1")
            .await
            .expect("get shift")
            .expect("open shift remains");
        assert_eq!(
            stored.status,
            ShiftStatus::Open,
            "the close update rolls back with the failed requeue"
        );
        assert_eq!(stored.expected_cash, None);
        assert_eq!(stored.actual_cash, None);
        assert_eq!(stored.closed_at, None);
        assert_eq!(stored.sync_state, SyncState::Pending);

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn close_computing_cash_rejects_a_row_that_is_no_longer_open() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        repositories
            .shifts
            .open_local_shift(&shift("shift-1", "user-1"))
            .await
            .expect("open shift");
        let mut closed = shift("shift-1", "user-1");
        closed.status = ShiftStatus::Closed;
        closed.actual_cash = Some("100000".to_owned());
        closed.closed_at = Some(TIMESTAMP.to_owned());
        closed.closed_at_client = Some(TIMESTAMP.to_owned());
        repositories
            .shifts
            .close_local_shift_computing_cash(&closed)
            .await
            .expect("first close");
        let pending_after_first = repositories.outbox.pending_count().await.expect("pending");

        let error = repositories
            .shifts
            .close_local_shift_computing_cash(&closed)
            .await
            .expect_err("second close must fail");
        assert_eq!(error.code, crate::error::DB_QUERY_FAILED);
        let stored = repositories
            .shifts
            .get_shift("shift-1")
            .await
            .expect("get shift")
            .expect("closed shift");
        assert_eq!(stored.status, ShiftStatus::Closed);
        assert_eq!(
            repositories
                .outbox
                .pending_count()
                .await
                .expect("pending after failed close"),
            pending_after_first,
            "a failed second close must not requeue or mutate rows"
        );

        database.close().await.expect("close database");
    }
}
