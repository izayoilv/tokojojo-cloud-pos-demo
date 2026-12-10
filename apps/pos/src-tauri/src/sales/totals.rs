//! Decimal-only cart validation, totals, and settlement rules.
//!
//! Money and quantities enter as strings and are parsed with `rust_decimal`;
//! no binary floating point ever touches an amount. Money is whole rupiah,
//! quantities may be fractional, and discounts are per unit.

use std::str::FromStr;

use rust_decimal::Decimal;

use crate::api::error::VALIDATION_FAILED;
use crate::db::repos::sales::{PaymentMethod, SaleSettlement};
use crate::error::PosError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedLine {
    pub qty: Decimal,
    pub qty_base: Decimal,
    pub unit_price: Decimal,
    pub discount: Decimal,
    pub subtotal: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedPayment {
    pub method: PaymentMethod,
    pub amount: Decimal,
    pub cash_received: Option<Decimal>,
    pub change: Option<Decimal>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedTotals {
    pub subtotal: Decimal,
    pub discount: Decimal,
    pub total_amount: Decimal,
    pub paid: Decimal,
    pub change: Decimal,
}

pub fn quantity(label: &str, value: &str) -> Result<Decimal, PosError> {
    let quantity = parse(label, value)?;
    if quantity <= Decimal::ZERO {
        return Err(invalid(format!("{label} must be greater than 0")));
    }
    Ok(quantity)
}

pub fn conversion(label: &str, value: &str) -> Result<Decimal, PosError> {
    let conversion = parse(label, value)?;
    if conversion <= Decimal::ZERO {
        return Err(invalid(format!("{label} must be greater than 0")));
    }
    Ok(conversion)
}

pub fn money(label: &str, value: &str) -> Result<Decimal, PosError> {
    let money = parse(label, value)?;
    if money < Decimal::ZERO || !money.fract().is_zero() {
        return Err(invalid(format!(
            "{label} must be a non-negative whole rupiah amount"
        )));
    }
    Ok(money)
}

pub fn payment_method(value: &str) -> Result<PaymentMethod, PosError> {
    match value {
        "CASH" => Ok(PaymentMethod::Cash),
        "QRIS" => Ok(PaymentMethod::Qris),
        "DEBIT" => Ok(PaymentMethod::Debit),
        "TRANSFER" => Ok(PaymentMethod::Transfer),
        "DEBT" => Err(invalid(
            "DEBT is a settlement, not a payment method; leave it out of payments",
        )),
        other => Err(invalid(format!("unknown payment method {other:?}"))),
    }
}

pub fn line(
    qty: &str,
    unit_price: &str,
    discount: Option<&str>,
    conversion_qty: &str,
) -> Result<ValidatedLine, PosError> {
    let qty = quantity("qty", qty)?;
    let unit_price = money("unitPrice", unit_price)?;
    let discount = match discount {
        Some(value) => money("discount", value)?,
        None => Decimal::ZERO,
    };
    if discount > unit_price {
        return Err(invalid("discount must be between 0 and unitPrice"));
    }
    let conversion_qty = conversion("conversionQty", conversion_qty)?;

    Ok(ValidatedLine {
        qty,
        qty_base: qty * conversion_qty,
        unit_price,
        discount,
        subtotal: qty * unit_price,
    })
}

pub fn payment(
    method: PaymentMethod,
    amount: &str,
    cash_received: Option<&str>,
) -> Result<ValidatedPayment, PosError> {
    let amount = money("amount", amount)?;
    if amount <= Decimal::ZERO {
        return Err(invalid("payment amount must be greater than 0"));
    }

    match method {
        PaymentMethod::Cash => {
            let cash_received = match cash_received {
                Some(value) => money("cashReceived", value)?,
                None => amount,
            };
            if cash_received < amount {
                return Err(invalid("cashReceived must be at least the amount"));
            }
            Ok(ValidatedPayment {
                method,
                amount,
                cash_received: Some(cash_received),
                change: Some(cash_received - amount),
            })
        }
        _ => {
            let received = match cash_received {
                Some(value) => money("cashReceived", value)?,
                None => Decimal::ZERO,
            };
            if received != Decimal::ZERO {
                return Err(invalid(
                    "non-cash payments must omit cashReceived or pass 0",
                ));
            }
            Ok(ValidatedPayment {
                method,
                amount,
                cash_received: None,
                change: Some(Decimal::ZERO),
            })
        }
    }
}

pub fn totals(
    lines: &[ValidatedLine],
    payments: &[ValidatedPayment],
) -> Result<ValidatedTotals, PosError> {
    if lines.is_empty() {
        return Err(invalid("a sale requires at least one item"));
    }
    let subtotal = lines.iter().map(|line| line.subtotal).sum();
    let discount = lines
        .iter()
        .map(|line| line.qty * line.discount)
        .sum::<Decimal>();
    let total_amount = subtotal - discount;
    let paid = payments.iter().map(|payment| payment.amount).sum();
    if paid > total_amount {
        return Err(invalid("payments exceed the sale total"));
    }
    let change = payments
        .iter()
        .filter_map(|payment| payment.change)
        .sum::<Decimal>();

    Ok(ValidatedTotals {
        subtotal,
        discount,
        total_amount,
        paid,
        change,
    })
}

pub fn settlement(payments: &[ValidatedPayment], totals: &ValidatedTotals) -> SaleSettlement {
    if totals.paid < totals.total_amount {
        return SaleSettlement::Debt;
    }
    if payments.is_empty() {
        return SaleSettlement::Cash;
    }
    let first = payments[0].method;
    if payments.iter().any(|payment| payment.method != first) {
        return SaleSettlement::Mixed;
    }
    match first {
        PaymentMethod::Cash => SaleSettlement::Cash,
        PaymentMethod::Qris => SaleSettlement::Qris,
        PaymentMethod::Debit => SaleSettlement::Debit,
        PaymentMethod::Transfer => SaleSettlement::Transfer,
    }
}

pub fn money_string(value: Decimal) -> String {
    value.normalize().to_string()
}

pub fn quantity_string(value: Decimal) -> String {
    value.normalize().to_string()
}

fn parse(label: &str, value: &str) -> Result<Decimal, PosError> {
    if value.trim() != value || value.is_empty() {
        return Err(invalid(format!("{label} is not a decimal string")));
    }
    Decimal::from_str(value)
        .map_err(|error| invalid(format!("{label} is not a valid decimal: {error}")))
}

fn invalid(message: impl Into<String>) -> PosError {
    PosError::new(VALIDATION_FAILED, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(qty: &str, price: &str, discount: Option<&str>, conversion: &str) -> ValidatedLine {
        super::line(qty, price, discount, conversion).expect("valid line")
    }

    fn payment(method: PaymentMethod, amount: &str, received: Option<&str>) -> ValidatedPayment {
        super::payment(method, amount, received).expect("valid payment")
    }

    #[test]
    fn line_totals_apply_per_unit_discount_and_conversion() {
        let prepared = line("2", "10000", Some("500"), "1");

        assert_eq!(prepared.qty.to_string(), "2");
        assert_eq!(prepared.qty_base.to_string(), "2");
        assert_eq!(prepared.unit_price.to_string(), "10000");
        assert_eq!(prepared.discount.to_string(), "500");
        assert_eq!(prepared.subtotal.to_string(), "20000");

        assert_eq!(money_string(prepared.subtotal), "20000");
        assert_eq!(money_string(prepared.discount), "500");
    }

    #[test]
    fn fractional_quantity_multiplies_the_base_conversion() {
        let prepared = line("1.5", "10000", None, "12");
        let totals = totals(
            std::slice::from_ref(&prepared),
            &[payment(PaymentMethod::Cash, "15000", Some("15000"))],
        )
        .expect("totals");

        assert_eq!(quantity_string(prepared.qty_base), "18");
        assert_eq!(money_string(prepared.subtotal), "15000");
        assert_eq!(money_string(totals.total_amount), "15000");
    }

    #[test]
    fn sale_discount_is_quantity_times_the_per_unit_discount() {
        let prepared = line("3", "5000", Some("1000"), "1");
        let totals = totals(
            &[prepared],
            &[payment(PaymentMethod::Cash, "12000", Some("12000"))],
        )
        .expect("totals");

        assert_eq!(totals.subtotal.to_string(), "15000");
        assert_eq!(totals.discount.to_string(), "3000");
        assert_eq!(totals.total_amount.to_string(), "12000");
    }

    #[test]
    fn cash_change_is_cash_received_minus_amount() {
        let payments = [payment(PaymentMethod::Cash, "10000", Some("20000"))];
        let totals = totals(&[line("2", "5000", None, "1")], &payments).expect("totals");

        assert_eq!(payments[0].cash_received, Some(Decimal::from(20000)));
        assert_eq!(payments[0].change, Some(Decimal::from(10000)));
        assert_eq!(totals.change.to_string(), "10000");
    }

    #[test]
    fn partial_cash_and_debt_leaves_the_remainder_outstanding() {
        let prepared = line("2", "5000", None, "1");
        let payments = [payment(PaymentMethod::Cash, "3000", Some("3000"))];
        let totals = totals(&[prepared], &payments).expect("totals");

        assert_eq!(totals.total_amount.to_string(), "10000");
        assert_eq!(totals.paid.to_string(), "3000");
        assert_eq!(settlement(&payments, &totals), SaleSettlement::Debt);
        assert_eq!(
            money_string(totals.total_amount - totals.paid),
            "7000",
            "the DEBT remainder is total - paid"
        );
    }

    #[test]
    fn full_debt_has_no_payments() {
        let totals = totals(&[line("1", "5000", None, "1")], &[]).expect("totals");

        assert_eq!(settlement(&[], &totals), SaleSettlement::Debt);
    }

    #[test]
    fn mixed_electronic_payments_settle_as_mixed() {
        let payments = [
            payment(PaymentMethod::Cash, "3000", Some("3000")),
            payment(PaymentMethod::Qris, "7000", None),
        ];
        let totals = totals(&[line("2", "5000", None, "1")], &payments).expect("totals");

        assert_eq!(settlement(&payments, &totals), SaleSettlement::Mixed);
        assert_eq!(totals.paid.to_string(), "10000");
    }

    #[test]
    fn zero_total_without_payments_is_cash() {
        let totals = totals(&[line("1", "0", None, "1")], &[]).expect("totals");

        assert_eq!(totals.total_amount, Decimal::ZERO);
        assert_eq!(settlement(&[], &totals), SaleSettlement::Cash);
    }

    #[test]
    fn rejects_invalid_quantities_and_prices() {
        for value in ["0", "-1", "abc", "", " 1", "1.2.3"] {
            assert_eq!(
                quantity("qty", value).expect_err("invalid qty").code,
                VALIDATION_FAILED,
                "qty {value:?} must be rejected"
            );
        }
        for value in ["1000.5", "-1", "abc"] {
            assert_eq!(
                money("unitPrice", value).expect_err("invalid price").code,
                VALIDATION_FAILED,
                "price {value:?} must be rejected"
            );
        }
        assert_eq!(
            super::line("1", "1000", Some("1001"), "1")
                .expect_err("discount above unit price")
                .code,
            VALIDATION_FAILED
        );
        assert_eq!(
            super::line("1", "1000", None, "0")
                .expect_err("zero conversion")
                .code,
            VALIDATION_FAILED
        );
        assert_eq!(
            totals(&[], &[]).expect_err("empty sale").code,
            VALIDATION_FAILED
        );
    }

    #[test]
    fn rejects_invalid_payments_and_overpayment() {
        for value in ["0", "-1", "10.5", "abc"] {
            assert_eq!(
                super::payment(PaymentMethod::Cash, value, None)
                    .expect_err("invalid amount")
                    .code,
                VALIDATION_FAILED
            );
        }
        assert_eq!(
            super::payment(PaymentMethod::Cash, "10000", Some("9999"))
                .expect_err("short cash")
                .code,
            VALIDATION_FAILED
        );
        assert_eq!(
            super::payment(PaymentMethod::Qris, "10000", Some("1"))
                .expect_err("non-cash received")
                .code,
            VALIDATION_FAILED
        );
        let prepared = line("1", "10000", None, "1");
        assert_eq!(
            totals(
                &[prepared],
                &[payment(PaymentMethod::Cash, "10001", Some("10001"))]
            )
            .expect_err("overpay")
            .code,
            VALIDATION_FAILED
        );
    }

    #[test]
    fn debt_is_never_a_payment_method() {
        assert_eq!(
            payment_method("DEBT")
                .expect_err("DEBT payment method")
                .code,
            VALIDATION_FAILED
        );
        assert_eq!(payment_method("CASH").expect("cash"), PaymentMethod::Cash);
        assert_eq!(payment_method("QRIS").expect("qris"), PaymentMethod::Qris);
    }

    #[test]
    fn non_cash_accepts_zero_cash_received_and_omits_it() {
        let prepared = super::payment(PaymentMethod::Debit, "5000", Some("0")).expect("debit");

        assert_eq!(prepared.cash_received, None);
        assert_eq!(prepared.change, Some(Decimal::ZERO));
    }
}
