//! View models crossing the Rust/webview boundary.
//!
//! Money, quantities, and timestamps are decimal/RFC 3339 strings; no secret
//! material is ever part of an IPC payload.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::error::PosError;

/// Directory (relative to the ts-rs export base) holding the committed view
/// bindings.
pub const BINDINGS_DIR: &str = "bindings";

/// Repository directory that owns the committed bindings; `TS_RS_EXPORT_DIR`
/// is set to this path when bindings are committed.
pub const BINDINGS_EXPORT_BASE: &str = "apps/pos/src/lib";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum Role {
    Owner,
    Admin,
    Cashier,
    Warehouse,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum DeviceStatus {
    Pending,
    Active,
    Revoked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum ConnectionState {
    Online,
    Offline,
    Grace,
    Locked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum SyncState {
    Pending,
    Synced,
    Quarantined,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum PaymentMethod {
    Cash,
    Qris,
    Debit,
    Transfer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum SaleSettlement {
    Cash,
    Qris,
    Debit,
    Transfer,
    Debt,
    Mixed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum SaleSource {
    Online,
    Offline,
    Grace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum SaleStatus {
    Completed,
    Voided,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum ShiftStatus {
    Open,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum ShiftSource {
    Online,
    Offline,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct PosUserView {
    pub id: String,
    pub username: String,
    pub name: String,
    pub role: Role,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct ProductUnitView {
    pub id: String,
    pub unit_name: String,
    pub conversion_qty: String,
    pub selling_price: String,
    pub barcode: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct ProductView {
    pub id: String,
    pub sku: String,
    pub name: String,
    pub category_id: String,
    pub category_name: String,
    pub base_unit: String,
    pub stock: String,
    pub is_active: bool,
    pub units: Vec<ProductUnitView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct CartLineView {
    pub id: String,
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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct PaymentView {
    pub method: PaymentMethod,
    pub amount: String,
    pub cash_received: Option<String>,
    pub change: Option<String>,
    pub reference: Option<String>,
    pub paid_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct SaleView {
    pub client_order_id: String,
    pub server_id: Option<String>,
    pub invoice_no: Option<String>,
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
    /// Sum of `sale_payments.change` for this sale.
    pub change: String,
    /// Receivable remainder for `DEBT`/`MIXED` settlements:
    /// `total_amount - sum(sale_payments.amount)`, otherwise `None`.
    pub outstanding: Option<String>,
    pub sync_state: SyncState,
    pub sync_error_code: Option<String>,
    pub sync_error_message: Option<String>,
    pub client_created_at: String,
    pub created_at: String,
    pub server_received_at: Option<String>,
    pub items: Vec<CartLineView>,
    pub payments: Vec<PaymentView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct ShiftView {
    pub id: String,
    pub server_id: Option<String>,
    pub user_id: String,
    pub username: String,
    pub user_name: String,
    pub status: ShiftStatus,
    pub source: ShiftSource,
    pub opening_cash: String,
    pub expected_cash: Option<String>,
    pub actual_cash: Option<String>,
    /// `actual_cash - expected_cash` when both are present.
    pub difference: Option<String>,
    pub opened_at: String,
    pub closed_at: Option<String>,
    pub sync_state: SyncState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct SessionView {
    pub user: PosUserView,
    pub shift: Option<ShiftView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct QuarantineItemView {
    pub item_type: String,
    pub item_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct RejectedItemView {
    pub item_id: String,
    pub code: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct SyncStatusView {
    pub connection: ConnectionState,
    pub last_sync_at: Option<String>,
    /// `sync_queue` rows with status `PENDING` or `BATCHED`.
    pub pending: u32,
    /// Cumulative `sync_batch_items.status` counts for this device.
    pub accepted: u32,
    /// Cumulative `sync_batch_items.status` counts for this device.
    pub duplicate: u32,
    /// Cumulative `sync_batch_items.status` counts for this device.
    pub flagged: u32,
    /// Cumulative `sync_batch_items.status` counts for this device.
    pub rejected: u32,
    /// `sync_queue` rows with status `QUARANTINED`; `reason` comes from
    /// `last_error_message`, falling back to `last_error_code`.
    pub quarantine: Vec<QuarantineItemView>,
    /// `sync_batch_items` rows with status `REJECTED`.
    pub rejected_items: Vec<RejectedItemView>,
    pub device_status: Option<DeviceStatus>,
    pub server_time: Option<String>,
    pub offline_expires_at: Option<String>,
    pub grace_until: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct AppBootstrap {
    pub device_name: Option<String>,
    pub device_status: Option<DeviceStatus>,
    pub session: Option<SessionView>,
    pub users: Vec<PosUserView>,
    pub connection: ConnectionState,
    pub sync: SyncStatusView,
    pub support_phone: Option<String>,
    pub support_qr: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct PosErrorView {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

impl From<PosError> for PosErrorView {
    fn from(error: PosError) -> Self {
        Self {
            code: error.code.to_owned(),
            message: error.message,
            retryable: error.retryable,
        }
    }
}

impl From<&PosError> for PosErrorView {
    fn from(error: &PosError) -> Self {
        Self {
            code: error.code.to_owned(),
            message: error.message.clone(),
            retryable: error.retryable,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use ts_rs::TS;

    use super::*;
    use crate::error::PosError;

    const REQUIRED_BINDINGS: [&str; 9] = [
        "AppBootstrap",
        "SessionView",
        "PosUserView",
        "ProductView",
        "CartLineView",
        "SaleView",
        "ShiftView",
        "SyncStatusView",
        "PosErrorView",
    ];

    #[test]
    fn exports_typed_bindings_to_a_temp_directory() {
        let directory = tempfile::tempdir().expect("temp export dir");
        let config = ts_rs::Config::new().with_out_dir(directory.path());

        AppBootstrap::export_all(&config).expect("export AppBootstrap");
        SessionView::export_all(&config).expect("export SessionView");
        PosUserView::export_all(&config).expect("export PosUserView");
        ProductView::export_all(&config).expect("export ProductView");
        CartLineView::export_all(&config).expect("export CartLineView");
        SaleView::export_all(&config).expect("export SaleView");
        ShiftView::export_all(&config).expect("export ShiftView");
        SyncStatusView::export_all(&config).expect("export SyncStatusView");
        PosErrorView::export_all(&config).expect("export PosErrorView");

        for name in REQUIRED_BINDINGS {
            let path = directory
                .path()
                .join(BINDINGS_DIR)
                .join(format!("{name}.ts"));
            assert!(path.is_file(), "missing binding {}", path.display());
            let contents = fs::read_to_string(&path).expect("read binding");
            assert!(
                contents.contains("export type"),
                "{name} is not a type export: {contents}"
            );
        }

        let role_path = directory.path().join(BINDINGS_DIR).join("Role.ts");
        let role = fs::read_to_string(&role_path).expect("role dependency binding");
        assert!(
            role.contains("\"CASHIER\""),
            "role union must use wire values: {role}"
        );

        let user_path = directory.path().join(BINDINGS_DIR).join("PosUserView.ts");
        let user = fs::read_to_string(&user_path).expect("user binding");
        assert!(
            user.contains("username") && user.contains("name"),
            "user fields must use camelCase wire names: {user}"
        );

        let sale_path = directory.path().join(BINDINGS_DIR).join("SaleView.ts");
        let sale = fs::read_to_string(&sale_path).expect("sale binding");
        assert!(
            sale.contains("clientOrderId") && sale.contains("totalAmount"),
            "sale fields must use camelCase wire names: {sale}"
        );
    }

    #[test]
    fn pins_bindings_inside_the_export_base() {
        assert_eq!(BINDINGS_DIR, "bindings");
        assert_eq!(BINDINGS_EXPORT_BASE, "apps/pos/src/lib");

        let expected = std::path::Path::new(BINDINGS_DIR).join("PosUserView.ts");
        assert_eq!(PosUserView::output_path(), Some(expected));
    }

    #[test]
    fn maps_pos_errors_without_losing_the_code() {
        let error = PosError::retryable("DB_QUERY_FAILED", "checkpoint busy");

        let view = PosErrorView::from(error);

        assert_eq!(view.code, "DB_QUERY_FAILED");
        assert_eq!(view.message, "checkpoint busy");
        assert!(view.retryable);
    }

    #[test]
    fn serializes_wire_enums_as_screaming_snake_case() {
        assert_eq!(
            serde_json::to_string(&Role::Cashier).expect("serialize role"),
            "\"CASHIER\""
        );
        assert_eq!(
            serde_json::to_string(&SyncState::Pending).expect("serialize sync state"),
            "\"PENDING\""
        );
        assert_eq!(
            serde_json::to_string(&DeviceStatus::Pending).expect("serialize device status"),
            "\"PENDING\""
        );
    }
}
