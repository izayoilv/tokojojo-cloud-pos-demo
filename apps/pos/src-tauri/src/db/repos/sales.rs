use std::str::FromStr;

use rusqlite::{OptionalExtension, params};
use rust_decimal::Decimal;

use super::outbox::{SyncItemType, insert_pending_in};
use super::stock::{StockBalance, StockMovement, StockStatus, upsert_balance_in};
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
    pub refunded_amount: String,
    pub voided_at: Option<String>,
    pub void_reason: Option<String>,
    pub returns_json: String,
    pub mirror_refresh_pending: bool,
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
    pub server_item_id: Option<String>,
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

/// Server-authoritative return/void fields applied to the local mirror.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaleMirrorUpdate {
    pub client_order_id: String,
    pub invoice_no: Option<String>,
    pub server_received_at: Option<String>,
    pub status: SaleStatus,
    pub voided_at: Option<String>,
    pub void_reason: Option<String>,
    pub refunded_amount: String,
    pub returns_json: String,
    pub mirror_refresh_pending: bool,
    pub updated_at: String,
    /// Local `sale_items.id` to server `SaleItem.id`.
    pub item_server_ids: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SaleHistoryFilter {
    pub search: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub limit: usize,
    pub offset: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSaleDetail {
    pub sale: LocalSale,
    pub items: Vec<LocalSaleItem>,
    pub payments: Vec<LocalSalePayment>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaleHistoryPage {
    pub items: Vec<LocalSaleDetail>,
    pub total: u32,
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
            insert_write(connection, &write, true, false)
        })
        .await
    }

    pub async fn insert_sale_with_items(&self, write: &SaleWrite) -> Result<(), PosError> {
        let write = write.clone();
        call(&self.connection, move |connection| {
            insert_write(connection, &write, false, false)
        })
        .await
    }

    /// Inserts a local-first sale and applies each movement's quantity to the
    /// current STORE balance inside the same transaction.
    ///
    /// The balance is read after every movement, so two movements for the same
    /// product chain correctly and a concurrent sale can never lose an update.
    pub async fn insert_sale_with_items_and_outbox_applying_stock(
        &self,
        write: &SaleWrite,
    ) -> Result<(), PosError> {
        let write = write.clone();
        call(&self.connection, move |connection| {
            insert_write(connection, &write, true, true)
        })
        .await
    }

    /// Inserts an already-synced online sale and applies stock without an
    /// outbox row.
    pub async fn insert_sale_with_items_applying_stock(
        &self,
        write: &SaleWrite,
    ) -> Result<(), PosError> {
        let write = write.clone();
        call(&self.connection, move |connection| {
            insert_write(connection, &write, false, true)
        })
        .await
    }

    pub async fn list_sale_items(&self, sale_id: &str) -> Result<Vec<LocalSaleItem>, PosError> {
        let sale_id = sale_id.to_owned();
        call(&self.connection, move |connection| {
            load_sale_items_in(connection, &sale_id)
        })
        .await
    }

    pub async fn list_sale_payments(
        &self,
        sale_id: &str,
    ) -> Result<Vec<LocalSalePayment>, PosError> {
        let sale_id = sale_id.to_owned();
        call(&self.connection, move |connection| {
            load_sale_payments_in(connection, &sale_id)
        })
        .await
    }

    /// CASH payment amounts for completed sales in one shift, used by the
    /// offline close expected-cash rule. Partial DEBT contributes only its CASH
    /// part; DEBT is never stored as a payment method.
    /// Returns whether the shift still has SALE rows waiting in the outbox or
    /// quarantined for support.
    ///
    /// A server close would exclude those local sales from expected cash, so
    /// the command routes such shifts through the local close instead.
    pub async fn has_pending_sales_for_shift(&self, shift_id: &str) -> Result<bool, PosError> {
        let shift_id = shift_id.to_owned();
        call(&self.connection, move |connection| {
            let pending: i64 = connection.query_row(
                "SELECT EXISTS (
                    SELECT 1 FROM sync_queue q
                    JOIN sales s ON s.client_order_id = q.item_id
                    WHERE q.item_type = 'SALE'
                      AND q.status IN ('PENDING', 'BATCHED', 'QUARANTINED')
                      AND s.shift_id = ?1
                 )",
                params![shift_id],
                |row| row.get(0),
            )?;
            Ok(pending != 0)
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

    /// Applies the server's return/void answer to the local mirror.
    ///
    /// The server remains authoritative for amounts, returned quantities, and
    /// item ids; this only reproduces them so History and receipt reprints do
    /// not need a network round trip.
    pub async fn apply_mirror(&self, update: &SaleMirrorUpdate) -> Result<(), PosError> {
        let update = update.clone();
        call(&self.connection, move |connection| {
            let transaction = connection.transaction()?;
            let changed = transaction.execute(
                "UPDATE sales SET
                    invoice_no = coalesce(?2, invoice_no),
                    server_received_at = coalesce(?3, server_received_at),
                    status = ?4,
                    voided_at = ?5,
                    void_reason = ?6,
                    refunded_amount = ?7,
                    returns_json = ?8,
                    mirror_refresh_pending = ?9,
                    updated_at = ?10
                 WHERE client_order_id = ?1",
                params![
                    update.client_order_id,
                    update.invoice_no,
                    update.server_received_at,
                    update.status.as_str(),
                    update.voided_at,
                    update.void_reason,
                    update.refunded_amount,
                    update.returns_json,
                    update.mirror_refresh_pending,
                    update.updated_at,
                ],
            )?;
            if changed != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            for (local_item_id, server_item_id) in &update.item_server_ids {
                let changed = transaction.execute(
                    "UPDATE sale_items SET server_item_id = ?2
                     WHERE id = ?1 AND sale_id = ?3",
                    params![local_item_id, server_item_id, update.client_order_id],
                )?;
                if changed != 1 {
                    return Err(rusqlite::Error::QueryReturnedNoRows);
                }
            }
            transaction.commit()?;
            Ok(())
        })
        .await
    }

    /// Marks one sale for a later server mirror/stock refresh.
    pub async fn mark_mirror_refresh_pending(
        &self,
        client_order_id: &str,
        updated_at: &str,
    ) -> Result<(), PosError> {
        let client_order_id = client_order_id.to_owned();
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            let changed = connection.execute(
                "UPDATE sales SET mirror_refresh_pending = 1, updated_at = ?2
                 WHERE client_order_id = ?1",
                params![client_order_id, updated_at],
            )?;
            if changed != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            Ok(())
        })
        .await
    }

    /// Synced sales whose return/void mirror still needs a server refresh.
    pub async fn list_mirror_refresh_pending(
        &self,
        limit: i64,
    ) -> Result<Vec<LocalSale>, PosError> {
        let limit = limit.max(0);
        call(&self.connection, move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {SALE_COLUMNS}
                 FROM sales
                 WHERE mirror_refresh_pending = 1
                   AND sync_state = 'SYNCED'
                   AND server_id IS NOT NULL
                 ORDER BY updated_at, client_order_id
                 LIMIT ?1"
            ))?;
            let rows = statement.query_map(params![limit], row_to_sale)?;
            rows.collect()
        })
        .await
    }

    pub async fn get_sale(&self, client_order_id: &str) -> Result<Option<LocalSale>, PosError> {
        let client_order_id = client_order_id.to_owned();
        call(&self.connection, move |connection| {
            connection
                .query_row(
                    &format!(
                        "SELECT {SALE_COLUMNS}
                         FROM sales WHERE client_order_id = ?1"
                    ),
                    params![client_order_id],
                    row_to_sale,
                )
                .optional()
        })
        .await
    }

    /// Synced sales whose server invoice has not been fetched yet, oldest first.
    pub async fn list_synced_sales_missing_invoice(
        &self,
        limit: i64,
    ) -> Result<Vec<LocalSale>, PosError> {
        let limit = limit.max(0);
        call(&self.connection, move |connection| {
            let mut statement = connection.prepare(&format!(
                "SELECT {SALE_COLUMNS}
                 FROM sales
                 WHERE sync_state = 'SYNCED'
                   AND server_id IS NOT NULL
                   AND (invoice_no IS NULL OR invoice_no = '')
                 ORDER BY created_at, client_order_id
                 LIMIT ?1"
            ))?;
            let rows = statement.query_map(params![limit], row_to_sale)?;
            rows.collect()
        })
        .await
    }

    /// Stores the server invoice and the server receive time for one sale.
    pub async fn set_sale_invoice(
        &self,
        client_order_id: &str,
        invoice_no: &str,
        server_received_at: &str,
        updated_at: &str,
    ) -> Result<(), PosError> {
        let client_order_id = client_order_id.to_owned();
        let invoice_no = invoice_no.to_owned();
        let server_received_at = server_received_at.to_owned();
        let updated_at = updated_at.to_owned();
        call(&self.connection, move |connection| {
            let changed = connection.execute(
                "UPDATE sales SET
                    invoice_no = ?2,
                    server_received_at = ?3,
                    updated_at = ?4
                 WHERE client_order_id = ?1",
                params![client_order_id, invoice_no, server_received_at, updated_at],
            )?;
            if changed != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            Ok(())
        })
        .await
    }

    /// Lists sales newest first with their lines and payments.
    ///
    /// Search matches the local order id, invoice, customer, and cashier; the
    /// date bounds are inclusive RFC 3339 strings over `created_at`.
    pub async fn list_sales(
        &self,
        filter: &SaleHistoryFilter,
    ) -> Result<SaleHistoryPage, PosError> {
        let search = search_pattern(filter.search.as_deref());
        let from = timestamp_bound(filter.from.as_deref());
        let to = timestamp_bound(filter.to.as_deref());
        let limit = to_i64(filter.limit);
        let offset = to_i64(filter.offset);
        call(&self.connection, move |connection| {
            let total: i64 = connection.query_row(
                "SELECT count(*) FROM sales
                 WHERE (?1 IS NULL
                        OR client_order_id LIKE '%' || ?1 || '%' ESCAPE '\\'
                        OR invoice_no LIKE '%' || ?1 || '%' ESCAPE '\\'
                        OR customer_name LIKE '%' || ?1 || '%' ESCAPE '\\'
                        OR username LIKE '%' || ?1 || '%' ESCAPE '\\'
                        OR user_name LIKE '%' || ?1 || '%' ESCAPE '\\')
                   AND (?2 IS NULL OR created_at >= ?2)
                   AND (?3 IS NULL OR created_at <= ?3)",
                params![search, from, to],
                |row| row.get(0),
            )?;
            let mut statement = connection.prepare(&format!(
                "SELECT {SALE_COLUMNS}
                 FROM sales
                 WHERE (?1 IS NULL
                        OR client_order_id LIKE '%' || ?1 || '%' ESCAPE '\\'
                        OR invoice_no LIKE '%' || ?1 || '%' ESCAPE '\\'
                        OR customer_name LIKE '%' || ?1 || '%' ESCAPE '\\'
                        OR username LIKE '%' || ?1 || '%' ESCAPE '\\'
                        OR user_name LIKE '%' || ?1 || '%' ESCAPE '\\')
                   AND (?2 IS NULL OR created_at >= ?2)
                   AND (?3 IS NULL OR created_at <= ?3)
                 ORDER BY created_at DESC, client_seq DESC, client_order_id DESC
                 LIMIT ?4 OFFSET ?5"
            ))?;
            let sales = statement
                .query_map(params![search, from, to, limit, offset], row_to_sale)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let items = sales
                .into_iter()
                .map(|sale| {
                    Ok(LocalSaleDetail {
                        items: load_sale_items_in(connection, &sale.client_order_id)?,
                        payments: load_sale_payments_in(connection, &sale.client_order_id)?,
                        sale,
                    })
                })
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(SaleHistoryPage {
                items,
                total: u32::try_from(total.max(0)).unwrap_or(u32::MAX),
            })
        })
        .await
    }
}

fn load_sale_items_in(
    connection: &rusqlite::Connection,
    sale_id: &str,
) -> rusqlite::Result<Vec<LocalSaleItem>> {
    let mut statement = connection.prepare(
        "SELECT id, sale_id, line_no, product_id, product_unit_id, sku,
                product_name, unit_name, qty, qty_base, unit_price, discount,
                subtotal, server_item_id, created_at
         FROM sale_items WHERE sale_id = ?1 ORDER BY line_no",
    )?;
    let rows = statement.query_map(params![sale_id], row_to_sale_item)?;
    rows.collect()
}

fn load_sale_payments_in(
    connection: &rusqlite::Connection,
    sale_id: &str,
) -> rusqlite::Result<Vec<LocalSalePayment>> {
    let mut statement = connection.prepare(
        "SELECT id, sale_id, line_no, method, amount, cash_received, \"change\",
                payment_ref, paid_at, shift_id, received_by_user_id, created_at
         FROM sale_payments WHERE sale_id = ?1 ORDER BY line_no",
    )?;
    let rows = statement.query_map(params![sale_id], row_to_payment)?;
    rows.collect()
}

fn search_pattern(query: Option<&str>) -> Option<String> {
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

fn timestamp_bound(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn to_i64(value: usize) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn insert_write(
    connection: &mut rusqlite::Connection,
    write: &SaleWrite,
    enqueue: bool,
    apply_stock: bool,
) -> rusqlite::Result<()> {
    let transaction = connection.transaction()?;
    let sale = &write.sale;

    transaction.execute(
        "INSERT INTO sales (
            client_order_id, server_id, invoice_no, client_seq, shift_id, user_id,
            username, user_name, customer_id, customer_name, settlement, source,
            status, subtotal, discount, total_amount, refunded_amount, voided_at,
            void_reason, returns_json, mirror_refresh_pending, signature, sync_state,
            sync_error_code, sync_error_message, client_created_at, created_at,
            server_received_at, updated_at
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
            ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29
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
            sale.refunded_amount,
            sale.voided_at,
            sale.void_reason,
            sale.returns_json,
            sale.mirror_refresh_pending,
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
                unit_name, qty, qty_base, unit_price, discount, subtotal, server_item_id,
                created_at
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15
             )",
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
                item.server_item_id,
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
        let (flagged, flag_reason) = if apply_stock {
            apply_stock_movement(&transaction, movement)?
        } else {
            (movement.flagged, movement.flag_reason.clone())
        };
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
                flagged,
                flag_reason,
                movement.notes,
                movement.created_by_user_id,
                movement.created_at,
            ],
        )?;
    }

    if !apply_stock {
        for balance in &write.balances {
            upsert_balance_in(&transaction, balance)?;
        }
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

fn apply_stock_movement(
    transaction: &rusqlite::Transaction<'_>,
    movement: &StockMovement,
) -> rusqlite::Result<(bool, Option<String>)> {
    let current = transaction
        .query_row(
            "SELECT product_id, location, qty, min_qty, status, is_negative, updated_at
             FROM stock_balances WHERE product_id = ?1 AND location = ?2",
            params![movement.product_id, movement.location.as_str()],
            |row| Ok((row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?)),
        )
        .optional()?;
    let (current_qty, min_qty) = match current {
        Some((qty, min_qty)) => (decimal_from_text(&qty)?, min_qty),
        None => (Decimal::ZERO, None),
    };
    let movement_qty = decimal_from_text(&movement.qty_change)?;
    let next = if movement_qty.is_sign_negative() {
        current_qty
            .checked_sub(movement_qty.abs())
            .ok_or_else(stock_quantity_overflow)?
    } else {
        current_qty
            .checked_add(movement_qty)
            .ok_or_else(stock_quantity_overflow)?
    };
    let status = if next <= Decimal::ZERO {
        StockStatus::Out
    } else if min_qty
        .as_deref()
        .map(|min| decimal_from_text(min).map(|min| next <= min))
        .transpose()?
        .unwrap_or(false)
    {
        StockStatus::Low
    } else {
        StockStatus::Ok
    };

    upsert_balance_in(
        transaction,
        &StockBalance {
            product_id: movement.product_id.clone(),
            location: movement.location,
            qty: next.normalize().to_string(),
            min_qty,
            status,
            is_negative: next < Decimal::ZERO,
            updated_at: movement.created_at.clone(),
        },
    )?;

    if next < Decimal::ZERO {
        Ok((true, Some("NEGATIVE_STOCK".to_owned())))
    } else {
        Ok((false, None))
    }
}

fn decimal_from_text(value: &str) -> rusqlite::Result<Decimal> {
    Decimal::from_str(value).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}

fn stock_quantity_overflow() -> rusqlite::Error {
    rusqlite::Error::ToSqlConversionFailure(Box::new(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        "stock quantity overflowed a decimal",
    )))
}

fn row_to_sale_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<LocalSaleItem> {
    Ok(LocalSaleItem {
        id: row.get(0)?,
        sale_id: row.get(1)?,
        line_no: row.get(2)?,
        product_id: row.get(3)?,
        product_unit_id: row.get(4)?,
        sku: row.get(5)?,
        product_name: row.get(6)?,
        unit_name: row.get(7)?,
        qty: row.get(8)?,
        qty_base: row.get(9)?,
        unit_price: row.get(10)?,
        discount: row.get(11)?,
        subtotal: row.get(12)?,
        server_item_id: row.get(13)?,
        created_at: row.get(14)?,
    })
}

fn row_to_payment(row: &rusqlite::Row<'_>) -> rusqlite::Result<LocalSalePayment> {
    Ok(LocalSalePayment {
        id: row.get(0)?,
        sale_id: row.get(1)?,
        line_no: row.get(2)?,
        method: row.get(3)?,
        amount: row.get(4)?,
        cash_received: row.get(5)?,
        change: row.get(6)?,
        payment_ref: row.get(7)?,
        paid_at: row.get(8)?,
        shift_id: row.get(9)?,
        received_by_user_id: row.get(10)?,
        created_at: row.get(11)?,
    })
}

const SALE_COLUMNS: &str = "client_order_id, server_id, invoice_no, client_seq, shift_id,
    user_id, username, user_name, customer_id, customer_name, settlement, source,
    status, subtotal, discount, total_amount, refunded_amount, voided_at, void_reason,
    returns_json, mirror_refresh_pending, signature, sync_state, sync_error_code,
    sync_error_message, client_created_at, created_at, server_received_at, updated_at";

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
        refunded_amount: row.get(16)?,
        voided_at: row.get(17)?,
        void_reason: row.get(18)?,
        returns_json: row.get(19)?,
        mirror_refresh_pending: row.get(20)?,
        signature: row.get(21)?,
        sync_state: row.get(22)?,
        sync_error_code: row.get(23)?,
        sync_error_message: row.get(24)?,
        client_created_at: row.get(25)?,
        created_at: row.get(26)?,
        server_received_at: row.get(27)?,
        updated_at: row.get(28)?,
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
            refunded_amount: "0".to_owned(),
            voided_at: None,
            void_reason: None,
            returns_json: "[]".to_owned(),
            mirror_refresh_pending: false,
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
            server_item_id: None,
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
    async fn detects_pending_sales_for_a_shift() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        setup(&database).await;
        let repositories = Repositories::new(&database);
        repositories
            .sales
            .insert_sale_with_items_and_outbox(&write(1))
            .await
            .expect("insert queued sale");

        assert!(
            repositories
                .sales
                .has_pending_sales_for_shift("shift-1")
                .await
                .expect("pending sales"),
            "a PENDING SALE row belongs to the shift"
        );
        assert!(
            !repositories
                .sales
                .has_pending_sales_for_shift("shift-other")
                .await
                .expect("other shift"),
            "other shifts must not match"
        );

        set_queue_status(&database, "sale-1", "BATCHED").await;
        assert!(
            repositories
                .sales
                .has_pending_sales_for_shift("shift-1")
                .await
                .expect("batched sales"),
            "an in-flight BATCHED sale still blocks the server close"
        );

        set_queue_status(&database, "sale-1", "SYNCED").await;
        assert!(
            !repositories
                .sales
                .has_pending_sales_for_shift("shift-1")
                .await
                .expect("synced sales")
        );

        database.close().await.expect("close database");
    }

    async fn set_queue_status(database: &crate::db::PosDatabase, item_id: &str, status: &str) {
        let item_id = item_id.to_owned();
        let status = status.to_owned();
        database
            .connection()
            .call(move |connection| {
                connection.execute(
                    "UPDATE sync_queue SET status = ?1 WHERE item_id = ?2",
                    rusqlite::params![status, item_id],
                )
            })
            .await
            .expect("set queue status");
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

    fn applying_write(client_order_id: &str, client_seq: i64, qty_change: &str) -> SaleWrite {
        let mut write = write(client_seq);
        write.sale.client_order_id = client_order_id.to_owned();
        write.sale.client_seq = client_seq;
        for (index, item) in write.items.iter_mut().enumerate() {
            item.id = format!("{client_order_id}-item-{}", index + 1);
            item.sale_id = client_order_id.to_owned();
        }
        for (index, payment) in write.payments.iter_mut().enumerate() {
            payment.id = format!("{client_order_id}-payment-{}", index + 1);
            payment.sale_id = client_order_id.to_owned();
        }
        write.movements = vec![StockMovement {
            id: format!("{client_order_id}-movement-1"),
            sale_id: Some(client_order_id.to_owned()),
            reference_id: Some(client_order_id.to_owned()),
            qty_change: qty_change.to_owned(),
            ..movement("movement-1", qty_change)
        }];
        write.balances.clear();
        write
    }

    #[tokio::test]
    async fn applying_stock_reads_the_current_balance_inside_the_transaction() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        setup(&database).await;
        let repositories = Repositories::new(&database);

        repositories
            .sales
            .insert_sale_with_items_and_outbox_applying_stock(&applying_write(
                "sale-stock",
                1,
                "-2",
            ))
            .await
            .expect("insert sale with stock");

        let balance = repositories
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("get balance")
            .expect("balance");
        assert_eq!(balance.qty, "8");
        assert_eq!(balance.status, StockStatus::Ok);
        assert!(!balance.is_negative);

        let movement: (i64, Option<String>) =
            crate::db::repos::call(database.connection(), |connection| {
                connection.query_row(
                    "SELECT flagged, flag_reason FROM stock_movements WHERE sale_id = 'sale-stock'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
            })
            .await
            .expect("read movement");
        assert_eq!(movement, (0, None));

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn applying_stock_marks_negative_balances_and_movements() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        setup(&database).await;
        let repositories = Repositories::new(&database);

        repositories
            .sales
            .insert_sale_with_items_and_outbox_applying_stock(&applying_write(
                "sale-negative",
                1,
                "-12",
            ))
            .await
            .expect("insert negative sale");

        let balance = repositories
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("get balance")
            .expect("balance");
        assert_eq!(balance.qty, "-2");
        assert_eq!(balance.status, StockStatus::Out);
        assert!(balance.is_negative);

        let movement: (i64, Option<String>) =
            crate::db::repos::call(database.connection(), |connection| {
                connection.query_row(
                    "SELECT flagged, flag_reason FROM stock_movements WHERE sale_id = 'sale-negative'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
            })
            .await
            .expect("read movement");
        assert_eq!(movement, (1, Some("NEGATIVE_STOCK".to_owned())));

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn concurrent_sales_apply_both_decrements() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        setup(&database).await;
        let repositories = Repositories::new(&database);
        let left_write = applying_write("sale-left", 1, "-1");
        let right_write = applying_write("sale-right", 2, "-1");
        let left = repositories
            .sales
            .insert_sale_with_items_and_outbox_applying_stock(&left_write);
        let right = repositories
            .sales
            .insert_sale_with_items_and_outbox_applying_stock(&right_write);
        let (left, right) = tokio::join!(left, right);
        left.expect("left sale");
        right.expect("right sale");

        let balance = repositories
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("get balance")
            .expect("balance");
        assert_eq!(balance.qty, "8");
        assert_eq!(
            count_rows(&database, "sales").await,
            2,
            "both concurrent sales persist"
        );

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn applying_stock_rolls_back_when_the_outbox_insert_fails() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        setup(&database).await;
        let repositories = Repositories::new(&database);
        repositories
            .outbox
            .insert_outbox_item(&NewOutboxItem {
                item_type: SyncItemType::Sale,
                item_id: "sale-rollback".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed conflicting outbox item");

        repositories
            .sales
            .insert_sale_with_items_and_outbox_applying_stock(&applying_write(
                "sale-rollback",
                1,
                "-2",
            ))
            .await
            .expect_err("duplicate outbox item");

        let balance = repositories
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("get balance")
            .expect("balance");
        assert_eq!(
            balance.qty, "10",
            "the stock update rolls back with the sale"
        );
        assert_eq!(count_rows(&database, "sales").await, 0);

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn applying_stock_overflow_returns_an_error_without_panicking() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        setup(&database).await;
        let repositories = Repositories::new(&database);
        let huge = "70000000000000000000000000000";
        repositories
            .stock
            .set_stock_balance(&StockBalance {
                qty: huge.to_owned(),
                status: StockStatus::Ok,
                ..balance(huge)
            })
            .await
            .expect("seed huge balance");

        let error = repositories
            .sales
            .insert_sale_with_items_and_outbox_applying_stock(&applying_write(
                "sale-overflow",
                1,
                huge,
            ))
            .await
            .expect_err("stock overflow");

        assert_eq!(error.code, crate::error::DB_QUERY_FAILED);
        let stored = repositories
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("get balance")
            .expect("balance");
        assert_eq!(stored.qty, huge, "the overflowed transaction rolls back");
        assert_eq!(count_rows(&database, "sales").await, 0);
        assert_eq!(count_rows(&database, "stock_movements").await, 0);

        database.close().await.expect("close database");
    }

    #[tokio::test]
    async fn reads_sale_items_and_payments_in_line_order() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        setup(&database).await;
        let repositories = Repositories::new(&database);
        repositories
            .sales
            .insert_sale_with_items_and_outbox(&write(1))
            .await
            .expect("insert sale");

        let items = repositories
            .sales
            .list_sale_items("sale-1")
            .await
            .expect("list items");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].line_no, 1);
        assert_eq!(items[1].line_no, 2);

        let payments = repositories
            .sales
            .list_sale_payments("sale-1")
            .await
            .expect("list payments");
        assert_eq!(payments.len(), 1);
        assert_eq!(payments[0].method, PaymentMethod::Cash);
        assert_eq!(payments[0].amount, "10000");

        database.close().await.expect("close database");
    }

    fn history_write(
        order_id: &str,
        client_seq: i64,
        created_at: &str,
        invoice_no: Option<&str>,
        customer_name: Option<&str>,
    ) -> SaleWrite {
        let mut sale = sale(client_seq);
        sale.client_order_id = order_id.to_owned();
        sale.invoice_no = invoice_no.map(str::to_owned);
        sale.customer_name = customer_name.map(str::to_owned);
        sale.client_created_at = created_at.to_owned();
        sale.created_at = created_at.to_owned();
        let mut first = item(&format!("{order_id}-item-1"), 1);
        first.sale_id = order_id.to_owned();
        let mut second = item(&format!("{order_id}-item-2"), 2);
        second.sale_id = order_id.to_owned();
        let mut payment = payment();
        payment.id = format!("{order_id}-payment-1");
        payment.sale_id = order_id.to_owned();
        SaleWrite {
            sale,
            items: vec![first, second],
            payments: vec![payment],
            movements: vec![],
            balances: vec![],
        }
    }

    #[tokio::test]
    async fn lists_history_with_search_date_paging_and_children() {
        let (_directory, path) = temp_db();
        let database = open_migrated(&path).await;
        setup(&database).await;
        let repositories = Repositories::new(&database);
        for write in [
            history_write(
                "sale-early",
                1,
                "2026-12-09T08:00:00.000Z",
                Some("INV-1"),
                Some("Budi"),
            ),
            history_write(
                "sale-middle",
                2,
                "2026-12-09T09:00:00.000Z",
                Some("INV-2"),
                Some("Siti"),
            ),
            history_write(
                "sale-late",
                3,
                "2026-12-09T10:00:00.000Z",
                None,
                Some("Budi"),
            ),
        ] {
            repositories
                .sales
                .insert_sale_with_items(&write)
                .await
                .expect("insert history sale");
        }

        let all = repositories
            .sales
            .list_sales(&SaleHistoryFilter {
                limit: 10,
                ..SaleHistoryFilter::default()
            })
            .await
            .expect("list all history");
        assert_eq!(all.total, 3);
        let ids: Vec<&str> = all
            .items
            .iter()
            .map(|detail| detail.sale.client_order_id.as_str())
            .collect();
        assert_eq!(ids, ["sale-late", "sale-middle", "sale-early"]);
        assert_eq!(all.items[0].items.len(), 2);
        assert_eq!(all.items[0].payments.len(), 1);

        let searched = repositories
            .sales
            .list_sales(&SaleHistoryFilter {
                search: Some("budi".to_owned()),
                limit: 10,
                ..SaleHistoryFilter::default()
            })
            .await
            .expect("search history");
        assert_eq!(searched.total, 2);
        assert_eq!(
            searched
                .items
                .iter()
                .map(|detail| detail.sale.client_order_id.as_str())
                .collect::<Vec<_>>(),
            ["sale-late", "sale-early"]
        );

        let dated = repositories
            .sales
            .list_sales(&SaleHistoryFilter {
                from: Some("2026-12-09T09:00:00.000Z".to_owned()),
                limit: 10,
                ..SaleHistoryFilter::default()
            })
            .await
            .expect("date history");
        assert_eq!(dated.total, 2);

        let page = repositories
            .sales
            .list_sales(&SaleHistoryFilter {
                limit: 1,
                offset: 1,
                ..SaleHistoryFilter::default()
            })
            .await
            .expect("page history");
        assert_eq!(page.total, 3);
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].sale.client_order_id, "sale-middle");

        database.close().await.expect("close database");
    }
}
