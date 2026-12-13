//! Print-ready receipt documents for the system print dialog.
//!
//! The Rust side only builds the text and HTML documents. The webview shows
//! them and calls `window.print()`; there is no OS print call, ESC/POS
//! transport, or external resource in this module.

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ipc::dto::{
    PaymentMethod, SaleSettlement as SaleSettlementView, SaleSource as SaleSourceView,
    SaleStatus as SaleStatusView, SyncState,
};
use crate::sales::receipt::Receipt;

/// Receipt paper width supported by the print dialog.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export_to = "bindings/")]
pub enum PaperSize {
    #[serde(rename = "MM58")]
    Mm58,
    #[serde(rename = "MM80")]
    Mm80,
}

impl PaperSize {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Mm58 => "MM58",
            Self::Mm80 => "MM80",
        }
    }

    pub fn from_setting(value: &str) -> Self {
        match value {
            "MM58" => Self::Mm58,
            _ => Self::Mm80,
        }
    }

    const fn text_width(self) -> usize {
        match self {
            Self::Mm58 => 32,
            Self::Mm80 => 48,
        }
    }

    const fn css_width(self) -> &'static str {
        match self {
            Self::Mm58 => "58mm",
            Self::Mm80 => "80mm",
        }
    }
}

/// A self-contained document the webview can print through the system dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct PrintDocument {
    pub text: String,
    pub html: String,
    pub paper_size: PaperSize,
    pub auto_print: bool,
}

pub trait ReceiptPrinter {
    fn print_system_dialog(&self, receipt: &Receipt) -> PrintDocument;
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SystemDialogPrinter;

impl ReceiptPrinter for SystemDialogPrinter {
    fn print_system_dialog(&self, receipt: &Receipt) -> PrintDocument {
        PrintDocument {
            text: render_text(receipt),
            html: render_html(receipt),
            paper_size: receipt.receipt_settings.paper_size,
            auto_print: receipt.receipt_settings.auto_print,
        }
    }
}

fn render_text(receipt: &Receipt) -> String {
    let width = receipt.receipt_settings.paper_size.text_width();
    let mut lines = Vec::new();

    match &receipt.store {
        Some(store) => {
            push_center(&mut lines, &store.store_name, width);
            if let Some(tagline) = &store.tagline {
                push_center(&mut lines, tagline, width);
            }
            if let Some(location) = store_location(store) {
                push_center(&mut lines, &location, width);
            }
            if let Some(phone) = &store.phone {
                push_center(&mut lines, &format!("Telp: {phone}"), width);
            }
            if let Some(npwp) = &store.npwp {
                push_center(&mut lines, &format!("NPWP: {npwp}"), width);
            }
        }
        None => push_center(&mut lines, "STRUK PENJUALAN", width),
    }

    push_separator(&mut lines, width);
    push_pair(&mut lines, "No. Lokal", &receipt.local_no, width);
    if let Some(invoice) = &receipt.invoice_no {
        push_pair(&mut lines, "Invoice", invoice, width);
    }
    push_pair(&mut lines, "Waktu", &receipt.created_at, width);
    push_pair(&mut lines, "Kasir", &receipt.cashier_name, width);
    if let Some(customer) = &receipt.customer_name {
        push_pair(&mut lines, "Pelanggan", customer, width);
    }
    push_pair(
        &mut lines,
        "Pembayaran",
        settlement_label(receipt.settlement),
        width,
    );
    push_pair(&mut lines, "Sumber", source_label(receipt.source), width);
    if receipt.status == SaleStatusView::Voided {
        push_center(&mut lines, "*** VOID ***", width);
    }
    push_separator(&mut lines, width);

    for item in &receipt.items {
        for line in wrap(&one_line(&item.name), width) {
            lines.push(line);
        }
        if receipt.receipt_settings.show_price {
            let left = format!(
                "  {} {} x {}",
                one_line(&item.qty),
                one_line(&item.unit),
                item.unit_price.as_deref().map(amount).unwrap_or_default()
            );
            let right = item.subtotal.as_deref().map(amount).unwrap_or_default();
            push_pair(&mut lines, &left, &right, width);
            if let Some(discount) = item.discount.as_deref()
                && is_nonzero(discount)
            {
                push_pair(&mut lines, "  Diskon", &discount_amount(discount), width);
            }
        } else {
            lines.push(format!(
                "  {} {}",
                one_line(&item.qty),
                one_line(&item.unit)
            ));
        }
    }

    push_separator(&mut lines, width);
    push_pair(&mut lines, "Subtotal", &amount(&receipt.subtotal), width);
    push_pair(
        &mut lines,
        "Diskon",
        &discount_amount(&receipt.discount),
        width,
    );
    push_pair(&mut lines, "TOTAL", &amount(&receipt.total_amount), width);
    if is_nonzero(&receipt.refunded_amount) {
        push_pair(
            &mut lines,
            "Retur",
            &discount_amount(&receipt.refunded_amount),
            width,
        );
    }

    for payment in &receipt.payments {
        push_pair(
            &mut lines,
            payment_method_label(payment.method),
            &amount(&payment.amount),
            width,
        );
        if let Some(reference) = &payment.reference {
            for line in wrap(&format!("  Ref: {}", one_line(reference)), width) {
                lines.push(line);
            }
        }
    }
    if is_nonzero(&receipt.change) {
        push_pair(&mut lines, "Kembali", &amount(&receipt.change), width);
    }
    if let Some(outstanding) = &receipt.outstanding {
        push_pair(&mut lines, "HUTANG", &amount(outstanding), width);
    }

    push_separator(&mut lines, width);
    push_pair(
        &mut lines,
        "Sinkronisasi",
        sync_label(receipt.sync_state),
        width,
    );
    if receipt.invoice_no.is_none() {
        push_center(&mut lines, "Struk lokal, belum tersinkron", width);
    }
    push_separator(&mut lines, width);
    push_center(
        &mut lines,
        receipt
            .receipt_settings
            .footer_text
            .as_deref()
            .unwrap_or("Terima kasih"),
        width,
    );

    let mut text = lines.join("\n");
    text.push('\n');
    text
}

fn render_html(receipt: &Receipt) -> String {
    let mut html = String::new();
    let css_width = receipt.receipt_settings.paper_size.css_width();

    html.push_str(
        "<!DOCTYPE html>\n<html lang=\"id\">\n<head>\n<meta charset=\"utf-8\">\n<title>Struk ",
    );
    html.push_str(&html_text(&receipt.local_no));
    html.push_str("</title>\n<style>\n");
    html.push_str("* { box-sizing: border-box; }\n");
    html.push_str("html, body { margin: 0; padding: 0; background: #fff; color: #000; }\n");
    html.push_str("body { font-family: \"Courier New\", Courier, monospace; font-size: 11px; line-height: 1.35; }\n");
    html.push_str(".receipt { width: ");
    html.push_str(css_width);
    html.push_str("; margin: 0 auto; padding: 6px; }\n");
    html.push_str(".header { text-align: center; }\n");
    html.push_str(".header h1 { margin: 0; font-size: 14px; letter-spacing: 0.08em; text-transform: uppercase; }\n");
    html.push_str(".header p, .footer p, .sync p { margin: 2px 0; }\n");
    html.push_str(".meta, .totals, .payments, .sync { margin-top: 6px; }\n");
    html.push_str(".row { display: flex; justify-content: space-between; gap: 8px; }\n");
    html.push_str(".row span:last-child { text-align: right; white-space: nowrap; }\n");
    html.push_str(".items { width: 100%; border-collapse: collapse; margin-top: 6px; }\n");
    html.push_str(
        ".items th, .items td { padding: 2px 0; vertical-align: top; text-align: left; }\n",
    );
    html.push_str(".items .num { text-align: right; white-space: nowrap; }\n");
    html.push_str(".items .item-name { word-break: break-word; }\n");
    html.push_str(".total { border-top: 1px dashed #000; margin-top: 4px; padding-top: 4px; font-weight: 700; }\n");
    html.push_str(".void { border: 2px solid #000; padding: 4px; text-align: center; font-weight: 700; margin: 6px 0; }\n");
    html.push_str(".footer, .sync { border-top: 1px dashed #000; padding-top: 4px; }\n");
    html.push_str(".footer { text-align: center; }\n");
    html.push_str(".debt { font-weight: 700; }\n");
    html.push_str("@media print { body { margin: 0; } .receipt { padding: 0; } }\n");
    html.push_str("</style>\n</head>\n<body>\n<main class=\"receipt\">\n");

    html.push_str("<header class=\"header\">\n");
    match &receipt.store {
        Some(store) => {
            html.push_str("<h1>");
            html.push_str(&html_text(&store.store_name));
            html.push_str("</h1>\n");
            if let Some(tagline) = &store.tagline {
                html.push_str("<p>");
                html.push_str(&html_text(tagline));
                html.push_str("</p>\n");
            }
            if let Some(location) = store_location(store) {
                html.push_str("<p>");
                html.push_str(&html_text(&location));
                html.push_str("</p>\n");
            }
            if let Some(phone) = &store.phone {
                html.push_str("<p>Telp: ");
                html.push_str(&html_text(phone));
                html.push_str("</p>\n");
            }
            if let Some(npwp) = &store.npwp {
                html.push_str("<p>NPWP: ");
                html.push_str(&html_text(npwp));
                html.push_str("</p>\n");
            }
        }
        None => html.push_str("<h1>STRUK PENJUALAN</h1>\n"),
    }
    html.push_str("</header>\n");

    if receipt.status == SaleStatusView::Voided {
        html.push_str("<p class=\"void\">VOID</p>\n");
    }

    html.push_str("<section class=\"meta\">\n");
    push_html_row(&mut html, "No. Lokal", &receipt.local_no);
    if let Some(invoice) = &receipt.invoice_no {
        push_html_row(&mut html, "Invoice", invoice);
    }
    push_html_row(&mut html, "Waktu", &receipt.created_at);
    push_html_row(&mut html, "Kasir", &receipt.cashier_name);
    if let Some(customer) = &receipt.customer_name {
        push_html_row(&mut html, "Pelanggan", customer);
    }
    push_html_row(
        &mut html,
        "Pembayaran",
        settlement_label(receipt.settlement),
    );
    push_html_row(&mut html, "Sumber", source_label(receipt.source));
    html.push_str("</section>\n");

    html.push_str("<table class=\"items\">\n<thead><tr><th>Barang</th><th class=\"num\">Qty</th>");
    if receipt.receipt_settings.show_price {
        html.push_str("<th class=\"num\">Harga</th><th class=\"num\">Diskon</th><th class=\"num\">Subtotal</th>");
    }
    html.push_str("</tr></thead>\n<tbody>\n");
    for item in &receipt.items {
        html.push_str("<tr><td class=\"item-name\">");
        html.push_str(&html_text(&item.name));
        html.push_str("</td><td class=\"num\">");
        html.push_str(&html_text(&item.qty));
        html.push(' ');
        html.push_str(&html_text(&item.unit));
        html.push_str("</td>");
        if receipt.receipt_settings.show_price {
            html.push_str("<td class=\"num\">");
            if let Some(price) = item.unit_price.as_deref() {
                html.push_str(&html_text(&amount(price)));
            }
            html.push_str("</td><td class=\"num\">");
            if let Some(discount) = item.discount.as_deref() {
                html.push_str(&html_text(&discount_amount(discount)));
            }
            html.push_str("</td><td class=\"num\">");
            if let Some(subtotal) = item.subtotal.as_deref() {
                html.push_str(&html_text(&amount(subtotal)));
            }
            html.push_str("</td>");
        }
        html.push_str("</tr>\n");
    }
    html.push_str("</tbody>\n</table>\n");

    html.push_str("<section class=\"totals\">\n");
    push_html_row(&mut html, "Subtotal", &amount(&receipt.subtotal));
    push_html_row(&mut html, "Diskon", &discount_amount(&receipt.discount));
    html.push_str("<div class=\"row total\"><span>TOTAL</span><span>");
    html.push_str(&html_text(&amount(&receipt.total_amount)));
    html.push_str("</span></div>\n");
    if is_nonzero(&receipt.refunded_amount) {
        push_html_row(
            &mut html,
            "Retur",
            &discount_amount(&receipt.refunded_amount),
        );
    }
    html.push_str("</section>\n");

    html.push_str("<section class=\"payments\">\n");
    for payment in &receipt.payments {
        push_html_row(
            &mut html,
            payment_method_label(payment.method),
            &amount(&payment.amount),
        );
        if let Some(reference) = &payment.reference {
            html.push_str("<div>Ref: ");
            html.push_str(&html_text(reference));
            html.push_str("</div>\n");
        }
    }
    if is_nonzero(&receipt.change) {
        push_html_row(&mut html, "Kembali", &amount(&receipt.change));
    }
    if let Some(outstanding) = &receipt.outstanding {
        html.push_str("<div class=\"row debt\"><span>HUTANG</span><span>");
        html.push_str(&html_text(&amount(outstanding)));
        html.push_str("</span></div>\n");
    }
    html.push_str("</section>\n");

    html.push_str("<section class=\"sync\">\n");
    push_html_row(&mut html, "Sinkronisasi", sync_label(receipt.sync_state));
    if receipt.invoice_no.is_none() {
        html.push_str("<p>Struk lokal, belum tersinkron</p>\n");
    }
    html.push_str("</section>\n");

    html.push_str("<footer class=\"footer\">\n<p>");
    html.push_str(&html_text(
        receipt
            .receipt_settings
            .footer_text
            .as_deref()
            .unwrap_or("Terima kasih"),
    ));
    html.push_str("</p>\n</footer>\n");
    html.push_str("</main>\n</body>\n</html>");
    html
}

fn store_location(store: &crate::catalog::StoreSettings) -> Option<String> {
    let parts: Vec<&str> = [store.address.as_deref(), store.city.as_deref()]
        .into_iter()
        .flatten()
        .filter(|part| !part.trim().is_empty())
        .collect();
    (!parts.is_empty()).then(|| parts.join(", "))
}

fn push_separator(lines: &mut Vec<String>, width: usize) {
    lines.push("-".repeat(width));
}

fn push_center(lines: &mut Vec<String>, text: &str, width: usize) {
    for line in wrap(&one_line(text), width) {
        let length = line.chars().count();
        let padding = width.saturating_sub(length) / 2;
        lines.push(format!("{}{}", " ".repeat(padding), line));
    }
}

fn push_pair(lines: &mut Vec<String>, left: &str, right: &str, width: usize) {
    let left = one_line(left);
    let right = one_line(right);
    let left_len = left.chars().count();
    let right_len = right.chars().count();
    if left_len + right_len < width {
        lines.push(format!(
            "{left}{}{right}",
            " ".repeat(width - left_len - right_len)
        ));
    } else {
        lines.extend(wrap(&left, width));
        if right_len <= width {
            lines.push(format!("{}{right}", " ".repeat(width - right_len)));
        } else {
            lines.extend(wrap(&right, width));
        }
    }
}

fn wrap(text: &str, width: usize) -> Vec<String> {
    let width = width.max(1);
    let mut lines = Vec::new();
    let mut current = String::new();

    for word in text.split_whitespace() {
        let word_len = word.chars().count();
        if word_len > width {
            if !current.is_empty() {
                lines.push(std::mem::take(&mut current));
            }
            let mut chunk = String::new();
            for character in word.chars() {
                chunk.push(character);
                if chunk.chars().count() == width {
                    lines.push(std::mem::take(&mut chunk));
                }
            }
            current = chunk;
            continue;
        }

        let current_len = current.chars().count();
        let needed = if current.is_empty() {
            word_len
        } else {
            current_len + 1 + word_len
        };
        if needed > width {
            lines.push(std::mem::take(&mut current));
            current.push_str(word);
        } else {
            if !current.is_empty() {
                current.push(' ');
            }
            current.push_str(word);
        }
    }

    if !current.is_empty() {
        lines.push(current);
    }
    if lines.is_empty() {
        lines.push(String::new());
    }
    lines
}

fn one_line(value: &str) -> String {
    value
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect::<String>()
        .trim()
        .to_owned()
}

fn html_text(value: &str) -> String {
    escape_html(&one_line(value))
}

fn escape_html(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            _ => escaped.push(character),
        }
    }
    escaped
}

fn push_html_row(html: &mut String, label: &str, value: &str) {
    html.push_str("<div class=\"row\"><span>");
    html.push_str(&html_text(label));
    html.push_str("</span><span>");
    html.push_str(&html_text(value));
    html.push_str("</span></div>\n");
}

fn amount(value: &str) -> String {
    match value.parse::<Decimal>() {
        Ok(value) => {
            let value = value.normalize();
            let negative = value.is_sign_negative();
            let text = value.abs().to_string();
            let (whole, fraction) = text.split_once('.').unwrap_or((text.as_str(), ""));
            let grouped = group_digits(whole);
            let sign = if negative { "-" } else { "" };
            if fraction.is_empty() {
                format!("Rp {sign}{grouped}")
            } else {
                format!("Rp {sign}{grouped},{fraction}")
            }
        }
        Err(_) => one_line(value),
    }
}

fn group_digits(value: &str) -> String {
    let digits: Vec<char> = value.chars().collect();
    let mut grouped = String::with_capacity(digits.len() + digits.len() / 3);
    for (index, digit) in digits.iter().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            grouped.push('.');
        }
        grouped.push(*digit);
    }
    grouped
}

fn discount_amount(value: &str) -> String {
    if is_nonzero(value) {
        format!("-{}", amount(value))
    } else {
        amount(value)
    }
}

fn is_nonzero(value: &str) -> bool {
    value
        .parse::<Decimal>()
        .map(|value| !value.is_zero())
        .unwrap_or(true)
}

fn settlement_label(value: SaleSettlementView) -> &'static str {
    match value {
        SaleSettlementView::Cash => "TUNAI",
        SaleSettlementView::Qris => "QRIS",
        SaleSettlementView::Debit => "DEBIT",
        SaleSettlementView::Transfer => "TRANSFER",
        SaleSettlementView::Debt => "HUTANG",
        SaleSettlementView::Mixed => "CAMPURAN",
    }
}

fn source_label(value: SaleSourceView) -> &'static str {
    match value {
        SaleSourceView::Online => "ONLINE",
        SaleSourceView::Offline => "OFFLINE",
        SaleSourceView::Grace => "GRACE",
    }
}

fn payment_method_label(value: PaymentMethod) -> &'static str {
    match value {
        PaymentMethod::Cash => "TUNAI",
        PaymentMethod::Qris => "QRIS",
        PaymentMethod::Debit => "DEBIT",
        PaymentMethod::Transfer => "TRANSFER",
    }
}

fn sync_label(value: SyncState) -> &'static str {
    match value {
        SyncState::Pending => "BELUM TERSINKRON",
        SyncState::Synced => "TERSINKRON",
        SyncState::Quarantined => "KARANTINA",
    }
}

#[cfg(test)]
mod tests {
    use crate::catalog::StoreSettings;
    use crate::ipc::dto::{PaymentMethod, SaleSettlement, SaleSource, SaleStatus, SyncState};
    use crate::sales::receipt::{Receipt, ReceiptItem, ReceiptPayment, ReceiptSettingsSnapshot};

    use super::*;

    const TIMESTAMP: &str = "2026-12-10T10:00:00.000Z";

    fn receipt() -> Receipt {
        Receipt {
            local_no: "POS-7".to_owned(),
            invoice_no: None,
            store: Some(StoreSettings {
                store_name: "Toko Jojo".to_owned(),
                tagline: Some("Segar setiap hari".to_owned()),
                address: Some("Jl. Mawar 1".to_owned()),
                city: Some("Bandung".to_owned()),
                phone: Some("0811000111".to_owned()),
                npwp: Some("123456789".to_owned()),
                default_location: "STORE".to_owned(),
                low_stock_guidance: None,
                updated_at: TIMESTAMP.to_owned(),
            }),
            receipt_settings: ReceiptSettingsSnapshot {
                paper_size: PaperSize::Mm58,
                show_price: true,
                footer_text: Some("Terima kasih".to_owned()),
                auto_print: true,
                updated_at: Some(TIMESTAMP.to_owned()),
            },
            items: vec![ReceiptItem {
                name: "Teh".to_owned(),
                qty: "2".to_owned(),
                unit: "pcs".to_owned(),
                unit_price: Some("5000".to_owned()),
                discount: Some("0".to_owned()),
                subtotal: Some("10000".to_owned()),
            }],
            payments: vec![ReceiptPayment {
                method: PaymentMethod::Cash,
                amount: "10000".to_owned(),
                cash_received: Some("20000".to_owned()),
                change: Some("10000".to_owned()),
                reference: None,
            }],
            subtotal: "10000".to_owned(),
            discount: "0".to_owned(),
            total_amount: "10000".to_owned(),
            refunded_amount: "0".to_owned(),
            paid: "10000".to_owned(),
            change: "10000".to_owned(),
            outstanding: None,
            settlement: SaleSettlement::Cash,
            source: SaleSource::Offline,
            status: SaleStatus::Completed,
            sync_state: SyncState::Pending,
            customer_name: None,
            cashier_name: "Budi".to_owned(),
            client_created_at: TIMESTAMP.to_owned(),
            created_at: TIMESTAMP.to_owned(),
            server_received_at: None,
        }
    }

    #[test]
    fn system_dialog_document_is_self_contained_and_print_safe() {
        let document = SystemDialogPrinter.print_system_dialog(&receipt());

        assert!(!document.text.trim().is_empty());
        assert!(!document.html.trim().is_empty());
        assert!(document.html.starts_with("<!DOCTYPE html>"));
        assert!(document.html.contains("<html"));
        assert!(document.html.ends_with("</html>"));
        let lower = document.html.to_lowercase();
        for forbidden in ["http://", "https://", "<script", "<link", "<iframe", "src="] {
            assert!(
                !lower.contains(forbidden),
                "HTML must not contain {forbidden}"
            );
        }
        assert!(document.text.contains("POS-7"));
        assert!(document.text.contains("Toko Jojo"));
        assert!(document.text.contains("TOTAL"));
        assert!(document.text.contains("BELUM TERSINKRON"));
        assert!(document.text.contains("Rp 10.000"));
        assert!(document.html.contains("Rp 10.000"));
    }

    #[test]
    fn html_escapes_every_dynamic_text_field() {
        let mut receipt = receipt();
        let store = receipt.store.as_mut().expect("store");
        store.store_name = "<script>alert(\"toko\")</script> & Co".to_owned();
        store.tagline = Some("It's <b>fresh</b> & good".to_owned());
        store.address = Some("Jl. \"Mawar\" <b>1</b>".to_owned());
        store.city = Some("Bandung & \"Pusat\"".to_owned());
        receipt.invoice_no = Some("INV-\"7\"".to_owned());
        receipt.items[0].name = "<script>product</script> & \"Teh\"".to_owned();
        receipt.customer_name = Some("<img src=x onerror=\"alert('x')\"> & Sari".to_owned());
        receipt.cashier_name = "Budi & \"Sari\"".to_owned();
        receipt.receipt_settings.footer_text =
            Some("<script>footer & 'quoted'</script>".to_owned());

        let document = SystemDialogPrinter.print_system_dialog(&receipt);
        let lower = document.html.to_lowercase();

        assert!(!lower.contains("<script"));
        assert!(!lower.contains("<img"));
        assert!(!lower.contains("<b>"));
        assert!(
            document
                .html
                .contains("&lt;script&gt;product&lt;/script&gt; &amp; &quot;Teh&quot;")
        );
        assert!(document.html.contains("Budi &amp; &quot;Sari&quot;"));
        assert!(
            document
                .html
                .contains("&lt;script&gt;footer &amp; &#39;quoted&#39;&lt;/script&gt;")
        );
        assert!(
            document
                .html
                .contains("&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt; &amp; Sari")
        );
        assert!(document.text.contains("Budi & \"Sari\""));
        assert!(!document.text.contains('\u{0}'));
    }

    #[test]
    fn show_price_controls_the_line_prices_in_both_documents() {
        let visible = SystemDialogPrinter.print_system_dialog(&receipt());
        assert!(visible.text.contains("Rp 5.000"));
        assert!(visible.html.contains("Rp 5.000"));
        assert!(visible.html.contains("Harga"));

        let mut hidden = receipt();
        hidden.receipt_settings.show_price = false;
        hidden.items[0].unit_price = None;
        hidden.items[0].discount = None;
        hidden.items[0].subtotal = None;
        let document = SystemDialogPrinter.print_system_dialog(&hidden);

        assert!(!document.text.contains("Rp 5.000"));
        assert!(!document.html.contains("Rp 5.000"));
        assert!(!document.html.contains("Harga"));
        assert!(document.text.contains("2 pcs"));
    }

    #[test]
    fn paper_size_and_auto_print_come_from_the_receipt_snapshot() {
        let document = SystemDialogPrinter.print_system_dialog(&receipt());
        assert_eq!(document.paper_size, PaperSize::Mm58);
        assert!(document.auto_print);
        assert!(document.html.contains("width: 58mm"));
        assert!(
            document
                .text
                .lines()
                .all(|line| line.chars().count() <= PaperSize::Mm58.text_width())
        );

        let mut eighty = receipt();
        eighty.receipt_settings.paper_size = PaperSize::Mm80;
        eighty.receipt_settings.auto_print = false;
        let document = SystemDialogPrinter.print_system_dialog(&eighty);
        assert_eq!(document.paper_size, PaperSize::Mm80);
        assert!(!document.auto_print);
        assert!(document.html.contains("width: 80mm"));
    }

    #[test]
    fn debt_receipt_shows_the_outstanding_amount_and_customer() {
        let mut receipt = receipt();
        receipt.settlement = SaleSettlement::Debt;
        receipt.paid = "5000".to_owned();
        receipt.change = "0".to_owned();
        receipt.outstanding = Some("5000".to_owned());
        receipt.customer_name = Some("Sari".to_owned());
        receipt.sync_state = SyncState::Synced;
        receipt.invoice_no = Some("INV-0007".to_owned());

        let document = SystemDialogPrinter.print_system_dialog(&receipt);

        assert!(document.text.contains("HUTANG"));
        assert!(document.text.contains("Rp 5.000"));
        assert!(document.text.contains("Sari"));
        assert!(document.text.contains("TERSINKRON"));
        assert!(document.text.contains("INV-0007"));
        assert!(document.html.contains("HUTANG"));
        assert!(document.html.contains("Sari"));
        assert!(document.html.contains("INV-0007"));
    }

    #[test]
    fn paper_size_mapping_defaults_to_eighty_millimetres() {
        assert_eq!(PaperSize::from_setting("MM58"), PaperSize::Mm58);
        assert_eq!(PaperSize::from_setting("MM80"), PaperSize::Mm80);
        assert_eq!(PaperSize::from_setting("unknown"), PaperSize::Mm80);
        assert_eq!(PaperSize::Mm58.as_str(), "MM58");
        assert_eq!(PaperSize::Mm80.as_str(), "MM80");
    }
}
