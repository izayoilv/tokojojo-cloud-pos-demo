//! Sale engine, receipts, and invoice generation.

pub mod service;
pub mod signature;
pub mod totals;

pub use service::{
    PreparedSale, SaleItemRequest, SaleOutcome, SalePaymentRequest, SaleRequest, SaleService,
};
