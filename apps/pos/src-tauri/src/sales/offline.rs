//! Offline CASH/DEBT sale engine.
//!
//! Offline sales never call the API: they validate against the cached catalog
//! and customers, sign the `syncOfflineBatch` order shape with the client shift
//! id, and persist sale/items/payments/stock/outbox in one local transaction.

use std::str::FromStr;

use rust_decimal::Decimal;

use crate::api::error::CONFLICT;
use crate::auth::session::SessionManager;
use crate::db::repos::Repositories;
use crate::db::repos::SyncState;
use crate::db::repos::sales::{PaymentMethod, SaleSettlement, SaleSource};
use crate::db::repos::users::LocalUser;
use crate::error::{DB_QUERY_FAILED, PosError, SALE_BLOCKED};
use crate::outbox::limits;
use crate::sales::service::{
    CartContext, SaleOutcome, SaleRequest, load_cart, load_view, prepared_write,
    request_matches_stored, resolve_order_id, sale_view,
};

pub struct OfflineSaleService;

impl OfflineSaleService {
    /// Creates a local CASH or DEBT sale for an already-open local shift.
    ///
    /// Replays are resolved before the queue-limit check so retrying the same
    /// `clientOrderId` after it queued is never refused by the queue limit.
    pub async fn create_sale(
        session: &SessionManager,
        selected: &LocalUser,
        request: &SaleRequest,
        source: SaleSource,
    ) -> Result<SaleOutcome, PosError> {
        if !matches!(source, SaleSource::Offline | SaleSource::Grace) {
            return Err(PosError::new(
                SALE_BLOCKED,
                "offline sales use the OFFLINE or GRACE source",
            ));
        }

        let database = session.database().await?;
        let repositories = Repositories::new(&database);
        let client_order_id = resolve_order_id(request.client_order_id.as_deref())?;

        if let Some(existing) = repositories.sales.get_sale(&client_order_id).await? {
            return replay_offline(&repositories, existing, selected, request).await;
        }

        let context = load_cart(session, selected, request).await?;
        validate_offline_settlement(&context)?;

        let status = limits::check(&repositories, session.data_dir()).await?;
        limits::ensure_capacity(&status)?;

        let now = session.now_rfc3339();
        let client_seq = repositories.meta.next_client_seq(&now).await?;
        let mut prepared =
            context.into_prepared_for(source, client_order_id, client_seq, now, String::new());
        prepared.signature = session.sign_order(&prepared.canonical_offline()?).await?;

        let write = prepared_write(&prepared, SyncState::Pending, None);
        if let Err(error) = repositories
            .sales
            .insert_sale_with_items_and_outbox_applying_stock(&write)
            .await
        {
            return recover_offline_insert(&repositories, selected, request, &prepared, error)
                .await;
        }

        let sale = load_view(&repositories, &prepared.client_order_id).await?;
        Ok(SaleOutcome {
            sale,
            duplicate: false,
            synced: false,
        })
    }
}

fn validate_offline_settlement(context: &CartContext) -> Result<(), PosError> {
    if !matches!(
        context.settlement,
        SaleSettlement::Cash | SaleSettlement::Debt
    ) {
        return Err(PosError::new(
            SALE_BLOCKED,
            "electronic settlement requires an online terminal",
        ));
    }
    if context
        .payments
        .iter()
        .any(|payment| payment.method != PaymentMethod::Cash)
    {
        return Err(PosError::new(
            SALE_BLOCKED,
            "offline payments must be CASH; DEBT is a settlement",
        ));
    }
    let discounted = context.lines.iter().any(|line| {
        Decimal::from_str(&line.discount)
            .map(|discount| discount > Decimal::ZERO)
            .unwrap_or(true)
    });
    if discounted {
        return Err(PosError::new(
            SALE_BLOCKED,
            "discounts require an online terminal",
        ));
    }
    let total = Decimal::from_str(&context.total_amount).map_err(|error| {
        PosError::new(
            DB_QUERY_FAILED,
            format!("validated sale total is not a decimal: {error}"),
        )
    })?;
    if total == Decimal::ZERO && context.settlement != SaleSettlement::Cash {
        return Err(PosError::new(
            SALE_BLOCKED,
            "a zero-total sale must settle as CASH",
        ));
    }
    Ok(())
}

async fn replay_offline(
    repositories: &Repositories,
    existing: crate::db::repos::sales::LocalSale,
    selected: &LocalUser,
    request: &SaleRequest,
) -> Result<SaleOutcome, PosError> {
    if existing.user_id != selected.id {
        return Err(PosError::new(
            CONFLICT,
            "clientOrderId already belongs to a different sale",
        ));
    }
    let items = repositories
        .sales
        .list_sale_items(&existing.client_order_id)
        .await?;
    let payments = repositories
        .sales
        .list_sale_payments(&existing.client_order_id)
        .await?;
    if !request_matches_stored(&existing, &items, &payments, selected, request) {
        return Err(PosError::new(
            CONFLICT,
            "clientOrderId already belongs to a different sale",
        ));
    }
    Ok(SaleOutcome {
        sale: sale_view(&existing, &items, &payments)?,
        duplicate: true,
        synced: existing.sync_state == SyncState::Synced,
    })
}

/// A concurrent insert for the same order id is treated as a replay; a
/// different payload is a conflict. No second stock or outbox write happens.
async fn recover_offline_insert(
    repositories: &Repositories,
    selected: &LocalUser,
    request: &SaleRequest,
    prepared: &crate::sales::service::PreparedSale,
    error: PosError,
) -> Result<SaleOutcome, PosError> {
    if !error
        .message
        .contains("UNIQUE constraint failed: sales.client_order_id")
    {
        return Err(error);
    }
    let Some(existing) = repositories
        .sales
        .get_sale(&prepared.client_order_id)
        .await?
    else {
        return Err(error);
    };
    replay_offline(repositories, existing, selected, request).await
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use chrono::{DateTime, TimeZone, Utc};
    use wiremock::MockServer;
    use zeroize::Zeroizing;

    use super::*;
    use crate::api::ApiClient;
    use crate::api::error::{
        CONFLICT, CUSTOMER_INACTIVE, NOT_FOUND, SHIFT_NOT_FOUND, VALIDATION_FAILED,
    };
    use crate::config::RuntimeConfig;
    use crate::crypto::{b64url_decode_array, verify_ed25519, verifying_key_from_b64};
    use crate::db::PosDatabase;
    use crate::db::repos::Repositories;
    use crate::db::repos::customers::Customer;
    use crate::db::repos::meta::DeviceStatus;
    use crate::db::repos::outbox::SyncItemType;
    use crate::db::repos::sales::{PaymentMethod, SaleHistoryFilter, SaleStatus};
    use crate::db::repos::shifts::{LocalShift, ShiftSource, ShiftStatus};
    use crate::db::repos::stock::{StockBalance, StockLocation, StockStatus};
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, seed_catalog, temp_db};
    use crate::db::repos::users::UserRole;
    use crate::error::QUEUE_LIMIT;
    use crate::ipc::dto::{
        PaymentMethod as PaymentMethodView, SaleSettlement as SaleSettlementView,
        SaleSource as SaleSourceView, SaleStatus as SaleStatusView, SyncState as SyncStateView,
    };
    use crate::sales::signature::{OrderItem, OrderPayment, OrderSigning, canonical_order};

    const DEVICE_USER: &str = "device-user";
    const ACCESS_TOKEN: &str = "access-token";
    const DEVICE_ID: &str = "device-1";
    const KEY_ID: &str = "key-1";
    const LOCAL_SHIFT: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e6f";
    const ORDER_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e70";
    const SECOND_ORDER_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e71";
    const CUSTOMER_ID: &str = "customer-1";
    const CLOCK_TIMESTAMP: &str = "2026-12-09T10:00:00.000Z";

    struct Fixture {
        _directory: tempfile::TempDir,
        database: PosDatabase,
        manager: SessionManager,
        public_key: String,
    }

    impl Fixture {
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

    fn selected() -> LocalUser {
        LocalUser {
            id: "cashier-1".to_owned(),
            username: "kasir".to_owned(),
            name: "Budi".to_owned(),
            role: UserRole::Cashier,
            is_active: true,
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn local_shift() -> LocalShift {
        LocalShift {
            client_shift_id: LOCAL_SHIFT.to_owned(),
            server_id: None,
            user_id: "cashier-1".to_owned(),
            username: "kasir".to_owned(),
            user_name: "Budi".to_owned(),
            status: ShiftStatus::Open,
            source: ShiftSource::Offline,
            opening_cash: "100000".to_owned(),
            expected_cash: None,
            actual_cash: None,
            opened_at: TIMESTAMP.to_owned(),
            opened_at_client: Some(TIMESTAMP.to_owned()),
            closed_at: None,
            closed_at_client: None,
            sync_state: SyncState::Pending,
            sync_error_code: None,
            sync_error_message: None,
            server_received_at: None,
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn active_customer() -> Customer {
        Customer {
            id: CUSTOMER_ID.to_owned(),
            name: "Sari".to_owned(),
            phone: None,
            address: None,
            notes: None,
            is_active: true,
            outstanding_receivable: "0".to_owned(),
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn cash_request(id: &str) -> SaleRequest {
        request(
            id,
            None,
            1,
            None,
            Some(PaymentMethodView::Cash),
            "5000",
            "5000",
        )
    }

    fn request(
        id: &str,
        customer_id: Option<&str>,
        qty: i64,
        discount: Option<&str>,
        method: Option<PaymentMethodView>,
        amount: &str,
        cash_received: &str,
    ) -> SaleRequest {
        SaleRequest {
            client_order_id: Some(id.to_owned()),
            customer_id: customer_id.map(str::to_owned),
            items: vec![crate::sales::service::SaleItemRequest {
                product_id: "product-1".to_owned(),
                product_unit_id: "unit-1".to_owned(),
                qty: qty.to_string(),
                unit_price: "5000".to_owned(),
                discount: discount.map(str::to_owned),
            }],
            payments: method
                .map(|method| {
                    vec![crate::sales::service::SalePaymentRequest {
                        method: method_from_view(method),
                        amount: amount.to_owned(),
                        cash_received: Some(cash_received.to_owned()),
                        payment_ref: None,
                    }]
                })
                .unwrap_or_default(),
        }
    }

    fn method_from_view(method: PaymentMethodView) -> PaymentMethod {
        match method {
            PaymentMethodView::Cash => PaymentMethod::Cash,
            PaymentMethodView::Qris => PaymentMethod::Qris,
            PaymentMethodView::Debit => PaymentMethod::Debit,
            PaymentMethodView::Transfer => PaymentMethod::Transfer,
        }
    }

    async fn seed_device_key(database: &PosDatabase) -> String {
        let key =
            crate::auth::device::DeviceKey::from_seed([0x42; 32], KEY_ID).expect("device key");
        let public_key = key.public_key_b64();
        let seed = key.seed_b64();
        crate::db::repos::call(database.connection(), move |connection| {
            connection.execute(
                "INSERT INTO device_keys (
                    key_id, device_id, key_alg, public_key, private_seed, status,
                    activated_at, created_at, updated_at
                 ) VALUES (?1, ?2, 'ed25519', ?3, ?4, 'ACTIVE', ?5, ?5, ?5)",
                rusqlite::params![KEY_ID, DEVICE_ID, public_key, seed.as_str(), TIMESTAMP],
            )?;
            Ok(())
        })
        .await
        .expect("seed device key");
        key.public_key_b64()
    }

    async fn fixture(server: &MockServer) -> Fixture {
        let (directory, path) = temp_db();
        let database = open_migrated(&path).await;
        Repositories::new(&database)
            .meta
            .set_device_state(Some(DEVICE_ID), Some(DeviceStatus::Active), TIMESTAMP)
            .await
            .expect("seed device meta");
        let public_key = seed_device_key(&database).await;
        let manager = SessionManager::new_with_clock(
            ApiClient::new(runtime_config(server)).expect("client"),
            directory.path(),
            Zeroizing::new([0x42; 32]),
            Arc::new(fixed_now),
        );
        manager
            .install_test_session(database.clone(), Some(DEVICE_USER), Some(ACCESS_TOKEN))
            .await;
        Fixture {
            _directory: directory,
            database,
            manager,
            public_key,
        }
    }

    async fn seed_cart(fixture: &Fixture, shift_source: ShiftSource) {
        seed_catalog(&fixture.database).await;
        let repositories = Repositories::new(&fixture.database);
        repositories
            .users
            .upsert_user(&selected())
            .await
            .expect("seed user");
        repositories
            .stock
            .set_stock_balance(&StockBalance {
                product_id: "product-1".to_owned(),
                location: StockLocation::Store,
                qty: "10".to_owned(),
                min_qty: Some("2".to_owned()),
                status: StockStatus::Ok,
                is_negative: false,
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed stock");
        let mut shift = local_shift();
        shift.source = shift_source;
        repositories
            .shifts
            .open_local_shift(&shift)
            .await
            .expect("open local shift");
    }

    async fn seed_customer(fixture: &Fixture, active: bool) {
        let mut customer = active_customer();
        customer.is_active = active;
        Repositories::new(&fixture.database)
            .customers
            .upsert_customer(&customer)
            .await
            .expect("seed customer");
    }

    async fn sale_count(fixture: &Fixture) -> u32 {
        Repositories::new(&fixture.database)
            .sales
            .list_sales(&SaleHistoryFilter::default())
            .await
            .expect("sales")
            .total
    }

    async fn pending_count(fixture: &Fixture) -> i64 {
        Repositories::new(&fixture.database)
            .outbox
            .pending_count()
            .await
            .expect("pending")
    }

    async fn stock_qty(fixture: &Fixture) -> String {
        Repositories::new(&fixture.database)
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("stock")
            .expect("balance")
            .qty
    }

    async fn fill_queue_to_limit(fixture: &Fixture) {
        let pending = pending_count(fixture).await;
        let needed = 10_000 - pending;
        fixture
            .database
            .connection()
            .call(move |connection| {
                let transaction = connection.transaction()?;
                for index in 0..needed {
                    transaction.execute(
                        "INSERT INTO sync_queue (
                            item_type, item_id, status, created_at, updated_at
                         ) VALUES ('SALE', ?1, 'PENDING', ?2, ?2)",
                        rusqlite::params![format!("filler-{index}"), TIMESTAMP],
                    )?;
                }
                transaction.commit()
            })
            .await
            .expect("fill queue");
    }

    async fn verify_stored_signature(fixture: &Fixture, order_id: &str) {
        let repositories = Repositories::new(&fixture.database);
        let sale = repositories
            .sales
            .get_sale(order_id)
            .await
            .expect("get sale")
            .expect("sale exists");
        let items = repositories
            .sales
            .list_sale_items(order_id)
            .await
            .expect("sale items");
        let payments = repositories
            .sales
            .list_sale_payments(order_id)
            .await
            .expect("sale payments");
        let signature = sale.signature.as_deref().expect("stored signature");
        let parts: Vec<&str> = signature.splitn(3, ':').collect();
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0], "v1");
        assert_eq!(parts[1], KEY_ID);

        let refs: Vec<OrderItem<'_>> = items
            .iter()
            .map(|item| OrderItem {
                product_id: &item.product_id,
                product_unit_id: &item.product_unit_id,
                qty: &item.qty,
                unit_price: &item.unit_price,
            })
            .collect();
        let payment_refs: Vec<OrderPayment<'_>> = payments
            .iter()
            .map(|payment| OrderPayment {
                method: payment.method,
                amount: &payment.amount,
                cash_received: payment.cash_received.as_deref(),
                payment_ref: payment.payment_ref.as_deref(),
            })
            .collect();
        let canonical = canonical_order(&OrderSigning {
            client_order_id: &sale.client_order_id,
            client_seq: &sale.client_seq.to_string(),
            client_created_at: &sale.client_created_at,
            shift_id: &sale.shift_id,
            customer_id: sale.customer_id.as_deref(),
            items: &refs,
            payments: &payment_refs,
            user_id: &sale.user_id,
        })
        .expect("canonical order");
        verify_ed25519(
            &verifying_key_from_b64(&fixture.public_key).expect("public key"),
            &canonical,
            parts[2],
        )
        .expect("offline signature verifies with the client shift id");
        assert_eq!(
            b64url_decode_array::<32>(&fixture.public_key)
                .expect("raw public key")
                .len(),
            32
        );
    }

    #[tokio::test]
    async fn cash_sale_persists_sale_items_payments_stock_and_outbox_atomically() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_cart(&fixture, ShiftSource::Offline).await;

        let outcome = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &cash_request(ORDER_ID),
            SaleSource::Offline,
        )
        .await
        .expect("offline cash sale");

        assert!(!outcome.duplicate);
        assert!(!outcome.synced);
        assert_eq!(outcome.sale.client_order_id, ORDER_ID);
        assert_eq!(outcome.sale.source, SaleSourceView::Offline);
        assert_eq!(outcome.sale.settlement, SaleSettlementView::Cash);
        assert_eq!(outcome.sale.status, SaleStatusView::Completed);
        assert_eq!(outcome.sale.shift_id, LOCAL_SHIFT);
        assert_eq!(outcome.sale.sync_state, SyncStateView::Pending);
        assert_eq!(outcome.sale.total_amount, "5000");
        assert_eq!(outcome.sale.items.len(), 1);
        assert_eq!(outcome.sale.payments.len(), 1);
        assert_eq!(outcome.sale.payments[0].method, PaymentMethodView::Cash);

        let repositories = Repositories::new(&fixture.database);
        let stored = repositories
            .sales
            .get_sale(ORDER_ID)
            .await
            .expect("get sale")
            .expect("stored sale");
        assert_eq!(stored.source, SaleSource::Offline);
        assert_eq!(stored.sync_state, SyncState::Pending);
        assert_eq!(stored.status, SaleStatus::Completed);
        assert_eq!(stored.shift_id, LOCAL_SHIFT);
        assert_eq!(stored.client_created_at, CLOCK_TIMESTAMP);
        assert!(stored.signature.is_some(), "offline sales are signed");
        let payments = repositories
            .sales
            .list_sale_payments(ORDER_ID)
            .await
            .expect("payments");
        assert_eq!(payments.len(), 1);
        assert_eq!(payments[0].method, PaymentMethod::Cash);
        assert_eq!(payments[0].shift_id.as_deref(), Some(LOCAL_SHIFT));
        assert_eq!(stock_qty(&fixture).await, "9");
        let queue = repositories.outbox.list_pending(10).await.expect("queue");
        assert_eq!(queue.len(), 2, "shift + sale are queued");
        assert!(
            queue
                .iter()
                .any(|item| { item.item_type == SyncItemType::Sale && item.item_id == ORDER_ID })
        );
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "an offline sale must make no API call"
        );

        verify_stored_signature(&fixture, ORDER_ID).await;

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn grace_sale_keeps_the_grace_source() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_cart(&fixture, ShiftSource::Offline).await;

        let outcome = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &cash_request(ORDER_ID),
            SaleSource::Grace,
        )
        .await
        .expect("grace cash sale");

        assert_eq!(outcome.sale.source, SaleSourceView::Grace);
        let stored = Repositories::new(&fixture.database)
            .sales
            .get_sale(ORDER_ID)
            .await
            .expect("get sale")
            .expect("stored sale");
        assert_eq!(stored.source, SaleSource::Grace);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn full_and_partial_debt_use_an_active_cached_customer_and_never_store_a_debt_payment() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_cart(&fixture, ShiftSource::Offline).await;
        seed_customer(&fixture, true).await;

        let full = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &request(ORDER_ID, Some(CUSTOMER_ID), 1, None, None, "0", "0"),
            SaleSource::Offline,
        )
        .await
        .expect("full debt sale");
        assert_eq!(full.sale.settlement, SaleSettlementView::Debt);
        assert_eq!(full.sale.outstanding.as_deref(), Some("5000"));
        assert!(full.sale.payments.is_empty());

        let partial = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &request(
                SECOND_ORDER_ID,
                Some(CUSTOMER_ID),
                1,
                None,
                Some(PaymentMethodView::Cash),
                "3000",
                "3000",
            ),
            SaleSource::Offline,
        )
        .await
        .expect("partial debt sale");
        assert_eq!(partial.sale.settlement, SaleSettlementView::Debt);
        assert_eq!(partial.sale.outstanding.as_deref(), Some("2000"));
        assert_eq!(partial.sale.payments.len(), 1);
        assert_eq!(partial.sale.payments[0].method, PaymentMethodView::Cash);

        let repositories = Repositories::new(&fixture.database);
        for order_id in [ORDER_ID, SECOND_ORDER_ID] {
            let payments = repositories
                .sales
                .list_sale_payments(order_id)
                .await
                .expect("payments");
            assert!(
                payments
                    .iter()
                    .all(|payment| payment.method == PaymentMethod::Cash),
                "DEBT is a settlement, never a payment method"
            );
        }
        let full_payments = repositories
            .sales
            .list_sale_payments(ORDER_ID)
            .await
            .expect("full debt payments");
        assert!(full_payments.is_empty());

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn debt_rejects_absent_and_inactive_customers_before_writing() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_cart(&fixture, ShiftSource::Offline).await;
        seed_customer(&fixture, false).await;

        let missing = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &request(ORDER_ID, Some("missing"), 1, None, None, "0", "0"),
            SaleSource::Offline,
        )
        .await
        .expect_err("missing customer");
        assert_eq!(missing.code, NOT_FOUND);

        let inactive = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &request(ORDER_ID, Some(CUSTOMER_ID), 1, None, None, "0", "0"),
            SaleSource::Offline,
        )
        .await
        .expect_err("inactive customer");
        assert_eq!(inactive.code, CUSTOMER_INACTIVE);

        let no_customer = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &request(ORDER_ID, None, 1, None, None, "0", "0"),
            SaleSource::Offline,
        )
        .await
        .expect_err("DEBT requires a customer");
        assert_eq!(no_customer.code, VALIDATION_FAILED);

        assert_eq!(sale_count(&fixture).await, 0);
        assert_eq!(stock_qty(&fixture).await, "10");
        assert_eq!(
            pending_count(&fixture).await,
            1,
            "only the shift queue row remains"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn electronic_discounted_and_price_overridden_carts_are_rejected_offline() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_cart(&fixture, ShiftSource::Offline).await;

        let electronic = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &request(
                ORDER_ID,
                None,
                1,
                None,
                Some(PaymentMethodView::Qris),
                "5000",
                "0",
            ),
            SaleSource::Offline,
        )
        .await
        .expect_err("electronic settlement");
        assert_eq!(electronic.code, SALE_BLOCKED);

        let discounted = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &request(
                ORDER_ID,
                None,
                1,
                Some("500"),
                Some(PaymentMethodView::Cash),
                "4500",
                "4500",
            ),
            SaleSource::Offline,
        )
        .await
        .expect_err("offline discount");
        assert_eq!(discounted.code, SALE_BLOCKED);

        let mut override_price = cash_request(ORDER_ID);
        override_price.items[0].unit_price = "4000".to_owned();
        let overridden = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &override_price,
            SaleSource::Offline,
        )
        .await
        .expect_err("price override");
        assert_eq!(overridden.code, VALIDATION_FAILED);

        assert_eq!(sale_count(&fixture).await, 0);
        assert_eq!(stock_qty(&fixture).await, "10");
        assert_eq!(pending_count(&fixture).await, 1);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn idempotent_retry_returns_the_stored_sale_without_a_second_write() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_cart(&fixture, ShiftSource::Offline).await;

        let first = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &cash_request(ORDER_ID),
            SaleSource::Offline,
        )
        .await
        .expect("first sale");
        assert!(!first.duplicate);

        let stock_after_first = stock_qty(&fixture).await;
        let pending_after_first = pending_count(&fixture).await;
        assert_eq!(stock_after_first, "9");

        let replay = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &cash_request(ORDER_ID),
            SaleSource::Offline,
        )
        .await
        .expect("replayed sale");
        assert!(replay.duplicate);
        assert!(!replay.synced);
        assert_eq!(replay.sale.client_order_id, ORDER_ID);
        assert_eq!(stock_qty(&fixture).await, stock_after_first);
        assert_eq!(pending_count(&fixture).await, pending_after_first);
        assert_eq!(sale_count(&fixture).await, 1);

        let mut changed = cash_request(ORDER_ID);
        changed.items[0].qty = "2".to_owned();
        changed.payments[0].amount = "10000".to_owned();
        changed.payments[0].cash_received = Some("10000".to_owned());
        let conflict = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &changed,
            SaleSource::Offline,
        )
        .await
        .expect_err("changed payload");
        assert_eq!(conflict.code, CONFLICT);
        assert_eq!(sale_count(&fixture).await, 1);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn replay_is_resolved_before_the_queue_limit_blocks_a_new_sale() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_cart(&fixture, ShiftSource::Offline).await;
        OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &cash_request(ORDER_ID),
            SaleSource::Offline,
        )
        .await
        .expect("first sale");
        fill_queue_to_limit(&fixture).await;
        assert_eq!(pending_count(&fixture).await, 10_000);

        let replay = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &cash_request(ORDER_ID),
            SaleSource::Offline,
        )
        .await
        .expect("a retry must not be refused by the queue limit");
        assert!(replay.duplicate);
        assert_eq!(stock_qty(&fixture).await, "9");

        let blocked = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &cash_request(SECOND_ORDER_ID),
            SaleSource::Offline,
        )
        .await
        .expect_err("new sale at the queue limit");
        assert_eq!(blocked.code, QUEUE_LIMIT);
        assert_eq!(sale_count(&fixture).await, 1);
        assert_eq!(stock_qty(&fixture).await, "9");
        assert_eq!(pending_count(&fixture).await, 10_000);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty()
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn queue_limit_blocks_a_new_sale_without_writing_anything() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_cart(&fixture, ShiftSource::Offline).await;
        fill_queue_to_limit(&fixture).await;

        let error = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &cash_request(ORDER_ID),
            SaleSource::Offline,
        )
        .await
        .expect_err("queue full");
        assert_eq!(error.code, QUEUE_LIMIT);

        assert_eq!(sale_count(&fixture).await, 0);
        assert_eq!(stock_qty(&fixture).await, "10");
        assert_eq!(pending_count(&fixture).await, 10_000);
        let repositories = Repositories::new(&fixture.database);
        let queue = repositories.outbox.list_pending(1).await.expect("queue");
        assert!(!queue.is_empty(), "unsynced rows are never deleted");
        let shift = repositories
            .shifts
            .get_shift(LOCAL_SHIFT)
            .await
            .expect("get shift")
            .expect("shift remains");
        assert_eq!(shift.status, ShiftStatus::Open);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn offline_sale_requires_an_open_local_shift() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        seed_catalog(&fixture.database).await;
        Repositories::new(&fixture.database)
            .users
            .upsert_user(&selected())
            .await
            .expect("seed user");

        let error = OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &cash_request(ORDER_ID),
            SaleSource::Offline,
        )
        .await
        .expect_err("missing shift");
        assert_eq!(error.code, SHIFT_NOT_FOUND);
        assert_eq!(sale_count(&fixture).await, 0);

        fixture.shutdown().await;
    }
}
