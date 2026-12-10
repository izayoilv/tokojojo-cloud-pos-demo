//! Catalog, stock, customer, and settings cache.

pub mod service;

pub use service::{
    CatalogService, CatalogSyncOptions, CatalogSyncOutcome, NewCustomer, RECEIPT_SETTINGS_KEY,
    ReceiptSettings, STORE_SETTINGS_KEY, StoreSettings, create_customer, load_receipt_settings,
    load_store_settings,
};
