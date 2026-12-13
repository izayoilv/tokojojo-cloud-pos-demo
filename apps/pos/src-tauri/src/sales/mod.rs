//! Sale engine, receipts, and invoice generation.

pub mod offline;
pub mod receipt;
pub mod returns;
pub mod service;
pub mod signature;
pub mod totals;

pub use offline::OfflineSaleService;
pub use receipt::{Receipt, ReceiptItem, ReceiptPayment, ReceiptService, ReceiptSettingsSnapshot};
pub use returns::{
    ReturnGates, ReturnService, SaleMutationOutcome, SaleReturnItemRequest, SaleReturnRequest,
};
pub use service::{
    PreparedSale, SaleItemRequest, SaleOutcome, SalePaymentRequest, SaleRequest, SaleService,
};
