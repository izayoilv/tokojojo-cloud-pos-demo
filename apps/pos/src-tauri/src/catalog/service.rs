//! Catalog, stock, customer, and settings cache refresh.
//!
//! One sync fetches the complete catalog, both stock locations, the active
//! customer pages, and both settings documents before writing anything. A
//! complete fetch is applied in a single SQL transaction; an incomplete or
//! failed fetch leaves the previous mirror untouched and clears the cache
//! completeness flags.

use std::collections::HashSet;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::api::ApiClient;
use crate::api::error::{API_INVALID_RESPONSE, STALE_CATALOG, VALIDATION_FAILED};
use crate::api::operations::{
    CatalogSync, CreateCustomer, Customers, ReceiptSettings as ReceiptSettingsQuery, StockBalances,
    StoreSettings as StoreSettingsQuery, catalog_sync,
    create_customer as create_customer_operation, customers, receipt_settings, stock_balances,
    store_settings,
};
use crate::auth::acting::ActingUser;
use crate::auth::session::SessionManager;
use crate::db::PosDatabase;
use crate::db::repos::Repositories;
use crate::db::repos::catalog::{
    CatalogApplyOutcome, CatalogCategory, CatalogEntityType, CatalogProduct, CatalogProductEntry,
    CatalogProductUnit, CatalogSnapshot, CatalogSyncWrite, CatalogTombstone,
};
use crate::db::repos::customers::Customer;
use crate::db::repos::meta::CacheState;
use crate::db::repos::stock::{StockBalance, StockLocation, StockStatus};
use crate::db::repos::users::LocalUser;
use crate::error::{AUTH_REQUIRED, PosError, STORAGE_FAILED};

pub use crate::db::repos::settings::{RECEIPT_SETTINGS_KEY, STORE_SETTINGS_KEY};

pub const DEFAULT_PAGE_SIZE: u32 = 100;
pub const DEFAULT_MAX_PAGES: u32 = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CatalogSyncOptions {
    pub page_size: u32,
    pub max_pages: u32,
}

impl Default for CatalogSyncOptions {
    fn default() -> Self {
        Self {
            page_size: DEFAULT_PAGE_SIZE,
            max_pages: DEFAULT_MAX_PAGES,
        }
    }
}

/// Customer fields accepted from the POS UI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewCustomer {
    pub name: String,
    pub phone: Option<String>,
    pub address: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct CatalogSyncOutcome {
    pub applied: bool,
    pub products: usize,
    pub categories: usize,
    pub stock_balances: usize,
    pub customers: usize,
    pub warnings: Vec<String>,
    pub server_time: String,
}

/// Typed view of the cached `storeSettings` document for receipts and UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct StoreSettings {
    pub store_name: String,
    pub tagline: Option<String>,
    pub address: Option<String>,
    pub city: Option<String>,
    pub phone: Option<String>,
    pub npwp: Option<String>,
    pub default_location: String,
    pub low_stock_guidance: Option<String>,
    pub updated_at: String,
}

/// Typed view of the cached `receiptSettings` document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptSettings {
    pub paper_size: String,
    pub show_price: bool,
    pub footer_text: Option<String>,
    pub auto_print: bool,
    pub updated_at: String,
}

pub struct CatalogService;

/// Serializes every catalog sync in this process.
///
/// The IPC `catalog_sync` command, reconnect refreshes, and scheduled syncs all
/// call [`CatalogService::sync`] and therefore share this guard. Without it an
/// older, slower fetch could commit after a newer one and regress the mirror,
/// and an earlier failure could clear a newer success's completeness flags.
static SYNC_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

fn sync_lock() -> &'static tokio::sync::Mutex<()> {
    SYNC_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PageStatus {
    Complete,
    Capped,
    Inconsistent(String),
}

struct FetchedSnapshot {
    catalog: CatalogSnapshot,
    stock_balances: Vec<StockBalance>,
    customers: Vec<Customer>,
    store_settings: StoreSettings,
    receipt_settings: ReceiptSettings,
    server_time: String,
    warnings: Vec<String>,
    complete: bool,
}

impl CatalogService {
    pub async fn sync(
        client: &ApiClient,
        session: &SessionManager,
        options: CatalogSyncOptions,
    ) -> Result<CatalogSyncOutcome, PosError> {
        let _sync_guard = sync_lock().lock().await;

        let Some(device_id) = session.view().await.user_id else {
            return Err(PosError::new(
                AUTH_REQUIRED,
                "the terminal session has no device account identity",
            ));
        };
        let actor = ActingUser::for_terminal_read(&device_id)?;
        let context = session.request_context(Some(&actor)).await?;

        let options = CatalogSyncOptions {
            page_size: options.page_size.max(1),
            max_pages: options.max_pages.max(1),
        };

        let customer_candidates = {
            let database = session.database().await?;
            Repositories::new(&database)
                .customers
                .active_customer_ids()
                .await?
        };

        let fetched = match fetch_snapshot(client, session, &context, options).await {
            Ok(fetched) => fetched,
            Err(error) => {
                mark_cache_incomplete(session).await;
                return Err(error);
            }
        };

        if !fetched.complete {
            mark_cache_incomplete(session).await;
            return Ok(CatalogSyncOutcome {
                applied: false,
                products: fetched.catalog.products.len(),
                categories: fetched.catalog.categories.len(),
                stock_balances: fetched.stock_balances.len(),
                customers: fetched.customers.len(),
                warnings: fetched.warnings,
                server_time: fetched.server_time,
            });
        }

        let FetchedSnapshot {
            catalog,
            stock_balances,
            customers,
            store_settings,
            receipt_settings,
            server_time,
            mut warnings,
            ..
        } = fetched;

        let store_settings_json = serde_json::to_string(&store_settings).map_err(|error| {
            PosError::new(
                API_INVALID_RESPONSE,
                format!("store settings could not be serialized: {error}"),
            )
        })?;
        let receipt_settings_json = serde_json::to_string(&receipt_settings).map_err(|error| {
            PosError::new(
                API_INVALID_RESPONSE,
                format!("receipt settings could not be serialized: {error}"),
            )
        })?;

        let now = session.now_rfc3339();
        let write = CatalogSyncWrite {
            catalog,
            stock_balances,
            customers,
            customer_candidates,
            store_settings_json,
            receipt_settings_json,
            cache_state: CacheState {
                customers_complete: true,
                stock_complete: true,
                last_catalog_sync_at: Some(server_time.clone()),
                last_stock_sync_at: Some(now.clone()),
                last_server_time: Some(server_time.clone()),
                updated_at: now,
            },
        };

        let products = write.catalog.products.len();
        let categories = write.catalog.categories.len();
        let stock_balances = write.stock_balances.len();
        let customers = write.customers.len();

        let database = session.database().await?;
        let applied = Repositories::new(&database)
            .catalog
            .apply_catalog_sync(&write)
            .await?;

        if applied == CatalogApplyOutcome::DeferredPendingSales {
            warnings.push(
                "catalog sync deferred while sale outbox items are pending; keeping the previous mirror"
                    .to_owned(),
            );
            return Ok(CatalogSyncOutcome {
                applied: false,
                products,
                categories,
                stock_balances,
                customers,
                warnings,
                server_time,
            });
        }

        Ok(CatalogSyncOutcome {
            applied: true,
            products,
            categories,
            stock_balances,
            customers,
            warnings,
            server_time,
        })
    }

    /// Refreshes only the STORE/WAREHOUSE stock snapshot.
    ///
    /// Returns and voids change stock on the server. A complete two-location
    /// fetch replaces the local balances; an incomplete page keeps the old
    /// snapshot and returns `STALE_CATALOG` so the caller can warn without
    /// failing the already-committed return/void.
    pub async fn refresh_stock(
        client: &ApiClient,
        session: &SessionManager,
        options: CatalogSyncOptions,
    ) -> Result<usize, PosError> {
        let _sync_guard = sync_lock().lock().await;

        let Some(device_id) = session.view().await.user_id else {
            return Err(PosError::new(
                AUTH_REQUIRED,
                "the terminal session has no device account identity",
            ));
        };
        let actor = ActingUser::for_terminal_read(&device_id)?;
        let context = session.request_context(Some(&actor)).await?;

        let options = CatalogSyncOptions {
            page_size: options.page_size.max(1),
            max_pages: options.max_pages.max(1),
        };
        let updated_at = session.now_rfc3339();
        let mut balances = Vec::new();
        for (label, wire_location) in [
            ("STORE", stock_balances::StockLocation::STORE),
            ("WAREHOUSE", stock_balances::StockLocation::WAREHOUSE),
        ] {
            let (mut items, status) =
                fetch_stock_location(client, &context, options, wire_location, &updated_at).await?;
            if status != PageStatus::Complete {
                return Err(PosError::new(
                    STALE_CATALOG,
                    format!("{label} stock refresh was incomplete; keeping the previous snapshot"),
                ));
            }
            balances.append(&mut items);
        }

        let database = session.database().await?;
        let repositories = Repositories::new(&database);
        repositories.stock.replace_balances(&balances).await?;
        repositories.meta.set_stock_sync(&updated_at).await?;
        Ok(balances.len())
    }
}

/// Creates a customer online as the selected sales user and mirrors the result.
///
/// The webview supplies only customer fields; the acting user comes from the
/// local selection policy and the device identity from the unlocked session.
pub async fn create_customer(
    client: &ApiClient,
    session: &SessionManager,
    selected: &LocalUser,
    input: NewCustomer,
) -> Result<Customer, PosError> {
    let name = input.name.trim().to_owned();
    if name.is_empty() {
        return Err(PosError::new(
            VALIDATION_FAILED,
            "a customer name is required",
        ));
    }
    let actor = ActingUser::for_customer_write(selected)?;
    let context = session.request_context(Some(&actor)).await?;
    let remote = client
        .graphql::<CreateCustomer>(
            &context,
            create_customer_operation::Variables {
                input: create_customer_operation::CustomerInput {
                    address: input.address,
                    client_request_id: None,
                    name,
                    notes: input.notes,
                    phone: input.phone,
                },
            },
        )
        .await?
        .create_customer;
    let customer = Customer {
        id: remote.id,
        name: remote.name,
        phone: remote.phone,
        address: remote.address,
        notes: remote.notes,
        is_active: remote.is_active,
        outstanding_receivable: remote.outstanding_receivable,
        created_at: remote.created_at,
        updated_at: remote.updated_at,
    };
    let database = session.database().await?;
    Repositories::new(&database)
        .customers
        .upsert_customer(&customer)
        .await?;
    Ok(customer)
}

async fn fetch_snapshot(
    client: &ApiClient,
    session: &SessionManager,
    context: &crate::api::RequestContext,
    options: CatalogSyncOptions,
) -> Result<FetchedSnapshot, PosError> {
    let response = client
        .graphql::<CatalogSync>(context, catalog_sync::Variables { since: None })
        .await?
        .catalog_sync;
    let server_time = response.server_time.clone();
    let catalog = catalog_snapshot_from(response)?;

    let updated_at = session.now_rfc3339();
    let mut stock_balances = Vec::new();
    let mut complete = true;
    let mut warnings = Vec::new();
    for (label, wire_location) in [
        ("STORE", stock_balances::StockLocation::STORE),
        ("WAREHOUSE", stock_balances::StockLocation::WAREHOUSE),
    ] {
        let (mut balances, status) =
            fetch_stock_location(client, context, options, wire_location, &updated_at).await?;
        stock_balances.append(&mut balances);
        match status {
            PageStatus::Complete => {}
            PageStatus::Capped => {
                complete = false;
                warnings.push(format!(
                    "{label} stock pagination hit the {} page cap; keeping the previous stock snapshot",
                    options.max_pages
                ));
            }
            PageStatus::Inconsistent(reason) => {
                complete = false;
                warnings.push(format!(
                    "{label} stock snapshot is inconsistent ({reason}); keeping the previous stock snapshot"
                ));
            }
        }
    }

    let (customers, status) = fetch_customers(client, context, options).await?;
    match status {
        PageStatus::Complete => {}
        PageStatus::Capped => {
            complete = false;
            warnings.push(format!(
                "customer pagination hit the {} page cap; keeping the previous customer snapshot",
                options.max_pages
            ));
        }
        PageStatus::Inconsistent(reason) => {
            complete = false;
            warnings.push(format!(
                "customer snapshot is inconsistent ({reason}); keeping the previous customer snapshot"
            ));
        }
    }

    let store_settings = client
        .graphql::<StoreSettingsQuery>(context, store_settings::Variables {})
        .await?
        .store_settings;
    let receipt_settings = client
        .graphql::<ReceiptSettingsQuery>(context, receipt_settings::Variables {})
        .await?
        .receipt_settings;

    Ok(FetchedSnapshot {
        catalog,
        stock_balances,
        customers,
        store_settings: StoreSettings {
            store_name: store_settings.store_name,
            tagline: store_settings.tagline,
            address: store_settings.address,
            city: store_settings.city,
            phone: store_settings.phone,
            npwp: store_settings.npwp,
            default_location: location_name(store_settings.default_location),
            low_stock_guidance: store_settings.low_stock_guidance,
            updated_at: store_settings.updated_at,
        },
        receipt_settings: ReceiptSettings {
            paper_size: paper_size_name(receipt_settings.paper_size),
            show_price: receipt_settings.show_price,
            footer_text: receipt_settings.footer_text,
            auto_print: receipt_settings.auto_print,
            updated_at: receipt_settings.updated_at,
        },
        server_time,
        warnings,
        complete,
    })
}

async fn fetch_stock_location(
    client: &ApiClient,
    context: &crate::api::RequestContext,
    options: CatalogSyncOptions,
    location: stock_balances::StockLocation,
    updated_at: &str,
) -> Result<(Vec<StockBalance>, PageStatus), PosError> {
    let mut balances = Vec::new();
    let mut seen = HashSet::new();
    let mut expected_total = None;
    let mut page = 1u32;
    loop {
        if page > options.max_pages {
            return Ok((balances, PageStatus::Capped));
        }
        let response = client
            .graphql::<StockBalances>(
                context,
                stock_balances::Variables {
                    filter: Some(stock_balances::StockBalanceFilter {
                        below_minimum: None,
                        location: Some(location.clone()),
                        product_id: None,
                        search: None,
                        status: None,
                    }),
                    page: Some(page_input(page, options.page_size)),
                    sort: None,
                },
            )
            .await?
            .stock_balances;
        let total = response.page_info.total;
        if let Some(expected) = expected_total {
            if expected != total {
                return Ok((
                    balances,
                    PageStatus::Inconsistent(format!(
                        "total changed from {expected} to {total} between pages"
                    )),
                ));
            }
        } else {
            expected_total = Some(total);
        }
        let total_pages = total_pages(response.page_info.total_pages);
        for item in response.items {
            let balance = StockBalance {
                product_id: item.product_id,
                location: stock_location(item.location)?,
                qty: item.qty,
                min_qty: item.min_qty,
                status: stock_status(item.status)?,
                is_negative: item.is_negative,
                updated_at: updated_at.to_owned(),
            };
            seen.insert((
                balance.product_id.clone(),
                balance.location.as_str().to_owned(),
            ));
            balances.push(balance);
        }
        if page >= total_pages {
            break;
        }
        page += 1;
    }

    let expected = expected_total.unwrap_or(0);
    let unique = i64::try_from(seen.len()).unwrap_or(i64::MAX);
    if unique != expected {
        return Ok((
            balances,
            PageStatus::Inconsistent(format!(
                "expected {expected} unique rows but received {unique}"
            )),
        ));
    }
    Ok((balances, PageStatus::Complete))
}

async fn fetch_customers(
    client: &ApiClient,
    context: &crate::api::RequestContext,
    options: CatalogSyncOptions,
) -> Result<(Vec<Customer>, PageStatus), PosError> {
    let mut customers = Vec::new();
    let mut seen = HashSet::new();
    let mut expected_total = None;
    let mut page = 1u32;
    loop {
        if page > options.max_pages {
            return Ok((customers, PageStatus::Capped));
        }
        let response = client
            .graphql::<Customers>(
                context,
                customers::Variables {
                    filter: Some(customers::CustomerFilter {
                        is_active: Some(true),
                        search: None,
                    }),
                    page: Some(customers_page_input(page, options.page_size)),
                    sort: None,
                },
            )
            .await?
            .customers;
        let total = response.page_info.total;
        if let Some(expected) = expected_total {
            if expected != total {
                return Ok((
                    customers,
                    PageStatus::Inconsistent(format!(
                        "total changed from {expected} to {total} between pages"
                    )),
                ));
            }
        } else {
            expected_total = Some(total);
        }
        let total_pages = total_pages(response.page_info.total_pages);
        for item in response.items {
            seen.insert(item.id.clone());
            customers.push(Customer {
                id: item.id,
                name: item.name,
                phone: item.phone,
                address: item.address,
                notes: item.notes,
                is_active: item.is_active,
                outstanding_receivable: item.outstanding_receivable,
                created_at: item.created_at,
                updated_at: item.updated_at,
            });
        }
        if page >= total_pages {
            break;
        }
        page += 1;
    }

    let expected = expected_total.unwrap_or(0);
    let unique = i64::try_from(seen.len()).unwrap_or(i64::MAX);
    if unique != expected {
        return Ok((
            customers,
            PageStatus::Inconsistent(format!(
                "expected {expected} unique rows but received {unique}"
            )),
        ));
    }
    Ok((customers, PageStatus::Complete))
}

fn catalog_snapshot_from(
    response: catalog_sync::CatalogSyncCatalogSync,
) -> Result<CatalogSnapshot, PosError> {
    let categories = response
        .categories
        .into_iter()
        .map(|category| CatalogCategory {
            id: category.id,
            name: category.name,
            created_at: category.created_at,
            updated_at: category.updated_at,
        })
        .collect();
    let products = response
        .products
        .into_iter()
        .map(|product| {
            let units = product
                .units
                .into_iter()
                .map(|unit| CatalogProductUnit {
                    id: unit.id,
                    product_id: unit.product_id,
                    unit_name: unit.unit_name,
                    conversion_qty: unit.conversion_qty,
                    selling_price: unit.selling_price,
                    barcode: unit.barcode,
                    created_at: unit.created_at,
                    updated_at: unit.updated_at,
                })
                .collect();
            CatalogProductEntry {
                product: CatalogProduct {
                    id: product.id,
                    sku: product.sku,
                    name: product.name,
                    category_id: product.category_id,
                    base_unit: product.base_unit,
                    avg_cost: None,
                    is_active: product.is_active,
                    created_at: product.created_at,
                    updated_at: product.updated_at,
                },
                units,
            }
        })
        .collect();
    let tombstones = response
        .tombstones
        .into_iter()
        .map(|tombstone| {
            Ok(CatalogTombstone {
                entity_type: catalog_entity_type(tombstone.entity_type)?,
                entity_id: tombstone.entity_id,
                deleted_at: tombstone.deleted_at,
            })
        })
        .collect::<Result<Vec<_>, PosError>>()?;

    Ok(CatalogSnapshot {
        categories,
        products,
        tombstones,
    })
}

fn catalog_entity_type(
    entity_type: catalog_sync::CatalogEntityType,
) -> Result<CatalogEntityType, PosError> {
    match entity_type {
        catalog_sync::CatalogEntityType::CATEGORY => Ok(CatalogEntityType::Category),
        catalog_sync::CatalogEntityType::PRODUCT => Ok(CatalogEntityType::Product),
        catalog_sync::CatalogEntityType::SUPPLIER => Ok(CatalogEntityType::Supplier),
        catalog_sync::CatalogEntityType::Other(other) => {
            Err(contract_drift("catalog entity type", &other))
        }
    }
}

fn stock_location(location: stock_balances::StockLocation) -> Result<StockLocation, PosError> {
    match location {
        stock_balances::StockLocation::STORE => Ok(StockLocation::Store),
        stock_balances::StockLocation::WAREHOUSE => Ok(StockLocation::Warehouse),
        stock_balances::StockLocation::Other(other) => {
            Err(contract_drift("stock location", &other))
        }
    }
}

fn stock_status(status: stock_balances::StockStatus) -> Result<StockStatus, PosError> {
    match status {
        stock_balances::StockStatus::OK => Ok(StockStatus::Ok),
        stock_balances::StockStatus::LOW => Ok(StockStatus::Low),
        stock_balances::StockStatus::OUT => Ok(StockStatus::Out),
        stock_balances::StockStatus::Other(other) => Err(contract_drift("stock status", &other)),
    }
}

fn location_name(location: store_settings::StockLocation) -> String {
    match location {
        store_settings::StockLocation::STORE => "STORE".to_owned(),
        store_settings::StockLocation::WAREHOUSE => "WAREHOUSE".to_owned(),
        store_settings::StockLocation::Other(other) => other,
    }
}

fn paper_size_name(paper_size: receipt_settings::ReceiptPaperSize) -> String {
    match paper_size {
        receipt_settings::ReceiptPaperSize::MM58 => "MM58".to_owned(),
        receipt_settings::ReceiptPaperSize::MM80 => "MM80".to_owned(),
        receipt_settings::ReceiptPaperSize::Other(other) => other,
    }
}

fn contract_drift(kind: &str, value: &str) -> PosError {
    PosError::new(
        API_INVALID_RESPONSE,
        format!("API returned an unknown {kind}: {value}"),
    )
}

fn page_input(page: u32, page_size: u32) -> stock_balances::PageInput {
    stock_balances::PageInput {
        page: Some(i64::from(page)),
        page_size: Some(i64::from(page_size)),
    }
}

fn customers_page_input(page: u32, page_size: u32) -> customers::PageInput {
    customers::PageInput {
        page: Some(i64::from(page)),
        page_size: Some(i64::from(page_size)),
    }
}

fn total_pages(total_pages: i64) -> u32 {
    total_pages.max(0).try_into().unwrap_or(u32::MAX)
}

async fn mark_cache_incomplete(session: &SessionManager) {
    let now = session.now_rfc3339();
    let Ok(database) = session.database().await else {
        return;
    };
    if let Err(error) = Repositories::new(&database)
        .meta
        .mark_cache_incomplete(&now)
        .await
    {
        tracing::warn!(
            code = error.code,
            "failed to mark the catalog cache incomplete"
        );
    }
}

pub async fn load_store_settings(
    database: &PosDatabase,
) -> Result<Option<StoreSettings>, PosError> {
    let raw = Repositories::new(database)
        .settings
        .get(STORE_SETTINGS_KEY)
        .await?;
    raw.map(|raw| {
        serde_json::from_str(&raw).map_err(|error| {
            PosError::new(
                STORAGE_FAILED,
                format!("cached store settings are invalid: {error}"),
            )
        })
    })
    .transpose()
}

pub async fn load_receipt_settings(
    database: &PosDatabase,
) -> Result<Option<ReceiptSettings>, PosError> {
    let raw = Repositories::new(database)
        .settings
        .get(RECEIPT_SETTINGS_KEY)
        .await?;
    raw.map(|raw| {
        serde_json::from_str(&raw).map_err(|error| {
            PosError::new(
                STORAGE_FAILED,
                format!("cached receipt settings are invalid: {error}"),
            )
        })
    })
    .transpose()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use chrono::{DateTime, TimeZone, Utc};
    use serde_json::{Value, json};
    use wiremock::matchers::{body_partial_json, body_string_contains, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    use zeroize::Zeroizing;

    use super::*;
    use crate::api::error::INTERNAL_SERVER_ERROR;
    use crate::auth::session::SessionManager;
    use crate::config::RuntimeConfig;
    use crate::db::PosDatabase;
    use crate::db::repos::catalog::{
        CatalogCategory, CatalogProduct, CatalogProductEntry, CatalogProductUnit, CatalogSnapshot,
    };
    use crate::db::repos::customers::Customer;
    use crate::db::repos::meta::{CacheState, DeviceStatus};
    use crate::db::repos::outbox::{NewOutboxItem, SyncItemType};
    use crate::db::repos::stock::{StockBalance, StockLocation, StockStatus};
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};
    use crate::error::{AUTH_REQUIRED, DB_QUERY_FAILED, STORAGE_FAILED};

    const DEVICE_USER: &str = "device-user";
    const ACCESS_TOKEN: &str = "access-token";
    const DEVICE_ID: &str = "device-1";
    const SERVER_TIME: &str = "2026-12-09T10:05:00.000Z";
    const CLOCK_TIMESTAMP: &str = "2026-12-09T10:00:00.000Z";

    struct Fixture {
        _directory: tempfile::TempDir,
        database: PosDatabase,
        manager: SessionManager,
    }

    impl Fixture {
        /// Closes the session and database before the temp directory drops.
        ///
        /// Leaving the SQLCipher connection open lets its worker thread race
        /// temp-directory cleanup at process exit.
        async fn shutdown(self) {
            let _ = self.manager.lock().await;
            let _ = self.database.close().await;
        }
    }

    fn fixed_now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 9, 10, 0, 0)
            .single()
            .expect("fixed test time")
    }

    fn runtime_config(server: &MockServer) -> RuntimeConfig {
        RuntimeConfig {
            api_base_url: reqwest::Url::parse(&format!("{}/graphql", server.uri()))
                .expect("graphql url"),
            support_phone: None,
            support_qr: None,
        }
    }

    async fn fixture(server: &MockServer, access_token: Option<&str>) -> Fixture {
        let (directory, path) = temp_db();
        let database = open_migrated(&path).await;
        Repositories::new(&database)
            .meta
            .set_device_state(Some(DEVICE_ID), Some(DeviceStatus::Active), TIMESTAMP)
            .await
            .expect("seed device meta");
        let manager = SessionManager::new_with_clock(
            ApiClient::new(runtime_config(server)).expect("client"),
            directory.path(),
            Zeroizing::new([0x42; 32]),
            Arc::new(fixed_now),
        );
        manager
            .install_test_session(database.clone(), Some(DEVICE_USER), access_token)
            .await;

        Fixture {
            _directory: directory,
            database,
            manager,
        }
    }

    fn client_for(server: &MockServer) -> ApiClient {
        ApiClient::new(runtime_config(server)).expect("client")
    }

    async fn mount_query(server: &MockServer, marker: &str, data: Value) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains(marker))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data": data})))
            .mount(server)
            .await;
    }

    async fn mount_query_delayed(server: &MockServer, marker: &str, data: Value, delay: Duration) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains(marker))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(delay)
                    .set_body_json(json!({"data": data})),
            )
            .mount(server)
            .await;
    }

    async fn mount_paged_query(server: &MockServer, marker: &str, partial: Value, data: Value) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains(marker))
            .and(body_partial_json(partial))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data": data})))
            .mount(server)
            .await;
    }

    async fn mount_stock_page(server: &MockServer, location: &str, page: i64, body: Value) {
        mount_paged_query(
            server,
            "query StockBalances",
            json!({"variables": {"page": {"page": page}, "filter": {"location": location}}}),
            json!({"stockBalances": body}),
        )
        .await;
    }

    async fn mount_customer_page(server: &MockServer, page: i64, body: Value) {
        mount_paged_query(
            server,
            "query Customers",
            json!({"variables": {"page": {"page": page}}}),
            json!({"customers": body}),
        )
        .await;
    }

    async fn mount_customer_error(server: &MockServer, page: i64, code: &str) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Customers"))
            .and(body_partial_json(
                json!({"variables": {"page": {"page": page}}}),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": null,
                "errors": [{
                    "message": "halaman pelanggan gagal",
                    "extensions": {"code": code}
                }]
            })))
            .mount(server)
            .await;
    }

    async fn mount_snapshot(
        server: &MockServer,
        catalog: Value,
        stock_store: Value,
        stock_warehouse: Value,
        customers: Value,
        store_settings: Value,
        receipt_settings: Value,
    ) {
        mount_query(server, "query CatalogSync", json!({"catalogSync": catalog})).await;
        mount_stock_page(server, "STORE", 1, stock_store).await;
        mount_stock_page(server, "WAREHOUSE", 1, stock_warehouse).await;
        mount_customer_page(server, 1, customers).await;
        mount_query(
            server,
            "query StoreSettings",
            json!({"storeSettings": store_settings}),
        )
        .await;
        mount_query(
            server,
            "query ReceiptSettings",
            json!({"receiptSettings": receipt_settings}),
        )
        .await;
    }

    fn paged(items: Value, page: i64, total: i64, total_pages: i64) -> Value {
        json!({
            "items": items,
            "pageInfo": {
                "page": page,
                "pageSize": 100,
                "total": total,
                "totalPages": total_pages
            }
        })
    }

    fn unit_json(
        id: &str,
        product_id: &str,
        name: &str,
        price: &str,
        barcode: Option<&str>,
    ) -> Value {
        json!({
            "id": id,
            "productId": product_id,
            "unitName": name,
            "conversionQty": "1",
            "sellingPrice": price,
            "barcode": barcode,
            "createdAt": TIMESTAMP,
            "updatedAt": TIMESTAMP
        })
    }

    fn product_json(id: &str, sku: &str, name: &str, is_active: bool, units: Value) -> Value {
        json!({
            "id": id,
            "sku": sku,
            "name": name,
            "categoryId": "category-1",
            "baseUnit": "pcs",
            "isActive": is_active,
            "units": units,
            "createdAt": TIMESTAMP,
            "updatedAt": TIMESTAMP
        })
    }

    fn catalog_json(products: Value, tombstones: Value) -> Value {
        json!({
            "serverTime": SERVER_TIME,
            "categories": [{
                "id": "category-1",
                "name": "Minuman",
                "createdAt": TIMESTAMP,
                "updatedAt": TIMESTAMP
            }],
            "products": products,
            "tombstones": tombstones
        })
    }

    fn named_catalog_json(server_time: &str, name: &str, barcode: &str) -> Value {
        json!({
            "serverTime": server_time,
            "categories": [{
                "id": "category-1",
                "name": "Minuman",
                "createdAt": TIMESTAMP,
                "updatedAt": TIMESTAMP
            }],
            "products": [product_json(
                "product-1",
                "SKU-1",
                name,
                true,
                json!([unit_json("unit-1", "product-1", "pcs", "5000", Some(barcode))])
            )],
            "tombstones": []
        })
    }

    fn stock_json(product_id: &str, location: &str, qty: &str, status: &str) -> Value {
        json!({
            "productId": product_id,
            "location": location,
            "qty": qty,
            "minQty": "1",
            "status": status,
            "isNegative": false
        })
    }

    fn customer_json(id: &str, name: &str, phone: &str) -> Value {
        json!({
            "id": id,
            "name": name,
            "phone": phone,
            "address": null,
            "notes": null,
            "isActive": true,
            "outstandingReceivable": "0",
            "createdAt": TIMESTAMP,
            "updatedAt": TIMESTAMP
        })
    }

    fn store_settings_json() -> Value {
        json!({
            "storeName": "Toko Jojo",
            "tagline": "Segar setiap hari",
            "address": "Jl. Mawar 1",
            "city": "Bandung",
            "phone": "0811000111",
            "npwp": "123456789",
            "defaultLocation": "STORE",
            "lowStockGuidance": "Cek rak depan",
            "updatedAt": SERVER_TIME
        })
    }

    fn receipt_settings_json() -> Value {
        json!({
            "paperSize": "MM58",
            "showPrice": true,
            "footerText": "Terima kasih",
            "autoPrint": false,
            "updatedAt": SERVER_TIME
        })
    }

    fn old_entry() -> CatalogProductEntry {
        CatalogProductEntry {
            product: CatalogProduct {
                id: "product-old".to_owned(),
                sku: "SKU-OLD".to_owned(),
                name: "Produk Lama".to_owned(),
                category_id: "category-old".to_owned(),
                base_unit: "pcs".to_owned(),
                avg_cost: None,
                is_active: true,
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            },
            units: vec![CatalogProductUnit {
                id: "unit-old".to_owned(),
                product_id: "product-old".to_owned(),
                unit_name: "pcs".to_owned(),
                conversion_qty: "1".to_owned(),
                selling_price: "4000".to_owned(),
                barcode: None,
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            }],
        }
    }

    async fn seed_old_snapshot(database: &PosDatabase) {
        let repositories = Repositories::new(database);
        repositories
            .catalog
            .upsert_catalog(&CatalogSnapshot {
                categories: vec![CatalogCategory {
                    id: "category-old".to_owned(),
                    name: "Kategori Lama".to_owned(),
                    created_at: TIMESTAMP.to_owned(),
                    updated_at: TIMESTAMP.to_owned(),
                }],
                products: vec![old_entry()],
                tombstones: vec![],
            })
            .await
            .expect("seed old catalog");
        repositories
            .stock
            .set_stock_balance(&StockBalance {
                product_id: "product-old".to_owned(),
                location: StockLocation::Store,
                qty: "3".to_owned(),
                min_qty: Some("1".to_owned()),
                status: StockStatus::Ok,
                is_negative: false,
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed old stock");
        repositories
            .customers
            .upsert_customer(&Customer {
                id: "customer-old".to_owned(),
                name: "Pelanggan Lama".to_owned(),
                phone: Some("0800000000".to_owned()),
                address: None,
                notes: None,
                is_active: true,
                outstanding_receivable: "0".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed old customer");
    }

    async fn seed_complete_flags(database: &PosDatabase) {
        Repositories::new(database)
            .meta
            .set_cache_state(&CacheState {
                customers_complete: true,
                stock_complete: true,
                last_catalog_sync_at: Some(SERVER_TIME.to_owned()),
                last_stock_sync_at: Some(TIMESTAMP.to_owned()),
                last_server_time: Some(SERVER_TIME.to_owned()),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed complete flags");
    }

    fn request_bodies(requests: &[wiremock::Request], marker: &str) -> Vec<Value> {
        requests
            .iter()
            .filter(|request| String::from_utf8_lossy(&request.body).contains(marker))
            .map(|request| serde_json::from_slice(&request.body).expect("request body json"))
            .collect()
    }

    fn record_pages(bodies: &[Value], location: Option<&str>) -> Vec<(i64, i64)> {
        bodies
            .iter()
            .filter(|body| {
                location.is_none_or(|location| {
                    body.pointer("/variables/filter/location")
                        .and_then(Value::as_str)
                        == Some(location)
                })
            })
            .map(|body| {
                (
                    body.pointer("/variables/page/page")
                        .and_then(Value::as_i64)
                        .expect("page number"),
                    body.pointer("/variables/page/pageSize")
                        .and_then(Value::as_i64)
                        .expect("page size"),
                )
            })
            .collect()
    }

    #[tokio::test]
    async fn full_snapshot_applies_catalog_stock_customers_settings_and_meta() {
        let server = MockServer::start().await;
        mount_snapshot(
            &server,
            catalog_json(
                json!([
                    product_json(
                        "product-1",
                        "SKU-1",
                        "Teh Manis",
                        true,
                        json!([
                            unit_json("unit-1", "product-1", "pcs", "5000", Some("8990001")),
                            unit_json("unit-2", "product-1", "box", "45000", None)
                        ])
                    ),
                    product_json("product-2", "SKU-2", "Kopi", false, json!([]))
                ]),
                json!([
                    {"entityId": "product-old", "entityType": "PRODUCT", "deletedAt": TIMESTAMP},
                    {"entityId": "category-old", "entityType": "CATEGORY", "deletedAt": TIMESTAMP},
                    {"entityId": "supplier-1", "entityType": "SUPPLIER", "deletedAt": TIMESTAMP}
                ]),
            ),
            paged(
                json!([stock_json("product-1", "STORE", "7", "OK")]),
                1,
                1,
                1,
            ),
            paged(
                json!([stock_json("product-1", "WAREHOUSE", "2", "LOW")]),
                1,
                1,
                1,
            ),
            paged(
                json!([
                    customer_json("customer-1", "Budi", "0811000111"),
                    customer_json("customer-2", "Siti", "0822000222")
                ]),
                1,
                2,
                1,
            ),
            store_settings_json(),
            receipt_settings_json(),
        )
        .await;

        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        seed_old_snapshot(&fixture.database).await;

        let outcome = CatalogService::sync(
            &client_for(&server),
            &fixture.manager,
            CatalogSyncOptions::default(),
        )
        .await
        .expect("sync snapshot");

        assert!(outcome.applied);
        assert_eq!(outcome.products, 2);
        assert_eq!(outcome.categories, 1);
        assert_eq!(outcome.stock_balances, 2);
        assert_eq!(outcome.customers, 2);
        assert!(outcome.warnings.is_empty());
        assert_eq!(outcome.server_time, SERVER_TIME);

        let serialized = serde_json::to_value(&outcome).expect("serialize outcome");
        assert_eq!(serialized["applied"], true);
        assert_eq!(serialized["serverTime"], SERVER_TIME);
        assert_eq!(serialized["stockBalances"], 2);
        assert_eq!(serialized["customers"], 2);
        assert!(
            serialized.get("server_time").is_none(),
            "IPC outcome fields must be camelCase: {serialized}"
        );

        let repositories = Repositories::new(&fixture.database);

        let categories = repositories
            .catalog
            .list_categories()
            .await
            .expect("list categories");
        assert_eq!(categories.len(), 1);
        assert_eq!(categories[0].id, "category-1");

        let product = repositories
            .catalog
            .get_product("product-1")
            .await
            .expect("get product")
            .expect("product applied");
        assert_eq!(product.product.name, "Teh Manis");
        assert_eq!(product.units.len(), 2);
        assert!(
            product
                .units
                .iter()
                .any(|unit| unit.barcode.as_deref() == Some("8990001")),
            "unit barcodes must be cached: {product:?}"
        );
        assert!(
            !repositories
                .catalog
                .get_product("product-2")
                .await
                .expect("get inactive product")
                .expect("inactive product applied")
                .product
                .is_active
        );
        assert!(
            repositories
                .catalog
                .get_product("product-old")
                .await
                .expect("get tombstoned product")
                .is_none(),
            "product tombstones must delete local rows"
        );
        assert!(
            repositories
                .catalog
                .list_categories()
                .await
                .expect("list categories after tombstones")
                .iter()
                .all(|category| category.id != "category-old"),
            "category tombstones must delete local rows"
        );

        let balances = repositories
            .stock
            .list_stock_balances()
            .await
            .expect("list balances");
        assert_eq!(balances.len(), 2);
        assert!(
            balances
                .iter()
                .all(|balance| balance.product_id == "product-1"),
            "balances missing from the snapshot must be gone: {balances:?}"
        );

        let old_customer = repositories
            .customers
            .get_customer("customer-old")
            .await
            .expect("get old customer")
            .expect("old customer retained for sale references");
        assert!(!old_customer.is_active);
        let active = repositories
            .customers
            .list_customers(None, 10, 0)
            .await
            .expect("list active customers");
        let names: Vec<&str> = active
            .iter()
            .map(|customer| customer.name.as_str())
            .collect();
        assert_eq!(names, vec!["Budi", "Siti"]);

        let meta = repositories.meta.load_meta().await.expect("load meta");
        assert!(meta.customers_complete);
        assert!(meta.stock_complete);
        assert_eq!(meta.last_catalog_sync_at.as_deref(), Some(SERVER_TIME));
        assert_eq!(meta.last_stock_sync_at.as_deref(), Some(CLOCK_TIMESTAMP));
        assert_eq!(meta.last_server_time.as_deref(), Some(SERVER_TIME));
        assert_eq!(meta.updated_at, CLOCK_TIMESTAMP);

        assert_eq!(
            load_store_settings(&fixture.database)
                .await
                .expect("load store settings"),
            Some(StoreSettings {
                store_name: "Toko Jojo".to_owned(),
                tagline: Some("Segar setiap hari".to_owned()),
                address: Some("Jl. Mawar 1".to_owned()),
                city: Some("Bandung".to_owned()),
                phone: Some("0811000111".to_owned()),
                npwp: Some("123456789".to_owned()),
                default_location: "STORE".to_owned(),
                low_stock_guidance: Some("Cek rak depan".to_owned()),
                updated_at: SERVER_TIME.to_owned(),
            })
        );
        assert_eq!(
            load_receipt_settings(&fixture.database)
                .await
                .expect("load receipt settings"),
            Some(ReceiptSettings {
                paper_size: "MM58".to_owned(),
                show_price: true,
                footer_text: Some("Terima kasih".to_owned()),
                auto_print: false,
                updated_at: SERVER_TIME.to_owned(),
            })
        );

        let requests = server.received_requests().await.expect("recorded requests");
        for request in &requests {
            assert_eq!(
                request
                    .headers
                    .get("x-acting-user-id")
                    .expect("acting header")
                    .to_str()
                    .expect("header text"),
                DEVICE_USER,
                "every catalog-sync query must act as the device account"
            );
        }

        let stock_requests = request_bodies(&requests, "query StockBalances");
        let store_pages = record_pages(&stock_requests, Some("STORE"));
        let warehouse_pages = record_pages(&stock_requests, Some("WAREHOUSE"));
        assert_eq!(store_pages, vec![(1, 100)]);
        assert_eq!(warehouse_pages, vec![(1, 100)]);

        let customer_requests = request_bodies(&requests, "query Customers");
        assert_eq!(record_pages(&customer_requests, None), vec![(1, 100)]);
        assert_eq!(
            customer_requests[0]
                .pointer("/variables/filter/isActive")
                .and_then(Value::as_bool),
            Some(true),
            "customers must be fetched with isActive: true"
        );

        let catalog_requests = request_bodies(&requests, "query CatalogSync");
        assert_eq!(
            catalog_requests[0]
                .pointer("/variables/since")
                .cloned()
                .unwrap_or(Value::Null),
            Value::Null,
            "the first sync must request the full catalog"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn paginates_across_two_pages_with_page_size_100() {
        let server = MockServer::start().await;

        let products: Vec<Value> = (0..=100)
            .map(|index| {
                product_json(
                    &format!("product-{index}"),
                    &format!("SKU-{index}"),
                    &format!("Produk {index}"),
                    true,
                    json!([]),
                )
            })
            .collect();
        let store_page_one: Vec<Value> = (0..100)
            .map(|index| stock_json(&format!("product-{index}"), "STORE", "5", "OK"))
            .collect();
        let customer_page_one: Vec<Value> = (0..100)
            .map(|index| {
                customer_json(
                    &format!("customer-{index}"),
                    &format!("Pelanggan {index}"),
                    &format!("0811000{index:03}"),
                )
            })
            .collect();

        mount_query(
            &server,
            "query CatalogSync",
            json!({"catalogSync": catalog_json(json!(products), json!([]))}),
        )
        .await;
        mount_stock_page(&server, "STORE", 1, paged(json!(store_page_one), 1, 101, 2)).await;
        mount_stock_page(
            &server,
            "STORE",
            2,
            paged(
                json!([stock_json("product-100", "STORE", "5", "OK")]),
                2,
                101,
                2,
            ),
        )
        .await;
        mount_stock_page(
            &server,
            "WAREHOUSE",
            1,
            paged(
                json!([stock_json("product-100", "WAREHOUSE", "1", "OK")]),
                1,
                1,
                1,
            ),
        )
        .await;
        mount_customer_page(&server, 1, paged(json!(customer_page_one), 1, 101, 2)).await;
        mount_customer_page(
            &server,
            2,
            paged(
                json!([customer_json("customer-100", "Pelanggan 100", "0811000100")]),
                2,
                101,
                2,
            ),
        )
        .await;
        mount_query(
            &server,
            "query StoreSettings",
            json!({"storeSettings": store_settings_json()}),
        )
        .await;
        mount_query(
            &server,
            "query ReceiptSettings",
            json!({"receiptSettings": receipt_settings_json()}),
        )
        .await;

        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        let outcome = CatalogService::sync(
            &client_for(&server),
            &fixture.manager,
            CatalogSyncOptions::default(),
        )
        .await
        .expect("sync paginated snapshot");

        assert!(outcome.applied);
        assert_eq!(outcome.products, 101);
        assert_eq!(outcome.stock_balances, 102);
        assert_eq!(outcome.customers, 101);

        let repositories = Repositories::new(&fixture.database);
        assert_eq!(
            repositories
                .stock
                .list_stock_balances()
                .await
                .expect("list balances")
                .len(),
            102
        );
        assert_eq!(
            repositories
                .customers
                .list_customers(None, 200, 0)
                .await
                .expect("list customers")
                .len(),
            101
        );

        let requests = server.received_requests().await.expect("recorded requests");
        let stock_requests = request_bodies(&requests, "query StockBalances");
        assert_eq!(
            record_pages(&stock_requests, Some("STORE")),
            vec![(1, 100), (2, 100)]
        );
        assert_eq!(
            record_pages(&stock_requests, Some("WAREHOUSE")),
            vec![(1, 100)]
        );
        assert_eq!(
            record_pages(&request_bodies(&requests, "query Customers"), None),
            vec![(1, 100), (2, 100)]
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn page_cap_keeps_the_old_snapshot_and_marks_the_cache_incomplete() {
        let server = MockServer::start().await;
        mount_snapshot(
            &server,
            catalog_json(
                json!([product_json("product-1", "SKU-1", "Teh", true, json!([]))]),
                json!([]),
            ),
            paged(
                json!([stock_json("product-1", "STORE", "7", "OK")]),
                1,
                1,
                1,
            ),
            paged(
                json!([stock_json("product-1", "WAREHOUSE", "2", "OK")]),
                1,
                1,
                1,
            ),
            paged(
                json!([customer_json("customer-1", "Budi", "0811")]),
                1,
                101,
                2,
            ),
            store_settings_json(),
            receipt_settings_json(),
        )
        .await;

        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        seed_old_snapshot(&fixture.database).await;

        let outcome = CatalogService::sync(
            &client_for(&server),
            &fixture.manager,
            CatalogSyncOptions {
                page_size: 100,
                max_pages: 1,
            },
        )
        .await
        .expect("capped sync returns a warning outcome");

        assert!(!outcome.applied);
        assert!(!outcome.warnings.is_empty());
        assert!(
            outcome
                .warnings
                .iter()
                .any(|warning| warning.contains("customer")),
            "warnings: {:?}",
            outcome.warnings
        );
        assert_eq!(outcome.customers, 1);

        let repositories = Repositories::new(&fixture.database);
        assert!(
            repositories
                .catalog
                .get_product("product-old")
                .await
                .expect("get old product")
                .is_some(),
            "a capped sync must not apply the fetched catalog"
        );
        assert!(
            repositories
                .catalog
                .get_product("product-1")
                .await
                .expect("get new product")
                .is_none()
        );
        let balances = repositories
            .stock
            .list_stock_balances()
            .await
            .expect("list stock");
        assert_eq!(balances.len(), 1);
        assert_eq!(balances[0].qty, "3");
        assert!(
            repositories
                .customers
                .get_customer("customer-old")
                .await
                .expect("get old customer")
                .expect("old customer retained")
                .is_active
        );
        assert_eq!(
            repositories
                .settings
                .get(STORE_SETTINGS_KEY)
                .await
                .expect("get store settings"),
            None
        );
        assert_eq!(
            load_store_settings(&fixture.database)
                .await
                .expect("load uncached store settings"),
            None
        );
        assert_eq!(
            load_receipt_settings(&fixture.database)
                .await
                .expect("load uncached receipt settings"),
            None
        );

        let meta = repositories.meta.load_meta().await.expect("load meta");
        assert!(!meta.customers_complete);
        assert!(!meta.stock_complete);
        assert!(meta.last_catalog_sync_at.is_none());

        let requests = server.received_requests().await.expect("recorded requests");
        assert!(
            request_bodies(&requests, "query Customers")
                .iter()
                .all(
                    |body| body.pointer("/variables/page/page").and_then(Value::as_i64) == Some(1)
                ),
            "a capped sync must not fetch the page past the cap"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn later_page_error_leaves_the_old_mirror_untouched() {
        let server = MockServer::start().await;
        mount_snapshot(
            &server,
            catalog_json(
                json!([product_json("product-1", "SKU-1", "Teh", true, json!([]))]),
                json!([]),
            ),
            paged(
                json!([stock_json("product-1", "STORE", "7", "OK")]),
                1,
                1,
                1,
            ),
            paged(
                json!([stock_json("product-1", "WAREHOUSE", "2", "OK")]),
                1,
                1,
                1,
            ),
            paged(
                json!([customer_json("customer-1", "Budi", "0811")]),
                1,
                101,
                2,
            ),
            store_settings_json(),
            receipt_settings_json(),
        )
        .await;
        mount_customer_error(&server, 2, INTERNAL_SERVER_ERROR).await;

        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        seed_old_snapshot(&fixture.database).await;
        seed_complete_flags(&fixture.database).await;

        let error = CatalogService::sync(
            &client_for(&server),
            &fixture.manager,
            CatalogSyncOptions::default(),
        )
        .await
        .expect_err("a later page error must propagate");
        assert_eq!(error.code, INTERNAL_SERVER_ERROR);

        let repositories = Repositories::new(&fixture.database);
        assert!(
            repositories
                .catalog
                .get_product("product-old")
                .await
                .expect("get old product")
                .is_some()
        );
        assert!(
            repositories
                .catalog
                .get_product("product-1")
                .await
                .expect("get new product")
                .is_none()
        );
        let balances = repositories
            .stock
            .list_stock_balances()
            .await
            .expect("list stock");
        assert_eq!(balances.len(), 1);
        assert_eq!(balances[0].qty, "3");
        assert!(
            repositories
                .customers
                .get_customer("customer-old")
                .await
                .expect("get old customer")
                .expect("old customer retained")
                .is_active
        );
        assert_eq!(
            repositories
                .settings
                .get(STORE_SETTINGS_KEY)
                .await
                .expect("get store settings"),
            None
        );

        let meta = repositories.meta.load_meta().await.expect("load meta");
        assert!(!meta.customers_complete);
        assert!(!meta.stock_complete);
        assert_eq!(
            meta.last_catalog_sync_at.as_deref(),
            Some(SERVER_TIME),
            "a failed attempt must keep the last successful watermark"
        );
        assert_eq!(meta.last_stock_sync_at.as_deref(), Some(TIMESTAMP));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn missing_access_token_fails_before_any_request() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None).await;

        let error = CatalogService::sync(
            &client_for(&server),
            &fixture.manager,
            CatalogSyncOptions::default(),
        )
        .await
        .expect_err("no access token must fail");
        assert_eq!(error.code, AUTH_REQUIRED);

        assert!(
            server
                .received_requests()
                .await
                .expect("recorded requests")
                .is_empty(),
            "an unauthenticated sync must not call the API"
        );

        let meta = Repositories::new(&fixture.database)
            .meta
            .load_meta()
            .await
            .expect("load meta");
        assert!(!meta.customers_complete);
        assert!(!meta.stock_complete);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn atomic_apply_failure_leaves_catalog_stock_customers_and_flags() {
        let server = MockServer::start().await;
        mount_snapshot(
            &server,
            catalog_json(
                json!([product_json("product-1", "SKU-1", "Teh", true, json!([]))]),
                json!([]),
            ),
            paged(
                json!([stock_json("product-missing", "STORE", "9", "OK")]),
                1,
                1,
                1,
            ),
            paged(json!([]), 1, 0, 0),
            paged(
                json!([customer_json("customer-1", "Budi", "0811")]),
                1,
                1,
                1,
            ),
            store_settings_json(),
            receipt_settings_json(),
        )
        .await;

        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        seed_old_snapshot(&fixture.database).await;
        seed_complete_flags(&fixture.database).await;

        let error = CatalogService::sync(
            &client_for(&server),
            &fixture.manager,
            CatalogSyncOptions::default(),
        )
        .await
        .expect_err("a foreign-key failure must roll back the transaction");
        assert_eq!(error.code, DB_QUERY_FAILED);

        let repositories = Repositories::new(&fixture.database);
        assert!(
            repositories
                .catalog
                .get_product("product-old")
                .await
                .expect("get old product")
                .is_some(),
            "a failed apply must restore the old catalog"
        );
        assert!(
            repositories
                .catalog
                .get_product("product-1")
                .await
                .expect("get new product")
                .is_none(),
            "catalog rows written before the failure must roll back"
        );
        let balances = repositories
            .stock
            .list_stock_balances()
            .await
            .expect("list stock");
        assert_eq!(balances.len(), 1);
        assert_eq!(balances[0].product_id, "product-old");
        assert_eq!(balances[0].qty, "3");
        assert!(
            repositories
                .customers
                .get_customer("customer-old")
                .await
                .expect("get old customer")
                .expect("old customer retained")
                .is_active
        );
        assert!(
            repositories
                .customers
                .get_customer("customer-1")
                .await
                .expect("get new customer")
                .is_none()
        );
        assert_eq!(
            repositories
                .settings
                .get(STORE_SETTINGS_KEY)
                .await
                .expect("get store settings"),
            None
        );

        let meta = repositories.meta.load_meta().await.expect("load meta");
        assert!(meta.customers_complete);
        assert!(meta.stock_complete);
        assert_eq!(meta.last_catalog_sync_at.as_deref(), Some(SERVER_TIME));
        assert_eq!(meta.updated_at, TIMESTAMP);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn concurrent_syncs_are_serialized_and_the_later_snapshot_wins() {
        const FIRST_TIME: &str = "2026-12-09T10:05:00.000Z";
        const SECOND_TIME: &str = "2026-12-09T10:06:00.000Z";
        let server = MockServer::start().await;

        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query CatalogSync"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_millis(1_000))
                    .set_body_json(json!({
                        "data": {
                            "catalogSync": named_catalog_json(FIRST_TIME, "Teh A", "BC-A")
                        }
                    })),
            )
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query CatalogSync"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "catalogSync": named_catalog_json(SECOND_TIME, "Kopi B", "BC-B")
                }
            })))
            .mount(&server)
            .await;
        mount_stock_page(&server, "STORE", 1, paged(json!([]), 1, 0, 0)).await;
        mount_stock_page(&server, "WAREHOUSE", 1, paged(json!([]), 1, 0, 0)).await;
        mount_customer_page(&server, 1, paged(json!([]), 1, 0, 0)).await;
        mount_query(
            &server,
            "query StoreSettings",
            json!({"storeSettings": store_settings_json()}),
        )
        .await;
        mount_query(
            &server,
            "query ReceiptSettings",
            json!({"receiptSettings": receipt_settings_json()}),
        )
        .await;

        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        let client = client_for(&server);
        let options = CatalogSyncOptions::default();
        let first = CatalogService::sync(&client, &fixture.manager, options);
        let second = CatalogService::sync(&client, &fixture.manager, options);
        let (first, second) = tokio::join!(first, second);
        let first = first.expect("first sync");
        let second = second.expect("second sync");

        assert!(first.applied);
        assert!(second.applied);
        assert_eq!(first.server_time, FIRST_TIME);
        assert_eq!(second.server_time, SECOND_TIME);

        let stored = Repositories::new(&fixture.database)
            .catalog
            .get_product("product-1")
            .await
            .expect("get product")
            .expect("product applied");
        assert_eq!(
            stored.product.name, "Kopi B",
            "the later sync must win over the slower earlier one"
        );
        assert_eq!(stored.units[0].barcode.as_deref(), Some("BC-B"));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn page_cap_clears_flags_without_regressing_watermarks() {
        let server = MockServer::start().await;
        mount_snapshot(
            &server,
            catalog_json(
                json!([product_json("product-1", "SKU-1", "Teh", true, json!([]))]),
                json!([]),
            ),
            paged(
                json!([stock_json("product-1", "STORE", "7", "OK")]),
                1,
                1,
                1,
            ),
            paged(
                json!([stock_json("product-1", "WAREHOUSE", "2", "OK")]),
                1,
                1,
                1,
            ),
            paged(
                json!([customer_json("customer-1", "Budi", "0811")]),
                1,
                101,
                2,
            ),
            store_settings_json(),
            receipt_settings_json(),
        )
        .await;

        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        seed_old_snapshot(&fixture.database).await;
        seed_complete_flags(&fixture.database).await;

        let outcome = CatalogService::sync(
            &client_for(&server),
            &fixture.manager,
            CatalogSyncOptions {
                page_size: 100,
                max_pages: 1,
            },
        )
        .await
        .expect("capped sync returns a warning outcome");
        assert!(!outcome.applied);

        let repositories = Repositories::new(&fixture.database);
        let meta = repositories.meta.load_meta().await.expect("load meta");
        assert!(!meta.customers_complete);
        assert!(!meta.stock_complete);
        assert_eq!(
            meta.last_catalog_sync_at.as_deref(),
            Some(SERVER_TIME),
            "an incomplete attempt must not regress the catalog watermark"
        );
        assert_eq!(
            meta.last_stock_sync_at.as_deref(),
            Some(TIMESTAMP),
            "an incomplete attempt must not regress the stock watermark"
        );
        assert_eq!(
            meta.last_server_time.as_deref(),
            Some(SERVER_TIME),
            "an incomplete attempt must not regress the server-time watermark"
        );
        assert_eq!(meta.updated_at, CLOCK_TIMESTAMP);
        assert!(
            repositories
                .catalog
                .get_product("product-old")
                .await
                .expect("get old product")
                .is_some()
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn customer_total_mismatch_keeps_the_old_snapshot() {
        let server = MockServer::start().await;
        mount_snapshot(
            &server,
            catalog_json(
                json!([product_json("product-1", "SKU-1", "Teh", true, json!([]))]),
                json!([]),
            ),
            paged(json!([]), 1, 0, 0),
            paged(json!([]), 1, 0, 0),
            paged(
                json!([customer_json("customer-1", "Budi", "0811")]),
                1,
                2,
                1,
            ),
            store_settings_json(),
            receipt_settings_json(),
        )
        .await;

        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        seed_old_snapshot(&fixture.database).await;

        let outcome = CatalogService::sync(
            &client_for(&server),
            &fixture.manager,
            CatalogSyncOptions::default(),
        )
        .await
        .expect("an inconsistent snapshot returns a warning outcome");
        assert!(!outcome.applied);
        assert!(
            outcome
                .warnings
                .iter()
                .any(|warning| warning.contains("inconsistent")),
            "warnings: {:?}",
            outcome.warnings
        );

        let repositories = Repositories::new(&fixture.database);
        assert!(
            repositories
                .catalog
                .get_product("product-old")
                .await
                .expect("get old product")
                .is_some(),
            "an inconsistent snapshot must not apply the catalog"
        );
        assert!(
            repositories
                .catalog
                .get_product("product-1")
                .await
                .expect("get new product")
                .is_none()
        );
        assert!(
            repositories
                .customers
                .get_customer("customer-1")
                .await
                .expect("get new customer")
                .is_none()
        );
        let meta = repositories.meta.load_meta().await.expect("load meta");
        assert!(!meta.customers_complete);
        assert!(!meta.stock_complete);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn changing_stock_total_is_rejected() {
        let server = MockServer::start().await;
        mount_snapshot(
            &server,
            catalog_json(
                json!([product_json("product-1", "SKU-1", "Teh", true, json!([]))]),
                json!([]),
            ),
            paged(
                json!([stock_json("product-1", "STORE", "5", "OK")]),
                1,
                1,
                2,
            ),
            paged(json!([]), 1, 0, 0),
            paged(json!([]), 1, 0, 0),
            store_settings_json(),
            receipt_settings_json(),
        )
        .await;
        mount_stock_page(
            &server,
            "STORE",
            2,
            paged(
                json!([stock_json("product-1", "STORE", "5", "OK")]),
                2,
                2,
                2,
            ),
        )
        .await;

        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        seed_old_snapshot(&fixture.database).await;

        let outcome = CatalogService::sync(
            &client_for(&server),
            &fixture.manager,
            CatalogSyncOptions::default(),
        )
        .await
        .expect("a changing total returns a warning outcome");
        assert!(!outcome.applied);
        assert!(
            outcome
                .warnings
                .iter()
                .any(|warning| warning.contains("inconsistent")),
            "warnings: {:?}",
            outcome.warnings
        );

        let repositories = Repositories::new(&fixture.database);
        assert!(
            repositories
                .catalog
                .get_product("product-old")
                .await
                .expect("get old product")
                .is_some()
        );
        let balances = repositories
            .stock
            .list_stock_balances()
            .await
            .expect("list stock");
        assert_eq!(balances.len(), 1);
        assert_eq!(balances[0].product_id, "product-old");
        let meta = repositories.meta.load_meta().await.expect("load meta");
        assert!(!meta.customers_complete);
        assert!(!meta.stock_complete);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn stock_location_cap_keeps_the_old_snapshot_and_warns() {
        let server = MockServer::start().await;
        mount_snapshot(
            &server,
            catalog_json(
                json!([product_json("product-1", "SKU-1", "Teh", true, json!([]))]),
                json!([]),
            ),
            paged(
                json!([stock_json("product-1", "STORE", "7", "OK")]),
                1,
                101,
                2,
            ),
            paged(
                json!([stock_json("product-1", "WAREHOUSE", "2", "OK")]),
                1,
                1,
                1,
            ),
            paged(
                json!([customer_json("customer-1", "Budi", "0811")]),
                1,
                1,
                1,
            ),
            store_settings_json(),
            receipt_settings_json(),
        )
        .await;

        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        seed_old_snapshot(&fixture.database).await;

        let outcome = CatalogService::sync(
            &client_for(&server),
            &fixture.manager,
            CatalogSyncOptions {
                page_size: 100,
                max_pages: 1,
            },
        )
        .await
        .expect("stock cap returns a warning outcome");
        assert!(!outcome.applied);
        assert!(
            outcome
                .warnings
                .iter()
                .any(|warning| warning.contains("STORE") && warning.contains("page cap")),
            "warnings: {:?}",
            outcome.warnings
        );

        let requests = server.received_requests().await.expect("recorded requests");
        assert_eq!(
            record_pages(
                &request_bodies(&requests, "query StockBalances"),
                Some("STORE")
            ),
            vec![(1, 100)],
            "a capped location must not fetch the page past the cap"
        );

        let repositories = Repositories::new(&fixture.database);
        assert!(
            repositories
                .catalog
                .get_product("product-old")
                .await
                .expect("get old product")
                .is_some()
        );
        let meta = repositories.meta.load_meta().await.expect("load meta");
        assert!(!meta.customers_complete);
        assert!(!meta.stock_complete);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn max_pages_boundary_completes_with_a_non_default_page_size() {
        let server = MockServer::start().await;
        mount_snapshot(
            &server,
            catalog_json(
                json!([product_json("product-1", "SKU-1", "Teh", true, json!([]))]),
                json!([]),
            ),
            paged(json!([]), 1, 0, 0),
            paged(json!([]), 1, 0, 0),
            paged(
                json!([customer_json("customer-1", "Budi", "0811")]),
                1,
                2,
                2,
            ),
            store_settings_json(),
            receipt_settings_json(),
        )
        .await;
        mount_customer_page(
            &server,
            2,
            paged(
                json!([customer_json("customer-2", "Siti", "0822")]),
                2,
                2,
                2,
            ),
        )
        .await;

        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        let outcome = CatalogService::sync(
            &client_for(&server),
            &fixture.manager,
            CatalogSyncOptions {
                page_size: 1,
                max_pages: 2,
            },
        )
        .await
        .expect("the boundary is not a cap");

        assert!(outcome.applied);
        assert_eq!(outcome.customers, 2);
        assert!(outcome.warnings.is_empty());

        let requests = server.received_requests().await.expect("recorded requests");
        assert_eq!(
            record_pages(&request_bodies(&requests, "query Customers"), None),
            vec![(1, 1), (2, 1)],
            "the configured page size must reach the request"
        );

        let stored = Repositories::new(&fixture.database)
            .customers
            .list_customers(None, 10, 0)
            .await
            .expect("list customers");
        assert_eq!(stored.len(), 2);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn invalid_cached_settings_fail_with_storage_failed() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        Repositories::new(&fixture.database)
            .settings
            .set(STORE_SETTINGS_KEY, "{not json", TIMESTAMP)
            .await
            .expect("seed invalid cached settings");

        let error = load_store_settings(&fixture.database)
            .await
            .expect_err("invalid cached settings must fail");
        assert_eq!(error.code, STORAGE_FAILED);
        assert!(
            error.message.contains("invalid"),
            "message: {}",
            error.message
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn pending_sale_defers_the_catalog_apply_and_keeps_local_mirror() {
        let server = MockServer::start().await;
        mount_snapshot(
            &server,
            catalog_json(
                json!([product_json(
                    "product-1",
                    "SKU-1",
                    "Teh Baru",
                    true,
                    json!([])
                )]),
                json!([]),
            ),
            paged(
                json!([stock_json("product-1", "STORE", "7", "OK")]),
                1,
                1,
                1,
            ),
            paged(json!([]), 1, 0, 0),
            paged(
                json!([customer_json("customer-new", "Pelanggan Baru", "0811")]),
                1,
                1,
                1,
            ),
            store_settings_json(),
            receipt_settings_json(),
        )
        .await;
        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        seed_old_snapshot(&fixture.database).await;
        Repositories::new(&fixture.database)
            .outbox
            .insert_outbox_item(&NewOutboxItem {
                item_type: SyncItemType::Sale,
                item_id: "sale-pending".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed pending sale");

        let outcome = CatalogService::sync(
            &client_for(&server),
            &fixture.manager,
            CatalogSyncOptions::default(),
        )
        .await
        .expect("deferred catalog sync");

        assert!(!outcome.applied);
        assert!(
            outcome
                .warnings
                .iter()
                .any(|warning| warning.contains("sale outbox")),
            "warnings: {:?}",
            outcome.warnings
        );
        let repositories = Repositories::new(&fixture.database);
        assert!(
            repositories
                .catalog
                .get_product("product-old")
                .await
                .expect("get old product")
                .is_some(),
            "a pending sale must block replacing the catalog mirror"
        );
        assert_eq!(
            repositories
                .stock
                .get_stock_balance("product-old", StockLocation::Store)
                .await
                .expect("get old stock")
                .expect("old balance")
                .qty,
            "3"
        );
        let old_customer = repositories
            .customers
            .get_customer("customer-old")
            .await
            .expect("get old customer")
            .expect("old customer");
        assert!(old_customer.is_active);
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            1
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn a_customer_created_during_the_fetch_survives_the_snapshot() {
        let server = MockServer::start().await;
        mount_query(
            &server,
            "query CatalogSync",
            json!({"catalogSync": catalog_json(json!([]), json!([]))}),
        )
        .await;
        mount_stock_page(&server, "STORE", 1, paged(json!([]), 1, 0, 0)).await;
        mount_stock_page(&server, "WAREHOUSE", 1, paged(json!([]), 1, 0, 0)).await;
        mount_customer_page(&server, 1, paged(json!([]), 1, 0, 0)).await;
        mount_query_delayed(
            &server,
            "query StoreSettings",
            json!({"storeSettings": store_settings_json()}),
            Duration::from_millis(300),
        )
        .await;
        mount_query(
            &server,
            "query ReceiptSettings",
            json!({"receiptSettings": receipt_settings_json()}),
        )
        .await;

        let fixture = fixture(&server, Some(ACCESS_TOKEN)).await;
        seed_old_snapshot(&fixture.database).await;
        let repositories = Repositories::new(&fixture.database);
        let client = client_for(&server);
        let sync = CatalogService::sync(&client, &fixture.manager, CatalogSyncOptions::default());
        let insert = async {
            loop {
                let requests = server.received_requests().await.expect("requests");
                if requests.iter().any(|request| {
                    String::from_utf8_lossy(&request.body).contains("query CatalogSync")
                }) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            repositories
                .customers
                .upsert_customer(&Customer {
                    id: "customer-created".to_owned(),
                    name: "Pelanggan Baru".to_owned(),
                    phone: Some("0811222".to_owned()),
                    address: None,
                    notes: None,
                    is_active: true,
                    outstanding_receivable: "0".to_owned(),
                    created_at: TIMESTAMP.to_owned(),
                    updated_at: TIMESTAMP.to_owned(),
                })
                .await
                .expect("create customer during fetch");
        };

        let (outcome, ()) = tokio::join!(sync, insert);
        let outcome = outcome.expect("catalog sync");
        assert!(outcome.applied);

        let old = repositories
            .customers
            .get_customer("customer-old")
            .await
            .expect("get old customer")
            .expect("old customer");
        assert!(
            !old.is_active,
            "customers active at fetch start and absent from the snapshot are deactivated"
        );
        let created = repositories
            .customers
            .get_customer("customer-created")
            .await
            .expect("get created customer")
            .expect("created customer");
        assert!(
            created.is_active,
            "a customer created after the fetch started must stay active"
        );

        fixture.shutdown().await;
    }
}
