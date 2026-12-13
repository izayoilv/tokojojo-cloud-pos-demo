//! Canonical per-order signing payload.
//!
//! The signed bytes are RFC 8785 JCS over exactly the object the API verifies
//! for offline batches: the order fields without `signature` plus the cashier
//! `userId`. Optional `customerId`, `cashReceived`, and `paymentRef` are
//! omitted when absent, and item/payment order is preserved.

use serde::Serialize;

use crate::crypto::jcs_canonicalize;
use crate::db::repos::sales::PaymentMethod;
use crate::error::PosError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OrderItem<'a> {
    pub product_id: &'a str,
    pub product_unit_id: &'a str,
    pub qty: &'a str,
    pub unit_price: &'a str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OrderPayment<'a> {
    pub method: PaymentMethod,
    pub amount: &'a str,
    pub cash_received: Option<&'a str>,
    pub payment_ref: Option<&'a str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OrderSigning<'a> {
    pub client_order_id: &'a str,
    pub client_seq: &'a str,
    pub client_created_at: &'a str,
    pub shift_id: &'a str,
    pub customer_id: Option<&'a str>,
    pub items: &'a [OrderItem<'a>],
    pub payments: &'a [OrderPayment<'a>],
    pub user_id: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalOrder<'a> {
    client_order_id: &'a str,
    client_seq: &'a str,
    client_created_at: &'a str,
    shift_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    customer_id: Option<&'a str>,
    items: Vec<CanonicalItem<'a>>,
    payments: Vec<CanonicalPayment<'a>>,
    user_id: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalItem<'a> {
    product_id: &'a str,
    product_unit_id: &'a str,
    qty: &'a str,
    unit_price: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalPayment<'a> {
    method: &'a str,
    amount: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    cash_received: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    payment_ref: Option<&'a str>,
}

pub fn canonical_order(order: &OrderSigning<'_>) -> Result<Vec<u8>, PosError> {
    let items = order
        .items
        .iter()
        .map(|item| CanonicalItem {
            product_id: item.product_id,
            product_unit_id: item.product_unit_id,
            qty: item.qty,
            unit_price: item.unit_price,
        })
        .collect();
    let payments = order
        .payments
        .iter()
        .map(|payment| CanonicalPayment {
            method: payment.method.as_str(),
            amount: payment.amount,
            cash_received: payment.cash_received,
            payment_ref: payment.payment_ref,
        })
        .collect();

    jcs_canonicalize(&CanonicalOrder {
        client_order_id: order.client_order_id,
        client_seq: order.client_seq,
        client_created_at: order.client_created_at,
        shift_id: order.shift_id,
        customer_id: order.customer_id,
        items,
        payments,
        user_id: order.user_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::device::DeviceKey;
    use crate::crypto::{b64url_decode_array, verify_ed25519, verifying_key_from_b64};

    const SEED: [u8; 32] = [0x42; 32];
    const KEY_ID: &str = "key-1";

    fn items() -> [OrderItem<'static>; 1] {
        [OrderItem {
            product_id: "product-1",
            product_unit_id: "unit-1",
            qty: "2",
            unit_price: "10000",
        }]
    }

    fn payments() -> [OrderPayment<'static>; 1] {
        [OrderPayment {
            method: PaymentMethod::Cash,
            amount: "19000",
            cash_received: Some("20000"),
            payment_ref: None,
        }]
    }

    #[test]
    fn canonical_order_has_the_api_wire_shape() {
        let items = items();
        let payments = payments();
        let canonical = canonical_order(&OrderSigning {
            client_order_id: "client-order-1",
            client_seq: "7",
            client_created_at: "2026-12-09T10:00:00.000Z",
            shift_id: "server-shift-1",
            customer_id: Some("customer-1"),
            items: &items,
            payments: &payments,
            user_id: "cashier-1",
        })
        .expect("canonical order");

        assert_eq!(
            String::from_utf8(canonical).expect("utf8 canonical"),
            concat!(
                r#"{"clientCreatedAt":"2026-12-09T10:00:00.000Z","#,
                r#""clientOrderId":"client-order-1","#,
                r#""clientSeq":"7","#,
                r#""customerId":"customer-1","#,
                r#""items":[{"productId":"product-1","productUnitId":"unit-1","#,
                r#""qty":"2","unitPrice":"10000"}],"#,
                r#""payments":[{"amount":"19000","cashReceived":"20000","#,
                r#""method":"CASH"}],"#,
                r#""shiftId":"server-shift-1","userId":"cashier-1"}"#
            )
        );
    }

    #[test]
    fn absent_optionals_are_omitted_and_array_order_is_preserved() {
        let items = [
            OrderItem {
                product_id: "product-2",
                product_unit_id: "unit-2",
                qty: "1",
                unit_price: "2000",
            },
            OrderItem {
                product_id: "product-1",
                product_unit_id: "unit-1",
                qty: "3",
                unit_price: "1000",
            },
        ];
        let payments = [
            OrderPayment {
                method: PaymentMethod::Cash,
                amount: "3000",
                cash_received: None,
                payment_ref: Some("ref-1"),
            },
            OrderPayment {
                method: PaymentMethod::Qris,
                amount: "2000",
                cash_received: None,
                payment_ref: None,
            },
        ];
        let canonical = canonical_order(&OrderSigning {
            client_order_id: "client-order-2",
            client_seq: "8",
            client_created_at: "2026-12-09T10:01:00.000Z",
            shift_id: "server-shift-1",
            customer_id: None,
            items: &items,
            payments: &payments,
            user_id: "cashier-1",
        })
        .expect("canonical order");
        let value: serde_json::Value = serde_json::from_slice(&canonical).expect("json");

        assert!(value.get("customerId").is_none());
        assert_eq!(value["items"][0]["productId"], "product-2");
        assert_eq!(value["items"][1]["productId"], "product-1");
        assert_eq!(value["payments"][0]["paymentRef"], "ref-1");
        assert!(value["payments"][1].get("paymentRef").is_none());
        assert!(value["payments"][1].get("cashReceived").is_none());
    }

    #[test]
    fn signed_order_has_three_parts_and_verifies_with_the_device_key() {
        let key = DeviceKey::from_seed(SEED, KEY_ID).expect("device key");
        let items = items();
        let payments = payments();
        let canonical = canonical_order(&OrderSigning {
            client_order_id: "client-order-1",
            client_seq: "7",
            client_created_at: "2026-12-09T10:00:00.000Z",
            shift_id: "server-shift-1",
            customer_id: None,
            items: &items,
            payments: &payments,
            user_id: "cashier-1",
        })
        .expect("canonical order");

        let signature = key.sign(&canonical);
        let parts: Vec<_> = signature.split(':').collect();
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0], "v1");
        assert_eq!(parts[1], KEY_ID);
        assert_eq!(parts[2].len(), 86);

        let verifying_key = verifying_key_from_b64(&key.public_key_b64()).expect("public key");
        verify_ed25519(&verifying_key, &canonical, parts[2]).expect("signature verifies");
        assert_eq!(
            b64url_decode_array::<32>(&key.public_key_b64())
                .expect("raw public key")
                .len(),
            32
        );
    }
}
