//! Printable receipt model built from the local sale mirror.
//!
//! The receipt is data only: it carries the stable local number, the server
//! invoice when known, a settings snapshot, and everything the system print
//! dialog needs. The webview calls `window.print()`; no OS printer or ESC/POS
//! transport is involved here.

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::api::error::NOT_FOUND;
use crate::catalog::{ReceiptSettings, StoreSettings, load_receipt_settings, load_store_settings};
use crate::db::PosDatabase;
use crate::db::repos::Repositories;
use crate::db::repos::SyncState;
use crate::db::repos::sales::{
    LocalSale, LocalSaleItem, LocalSalePayment, PaymentMethod, SaleSettlement, SaleSource,
    SaleStatus,
};
use crate::error::{DB_QUERY_FAILED, PosError};
use crate::ipc::dto::{
    PaymentMethod as PaymentMethodView, SaleSettlement as SaleSettlementView,
    SaleSource as SaleSourceView, SaleStatus as SaleStatusView, SyncState as SyncStateView,
};
use crate::printing::{PaperSize, PrintDocument};
use crate::sales::totals::money_string;

/// Snapshot of the cached receipt settings taken when the receipt is built.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct ReceiptSettingsSnapshot {
    pub paper_size: PaperSize,
    pub show_price: bool,
    pub footer_text: Option<String>,
    pub auto_print: bool,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct ReceiptItem {
    pub name: String,
    pub qty: String,
    pub unit: String,
    /// Hidden when `receiptSettings.showPrice` is false.
    pub unit_price: Option<String>,
    /// Hidden when `receiptSettings.showPrice` is false.
    pub discount: Option<String>,
    /// Hidden when `receiptSettings.showPrice` is false.
    pub subtotal: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct ReceiptPayment {
    pub method: PaymentMethodView,
    pub amount: String,
    pub cash_received: Option<String>,
    pub change: Option<String>,
    pub reference: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct Receipt {
    /// Stable local number: `POS-<client_seq>` for the stored sale.
    pub local_no: String,
    /// Server invoice after sync; `None` while the sale is pending.
    pub invoice_no: Option<String>,
    pub store: Option<StoreSettings>,
    pub receipt_settings: ReceiptSettingsSnapshot,
    pub items: Vec<ReceiptItem>,
    pub payments: Vec<ReceiptPayment>,
    pub subtotal: String,
    pub discount: String,
    pub total_amount: String,
    pub refunded_amount: String,
    pub paid: String,
    pub change: String,
    /// Receivable remainder for `DEBT` settlements only: `total - paid`.
    pub outstanding: Option<String>,
    pub settlement: SaleSettlementView,
    pub source: SaleSourceView,
    pub status: SaleStatusView,
    pub sync_state: SyncStateView,
    pub customer_name: Option<String>,
    pub cashier_name: String,
    pub client_created_at: String,
    pub created_at: String,
    pub server_received_at: Option<String>,
}

/// Receipt plus the self-contained print document for the system dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct ReceiptPrintView {
    pub receipt: Receipt,
    pub document: PrintDocument,
}

pub struct ReceiptService;

impl ReceiptService {
    /// Builds the printable receipt from the stored sale mirror.
    ///
    /// The local number uses `sales.client_seq`, which never changes, so a
    /// reprint after sync still shows the same `POS-<seq>` number while the
    /// server invoice becomes available.
    pub async fn for_sale(
        database: &PosDatabase,
        client_order_id: &str,
    ) -> Result<Receipt, PosError> {
        let repositories = Repositories::new(database);
        let sale = repositories
            .sales
            .get_sale(client_order_id)
            .await?
            .ok_or_else(|| {
                PosError::new(NOT_FOUND, format!("sale {client_order_id:?} was not found"))
            })?;
        let items = repositories.sales.list_sale_items(client_order_id).await?;
        let payments = repositories
            .sales
            .list_sale_payments(client_order_id)
            .await?;
        let store = load_store_settings(database).await?;
        let receipt_settings = load_receipt_settings(database).await?;
        build_receipt(sale, items, payments, store, receipt_settings)
    }
}

fn build_receipt(
    sale: LocalSale,
    items: Vec<LocalSaleItem>,
    payments: Vec<LocalSalePayment>,
    store: Option<StoreSettings>,
    receipt_settings: Option<ReceiptSettings>,
) -> Result<Receipt, PosError> {
    let settings = ReceiptSettingsSnapshot::from_cached(receipt_settings);
    let show_price = settings.show_price;
    let total = decimal_value(&sale.total_amount, "total_amount")?;
    let paid = sum_payment_amounts(&payments)?;
    let change = sum_payment_changes(&payments)?;
    let outstanding = if sale.settlement == SaleSettlement::Debt {
        Some(money_string(total.checked_sub(paid).ok_or_else(|| {
            PosError::new(DB_QUERY_FAILED, "stored sale outstanding overflowed")
        })?))
    } else {
        None
    };

    Ok(Receipt {
        local_no: format!("POS-{}", sale.client_seq),
        invoice_no: sale.invoice_no,
        store,
        receipt_settings: settings,
        items: items
            .into_iter()
            .map(|item| ReceiptItem {
                name: item.product_name,
                qty: item.qty,
                unit: item.unit_name,
                unit_price: show_price.then_some(item.unit_price),
                discount: show_price.then_some(item.discount),
                subtotal: show_price.then_some(item.subtotal),
            })
            .collect(),
        payments: payments
            .into_iter()
            .map(|payment| ReceiptPayment {
                method: payment_method_view(payment.method),
                amount: payment.amount,
                cash_received: payment.cash_received,
                change: payment.change,
                reference: payment.payment_ref,
            })
            .collect(),
        subtotal: sale.subtotal,
        discount: sale.discount,
        total_amount: sale.total_amount,
        refunded_amount: sale.refunded_amount,
        paid: money_string(paid),
        change: money_string(change),
        outstanding,
        settlement: sale_settlement_view(sale.settlement),
        source: sale_source_view(sale.source),
        status: sale_status_view(sale.status),
        sync_state: sync_state_view(sale.sync_state),
        customer_name: sale.customer_name,
        cashier_name: sale.user_name,
        client_created_at: sale.client_created_at,
        created_at: sale.created_at,
        server_received_at: sale.server_received_at,
    })
}

impl ReceiptSettingsSnapshot {
    fn from_cached(cached: Option<ReceiptSettings>) -> Self {
        match cached {
            Some(settings) => Self {
                paper_size: PaperSize::from_setting(&settings.paper_size),
                show_price: settings.show_price,
                footer_text: settings.footer_text,
                auto_print: settings.auto_print,
                updated_at: Some(settings.updated_at),
            },
            None => Self {
                paper_size: PaperSize::Mm80,
                show_price: true,
                footer_text: None,
                auto_print: false,
                updated_at: None,
            },
        }
    }
}

fn decimal_value(value: &str, label: &str) -> Result<Decimal, PosError> {
    value.parse::<Decimal>().map_err(|error| {
        PosError::new(
            DB_QUERY_FAILED,
            format!("stored {label} is not a decimal: {error}"),
        )
    })
}

fn sum_payment_amounts(payments: &[LocalSalePayment]) -> Result<Decimal, PosError> {
    payments.iter().try_fold(Decimal::ZERO, |sum, payment| {
        let amount = decimal_value(&payment.amount, "payment amount")?;
        sum.checked_add(amount)
            .ok_or_else(|| PosError::new(DB_QUERY_FAILED, "stored payment sum overflowed"))
    })
}

fn sum_payment_changes(payments: &[LocalSalePayment]) -> Result<Decimal, PosError> {
    payments.iter().try_fold(Decimal::ZERO, |sum, payment| {
        let change = match payment.change.as_deref() {
            Some(change) => decimal_value(change, "payment change")?,
            None => Decimal::ZERO,
        };
        sum.checked_add(change)
            .ok_or_else(|| PosError::new(DB_QUERY_FAILED, "stored change sum overflowed"))
    })
}

fn sale_settlement_view(value: SaleSettlement) -> SaleSettlementView {
    match value {
        SaleSettlement::Cash => SaleSettlementView::Cash,
        SaleSettlement::Qris => SaleSettlementView::Qris,
        SaleSettlement::Debit => SaleSettlementView::Debit,
        SaleSettlement::Transfer => SaleSettlementView::Transfer,
        SaleSettlement::Debt => SaleSettlementView::Debt,
        SaleSettlement::Mixed => SaleSettlementView::Mixed,
    }
}

fn sale_source_view(value: SaleSource) -> SaleSourceView {
    match value {
        SaleSource::Online => SaleSourceView::Online,
        SaleSource::Offline => SaleSourceView::Offline,
        SaleSource::Grace => SaleSourceView::Grace,
    }
}

fn sale_status_view(value: SaleStatus) -> SaleStatusView {
    match value {
        SaleStatus::Completed => SaleStatusView::Completed,
        SaleStatus::Voided => SaleStatusView::Voided,
    }
}

fn sync_state_view(value: SyncState) -> SyncStateView {
    match value {
        SyncState::Pending => SyncStateView::Pending,
        SyncState::Synced => SyncStateView::Synced,
        SyncState::Quarantined => SyncStateView::Quarantined,
    }
}

fn payment_method_view(value: PaymentMethod) -> PaymentMethodView {
    match value {
        PaymentMethod::Cash => PaymentMethodView::Cash,
        PaymentMethod::Qris => PaymentMethodView::Qris,
        PaymentMethod::Debit => PaymentMethodView::Debit,
        PaymentMethod::Transfer => PaymentMethodView::Transfer,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::error::NOT_FOUND;
    use crate::catalog::{RECEIPT_SETTINGS_KEY, STORE_SETTINGS_KEY};
    use crate::db::PosDatabase;
    use crate::db::repos::Repositories;
    use crate::db::repos::SyncState;
    use crate::db::repos::customers::Customer;
    use crate::db::repos::sales::{
        LocalSale, LocalSaleItem, LocalSalePayment, PaymentMethod, SaleSettlement, SaleSource,
        SaleStatus, SaleSyncUpdate, SaleWrite,
    };
    use crate::db::repos::shifts::{LocalShift, ShiftSource, ShiftStatus};
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};
    use crate::printing::{PaperSize, ReceiptPrinter, SystemDialogPrinter};

    const SALE_ID: &str = "sale-1";
    const SHIFT_ID: &str = "shift-1";
    const RECEIPT_TIME: &str = "2026-12-10T10:00:00.000Z";

    struct Fixture {
        _directory: tempfile::TempDir,
        database: PosDatabase,
    }

    impl Fixture {
        async fn shutdown(self) {
            let _ = self.database.close().await;
        }
    }

    fn store_settings() -> StoreSettings {
        StoreSettings {
            store_name: "Toko Jojo".to_owned(),
            tagline: Some("Segar setiap hari".to_owned()),
            address: Some("Jl. Mawar 1".to_owned()),
            city: Some("Bandung".to_owned()),
            phone: Some("0811000111".to_owned()),
            npwp: Some("123456789".to_owned()),
            default_location: "STORE".to_owned(),
            low_stock_guidance: None,
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn receipt_settings(show_price: bool, paper_size: &str, auto_print: bool) -> ReceiptSettings {
        ReceiptSettings {
            paper_size: paper_size.to_owned(),
            show_price,
            footer_text: Some("Terima kasih".to_owned()),
            auto_print,
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn shift() -> LocalShift {
        LocalShift {
            client_shift_id: SHIFT_ID.to_owned(),
            server_id: Some("server-shift-1".to_owned()),
            user_id: "user-1".to_owned(),
            username: "kasir".to_owned(),
            user_name: "Budi".to_owned(),
            status: ShiftStatus::Open,
            source: ShiftSource::Online,
            opening_cash: "100000".to_owned(),
            expected_cash: None,
            actual_cash: None,
            opened_at: RECEIPT_TIME.to_owned(),
            opened_at_client: None,
            closed_at: None,
            closed_at_client: None,
            sync_state: SyncState::Synced,
            sync_error_code: None,
            sync_error_message: None,
            server_received_at: Some(TIMESTAMP.to_owned()),
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn customer() -> Customer {
        Customer {
            id: "customer-1".to_owned(),
            name: "Sari".to_owned(),
            phone: None,
            address: None,
            notes: None,
            is_active: true,
            outstanding_receivable: "0".to_owned(),
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn sale(
        client_seq: i64,
        settlement: SaleSettlement,
        source: SaleSource,
        subtotal: &str,
        discount: &str,
        total_amount: &str,
    ) -> LocalSale {
        LocalSale {
            client_order_id: SALE_ID.to_owned(),
            server_id: None,
            invoice_no: None,
            client_seq,
            shift_id: SHIFT_ID.to_owned(),
            user_id: "user-1".to_owned(),
            username: "kasir".to_owned(),
            user_name: "Budi".to_owned(),
            customer_id: None,
            customer_name: None,
            settlement,
            source,
            status: SaleStatus::Completed,
            subtotal: subtotal.to_owned(),
            discount: discount.to_owned(),
            total_amount: total_amount.to_owned(),
            refunded_amount: "0".to_owned(),
            voided_at: None,
            void_reason: None,
            returns_json: "[]".to_owned(),
            mirror_refresh_pending: false,
            signature: Some("device-signature-secret".to_owned()),
            sync_state: SyncState::Pending,
            sync_error_code: None,
            sync_error_message: None,
            client_created_at: RECEIPT_TIME.to_owned(),
            created_at: RECEIPT_TIME.to_owned(),
            server_received_at: None,
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn item(
        line_no: i64,
        name: &str,
        qty: &str,
        unit: &str,
        unit_price: &str,
        discount: &str,
        subtotal: &str,
    ) -> LocalSaleItem {
        LocalSaleItem {
            id: format!("item-{line_no}"),
            sale_id: SALE_ID.to_owned(),
            line_no,
            product_id: format!("product-{line_no}"),
            product_unit_id: format!("unit-{line_no}"),
            sku: format!("SKU-{line_no}"),
            product_name: name.to_owned(),
            unit_name: unit.to_owned(),
            qty: qty.to_owned(),
            qty_base: qty.to_owned(),
            unit_price: unit_price.to_owned(),
            discount: discount.to_owned(),
            subtotal: subtotal.to_owned(),
            server_item_id: None,
            created_at: TIMESTAMP.to_owned(),
        }
    }

    fn payment(
        method: PaymentMethod,
        amount: &str,
        cash_received: Option<&str>,
        change: Option<&str>,
        reference: Option<&str>,
    ) -> LocalSalePayment {
        LocalSalePayment {
            id: "payment-1".to_owned(),
            sale_id: SALE_ID.to_owned(),
            line_no: 1,
            method,
            amount: amount.to_owned(),
            cash_received: cash_received.map(str::to_owned),
            change: change.map(str::to_owned),
            payment_ref: reference.map(str::to_owned),
            paid_at: TIMESTAMP.to_owned(),
            shift_id: Some(SHIFT_ID.to_owned()),
            received_by_user_id: Some("user-1".to_owned()),
            created_at: TIMESTAMP.to_owned(),
        }
    }

    async fn fixture(show_price: bool, paper_size: &str, auto_print: bool) -> Fixture {
        let (directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        repositories
            .shifts
            .save_shift(&shift())
            .await
            .expect("seed shift");
        repositories
            .customers
            .upsert_customer(&customer())
            .await
            .expect("seed customer");
        let store = serde_json::to_string(&store_settings()).expect("store settings json");
        let receipt = serde_json::to_string(&receipt_settings(show_price, paper_size, auto_print))
            .expect("receipt settings json");
        repositories
            .settings
            .set_many(
                &[
                    (STORE_SETTINGS_KEY, store.as_str()),
                    (RECEIPT_SETTINGS_KEY, receipt.as_str()),
                ],
                TIMESTAMP,
            )
            .await
            .expect("seed settings");
        Fixture {
            _directory: directory,
            database,
        }
    }

    async fn insert_sale(
        database: &PosDatabase,
        sale: LocalSale,
        items: Vec<LocalSaleItem>,
        payments: Vec<LocalSalePayment>,
    ) {
        Repositories::new(database)
            .sales
            .insert_sale_with_items(&SaleWrite {
                sale,
                items,
                payments,
                movements: vec![],
                balances: vec![],
            })
            .await
            .expect("insert sale");
    }

    fn simple_sale() -> (LocalSale, Vec<LocalSaleItem>, Vec<LocalSalePayment>) {
        (
            sale(
                7,
                SaleSettlement::Cash,
                SaleSource::Offline,
                "15000",
                "0",
                "15000",
            ),
            vec![
                item(1, "Teh", "2", "pcs", "5000", "0", "10000"),
                item(2, "Kopi", "1", "pcs", "5000", "0", "5000"),
            ],
            vec![payment(
                PaymentMethod::Cash,
                "15000",
                Some("20000"),
                Some("5000"),
                None,
            )],
        )
    }

    #[tokio::test]
    async fn cash_receipt_has_totals_change_and_local_number() {
        let fixture = fixture(true, "MM58", true).await;
        let (sale, items, payments) = simple_sale();
        insert_sale(&fixture.database, sale, items, payments).await;

        let receipt = ReceiptService::for_sale(&fixture.database, SALE_ID)
            .await
            .expect("cash receipt");

        assert_eq!(receipt.local_no, "POS-7");
        assert_eq!(receipt.invoice_no, None);
        assert_eq!(receipt.subtotal, "15000");
        assert_eq!(receipt.discount, "0");
        assert_eq!(receipt.total_amount, "15000");
        assert_eq!(receipt.paid, "15000");
        assert_eq!(receipt.change, "5000");
        assert_eq!(receipt.outstanding, None);
        assert_eq!(receipt.settlement, SaleSettlementView::Cash);
        assert_eq!(receipt.source, SaleSourceView::Offline);
        assert_eq!(receipt.status, SaleStatusView::Completed);
        assert_eq!(receipt.sync_state, SyncStateView::Pending);
        assert_eq!(receipt.customer_name, None);
        assert_eq!(receipt.cashier_name, "Budi");
        assert_eq!(receipt.client_created_at, RECEIPT_TIME);
        assert_eq!(receipt.created_at, RECEIPT_TIME);
        assert_eq!(receipt.server_received_at, None);
        assert_eq!(receipt.items.len(), 2);
        assert_eq!(receipt.items[0].name, "Teh");
        assert_eq!(receipt.items[0].qty, "2");
        assert_eq!(receipt.items[0].unit, "pcs");
        assert_eq!(receipt.items[0].unit_price.as_deref(), Some("5000"));
        assert_eq!(receipt.items[0].discount.as_deref(), Some("0"));
        assert_eq!(receipt.items[0].subtotal.as_deref(), Some("10000"));
        assert_eq!(receipt.payments.len(), 1);
        assert_eq!(receipt.payments[0].method, PaymentMethodView::Cash);
        assert_eq!(receipt.payments[0].amount, "15000");
        assert_eq!(receipt.payments[0].change.as_deref(), Some("5000"));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn debt_receipt_reports_the_outstanding_remainder() {
        let fixture = fixture(true, "MM58", false).await;
        let mut sale = sale(
            8,
            SaleSettlement::Debt,
            SaleSource::Grace,
            "15000",
            "0",
            "15000",
        );
        sale.customer_id = Some("customer-1".to_owned());
        sale.customer_name = Some("Sari".to_owned());
        insert_sale(
            &fixture.database,
            sale,
            vec![item(1, "Beras", "1", "karung", "15000", "0", "15000")],
            vec![payment(
                PaymentMethod::Cash,
                "5000",
                Some("5000"),
                Some("0"),
                None,
            )],
        )
        .await;

        let receipt = ReceiptService::for_sale(&fixture.database, SALE_ID)
            .await
            .expect("debt receipt");

        assert_eq!(receipt.settlement, SaleSettlementView::Debt);
        assert_eq!(receipt.source, SaleSourceView::Grace);
        assert_eq!(receipt.paid, "5000");
        assert_eq!(receipt.change, "0");
        assert_eq!(receipt.outstanding.as_deref(), Some("10000"));
        assert_eq!(receipt.customer_name.as_deref(), Some("Sari"));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn local_number_is_stable_and_the_invoice_appears_after_sync() {
        let fixture = fixture(true, "MM58", false).await;
        let (sale, items, payments) = simple_sale();
        insert_sale(&fixture.database, sale, items, payments).await;

        let pending = ReceiptService::for_sale(&fixture.database, SALE_ID)
            .await
            .expect("pending receipt");
        assert_eq!(pending.local_no, "POS-7");
        assert_eq!(pending.invoice_no, None);
        assert_eq!(pending.sync_state, SyncStateView::Pending);

        Repositories::new(&fixture.database)
            .sales
            .mark_sale_synced(&SaleSyncUpdate {
                client_order_id: SALE_ID.to_owned(),
                server_id: "server-sale-1".to_owned(),
                invoice_no: Some("INV-0007".to_owned()),
                server_received_at: Some("2026-12-10T11:00:00.000Z".to_owned()),
                updated_at: "2026-12-10T11:00:00.000Z".to_owned(),
            })
            .await
            .expect("mark sale synced");

        let synced = ReceiptService::for_sale(&fixture.database, SALE_ID)
            .await
            .expect("synced receipt");
        assert_eq!(synced.local_no, pending.local_no);
        assert_eq!(synced.invoice_no.as_deref(), Some("INV-0007"));
        assert_eq!(synced.sync_state, SyncStateView::Synced);
        assert_eq!(
            synced.server_received_at.as_deref(),
            Some("2026-12-10T11:00:00.000Z")
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn receipt_includes_the_store_and_receipt_settings_snapshot() {
        let fixture = fixture(true, "MM58", true).await;
        let (sale, items, payments) = simple_sale();
        insert_sale(&fixture.database, sale, items, payments).await;

        let receipt = ReceiptService::for_sale(&fixture.database, SALE_ID)
            .await
            .expect("receipt with settings");

        let store = receipt.store.as_ref().expect("store snapshot");
        assert_eq!(store.store_name, "Toko Jojo");
        assert_eq!(store.tagline.as_deref(), Some("Segar setiap hari"));
        assert_eq!(store.address.as_deref(), Some("Jl. Mawar 1"));
        assert_eq!(store.city.as_deref(), Some("Bandung"));
        assert_eq!(store.phone.as_deref(), Some("0811000111"));
        assert_eq!(store.npwp.as_deref(), Some("123456789"));
        assert_eq!(receipt.receipt_settings.paper_size, PaperSize::Mm58);
        assert!(receipt.receipt_settings.show_price);
        assert!(receipt.receipt_settings.auto_print);
        assert_eq!(
            receipt.receipt_settings.footer_text.as_deref(),
            Some("Terima kasih")
        );
        assert_eq!(
            receipt.receipt_settings.updated_at.as_deref(),
            Some(TIMESTAMP)
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn show_price_false_hides_item_prices() {
        let fixture = fixture(false, "MM58", false).await;
        insert_sale(
            &fixture.database,
            sale(
                9,
                SaleSettlement::Cash,
                SaleSource::Online,
                "24690",
                "0",
                "24690",
            ),
            vec![item(1, "Teh", "2", "pcs", "12345", "0", "24690")],
            vec![payment(
                PaymentMethod::Cash,
                "24690",
                Some("24690"),
                Some("0"),
                None,
            )],
        )
        .await;

        let receipt = ReceiptService::for_sale(&fixture.database, SALE_ID)
            .await
            .expect("hidden-price receipt");
        assert!(!receipt.receipt_settings.show_price);
        assert_eq!(receipt.items[0].unit_price, None);
        assert_eq!(receipt.items[0].discount, None);
        assert_eq!(receipt.items[0].subtotal, None);

        let document = SystemDialogPrinter.print_system_dialog(&receipt);
        assert!(!document.text.contains("12.345"));
        assert!(!document.html.contains("12.345"));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn receipt_serialization_omits_secret_sale_fields() {
        let fixture = fixture(true, "MM58", false).await;
        let (sale, items, payments) = simple_sale();
        insert_sale(&fixture.database, sale, items, payments).await;

        let receipt = ReceiptService::for_sale(&fixture.database, SALE_ID)
            .await
            .expect("receipt for serialization");
        let value = serde_json::to_value(&receipt).expect("receipt json");
        let json = serde_json::to_string(&value).expect("receipt json string");
        let lower = json.to_lowercase();
        for forbidden in [
            "device-signature-secret",
            "signature",
            "token",
            "secret",
            "password",
            "pin",
            "access",
            "refresh",
            "server_id",
        ] {
            assert!(
                !lower.contains(forbidden),
                "receipt JSON leaked {forbidden}: {json}"
            );
        }
        let object = value.as_object().expect("receipt object");
        assert!(object.contains_key("localNo"));
        assert!(object.contains_key("receiptSettings"));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn missing_sale_returns_not_found() {
        let fixture = fixture(true, "MM58", false).await;

        let error = ReceiptService::for_sale(&fixture.database, "missing-sale")
            .await
            .expect_err("missing sale");
        assert_eq!(error.code, NOT_FOUND);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn receipt_uses_defaults_when_settings_are_not_cached() {
        let (directory, path) = temp_db();
        let database = open_migrated(&path).await;
        Repositories::new(&database)
            .shifts
            .save_shift(&shift())
            .await
            .expect("seed shift");
        let (sale, items, payments) = simple_sale();
        insert_sale(&database, sale, items, payments).await;

        let receipt = ReceiptService::for_sale(&database, SALE_ID)
            .await
            .expect("receipt without cached settings");
        assert_eq!(receipt.store, None);
        assert_eq!(receipt.receipt_settings.paper_size, PaperSize::Mm80);
        assert!(receipt.receipt_settings.show_price);
        assert!(!receipt.receipt_settings.auto_print);
        assert_eq!(receipt.receipt_settings.footer_text, None);
        assert_eq!(receipt.receipt_settings.updated_at, None);
        assert!(receipt.items[0].unit_price.is_some());
        let document = SystemDialogPrinter.print_system_dialog(&receipt);
        assert!(!document.text.is_empty());
        assert!(!document.html.is_empty());

        let _ = database.close().await;
        drop(directory);
    }
}
