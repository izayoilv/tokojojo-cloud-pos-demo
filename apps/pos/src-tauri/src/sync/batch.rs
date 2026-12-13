//! Exact `syncOfflineBatch` wire shape, JCS batch hash, and persisted-row
//! conversion.
//!
//! The GraphQL input stored in `sync_batches.payload_json` is built once from
//! the persisted shift/sale rows and must be reused byte-for-byte on retry.
//! Order signatures are already stored; this module never re-signs an order.

use std::str::FromStr;

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::api::error::SYNC_REJECTED;
use crate::crypto::jcs_canonicalize;
use crate::db::repos::SyncState;
use crate::db::repos::sales::{
    LocalSale, LocalSaleItem, LocalSalePayment, PaymentMethod, SaleSource, SaleStatus,
};
use crate::db::repos::shifts::{LocalShift, ShiftStatus};
use crate::error::{DB_QUERY_FAILED, PosError};

/// The API's per-batch item cap covers shifts and orders alike.
pub const MAX_BATCH_ITEMS: usize = 50;
pub const MAX_BATCH_ORDERS: usize = MAX_BATCH_ITEMS;
pub const MAX_BATCH_SHIFTS: usize = MAX_BATCH_ITEMS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireBatch {
    pub client_batch_id: String,
    pub batch_hash: String,
    pub shifts: Vec<WireShift>,
    pub orders: Vec<WireOrder>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireShift {
    pub id: String,
    pub user_id: String,
    pub opening_cash: String,
    pub opened_at_client: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed_at_client: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_cash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_cash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireOrder {
    pub client_order_id: String,
    pub client_seq: String,
    pub client_created_at: String,
    pub shift_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub customer_id: Option<String>,
    pub items: Vec<WireItem>,
    pub payments: Vec<WirePayment>,
    pub signature: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireItem {
    pub product_id: String,
    pub product_unit_id: String,
    pub qty: String,
    pub unit_price: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WirePayment {
    pub method: String,
    pub amount: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cash_received: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payment_ref: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchHashInput<'a> {
    client_batch_id: &'a str,
    shifts: &'a [WireShift],
    orders: &'a [WireOrder],
}

impl WireBatch {
    pub fn new(
        client_batch_id: String,
        shifts: Vec<WireShift>,
        orders: Vec<WireOrder>,
    ) -> Result<Self, PosError> {
        let mut batch = Self {
            client_batch_id,
            batch_hash: String::new(),
            shifts,
            orders,
        };
        batch.batch_hash = batch.batch_hash()?;
        Ok(batch)
    }

    /// `sha256_hex(JCS({clientBatchId, shifts, orders}))`. Orders carry their
    /// stored signature and never a `userId`; absent optionals stay omitted.
    pub fn batch_hash(&self) -> Result<String, PosError> {
        let canonical = jcs_canonicalize(&BatchHashInput {
            client_batch_id: &self.client_batch_id,
            shifts: &self.shifts,
            orders: &self.orders,
        })?;
        Ok(hex::encode(Sha256::digest(canonical)))
    }

    pub fn payload_json(&self) -> Result<String, PosError> {
        serde_json::to_string(self).map_err(|error| {
            PosError::new(
                DB_QUERY_FAILED,
                format!("could not serialize the sync batch payload: {error}"),
            )
        })
    }
}

pub fn parse_payload(payload_json: &str) -> Result<WireBatch, PosError> {
    serde_json::from_str(payload_json).map_err(|error| {
        PosError::new(
            DB_QUERY_FAILED,
            format!("stored sync batch payload is invalid: {error}"),
        )
    })
}

/// Builds the typed GraphQL variables from the persisted wire object. The
/// `payload_json` bytes stay the source of truth; this is a lossless mapping.
pub fn graphql_variables(
    batch: &WireBatch,
) -> Result<crate::api::operations::sync_offline_batch::Variables, PosError> {
    use crate::api::operations::sync_offline_batch as operation;

    let orders = batch
        .orders
        .iter()
        .map(|order| {
            let payments = order
                .payments
                .iter()
                .map(|payment| {
                    if payment.method != PaymentMethod::Cash.as_str() {
                        return Err(invalid_row("stored sync batch payments must be CASH"));
                    }
                    Ok(operation::SalePaymentInput {
                        amount: payment.amount.clone(),
                        cash_received: payment.cash_received.clone(),
                        method: operation::PaymentMethod::CASH,
                        payment_ref: payment.payment_ref.clone(),
                    })
                })
                .collect::<Result<Vec<_>, PosError>>()?;
            Ok(operation::SyncOrderInput {
                client_created_at: order.client_created_at.clone(),
                client_order_id: order.client_order_id.clone(),
                client_seq: order.client_seq.clone(),
                customer_id: order.customer_id.clone(),
                items: order
                    .items
                    .iter()
                    .map(|item| operation::SyncOrderItemInput {
                        product_id: item.product_id.clone(),
                        product_unit_id: item.product_unit_id.clone(),
                        qty: item.qty.clone(),
                        unit_price: item.unit_price.clone(),
                    })
                    .collect(),
                payments,
                shift_id: order.shift_id.clone(),
                signature: order.signature.clone(),
            })
        })
        .collect::<Result<Vec<_>, PosError>>()?;

    Ok(operation::Variables {
        input: operation::SyncOfflineBatchInput {
            batch_hash: batch.batch_hash.clone(),
            client_batch_id: batch.client_batch_id.clone(),
            orders,
            shifts: batch
                .shifts
                .iter()
                .map(|shift| operation::SyncShiftInput {
                    actual_cash: shift.actual_cash.clone(),
                    closed_at_client: shift.closed_at_client.clone(),
                    expected_cash: shift.expected_cash.clone(),
                    id: shift.id.clone(),
                    opened_at_client: shift.opened_at_client.clone(),
                    opening_cash: shift.opening_cash.clone(),
                    user_id: shift.user_id.clone(),
                })
                .collect(),
        },
    })
}

/// Caps one batch at `max_items` shifts and `max_items` orders, never above
/// [`MAX_BATCH_ITEMS`]. The same cap must reach both arrays because the API's
/// `batchLimit` rejects an oversized shift array or order array.
pub fn batch_limits(max_items: usize) -> (usize, usize) {
    let cap = max_items.min(MAX_BATCH_ITEMS);
    (cap, cap)
}

pub fn shift_from_local(shift: &LocalShift) -> Result<WireShift, PosError> {
    integral_money("opening cash", &shift.opening_cash)?;
    let opened_at_client = shift
        .opened_at_client
        .as_deref()
        .filter(|value| !value.is_empty())
        .unwrap_or(&shift.opened_at)
        .to_owned();
    if opened_at_client.is_empty() {
        return Err(invalid_row("shift has no opened-at client time"));
    }

    if shift.status == ShiftStatus::Open {
        return Ok(WireShift {
            id: shift.client_shift_id.clone(),
            user_id: shift.user_id.clone(),
            opening_cash: shift.opening_cash.clone(),
            opened_at_client,
            closed_at_client: None,
            expected_cash: None,
            actual_cash: None,
        });
    }

    let closed_at_client = shift
        .closed_at_client
        .as_deref()
        .filter(|value| !value.is_empty())
        .or(shift.closed_at.as_deref())
        .ok_or_else(|| invalid_row("closed shift has no closed-at client time"))?
        .to_owned();
    let actual_cash = shift
        .actual_cash
        .as_deref()
        .ok_or_else(|| invalid_row("closed shift has no actual cash"))?;
    integral_money("actual cash", actual_cash)?;
    if let Some(expected_cash) = shift.expected_cash.as_deref() {
        integral_money("expected cash", expected_cash)?;
    }

    Ok(WireShift {
        id: shift.client_shift_id.clone(),
        user_id: shift.user_id.clone(),
        opening_cash: shift.opening_cash.clone(),
        opened_at_client,
        closed_at_client: Some(closed_at_client),
        expected_cash: shift.expected_cash.clone(),
        actual_cash: Some(actual_cash.to_owned()),
    })
}

pub fn order_from_local(
    sale: &LocalSale,
    items: &[LocalSaleItem],
    payments: &[LocalSalePayment],
) -> Result<WireOrder, PosError> {
    validate_sale(sale)?;
    if items.is_empty() {
        return Err(invalid_row("sale has no items"));
    }
    let signature = sale
        .signature
        .as_deref()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid_row("offline sale has no stored signature"))?;
    let wire_items = items
        .iter()
        .map(|item| {
            integral_money("unit price", &item.unit_price)?;
            Ok(WireItem {
                product_id: item.product_id.clone(),
                product_unit_id: item.product_unit_id.clone(),
                qty: item.qty.clone(),
                unit_price: item.unit_price.clone(),
            })
        })
        .collect::<Result<Vec<_>, PosError>>()?;
    let wire_payments = payments
        .iter()
        .map(|payment| {
            if payment.method != PaymentMethod::Cash {
                return Err(invalid_row("offline batch payments must be CASH"));
            }
            integral_money("payment amount", &payment.amount)?;
            Ok(WirePayment {
                method: payment.method.as_str().to_owned(),
                amount: payment.amount.clone(),
                cash_received: payment.cash_received.clone(),
                payment_ref: payment.payment_ref.clone(),
            })
        })
        .collect::<Result<Vec<_>, PosError>>()?;

    Ok(WireOrder {
        client_order_id: sale.client_order_id.clone(),
        client_seq: sale.client_seq.to_string(),
        client_created_at: sale.client_created_at.clone(),
        shift_id: sale.shift_id.clone(),
        customer_id: sale.customer_id.clone().filter(|id| !id.is_empty()),
        items: wire_items,
        payments: wire_payments,
        signature: signature.to_owned(),
    })
}

fn validate_sale(sale: &LocalSale) -> Result<(), PosError> {
    match sale.source {
        // ONLINE sales are local-first CASH/DEBT rows queued after a retryable
        // createSale failure; they carry the same order signature shape.
        SaleSource::Online | SaleSource::Offline | SaleSource::Grace => {}
    }
    if sale.sync_state != SyncState::Pending {
        return Err(invalid_row("only PENDING sales can be batched"));
    }
    if sale.status != SaleStatus::Completed {
        return Err(invalid_row("only COMPLETED sales can be batched"));
    }
    Ok(())
}

fn integral_money(field: &str, value: &str) -> Result<(), PosError> {
    let amount = Decimal::from_str(value)
        .map_err(|_| invalid_row(&format!("{field} is not a decimal string")))?;
    if amount < Decimal::ZERO || !amount.fract().is_zero() {
        return Err(invalid_row(&format!(
            "{field} must be a non-negative integral amount"
        )));
    }
    Ok(())
}

fn invalid_row(detail: &str) -> PosError {
    PosError::new(
        SYNC_REJECTED,
        format!("the offline batch cannot be built: {detail}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repos::sales::SaleSettlement;

    const CLIENT_BATCH: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e6f";
    const SHIFT: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e70";
    const CASHIER: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e71";
    const ORDER_ONE: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e72";
    const CUSTOMER: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e73";
    const PRODUCT: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e74";
    const UNIT: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e75";
    const ORDER_TWO: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e76";
    const TIME: &str = "2026-12-09T10:00:00.000Z";

    // Generated 2026-12-10 with Node 26 against
    // apps/api/src/sync/canonical.ts `canonicalJson` + `sha256Hex`:
    // `node --experimental-strip-types -e "import {canonicalJson, sha256Hex}
    // from './src/sync/canonical.ts'; ..."`.
    const API_BATCH_HASH_VECTOR: &str =
        "44da81afe9318d88189986908fdbefaeafc7e87af7862b5505833dbf06f10077";

    fn local_shift(status: ShiftStatus) -> LocalShift {
        LocalShift {
            client_shift_id: SHIFT.to_owned(),
            server_id: None,
            user_id: CASHIER.to_owned(),
            username: "kasir".to_owned(),
            user_name: "Budi".to_owned(),
            status,
            source: crate::db::repos::shifts::ShiftSource::Offline,
            opening_cash: "100000".to_owned(),
            expected_cash: (status == ShiftStatus::Closed).then(|| "150000".to_owned()),
            actual_cash: (status == ShiftStatus::Closed).then(|| "149500".to_owned()),
            opened_at: "2026-12-09T09:00:00.000Z".to_owned(),
            opened_at_client: Some("2026-12-09T09:00:00.000Z".to_owned()),
            closed_at: (status == ShiftStatus::Closed)
                .then(|| "2026-12-09T17:00:00.000Z".to_owned()),
            closed_at_client: (status == ShiftStatus::Closed)
                .then(|| "2026-12-09T17:00:00.000Z".to_owned()),
            sync_state: SyncState::Pending,
            sync_error_code: None,
            sync_error_message: None,
            server_received_at: None,
            created_at: TIME.to_owned(),
            updated_at: TIME.to_owned(),
        }
    }

    fn local_sale(
        id: &str,
        seq: i64,
        customer: Option<&str>,
        settlement: SaleSettlement,
        source: SaleSource,
        sync_state: SyncState,
    ) -> LocalSale {
        LocalSale {
            client_order_id: id.to_owned(),
            server_id: None,
            invoice_no: None,
            client_seq: seq,
            shift_id: SHIFT.to_owned(),
            user_id: CASHIER.to_owned(),
            username: "kasir".to_owned(),
            user_name: "Budi".to_owned(),
            customer_id: customer.map(str::to_owned),
            customer_name: customer.map(|_| "Sari".to_owned()),
            settlement,
            source,
            status: SaleStatus::Completed,
            subtotal: "10000".to_owned(),
            discount: "0".to_owned(),
            total_amount: "10000".to_owned(),
            refunded_amount: "0".to_owned(),
            voided_at: None,
            void_reason: None,
            returns_json: "[]".to_owned(),
            mirror_refresh_pending: false,
            signature: Some(format!("test-signature-{id}")),
            sync_state,
            sync_error_code: None,
            sync_error_message: None,
            client_created_at: TIME.to_owned(),
            created_at: TIME.to_owned(),
            server_received_at: None,
            updated_at: TIME.to_owned(),
        }
    }

    fn item(line_no: i64, product_id: &str, qty: &str, unit_price: &str) -> LocalSaleItem {
        LocalSaleItem {
            id: format!("item-{line_no}"),
            sale_id: ORDER_ONE.to_owned(),
            line_no,
            product_id: product_id.to_owned(),
            product_unit_id: UNIT.to_owned(),
            sku: format!("SKU-{line_no}"),
            product_name: "Teh".to_owned(),
            unit_name: "pcs".to_owned(),
            qty: qty.to_owned(),
            qty_base: qty.to_owned(),
            unit_price: unit_price.to_owned(),
            discount: "0".to_owned(),
            subtotal: unit_price.to_owned(),
            server_item_id: None,
            created_at: TIME.to_owned(),
        }
    }

    fn payment(line_no: i64, amount: &str, cash_received: Option<&str>) -> LocalSalePayment {
        LocalSalePayment {
            id: format!("payment-{line_no}"),
            sale_id: ORDER_ONE.to_owned(),
            line_no,
            method: PaymentMethod::Cash,
            amount: amount.to_owned(),
            cash_received: cash_received.map(str::to_owned),
            change: None,
            payment_ref: None,
            paid_at: TIME.to_owned(),
            shift_id: Some(SHIFT.to_owned()),
            received_by_user_id: Some(CASHIER.to_owned()),
            created_at: TIME.to_owned(),
        }
    }

    #[test]
    fn batch_hash_matches_the_api_canonical_vector() {
        let shift = shift_from_local(&local_shift(ShiftStatus::Closed)).expect("closed shift");
        let order_one = order_from_local(
            &local_sale(
                ORDER_ONE,
                7,
                Some(CUSTOMER),
                SaleSettlement::Debt,
                SaleSource::Offline,
                SyncState::Pending,
            ),
            &[item(1, PRODUCT, "2", "5000")],
            &[],
        )
        .expect("full DEBT order");
        let order_two = order_from_local(
            &{
                let mut sale = local_sale(
                    ORDER_TWO,
                    8,
                    None,
                    SaleSettlement::Debt,
                    SaleSource::Offline,
                    SyncState::Pending,
                );
                sale.client_created_at = "2026-12-09T10:01:00.000Z".to_owned();
                sale
            },
            &[item(1, PRODUCT, "3", "2000")],
            &[payment(1, "4000", Some("5000"))],
        )
        .expect("partial DEBT order");

        let mut batch = WireBatch::new(
            CLIENT_BATCH.to_owned(),
            vec![shift],
            vec![order_one, order_two],
        )
        .expect("wire batch");
        // The fixed vector uses shortened signatures; swap them in so the
        // payload matches the Node-generated canonical object exactly.
        batch.orders[0].signature = "v1:test:one".to_owned();
        batch.orders[1].signature = "v1:test:two".to_owned();

        assert_eq!(
            batch.batch_hash().expect("recomputed hash"),
            API_BATCH_HASH_VECTOR
        );
    }

    #[test]
    fn batch_hash_omits_the_stored_hash_and_is_stable() {
        let shift = shift_from_local(&local_shift(ShiftStatus::Open)).expect("open shift");
        let order = order_from_local(
            &local_sale(
                ORDER_ONE,
                7,
                None,
                SaleSettlement::Cash,
                SaleSource::Offline,
                SyncState::Pending,
            ),
            &[item(1, PRODUCT, "1", "5000")],
            &[payment(1, "5000", None)],
        )
        .expect("order");
        let batch =
            WireBatch::new(CLIENT_BATCH.to_owned(), vec![shift], vec![order]).expect("wire batch");

        let mut changed_hash = batch.clone();
        changed_hash.batch_hash = "f".repeat(64);
        assert_eq!(changed_hash.batch_hash().expect("hash"), batch.batch_hash);

        let mut changed_user = batch.clone();
        changed_user.shifts[0].user_id = "another-cashier".to_owned();
        assert_ne!(
            changed_user.batch_hash().expect("hash"),
            batch.batch_hash,
            "the shift userId is covered by the batch hash"
        );
    }

    #[test]
    fn closed_shift_includes_close_fields_and_open_shift_omits_them() {
        let closed = serde_json::to_value(
            shift_from_local(&local_shift(ShiftStatus::Closed)).expect("closed shift"),
        )
        .expect("json");
        assert_eq!(closed["id"], SHIFT);
        assert_eq!(closed["userId"], CASHIER);
        assert_eq!(closed["openingCash"], "100000");
        assert_eq!(closed["openedAtClient"], "2026-12-09T09:00:00.000Z");
        assert_eq!(closed["closedAtClient"], "2026-12-09T17:00:00.000Z");
        assert_eq!(closed["expectedCash"], "150000");
        assert_eq!(closed["actualCash"], "149500");

        let open = serde_json::to_value(
            shift_from_local(&local_shift(ShiftStatus::Open)).expect("open shift"),
        )
        .expect("json");
        assert!(open.get("closedAtClient").is_none());
        assert!(open.get("expectedCash").is_none());
        assert!(open.get("actualCash").is_none());
    }

    #[test]
    fn opened_at_client_falls_back_to_opened_at() {
        let mut shift = local_shift(ShiftStatus::Open);
        shift.opened_at_client = None;
        let wire = shift_from_local(&shift).expect("shift");
        assert_eq!(wire.opened_at_client, shift.opened_at);
    }

    #[test]
    fn full_debt_order_has_empty_payments_and_omits_absent_optionals() {
        let sale = local_sale(
            ORDER_ONE,
            7,
            None,
            SaleSettlement::Debt,
            SaleSource::Offline,
            SyncState::Pending,
        );
        let wire = order_from_local(
            &sale,
            &[item(1, PRODUCT, "2", "5000"), item(2, UNIT, "1", "2000")],
            &[],
        )
        .expect("full DEBT order");
        let value = serde_json::to_value(&wire).expect("json");

        assert_eq!(value["clientSeq"], "7");
        assert!(value.get("customerId").is_none());
        assert_eq!(value["payments"], serde_json::json!([]));
        assert_eq!(value["items"][0]["productId"], PRODUCT);
        assert_eq!(value["items"][1]["productId"], UNIT);
        assert_eq!(value["signature"], sale.signature.unwrap());
        assert!(value.get("userId").is_none(), "orders never send userId");
    }

    #[test]
    fn partial_debt_order_keeps_one_cash_payment_and_payment_optionals() {
        let sale = local_sale(
            ORDER_ONE,
            8,
            Some(CUSTOMER),
            SaleSettlement::Debt,
            SaleSource::Offline,
            SyncState::Pending,
        );
        let mut cash = payment(1, "4000", Some("5000"));
        cash.payment_ref = Some("ref-1".to_owned());
        let wire = order_from_local(&sale, &[item(1, PRODUCT, "1", "10000")], &[cash])
            .expect("partial DEBT order");
        let value = serde_json::to_value(&wire).expect("json");

        assert_eq!(value["customerId"], CUSTOMER);
        assert_eq!(value["payments"][0]["method"], "CASH");
        assert_eq!(value["payments"][0]["amount"], "4000");
        assert_eq!(value["payments"][0]["cashReceived"], "5000");
        assert_eq!(value["payments"][0]["paymentRef"], "ref-1");
    }

    #[test]
    fn absent_payment_optionals_are_omitted() {
        let sale = local_sale(
            ORDER_ONE,
            7,
            None,
            SaleSettlement::Cash,
            SaleSource::Offline,
            SyncState::Pending,
        );
        let wire = order_from_local(
            &sale,
            &[item(1, PRODUCT, "1", "5000")],
            &[payment(1, "5000", None)],
        )
        .expect("cash order");
        let value = serde_json::to_value(&wire).expect("json");

        assert!(value["payments"][0].get("cashReceived").is_none());
        assert!(value["payments"][0].get("paymentRef").is_none());
    }

    #[test]
    fn order_reuses_the_stored_signature_and_accepts_online_source() {
        let sale = local_sale(
            ORDER_ONE,
            7,
            None,
            SaleSettlement::Cash,
            SaleSource::Offline,
            SyncState::Pending,
        );
        for source in [SaleSource::Online, SaleSource::Offline, SaleSource::Grace] {
            let mut candidate = sale.clone();
            candidate.source = source;
            let wire = order_from_local(
                &candidate,
                &[item(1, PRODUCT, "1", "5000")],
                &[payment(1, "5000", None)],
            )
            .expect("every local sale source is batchable");
            assert_eq!(wire.signature, sale.signature.clone().unwrap());
        }

        let mut synced = sale;
        synced.sync_state = SyncState::Synced;
        let error = order_from_local(
            &synced,
            &[item(1, PRODUCT, "1", "5000")],
            &[payment(1, "5000", None)],
        )
        .expect_err("only pending rows can be batched");
        assert_eq!(error.code, SYNC_REJECTED);
        assert!(
            error.message.contains("PENDING sales"),
            "message: {}",
            error.message
        );
    }

    #[test]
    fn order_rejects_non_cash_payment_rows() {
        let sale = local_sale(
            ORDER_ONE,
            7,
            None,
            SaleSettlement::Cash,
            SaleSource::Offline,
            SyncState::Pending,
        );
        let mut qris = payment(1, "5000", None);
        qris.method = PaymentMethod::Qris;
        let error = order_from_local(&sale, &[item(1, PRODUCT, "1", "5000")], &[qris])
            .expect_err("non-cash payment");
        assert_eq!(error.code, SYNC_REJECTED);
    }

    #[test]
    fn batch_limits_share_one_cap_for_shifts_and_orders() {
        assert_eq!(batch_limits(50), (50, 50));
        assert_eq!(batch_limits(100), (50, 50));
        assert_eq!(batch_limits(20), (20, 20));
        assert_eq!(batch_limits(3), (3, 3));
        assert_eq!(batch_limits(0), (0, 0));
    }

    #[test]
    fn payload_round_trips_exactly() {
        let shift = shift_from_local(&local_shift(ShiftStatus::Open)).expect("shift");
        let sale = local_sale(
            ORDER_ONE,
            7,
            None,
            SaleSettlement::Cash,
            SaleSource::Offline,
            SyncState::Pending,
        );
        let order = order_from_local(
            &sale,
            &[item(1, PRODUCT, "1", "5000")],
            &[payment(1, "5000", None)],
        )
        .expect("order");
        let batch =
            WireBatch::new(CLIENT_BATCH.to_owned(), vec![shift], vec![order]).expect("wire batch");
        let payload = batch.payload_json().expect("payload");

        assert_eq!(parse_payload(&payload).expect("parse"), batch);
        assert!(payload.contains("\"batchHash\":"));
    }
}
