//! View models crossing the Rust/webview boundary.
//!
//! Money, quantities, and timestamps are decimal/RFC 3339 strings; no secret
//! material is ever part of an IPC payload.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::error::PosError;
use crate::printing::PaperSize;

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

/// Sanitized authentication session for the webview.
///
/// Deliberately mirrors [`crate::auth::session::SessionView`] without token
/// strings, and maps the device status to the wire enum.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct AuthSessionView {
    pub unlocked: bool,
    pub user_id: Option<String>,
    pub device_id: Option<String>,
    pub device_status: Option<DeviceStatus>,
    pub access_expires_at: Option<String>,
    pub refresh_expires_at: Option<String>,
    pub offline_expires_at: Option<String>,
    pub grace_until: Option<String>,
    pub server_time: Option<String>,
    pub has_access: bool,
    pub has_refresh: bool,
    pub has_offline: bool,
}

impl From<crate::auth::session::SessionView> for AuthSessionView {
    fn from(view: crate::auth::session::SessionView) -> Self {
        Self {
            unlocked: view.unlocked,
            user_id: view.user_id,
            device_id: view.device_id,
            device_status: view.device_status.as_deref().and_then(parse_device_status),
            access_expires_at: view.access_expires_at,
            refresh_expires_at: view.refresh_expires_at,
            offline_expires_at: view.offline_expires_at,
            grace_until: view.grace_until,
            server_time: view.server_time,
            has_access: view.has_access_token,
            has_refresh: view.has_refresh_token,
            has_offline: view.has_offline_token,
        }
    }
}

fn parse_device_status(value: &str) -> Option<DeviceStatus> {
    match value {
        "PENDING" => Some(DeviceStatus::Pending),
        "ACTIVE" => Some(DeviceStatus::Active),
        "REVOKED" => Some(DeviceStatus::Revoked),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct CustomerView {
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

/// Customer fields the webview may supply when creating a customer.
///
/// Server-owned attributes (`id`, `isActive`, `outstandingReceivable`, and
/// timestamps) are rejected by `deny_unknown_fields`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "bindings/")]
pub struct CustomerInputView {
    pub name: String,
    pub phone: Option<String>,
    pub address: Option<String>,
    pub notes: Option<String>,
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
    /// Server `SaleItem.id` after a `sale(id)` mirror fetch; `None` until then.
    pub server_item_id: Option<String>,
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
pub struct SaleReturnItemSummary {
    /// Server `SaleItem.id`.
    pub sale_item_id: String,
    pub qty: String,
    pub qty_base: String,
    pub refund_amount: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct SaleReturnSummary {
    pub id: String,
    pub return_no: String,
    pub client_return_id: Option<String>,
    pub reason: String,
    pub total_refund: String,
    pub cash_refund: String,
    pub refund_method: Option<PaymentMethod>,
    pub refunded_at: Option<String>,
    pub created_at: String,
    pub items: Vec<SaleReturnItemSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct SaleView {
    pub client_order_id: String,
    /// Stable local number: `POS-<client_seq>`.
    pub local_no: String,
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
    /// Sum of the server's `SaleReturn.totalRefund` rows.
    pub refunded_amount: String,
    pub voided_at: Option<String>,
    pub void_reason: Option<String>,
    pub returns: Vec<SaleReturnSummary>,
    /// A successful return/void whose mirror fetch failed; History retries it.
    pub mirror_refresh_pending: bool,
    /// Sum of `sale_payments.change` for this sale.
    pub change: String,
    /// Receivable remainder for `DEBT` settlements:
    /// `total_amount - sum(sale_payments.amount)`; `None` otherwise.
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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "bindings/")]
pub struct SaleItemRequestView {
    pub product_id: String,
    pub product_unit_id: String,
    pub qty: String,
    pub unit_price: String,
    pub discount: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "bindings/")]
pub struct SalePaymentRequestView {
    pub method: PaymentMethod,
    pub amount: String,
    pub cash_received: Option<String>,
    pub payment_ref: Option<String>,
}

/// The cart the webview may submit.
///
/// The shift, cashier, and device identity stay in Rust; a payload carrying
/// `shiftId`, `userId`, or another unknown field is rejected before the sale
/// engine runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "bindings/")]
pub struct SaleRequestView {
    pub client_order_id: Option<String>,
    pub customer_id: Option<String>,
    pub items: Vec<SaleItemRequestView>,
    pub payments: Vec<SalePaymentRequestView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "bindings/")]
pub struct SaleReturnItemRequestView {
    /// Local `sale_items.id`; the webview never supplies server or money fields.
    pub sale_item_id: String,
    pub qty: String,
}

/// Online return payload accepted from the webview.
///
/// Unknown fields are rejected so a compromised or buggy UI cannot smuggle in
/// prices, totals, or a different acting user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "bindings/")]
pub struct SaleReturnRequestView {
    pub client_order_id: String,
    pub items: Vec<SaleReturnItemRequestView>,
    pub reason: String,
    pub refund_method: Option<PaymentMethod>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct PendingReturnItemView {
    /// Local `sale_items.id`.
    pub sale_item_id: String,
    pub qty: String,
}

/// Result of explicitly abandoning a local return attempt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct DiscardPendingReturnView {
    /// True when the server already contains the pending return.
    pub applied: bool,
    pub sale: SaleView,
}

/// The persisted return attempt, without its server idempotency key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct PendingReturnView {
    pub sale_id: String,
    pub items: Vec<PendingReturnItemView>,
    pub reason: String,
    pub refund_method: Option<PaymentMethod>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "bindings/")]
pub struct SalesFilterView {
    pub search: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct SalesPageView {
    pub items: Vec<SaleView>,
    pub total: u32,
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
    /// `sync_queue` rows with status `QUARANTINED`, including rows beyond the
    /// capped `quarantine` detail list.
    pub quarantine_count: u32,
    /// `sync_queue` rows with status `QUARANTINED`; `reason` comes from
    /// `last_error_message`, falling back to `last_error_code`.
    pub quarantine: Vec<QuarantineItemView>,
    /// `sync_batch_items` rows with status `REJECTED`.
    pub rejected_items: Vec<RejectedItemView>,
    /// The queue reached the 500-row warning threshold; non-blocking.
    pub queue_warning: bool,
    /// New local writes are blocked by the 10,000-row or 500 MB limit.
    pub queue_blocked: bool,
    pub device_status: Option<DeviceStatus>,
    pub server_time: Option<String>,
    pub offline_expires_at: Option<String>,
    pub grace_until: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct EnrollmentView {
    pub device_id: String,
    pub device_status: DeviceStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum Theme {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export_to = "bindings/")]
pub enum TextScale {
    Normal,
    Large,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct LocalSettingsView {
    pub paper_size: PaperSize,
    pub auto_print: bool,
    pub theme: Theme,
    pub text_scale: TextScale,
}

/// Partial local UI preferences the webview may update.
///
/// These never touch the cached server `receiptSettings`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "bindings/")]
pub struct LocalSettingsUpdateView {
    pub paper_size: Option<PaperSize>,
    pub auto_print: Option<bool>,
    pub theme: Option<Theme>,
    pub text_scale: Option<TextScale>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct PinLockoutView {
    pub failed_attempts: u32,
    pub attempts_remaining: u32,
    pub locked_until: Option<String>,
    pub support_required: bool,
}

impl Default for PinLockoutView {
    fn default() -> Self {
        Self {
            failed_attempts: 0,
            attempts_remaining: 10,
            locked_until: None,
            support_required: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct AppBootstrap {
    pub device_name: Option<String>,
    pub device_status: Option<DeviceStatus>,
    pub enrollment_reset_available: bool,
    pub enrollment_reconcile_required: bool,
    pub session: Option<SessionView>,
    pub auth: AuthSessionView,
    pub users: Vec<PosUserView>,
    pub connection: ConnectionState,
    pub sync: SyncStatusView,
    pub support_phone: Option<String>,
    pub support_qr: Option<String>,
    pub pin_lockout: PinLockoutView,
    pub state: crate::ipc::events::StateEvent,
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

    const REQUIRED_BINDINGS: [&str; 47] = [
        "AppBootstrap",
        "PinLockoutView",
        "AuthSessionView",
        "SessionView",
        "PosUserView",
        "ProductView",
        "CartLineView",
        "SaleView",
        "ShiftView",
        "SyncStatusView",
        "PosErrorView",
        "CustomerView",
        "CustomerInputView",
        "SaleRequestView",
        "SaleItemRequestView",
        "SalePaymentRequestView",
        "SaleReturnRequestView",
        "SaleReturnItemRequestView",
        "SaleReturnSummary",
        "SaleReturnItemSummary",
        "SaleMutationOutcome",
        "PendingReturnView",
        "PendingReturnItemView",
        "DiscardPendingReturnView",
        "SalesFilterView",
        "SalesPageView",
        "StateEvent",
        "PosStateView",
        "AuthEvent",
        "SaleEvent",
        "CatalogEvent",
        "SyncEvent",
        "EnrollmentView",
        "LocalSettingsView",
        "LocalSettingsUpdateView",
        "Receipt",
        "ReceiptItem",
        "ReceiptPayment",
        "ReceiptSettingsSnapshot",
        "PrintDocument",
        "PaperSize",
        "ReceiptPrintView",
        "SaleOutcome",
        "CatalogSyncOutcome",
        "UnlockOutcome",
        "AuthOutcome",
        "RotatedKey",
    ];

    const COMMAND_BINDINGS: [&str; 26] = [
        "AppBootstrap",
        "EnrollmentView",
        "AuthOutcome",
        "UnlockOutcome",
        "RotatedKey",
        "PosUserView",
        "CatalogSyncOutcome",
        "ProductView",
        "CustomerView",
        "CustomerInputView",
        "LocalSettingsView",
        "LocalSettingsUpdateView",
        "ShiftView",
        "SaleRequestView",
        "SaleReturnRequestView",
        "SaleMutationOutcome",
        "PendingReturnView",
        "DiscardPendingReturnView",
        "SaleOutcome",
        "ReceiptPrintView",
        "SalesFilterView",
        "SalesPageView",
        "SyncStatusView",
        "SessionView",
        "AuthSessionView",
        "PosErrorView",
    ];

    const EVENT_BINDINGS: [&str; 5] = [
        "StateEvent",
        "AuthEvent",
        "CatalogEvent",
        "SaleEvent",
        "SyncEvent",
    ];

    #[test]
    fn required_bindings_cover_every_command_and_event_contract() {
        for name in COMMAND_BINDINGS.into_iter().chain(EVENT_BINDINGS) {
            assert!(
                REQUIRED_BINDINGS.contains(&name),
                "{name} is an IPC command or event contract and must be in REQUIRED_BINDINGS"
            );
        }
    }

    fn export_all(config: &ts_rs::Config) {
        AppBootstrap::export_all(config).expect("export AppBootstrap");
        PinLockoutView::export_all(config).expect("export PinLockoutView");
        AuthSessionView::export_all(config).expect("export AuthSessionView");
        SessionView::export_all(config).expect("export SessionView");
        PosUserView::export_all(config).expect("export PosUserView");
        ProductView::export_all(config).expect("export ProductView");
        CartLineView::export_all(config).expect("export CartLineView");
        SaleView::export_all(config).expect("export SaleView");
        ShiftView::export_all(config).expect("export ShiftView");
        SyncStatusView::export_all(config).expect("export SyncStatusView");
        PosErrorView::export_all(config).expect("export PosErrorView");
        CustomerView::export_all(config).expect("export CustomerView");
        CustomerInputView::export_all(config).expect("export CustomerInputView");
        SaleRequestView::export_all(config).expect("export SaleRequestView");
        SaleItemRequestView::export_all(config).expect("export SaleItemRequestView");
        SalePaymentRequestView::export_all(config).expect("export SalePaymentRequestView");
        SaleReturnRequestView::export_all(config).expect("export SaleReturnRequestView");
        SaleReturnItemRequestView::export_all(config).expect("export SaleReturnItemRequestView");
        SaleReturnSummary::export_all(config).expect("export SaleReturnSummary");
        SaleReturnItemSummary::export_all(config).expect("export SaleReturnItemSummary");
        crate::sales::returns::SaleMutationOutcome::export_all(config)
            .expect("export SaleMutationOutcome");
        PendingReturnView::export_all(config).expect("export PendingReturnView");
        PendingReturnItemView::export_all(config).expect("export PendingReturnItemView");
        DiscardPendingReturnView::export_all(config).expect("export DiscardPendingReturnView");
        SalesFilterView::export_all(config).expect("export SalesFilterView");
        SalesPageView::export_all(config).expect("export SalesPageView");
        crate::ipc::events::StateEvent::export_all(config).expect("export StateEvent");
        crate::ipc::events::AuthEvent::export_all(config).expect("export AuthEvent");
        crate::ipc::events::SaleEvent::export_all(config).expect("export SaleEvent");
        crate::ipc::events::CatalogEvent::export_all(config).expect("export CatalogEvent");
        crate::ipc::events::SyncEvent::export_all(config).expect("export SyncEvent");
        EnrollmentView::export_all(config).expect("export EnrollmentView");
        crate::sales::receipt::Receipt::export_all(config).expect("export Receipt");
        crate::sales::receipt::ReceiptPrintView::export_all(config)
            .expect("export ReceiptPrintView");
        crate::printing::PrintDocument::export_all(config).expect("export PrintDocument");
        LocalSettingsView::export_all(config).expect("export LocalSettingsView");
        LocalSettingsUpdateView::export_all(config).expect("export LocalSettingsUpdateView");
        crate::sales::service::SaleOutcome::export_all(config).expect("export SaleOutcome");
        crate::catalog::CatalogSyncOutcome::export_all(config).expect("export CatalogSyncOutcome");
        crate::auth::session::UnlockOutcome::export_all(config).expect("export UnlockOutcome");
        crate::auth::session::AuthOutcome::export_all(config).expect("export AuthOutcome");
        crate::auth::session::RotatedKey::export_all(config).expect("export RotatedKey");
    }

    /// ts-rs writes trailing spaces on object fields and doc blank lines; strip
    /// them so the committed files pass the repository whitespace hooks.
    fn normalize_bindings(directory: &std::path::Path) {
        let bindings = directory.join(BINDINGS_DIR);
        for entry in fs::read_dir(&bindings).expect("generated bindings") {
            let path = entry.expect("binding entry").path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("ts") {
                continue;
            }
            let contents = fs::read_to_string(&path).expect("read generated binding");
            let mut normalized = contents
                .lines()
                .map(str::trim_end)
                .collect::<Vec<_>>()
                .join("\n");
            if contents.ends_with('\n') {
                normalized.push('\n');
            }
            if normalized != contents {
                fs::write(&path, normalized).expect("normalize generated binding");
            }
        }
    }

    /// Writes the committed webview bindings into `apps/pos/src/lib/bindings`.
    ///
    /// Ignored by default because it mutates the worktree:
    /// `cargo test export_committed_bindings -- --ignored`.
    #[test]
    #[ignore = "writes apps/pos/src/lib/bindings; run explicitly to refresh generated types"]
    fn export_committed_bindings() {
        let repository = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let config = ts_rs::Config::new().with_out_dir(repository.join(BINDINGS_EXPORT_BASE));
        export_all(&config);
        normalize_bindings(&repository.join(BINDINGS_EXPORT_BASE));
    }

    #[test]
    fn committed_bindings_match_the_rust_dtos() {
        let repository = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let committed = repository.join(BINDINGS_EXPORT_BASE).join(BINDINGS_DIR);
        let directory = tempfile::tempdir().expect("temp export dir");
        let generated = directory.path().join(BINDINGS_DIR);
        let config = ts_rs::Config::new().with_out_dir(directory.path());
        export_all(&config);
        normalize_bindings(directory.path());

        let mut checked = 0;
        for entry in fs::read_dir(&generated).expect("generated bindings") {
            let entry = entry.expect("binding entry");
            let name = entry.file_name();
            let expected = committed.join(&name);
            assert!(
                expected.is_file(),
                "{} is missing from the committed bindings; run `pnpm --filter @tokojojo/pos bindings:export`",
                expected.display()
            );
            assert_eq!(
                fs::read_to_string(&expected).expect("read committed binding"),
                fs::read_to_string(entry.path()).expect("read generated binding"),
                "{} is stale; run `pnpm --filter @tokojojo/pos bindings:export`",
                expected.display()
            );
            checked += 1;
        }
        assert!(
            checked >= REQUIRED_BINDINGS.len(),
            "checked {checked} bindings"
        );
    }

    #[test]
    fn exports_typed_bindings_to_a_temp_directory() {
        let directory = tempfile::tempdir().expect("temp export dir");
        let config = ts_rs::Config::new().with_out_dir(directory.path());
        export_all(&config);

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

        let customer_path = directory.path().join(BINDINGS_DIR).join("CustomerView.ts");
        let customer = fs::read_to_string(&customer_path).expect("customer binding");
        assert!(
            customer.contains("outstandingReceivable") && customer.contains("isActive"),
            "customer fields must use camelCase wire names: {customer}"
        );

        let request_path = directory
            .path()
            .join(BINDINGS_DIR)
            .join("SaleRequestView.ts");
        let request = fs::read_to_string(&request_path).expect("sale request binding");
        assert!(
            request.contains("clientOrderId") && request.contains("customerId"),
            "sale request fields must use camelCase wire names: {request}"
        );
        let item_path = directory
            .path()
            .join(BINDINGS_DIR)
            .join("SaleItemRequestView.ts");
        let item = fs::read_to_string(&item_path).expect("sale item request binding");
        assert!(
            item.contains("productUnitId"),
            "sale item request fields must use camelCase wire names: {item}"
        );
        let payment_path = directory
            .path()
            .join(BINDINGS_DIR)
            .join("SalePaymentRequestView.ts");
        let payment = fs::read_to_string(&payment_path).expect("sale payment request binding");
        assert!(
            payment.contains("paymentRef"),
            "sale payment request fields must use camelCase wire names: {payment}"
        );
        let type_line = request
            .lines()
            .find(|line| line.starts_with("export type"))
            .expect("sale request type line");
        assert!(
            !type_line.contains("shiftId") && !type_line.contains("userId"),
            "the webview must not be able to choose the shift or acting user: {type_line}"
        );

        let state_path = directory.path().join(BINDINGS_DIR).join("StateEvent.ts");
        let state = fs::read_to_string(&state_path).expect("state event binding");
        assert!(
            state.contains("posState") && state.contains("connection"),
            "state events must carry posState and connection: {state}"
        );

        let paper_path = directory.path().join(BINDINGS_DIR).join("PaperSize.ts");
        let paper = fs::read_to_string(&paper_path).expect("paper size binding");
        assert!(
            paper.contains("\"MM58\"") && paper.contains("\"MM80\""),
            "paper sizes must keep their wire values: {paper}"
        );

        let auth_outcome_path = directory.path().join(BINDINGS_DIR).join("AuthOutcome.ts");
        let auth_outcome = fs::read_to_string(&auth_outcome_path).expect("auth outcome binding");
        assert!(
            auth_outcome.contains("deviceStatus: DeviceStatus"),
            "auth outcomes must expose the wire device status enum: {auth_outcome}"
        );

        let auth_event_path = directory.path().join(BINDINGS_DIR).join("AuthEvent.ts");
        let auth_event = fs::read_to_string(&auth_event_path).expect("auth event binding");
        assert!(
            auth_event.contains("session") && auth_event.contains("auth"),
            "auth events must carry the app session and sanitized auth view: {auth_event}"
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

    #[test]
    fn customer_and_auth_views_omit_secret_keys() {
        let customer = CustomerView {
            id: "customer-1".to_owned(),
            name: "Sari".to_owned(),
            phone: Some("0811000111".to_owned()),
            address: Some("Jl. Mawar 1".to_owned()),
            notes: Some("langganan".to_owned()),
            is_active: true,
            outstanding_receivable: "0".to_owned(),
            created_at: "2026-12-09T00:00:00.000Z".to_owned(),
            updated_at: "2026-12-09T00:00:00.000Z".to_owned(),
        };
        let customer_json = serde_json::to_value(&customer).expect("customer json");
        assert_eq!(
            customer_json.as_object().expect("customer object").len(),
            9,
            "customer views must only expose display fields: {customer_json}"
        );
        assert!(customer_json.get("outstandingReceivable").is_some());

        let auth = AuthSessionView::from(crate::auth::session::SessionView {
            unlocked: true,
            user_id: Some("device-user".to_owned()),
            device_id: Some("device-1".to_owned()),
            device_status: Some("ACTIVE".to_owned()),
            access_expires_at: Some("2026-12-09T11:00:00.000Z".to_owned()),
            refresh_expires_at: Some("2026-12-10T11:00:00.000Z".to_owned()),
            offline_expires_at: Some("2026-12-12T11:00:00.000Z".to_owned()),
            grace_until: Some("2026-12-19T11:00:00.000Z".to_owned()),
            server_time: Some("2026-12-09T10:00:00.000Z".to_owned()),
            has_access_token: true,
            has_refresh_token: false,
            has_offline_token: true,
        });
        let auth_json = serde_json::to_value(&auth).expect("auth json");
        assert_eq!(
            auth_json["deviceStatus"],
            serde_json::json!("ACTIVE"),
            "auth views must map the sanitized device status"
        );
        assert_eq!(auth_json["hasAccess"], serde_json::json!(true));
        for forbidden in [
            "accessToken",
            "refreshToken",
            "offlineToken",
            "privateSeed",
            "password",
            "pepper",
        ] {
            assert!(
                auth_json.get(forbidden).is_none(),
                "auth view leaked {forbidden}: {auth_json}"
            );
        }
    }

    #[test]
    fn sync_status_serializes_camel_case_without_secret_material() {
        let status = SyncStatusView {
            connection: ConnectionState::Grace,
            last_sync_at: Some("2026-12-09T10:00:00.000Z".to_owned()),
            pending: 2,
            accepted: 3,
            duplicate: 1,
            flagged: 0,
            rejected: 1,
            quarantine_count: 1,
            quarantine: vec![QuarantineItemView {
                item_type: "SALE".to_owned(),
                item_id: "sale-1".to_owned(),
                reason: "stok tidak cocok".to_owned(),
            }],
            rejected_items: vec![RejectedItemView {
                item_id: "sale-2".to_owned(),
                code: Some("SYNC_REJECTED".to_owned()),
                message: Some("ditolak".to_owned()),
            }],
            queue_warning: true,
            queue_blocked: true,
            device_status: Some(DeviceStatus::Active),
            server_time: Some("2026-12-09T10:00:00.000Z".to_owned()),
            offline_expires_at: Some("2026-12-12T10:00:00.000Z".to_owned()),
            grace_until: Some("2026-12-19T10:00:00.000Z".to_owned()),
        };
        let json = serde_json::to_value(&status).expect("sync status json");

        assert_eq!(json["connection"], "GRACE");
        assert_eq!(json["lastSyncAt"], "2026-12-09T10:00:00.000Z");
        assert_eq!(json["offlineExpiresAt"], "2026-12-12T10:00:00.000Z");
        assert_eq!(json["graceUntil"], "2026-12-19T10:00:00.000Z");
        assert_eq!(json["quarantine"][0]["itemId"], "sale-1");
        assert_eq!(json["rejectedItems"][0]["code"], "SYNC_REJECTED");
        assert_eq!(json["queueWarning"], true);
        assert_eq!(json["queueBlocked"], true);
        assert!(json.get("offline_expires_at").is_none());
        for forbidden in ["accessToken", "refreshToken", "offlineToken", "signature"] {
            assert!(
                json.get(forbidden).is_none(),
                "sync status leaked {forbidden}: {json}"
            );
        }
    }

    #[test]
    fn view_models_do_not_declare_secret_fields() {
        let source = include_str!("dto.rs")
            .split("#[cfg(test)]")
            .next()
            .unwrap_or_default();
        for forbidden in [
            concat!("pub access", "_token:"),
            concat!("pub refresh", "_token:"),
            concat!("pub offline", "_token:"),
            concat!("pub sign", "ature:"),
            concat!("pub private", "_seed:"),
            concat!("pub pass", "word:"),
            concat!("pub pin", ":"),
        ] {
            assert!(
                !source.contains(forbidden),
                "IPC view models must not declare secret material: {forbidden}"
            );
        }
    }

    #[test]
    fn sale_and_customer_inputs_reject_fields_the_webview_must_not_choose() {
        let sale = serde_json::json!({
            "clientOrderId": "018f5a2e-0000-7000-8000-000000000001",
            "items": [{
                "productId": "product-1",
                "productUnitId": "unit-1",
                "qty": "1",
                "unitPrice": "5000"
            }],
            "payments": [{"method": "CASH", "amount": "5000"}],
            "shiftId": "shift-from-webview"
        });
        let error = serde_json::from_value::<SaleRequestView>(sale)
            .expect_err("a webview-supplied shift id must be rejected");
        assert!(error.to_string().contains("shiftId"), "{error}");

        let item = serde_json::json!({
            "productId": "product-1",
            "productUnitId": "unit-1",
            "qty": "1",
            "unitPrice": "5000",
            "userId": "user-from-webview"
        });
        let error = serde_json::from_value::<SaleItemRequestView>(item)
            .expect_err("a webview-supplied user id must be rejected");
        assert!(error.to_string().contains("userId"), "{error}");

        let customer = serde_json::json!({
            "name": "Sari",
            "id": "customer-from-webview",
            "isActive": false
        });
        let error = serde_json::from_value::<CustomerInputView>(customer)
            .expect_err("server-owned customer fields must be rejected");
        assert!(error.to_string().contains("id"), "{error}");
    }
}
