//! Catalog, stock, customer, and settings cache.

pub mod service;

pub use service::{
    CatalogService, CatalogSyncOptions, CatalogSyncOutcome, RECEIPT_SETTINGS_KEY, ReceiptSettings,
    STORE_SETTINGS_KEY, StoreSettings, load_receipt_settings, load_store_settings,
};
