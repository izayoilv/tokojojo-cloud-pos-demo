use rusqlite::{OptionalExtension, params};

use super::outbox::{SyncItemType, insert_pending_in};
use super::stock::{StockBalance, StockMovement, upsert_balance_in};
use super::{SyncState, call};
use crate::db::PosDatabase;
use crate::error::PosError;

db_enum! {
    pub enum PaymentMethod {
        Cash => "CASH",
        Qris => "QRIS",
        Transfer => "TRANSFER",
        Debit => "DEBIT",
    }
}

db_enum! {
    pub enum SaleSettlement {
        Cash => "CASH",
        Qris => "QRIS",
        Transfer => "TRANSFER",
        Debit => "DEBIT",
        Debt => "DEBT",
        Mixed => "MIXED",
    }
}

db_enum! {
    pub enum SaleSource {
        Online => "ONLINE",
        Offline => "OFFLINE",
        Grace => "GRACE",
    }
}

db_enum! {
    pub enum SaleStatus {
        Completed => "COMPLETED",
        Voided => "VOIDED",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSale {
    pub client_order_id: String,
    pub server_id: Option<String>,
    pub invoice_no: Option<String>,
    pub client_seq: i64,
    pub shift_id: String,
    pub user_id: String,
    pub username: String,
    pub user_name: String,
    pub customer_id: Option<String>,
    pub customer_name: Option<String>,
    pub settlement: SaleSettlement,
    pub source: SaleSource,
    pub status: SaleStatus,
    pub subtotal: String,
    pub discount: String,
    pub total_amount: String,
    pub signature: Option<String>,
    pub sync_state: SyncState,
    pub sync_error_code: Option<String>,
    pub sync_error_message: Option<String>,
    pub client_created_at: String,
    pub created_at: String,
    pub server_received_at: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSaleItem {
    pub id: String,
    pub sale_id: String,
    pub line_no: i64,
    pub product_id: String,
    pub product_unit_id: String,
    pub sku: String,
    pub product_name: String,
    pub unit_name: String,
    pub qty: String,
    pub qty_base: String,
    pub unit_price: String,
    pub discount: String,
    pub subtotal: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSalePayment {
    pub id: String,
    pub sale_id: String,
    pub line_no: i64,
    pub method: PaymentMethod,
    pub amount: String,
    pub cash_received: Option<String>,
    pub change: Option<String>,
    pub payment_ref: Option<String>,
    pub paid_at: String,
    pub shift_id: Option<String>,
    pub received_by_user_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaleWrite {
    pub sale: LocalSale,
    pub items: Vec<LocalSaleItem>,
    pub payments: Vec<LocalSalePayment>,
    pub movements: Vec<StockMovement>,
    pub balances: Vec<StockBalance>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaleSyncUpdate {
    pub client_order_id: String,
    pub server_id: String,
    pub invoice_no: Option<String>,
    pub server_received_at: Option<String>,
    pub updated_at: String,
}

pub struct SalesRepository {
    connection: tokio_rusqlite::Connection,
}

impl SalesRepository {
    pub fn new(database: &PosDatabase) -> Self {
        Self {
            connection: database.connection().clone(),
        }
    }

    pub async fn insert_sale_with_items_and_outbox(
        &self,
        write: &SaleWrite,
    ) -> Result<(), PosError> {
        let write = write.clone();
        call(&self.connection, move |connection| {
            insert_write(connection, &write, true)
        })
        .await
    }

    pub async fn insert_sale_with_items(&self, write: &SaleWrite) -> Result<(), PosError> {
        let write = write.clone();
        call(&self.connection, move |connection| {
            insert_write(connection, &write, false)
        })
        .await
    }

    pub async fn mark_sale_synced(&self, update: &SaleSyncUpdate) -> Result<(), PosError> {
        let update = update.clone();
        call(&self.connection, move |connection| {
            let transaction = connection.transaction()?;
            let changed = transaction.execute(
                "UPDATE sales SET
                    server_id = ?2,
                    invoice_no = ?3,
                    sync_state = 'SYNCED',
                    sync_error_code = NULL,
                    sync_error_message = NULL,
                    server_received_at = ?4,
                    updated_at = ?5
                 WHERE client_order_id = ?1",
                params![
                    update.client_order_id,
                    update.server_id,
                    update.invoice_no,
                    update.server_received_at,
                    update.updated_at,
                ],
            )?;
            if changed != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            transaction.execute(
                "UPDATE sync_queue SET
                    status = 'SYNCED',
                    next_attempt_at = NULL,
                    last_attempt_at = ?2,
                    last_error_code = NULL,
                    last_error_message = NULL,
                    updated_at = ?2
                 WHERE item_type = 'SALE' AND item_id = ?1",
                params![update.client_order_id, update.updated_at],
            )?;
            transaction.commit()?;
            Ok(())
        })
        .await
    }

    pub async fn get_sale(&self, client_order_id: &str) -> Result<Option<LocalSale>, PosError> {
        let client_order_id = client_order_id.to_owned();
        call(&self.connection, move |connection| {
            connection
                .query_row(
                    "SELECT client_order_id, server_id, invoice_no, client_seq, shift_id,
                            user_id, username, user_name, customer_id, customer_name,
                            settlement, source, status, subtotal, discount, total_amount,
                            signature, sync_state, sync_error_code, sync_error_message,
                            client_created_at, created_at, server_received_at, updated_at
                     FROM sales WHERE client_order_id = ?1",
                    params![client_order_id],
                    row_to_sale,
                )
                .optional()
        })
        .await
    }
}

fn insert_write(
    connection: &mut rusqlite::Connection,
    write: &SaleWrite,
    enqueue: bool,
) -> rusqlite::Result<()> {
    let transaction = connection.transaction()?;
    let sale = &write.sale;

    transaction.execute(
        "INSERT INTO sales (
            client_order_id, server_id, invoice_no, client_seq, shift_id, user_id,
            username, user_name, customer_id, customer_name, settlement, source,
            status, subtotal, discount, total_amount, signature, sync_state,
            sync_error_code, sync_error_message, client_created_at, created_at,
            server_received_at, updated_at
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
            ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24
         )",
        params![
            sale.client_order_id,
            sale.server_id,
            sale.invoice_no,
            sale.client_seq,
            sale.shift_id,
            sale.user_id,
            sale.username,
            sale.user_name,
            sale.customer_id,
            sale.customer_name,
            sale.settlement.as_str(),
            sale.source.as_str(),
            sale.status.as_str(),
            sale.subtotal,
            sale.discount,
            sale.total_amount,
            sale.signature,
            sale.sync_state.as_str(),
            sale.sync_error_code,
            sale.sync_error_message,
            sale.client_created_at,
            sale.created_at,
            sale.server_received_at,
            sale.updated_at,
        ],
    )?;

    for item in &write.items {
        transaction.execute(
            "INSERT INTO sale_items (
                id, sale_id, line_no, product_id, product_unit_id, sku, product_name,
                unit_name, qty, qty_base, unit_price, discount, subtotal, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                item.id,
                item.sale_id,
                item.line_no,
                item.product_id,
                item.product_unit_id,
                item.sku,
                item.product_name,
                item.unit_name,
                item.qty,
                item.qty_base,
                item.unit_price,
                item.discount,
                item.subtotal,
                item.created_at,
            ],
        )?;
    }

    for payment in &write.payments {
        transaction.execute(
            "INSERT INTO sale_payments (
                id, sale_id, line_no, method, amount, cash_received, \"change\",
                payment_ref, paid_at, shift_id, received_by_user_id, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                payment.id,
                payment.sale_id,
                payment.line_no,
                payment.method.as_str(),
                payment.amount,
                payment.cash_received,
                payment.change,
                payment.payment_ref,
                payment.paid_at,
                payment.shift_id,
                payment.received_by_user_id,
                payment.created_at,
            ],
        )?;
    }

    for movement in &write.movements {
        transaction.execute(
            "INSERT INTO stock_movements (
                id, sale_id, product_id, location, movement_type, qty_change,
                reference_type, reference_id, flagged, flag_reason, notes,
                created_by_user_id, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                movement.id,
                movement.sale_id,
                movement.product_id,
                movement.location.as_str(),
                movement.movement_type.as_str(),
                movement.qty_change,
                movement.reference_type.as_str(),
                movement.reference_id,
                movement.flagged,
                movement.flag_reason,
                movement.notes,
                movement.created_by_user_id,
                movement.created_at,
            ],
        )?;
    }

    for balance in &write.balances {
        upsert_balance_in(&transaction, balance)?;
    }

    if enqueue {
        insert_pending_in(
            &transaction,
            SyncItemType::Sale,
            &sale.client_order_id,
            &sale.created_at,
            &sale.updated_at,
        )?;
    }

    transaction.commit()?;
    Ok(())
}

fn row_to_sale(row: &rusqlite::Row<'_>) -> rusqlite::Result<LocalSale> {
    Ok(LocalSale {
        client_order_id: row.get(0)?,
        server_id: row.get(1)?,
        invoice_no: row.get(2)?,
        client_seq: row.get(3)?,
        shift_id: row.get(4)?,
        user_id: row.get(5)?,
        username: row.get(6)?,
        user_name: row.get(7)?,
        customer_id: row.get(8)?,
        customer_name: row.get(9)?,
        settlement: row.get(10)?,
        source: row.get(11)?,
        status: row.get(12)?,
        subtotal: row.get(13)?,
        discount: row.get(14)?,
        total_amount: row.get(15)?,
        signature: row.get(16)?,
        sync_state: row.get(17)?,
        sync_error_code: row.get(18)?,
        sync_error_message: row.get(19)?,
        client_created_at: row.get(20)?,
        created_at: row.get(21)?,
        server_received_at: row.get(22)?,
        updated_at: row.get(23)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::PosDatabase;
    use crate::db::repos::Repositories;
    use crate::db::repos::outbox::{NewOutboxItem, SyncItemType};
    use crate::db::repos::shifts::{LocalShift, ShiftSource, ShiftStatus};
    use crate::db::repos::stock::{
        MovementType, ReferenceType, StockLocation, StockMovement, StockStatus,
    };
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, seed_catalog, temp_db};

    async fn count_rows(database: &PosDatabase, table: &'static str) -> i64 {
        database
            .connection()
            .call(move |connection| {
                connection.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
            })
            .await
            .expect("count rows")
    }

    fn shift() -> LocalShift {
        LocalShift {
            client_shift_id: "shift-1".to_owned(),
            server_id: None,
            user_id: "user-1".to_owned(),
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

    fn sale(client_seq: i64) -> LocalSale {
        LocalSale {
            client_order_id: "sale-1".to_owned(),
            server_id: None,
            invoice_no: None,
            client_seq,
            shift_id: "shift-1".to_owned(),
            user_id: "user-1".to_owned(),
            username: "cashier".to_owned(),
            user_name: "Kasir".to_owned(),
            customer_id: None,
            customer_name: None,
            settlement: SaleSettlement::Cash,
            source: SaleSource::Offline,
            status: SaleStatus::Completed,
            subtotal: "10000".to_owned(),
            discount: "0".to_owned(),
            total_amount: "10000".to_owned(),
            signature: Some("v1:key-1:signature".to_owned()),
            sync_state: SyncState::Pending,
            sync_error_code: None,
            sync_error_message: None,
            client_created_at: TIMESTAMP.to_owned(),
            created_at: TIMESTAMP.to_owned(),
            server_received_at: None,
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn item(id: &str, line_no: i64) -> LocalSaleItem {
        LocalSaleItem {
            id: id.to_owned(),
            sale_id: "sale-1".to_owned(),
            line_no,
            product_id: "product-1".to_owned(),
            product_unit_id: "unit-1".to_owned(),
            sku: "SKU-1".to_owned(),
            product_name: "Teh".to_owned(),
            unit_name: "pcs".to_owned(),
            qty: "1".to_owned(),
            qty_base: "1".to_owned(),
            unit_price: "5000".to_owned(),
            discount: "0".to_owned(),
            subtotal: "5000".to_owned(),
            created_at: TIMESTAMP.to_owned(),
        }
    }

    fn payment() -> LocalSalePayment {
        LocalSalePayment {
            id: "payment-1".to_owned(),
            sale_id: "sale-1".to_owned(),
            line_no: 1,
            method: PaymentMethod::Cash,
            amount: "10000".to_owned(),
            cash_received: Some("10000".to_owned()),
            change: Some("0".to_owned()),
            payment_ref: None,
            paid_at: TIMESTAMP.to_owned(),
            shift_id: Some("shift-1".to_owned()),
            received_by_user_id: Some("user-1".to_owned()),
            created_at: TIMESTAMP.to_owned(),
        }
    }

    fn movement(id: &str, qty_change: &str) -> StockMovement {
        StockMovement {
            id: id.to_owned(),
            sale_id: Some("sale-1".to_owned()),
            product_id: "product-1".to_owned(),
            location: StockLocation::Store,
            movement_type: MovementType::Sale,
            qty_change: qty_change.to_owned(),
            reference_type: ReferenceType::Sale,
            reference_id: Some("sale-1".to_owned()),
            flagged: false,
            flag_reason: None,
            notes: None,
            created_by_user_id: Some("user-1".to_owned()),
            created_at: TIMESTAMP.to_owned(),
        }
    }

    fn balance(qty: &str) -> StockBalance {
        StockBalance {
            product_id: "product-1".to_owned(),
            location: StockLocation::Store,
            qty: qty.to_owned(),
            min_qty: Some("2".to_owned()),
            status: StockStatus::Ok,
            is_negative: false,
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn write(client_seq: i64) -> SaleWrite {
        SaleWrite {
            sale: sale(client_seq),
            items: vec![item("item-1", 1), item("item-2", 2)],
            payments: vec![payment()],
            movements: vec![movement("movement-1", "-2")],
            balances: vec![balance("8")],
        }
    }

    async fn setup(database: &PosDatabase) {
        seed_catalog(database).await;
        let repositories = Repositories::new(database);
        repositories
            .stock
            .set_stock_balance(&balance("10"))
            .await
            .expect("seed balance");
        repositories
            .shifts
            .save_shift(&shift())
            .await
            .expect("save shift");
    }

    #[tokio::test]
    async fn inserts_sale_items_payments_movement_balance_and_outbox_atomically() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        setup(&database).await;
        let repositories = Repositories::new(&database);

        let client_seq = repositories
            .meta
            .next_client_seq(TIMESTAMP)
            .await
            .expect("allocate client sequence");
        repositories
            .meta
            .next_client_seq(TIMESTAMP)
            .await
            .expect("allocate a second sequence");

        repositories
            .sales
            .insert_sale_with_items_and_outbox(&write(client_seq))
            .await
            .expect("insert sale transaction");

        let stored = repositories
            .sales
            .get_sale("sale-1")
            .await
            .expect("get sale")
            .expect("sale exists");
        assert_eq!(stored.client_seq, client_seq);
        assert_eq!(stored.sync_state, SyncState::Pending);
        assert_eq!(stored.signature.as_deref(), Some("v1:key-1:signature"));

        assert_eq!(count_rows(&database, "sale_items").await, 2);
        assert_eq!(count_rows(&database, "sale_payments").await, 1);
        assert_eq!(count_rows(&database, "stock_movements").await, 1);

        let queued = repositories
            .outbox
            .list_pending(10)
            .await
            .expect("list outbox");
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].item_type, SyncItemType::Sale);
        assert_eq!(queued[0].item_id, "sale-1");

        let stored_balance = repositories
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("get balance")
            .expect("balance exists");
        assert_eq!(stored_balance.qty, "8");

        repositories
            .sales
            .mark_sale_synced(&SaleSyncUpdate {
                client_order_id: "sale-1".to_owned(),
                server_id: "server-sale-1".to_owned(),
                invoice_no: Some("INV-0001".to_owned()),
                server_received_at: Some("2026-12-09T09:00:00.000Z".to_owned()),
                updated_at: "2026-12-09T09:00:00.000Z".to_owned(),
            })
            .await
            .expect("mark sale synced");

        let synced = repositories
            .sales
            .get_sale("sale-1")
            .await
            .expect("get synced sale")
            .expect("synced sale exists");
        assert_eq!(synced.sync_state, SyncState::Synced);
        assert_eq!(synced.server_id.as_deref(), Some("server-sale-1"));
        assert_eq!(synced.invoice_no.as_deref(), Some("INV-0001"));
        assert_eq!(
            synced.server_received_at.as_deref(),
            Some("2026-12-09T09:00:00.000Z")
        );
        assert_eq!(
            repositories
                .outbox
                .pending_count()
                .await
                .expect("pending count"),
            0
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn forced_write_error_rolls_back_every_row() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        setup(&database).await;
        let repositories = Repositories::new(&database);

        repositories
            .outbox
            .insert_outbox_item(&NewOutboxItem {
                item_type: SyncItemType::Sale,
                item_id: "sale-1".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed conflicting outbox item");

        let error = repositories
            .sales
            .insert_sale_with_items_and_outbox(&write(1))
            .await
            .expect_err("duplicate outbox item must fail the whole transaction");
        assert_eq!(error.code, crate::error::DB_QUERY_FAILED);

        assert!(
            repositories
                .sales
                .get_sale("sale-1")
                .await
                .expect("get rolled back sale")
                .is_none()
        );
        assert_eq!(count_rows(&database, "sale_items").await, 0);
        assert_eq!(count_rows(&database, "sale_payments").await, 0);
        assert_eq!(count_rows(&database, "stock_movements").await, 0);
        let pending = repositories
            .outbox
            .list_pending(10)
            .await
            .expect("list pending");
        assert_eq!(pending.len(), 1, "only the pre-existing queue row remains");
        assert_eq!(pending[0].item_id, "sale-1");
        assert_eq!(
            repositories
                .stock
                .get_stock_balance("product-1", StockLocation::Store)
                .await
                .expect("get balance")
                .expect("balance exists")
                .qty,
            "10",
            "the stock balance must roll back with the sale"
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn inserts_already_synced_sale_without_outbox() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        setup(&database).await;
        let repositories = Repositories::new(&database);

        let mut write = write(1);
        write.sale.sync_state = SyncState::Synced;
        write.sale.server_id = Some("server-sale-1".to_owned());
        write.sale.invoice_no = Some("INV-0001".to_owned());
        write.sale.server_received_at = Some(TIMESTAMP.to_owned());
        repositories
            .sales
            .insert_sale_with_items(&write)
            .await
            .expect("insert online sale");

        assert_eq!(
            repositories
                .outbox
                .pending_count()
                .await
                .expect("pending count"),
            0,
            "online sales must not enter the outbox"
        );

        database.close().await.expect("close database");
    }
}
