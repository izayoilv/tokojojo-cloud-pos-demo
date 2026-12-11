//! Online sale engine: local validation, signing, zero-discount CASH/DEBT
//! local-first, and server-first discounted/electronic payments.

use std::str::FromStr;

use rust_decimal::Decimal;
use ts_rs::TS;
use uuid::Uuid;

use crate::api::ApiClient;
use crate::api::error::{
    API_INVALID_RESPONSE, CONFLICT, CUSTOMER_INACTIVE, NOT_FOUND, SHIFT_NOT_FOUND,
    SHIFT_SYNC_REQUIRED, USER_DISABLED, VALIDATION_FAILED,
};
use crate::api::operations::{CreateSale, create_sale};
use crate::auth::acting::ActingUser;
use crate::auth::session::SessionManager;
use crate::db::repos::Repositories;
use crate::db::repos::SyncState;
use crate::db::repos::customers::Customer;
use crate::db::repos::sales::{
    LocalSale, LocalSaleItem, LocalSalePayment, PaymentMethod, SaleSettlement, SaleSource,
    SaleStatus, SaleSyncUpdate, SaleWrite,
};
use crate::db::repos::shifts::LocalShift;
use crate::db::repos::stock::{MovementType, ReferenceType, StockLocation, StockMovement};
use crate::db::repos::users::LocalUser;
use crate::error::{DB_QUERY_FAILED, PosError, SALE_BLOCKED};
use crate::ipc::dto::{
    CartLineView, PaymentMethod as PaymentMethodView, PaymentView, SaleReturnSummary,
    SaleSettlement as SaleSettlementView, SaleSource as SaleSourceView,
    SaleStatus as SaleStatusView, SaleView, SyncState as SyncStateView,
};
use crate::sales::signature::{OrderItem, OrderPayment, OrderSigning, canonical_order};
use crate::sales::totals;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaleItemRequest {
    pub product_id: String,
    pub product_unit_id: String,
    pub qty: String,
    pub unit_price: String,
    pub discount: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SalePaymentRequest {
    pub method: PaymentMethod,
    pub amount: String,
    pub cash_received: Option<String>,
    pub payment_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaleRequest {
    /// Optional retry identity. A new UUIDv7 is generated when absent.
    pub client_order_id: Option<String>,
    pub customer_id: Option<String>,
    pub items: Vec<SaleItemRequest>,
    pub payments: Vec<SalePaymentRequest>,
}

/// Task 12 sale gates computed by the command from terminal state and auth.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SaleGates {
    pub local: bool,
    pub online: bool,
}

impl SaleGates {
    pub const fn permissive() -> Self {
        Self {
            local: true,
            online: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedLine {
    pub product_id: String,
    pub product_unit_id: String,
    pub sku: String,
    pub product_name: String,
    pub unit_name: String,
    pub qty: String,
    pub qty_base: String,
    pub unit_price: String,
    pub discount: String,
    pub subtotal: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedPayment {
    pub method: PaymentMethod,
    pub amount: String,
    pub cash_received: Option<String>,
    pub change: Option<String>,
    pub payment_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedSale {
    pub client_order_id: String,
    pub client_seq: i64,
    pub client_created_at: String,
    pub shift_id: String,
    pub server_shift_id: Option<String>,
    pub user: LocalUser,
    pub customer: Option<Customer>,
    pub lines: Vec<PreparedLine>,
    pub payments: Vec<PreparedPayment>,
    pub subtotal: String,
    pub discount: String,
    pub total_amount: String,
    pub paid: String,
    pub change: String,
    pub settlement: SaleSettlement,
    pub source: SaleSource,
    pub signature: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "bindings/")]
pub struct SaleOutcome {
    pub sale: SaleView,
    pub duplicate: bool,
    pub synced: bool,
}

pub struct SaleService;

impl SaleService {
    /// Loads the cart from the local cache and builds a fully signed sale.
    pub async fn prepare_sale(
        session: &SessionManager,
        selected: &LocalUser,
        request: &SaleRequest,
    ) -> Result<PreparedSale, PosError> {
        let context = load_cart(session, selected, request).await?;
        context.require_server_shift()?;
        let now = session.now_rfc3339();
        let client_order_id = resolve_order_id(request.client_order_id.as_deref())?;
        let database = session.database().await?;
        let client_seq = Repositories::new(&database)
            .meta
            .next_client_seq(&now)
            .await?;
        let mut prepared = context.into_prepared(client_order_id, client_seq, now, String::new());
        prepared.signature = sign_prepared(session, &prepared).await?;
        Ok(prepared)
    }
    /// Creates a sale. Zero-discount CASH/DEBT commits locally first;
    /// discounted CASH/DEBT and electronic payments only persist after the
    /// server accepts them.
    pub async fn create_sale(
        client: &ApiClient,
        session: &SessionManager,
        selected: &LocalUser,
        request: &SaleRequest,
        gates: SaleGates,
    ) -> Result<SaleOutcome, PosError> {
        let database = session.database().await?;
        let repositories = Repositories::new(&database);

        let mut pending_existing = None;
        if let Some(client_order_id) = request.client_order_id.as_deref() {
            validate_order_id(client_order_id)?;
            if let Some(existing) = repositories.sales.get_sale(client_order_id).await? {
                match existing.sync_state {
                    SyncState::Synced => {
                        let items = repositories
                            .sales
                            .list_sale_items(&existing.client_order_id)
                            .await?;
                        let payments = repositories
                            .sales
                            .list_sale_payments(&existing.client_order_id)
                            .await?;
                        if !request_matches_stored(&existing, &items, &payments, selected, request)
                        {
                            return Err(PosError::new(
                                CONFLICT,
                                "clientOrderId already belongs to a different sale",
                            ));
                        }
                        return Ok(SaleOutcome {
                            sale: sale_view(&existing, &items, &payments)?,
                            duplicate: true,
                            synced: true,
                        });
                    }
                    SyncState::Quarantined => {
                        return stored_outcome(&repositories, existing, true, false).await;
                    }
                    SyncState::Pending => pending_existing = Some(existing),
                }
            }
        }

        let context = load_cart(session, selected, request).await?;
        context.require_server_shift()?;
        let server_first = requires_server_first(&context);
        if server_first && !gates.online {
            return Err(PosError::new(
                SALE_BLOCKED,
                "electronic and discounted sales require an online terminal",
            ));
        }
        if !server_first && !gates.local {
            return Err(PosError::new(
                SALE_BLOCKED,
                "this terminal cannot settle sales in its current state",
            ));
        }
        let acting = ActingUser::for_sale(selected, true)?;
        let request_context = session.request_context(Some(&acting)).await?;

        if let Some(existing) = pending_existing {
            return replay_existing(
                client,
                session,
                &repositories,
                &request_context,
                context,
                existing,
            )
            .await;
        }

        let client_order_id = if server_first {
            request.client_order_id.clone().ok_or_else(|| {
                PosError::new(
                    VALIDATION_FAILED,
                    "clientOrderId is required for server-first sales",
                )
            })?
        } else {
            resolve_order_id(request.client_order_id.as_deref())?
        };

        let now = session.now_rfc3339();
        let client_seq = repositories.meta.next_client_seq(&now).await?;
        let mut prepared = context.into_prepared(client_order_id, client_seq, now, String::new());
        prepared.signature = sign_prepared(session, &prepared).await?;

        if server_first {
            create_server_first(client, &repositories, &request_context, prepared).await
        } else {
            create_local_first(client, session, &repositories, &request_context, prepared).await
        }
    }
}

fn requires_server_first(context: &CartContext) -> bool {
    !matches!(
        context.settlement,
        SaleSettlement::Cash | SaleSettlement::Debt
    ) || lines_have_discount(&context.lines)
}

fn lines_have_discount(lines: &[PreparedLine]) -> bool {
    lines.iter().any(|line| {
        Decimal::from_str(&line.discount)
            .map(|discount| discount > Decimal::ZERO)
            .unwrap_or(true)
    })
}

/// Compares a synced sale with the raw retry request without loading mutable
/// cart/auth state. Ids, quantities, prices, discounts, and payments must all
/// match the stored payload before a replay is acknowledged.
pub(crate) fn request_matches_stored(
    existing: &LocalSale,
    stored_items: &[LocalSaleItem],
    stored_payments: &[LocalSalePayment],
    selected: &LocalUser,
    request: &SaleRequest,
) -> bool {
    if existing.user_id != selected.id
        || existing.customer_id.as_deref() != request.customer_id.as_deref()
        || stored_items.len() != request.items.len()
        || stored_payments.len() != request.payments.len()
    {
        return false;
    }

    let mut lines = Vec::with_capacity(request.items.len());
    for (stored, incoming) in stored_items.iter().zip(request.items.iter()) {
        let Ok(validated) = totals::line(
            &incoming.qty,
            &incoming.unit_price,
            incoming.discount.as_deref(),
            "1",
        ) else {
            return false;
        };
        if stored.product_id != incoming.product_id
            || stored.product_unit_id != incoming.product_unit_id
            || stored.qty != totals::quantity_string(validated.qty)
            || stored.unit_price != totals::money_string(validated.unit_price)
            || stored.discount != totals::money_string(validated.discount)
        {
            return false;
        }
        lines.push(validated);
    }

    let mut payments = Vec::with_capacity(request.payments.len());
    for (stored, incoming) in stored_payments.iter().zip(request.payments.iter()) {
        let Ok(validated) = totals::payment(
            incoming.method,
            &incoming.amount,
            incoming.cash_received.as_deref(),
        ) else {
            return false;
        };
        let reference = incoming
            .payment_ref
            .as_deref()
            .map(str::trim)
            .filter(|reference| !reference.is_empty())
            .map(str::to_owned);
        if stored.method != validated.method
            || stored.amount != totals::money_string(validated.amount)
            || stored.cash_received != validated.cash_received.map(totals::money_string)
            || stored.payment_ref != reference
        {
            return false;
        }
        payments.push(validated);
    }

    let Ok(totals) = totals::totals(&lines, &payments) else {
        return false;
    };
    existing.settlement == totals::settlement(&payments, &totals)
        && existing.subtotal == totals::money_string(totals.subtotal)
        && existing.discount == totals::money_string(totals.discount)
        && existing.total_amount == totals::money_string(totals.total_amount)
}

async fn stored_outcome(
    repositories: &Repositories,
    existing: LocalSale,
    duplicate: bool,
    synced: bool,
) -> Result<SaleOutcome, PosError> {
    let items = repositories
        .sales
        .list_sale_items(&existing.client_order_id)
        .await?;
    let payments = repositories
        .sales
        .list_sale_payments(&existing.client_order_id)
        .await?;
    Ok(SaleOutcome {
        sale: sale_view(&existing, &items, &payments)?,
        duplicate,
        synced,
    })
}

pub(crate) struct CartContext {
    pub(crate) user: LocalUser,
    pub(crate) shift: LocalShift,
    pub(crate) server_shift_id: Option<String>,
    pub(crate) customer: Option<Customer>,
    pub(crate) lines: Vec<PreparedLine>,
    pub(crate) payments: Vec<PreparedPayment>,
    pub(crate) subtotal: String,
    pub(crate) discount: String,
    pub(crate) total_amount: String,
    pub(crate) paid: String,
    pub(crate) change: String,
    pub(crate) settlement: SaleSettlement,
}

impl CartContext {
    fn require_server_shift(&self) -> Result<(), PosError> {
        if self.server_shift_id.is_none() {
            return Err(PosError::new(
                SHIFT_SYNC_REQUIRED,
                "the open shift must sync before it can sell online",
            ));
        }
        Ok(())
    }

    fn into_prepared(
        self,
        client_order_id: String,
        client_seq: i64,
        client_created_at: String,
        signature: String,
    ) -> PreparedSale {
        self.into_prepared_for(
            SaleSource::Online,
            client_order_id,
            client_seq,
            client_created_at,
            signature,
        )
    }

    pub(crate) fn into_prepared_for(
        self,
        source: SaleSource,
        client_order_id: String,
        client_seq: i64,
        client_created_at: String,
        signature: String,
    ) -> PreparedSale {
        PreparedSale {
            client_order_id,
            client_seq,
            client_created_at,
            shift_id: self.shift.client_shift_id,
            server_shift_id: self.server_shift_id,
            user: self.user,
            customer: self.customer,
            lines: self.lines,
            payments: self.payments,
            subtotal: self.subtotal,
            discount: self.discount,
            total_amount: self.total_amount,
            paid: self.paid,
            change: self.change,
            settlement: self.settlement,
            source,
            signature,
        }
    }
}

pub(crate) async fn load_cart(
    session: &SessionManager,
    selected: &LocalUser,
    request: &SaleRequest,
) -> Result<CartContext, PosError> {
    let database = session.database().await?;
    let repositories = Repositories::new(&database);
    let user = repositories
        .users
        .find_user(&selected.id)
        .await?
        .ok_or_else(|| PosError::new(USER_DISABLED, "the selected local user is disabled"))?;
    if !user.is_active {
        return Err(PosError::new(
            USER_DISABLED,
            "the selected local user is disabled",
        ));
    }

    let shift = repositories
        .shifts
        .current_shift(&user.id)
        .await?
        .ok_or_else(|| {
            PosError::new(
                SHIFT_NOT_FOUND,
                format!("{} has no open local shift", user.name),
            )
        })?;
    let server_shift_id = shift.server_id.clone();

    let customer = match request.customer_id.as_deref() {
        Some(customer_id) => Some(
            repositories
                .customers
                .get_customer(customer_id)
                .await?
                .ok_or_else(|| PosError::new(NOT_FOUND, "customer was not found"))?,
        ),
        None => None,
    };

    let mut lines = Vec::with_capacity(request.items.len());
    let mut validated_lines = Vec::with_capacity(request.items.len());
    for item in &request.items {
        let product = repositories
            .catalog
            .get_product(&item.product_id)
            .await?
            .ok_or_else(|| PosError::new(NOT_FOUND, "product was not found"))?;
        if !product.product.is_active {
            return Err(PosError::new(
                VALIDATION_FAILED,
                format!("product {} is not active", product.product.name),
            ));
        }
        let units = repositories
            .catalog
            .list_product_units(&item.product_id)
            .await?;
        let unit = units
            .iter()
            .find(|unit| unit.id == item.product_unit_id)
            .ok_or_else(|| {
                PosError::new(
                    VALIDATION_FAILED,
                    "productUnitId does not belong to the selected product",
                )
            })?;
        // Price overrides are not a POS feature: the cached catalog price is
        // authoritative and a different client price must not undercharge.
        let catalog_price = totals::money("catalog sellingPrice", &unit.selling_price)?;
        let requested_price = totals::money("unitPrice", &item.unit_price)?;
        if requested_price != catalog_price {
            return Err(PosError::new(
                VALIDATION_FAILED,
                format!(
                    "unitPrice does not match the catalog price for {}",
                    product.product.name
                ),
            ));
        }
        let validated = totals::line(
            &item.qty,
            &unit.selling_price,
            item.discount.as_deref(),
            &unit.conversion_qty,
        )?;
        lines.push(PreparedLine {
            product_id: product.product.id.clone(),
            product_unit_id: unit.id.clone(),
            sku: product.product.sku.clone(),
            product_name: product.product.name.clone(),
            unit_name: unit.unit_name.clone(),
            qty: totals::quantity_string(validated.qty),
            qty_base: totals::quantity_string(validated.qty_base),
            unit_price: totals::money_string(validated.unit_price),
            discount: totals::money_string(validated.discount),
            subtotal: totals::money_string(validated.subtotal),
        });
        validated_lines.push(validated);
    }

    let mut payments = Vec::with_capacity(request.payments.len());
    let mut validated_payments = Vec::with_capacity(request.payments.len());
    for payment in &request.payments {
        let validated = totals::payment(
            payment.method,
            &payment.amount,
            payment.cash_received.as_deref(),
        )?;
        payments.push(PreparedPayment {
            method: validated.method,
            amount: totals::money_string(validated.amount),
            cash_received: validated.cash_received.map(totals::money_string),
            change: validated.change.map(totals::money_string),
            payment_ref: payment
                .payment_ref
                .as_deref()
                .map(str::trim)
                .filter(|reference| !reference.is_empty())
                .map(str::to_owned),
        });
        validated_payments.push(validated);
    }

    let totals = totals::totals(&validated_lines, &validated_payments)?;
    let settlement = totals::settlement(&validated_payments, &totals);
    if settlement == SaleSettlement::Debt {
        let customer = customer
            .as_ref()
            .ok_or_else(|| PosError::new(VALIDATION_FAILED, "DEBT requires a customer"))?;
        if !customer.is_active {
            return Err(PosError::new(
                CUSTOMER_INACTIVE,
                "the customer is inactive and cannot receive DEBT",
            ));
        }
        let valid_partial = validated_payments.len() == 1
            && validated_payments[0].method == PaymentMethod::Cash
            && validated_payments[0].amount < totals.total_amount;
        if !validated_payments.is_empty() && !valid_partial {
            return Err(PosError::new(
                VALIDATION_FAILED,
                "partial DEBT accepts exactly one CASH payment below the total",
            ));
        }
    }

    Ok(CartContext {
        user,
        shift,
        server_shift_id,
        customer,
        lines,
        payments,
        subtotal: totals::money_string(totals.subtotal),
        discount: totals::money_string(totals.discount),
        total_amount: totals::money_string(totals.total_amount),
        paid: totals::money_string(totals.paid),
        change: totals::money_string(totals.change),
        settlement,
    })
}

async fn sign_prepared(
    session: &SessionManager,
    prepared: &PreparedSale,
) -> Result<String, PosError> {
    session.sign_order(&prepared.canonical()?).await
}

pub(crate) fn resolve_order_id(requested: Option<&str>) -> Result<String, PosError> {
    match requested {
        Some(id) => {
            validate_order_id(id)?;
            Ok(id.to_owned())
        }
        None => Ok(Uuid::now_v7().to_string()),
    }
}

pub(crate) fn validate_order_id(id: &str) -> Result<(), PosError> {
    Uuid::parse_str(id)
        .map(|_| ())
        .map_err(|_| PosError::new(VALIDATION_FAILED, "clientOrderId must be a UUID"))
}

async fn replay_existing(
    client: &ApiClient,
    session: &SessionManager,
    repositories: &Repositories,
    request_context: &crate::api::RequestContext,
    context: CartContext,
    existing: LocalSale,
) -> Result<SaleOutcome, PosError> {
    let stored_items = repositories
        .sales
        .list_sale_items(&existing.client_order_id)
        .await?;
    let stored_payments = repositories
        .sales
        .list_sale_payments(&existing.client_order_id)
        .await?;
    let existing_view = sale_view(&existing, &stored_items, &stored_payments)?;

    if !payload_matches(&existing, &stored_items, &stored_payments, &context) {
        return Err(PosError::new(
            CONFLICT,
            "clientOrderId already belongs to a different sale",
        ));
    }

    if existing.sync_state == SyncState::Synced {
        return Ok(SaleOutcome {
            sale: existing_view,
            duplicate: true,
            synced: true,
        });
    }

    // A pending local-first sale keeps the signature it was created with. A
    // device-key rotation must not turn the same order into a conflict; the
    // online createSale call accepts the stored signature.
    let candidate = context.into_prepared(
        existing.client_order_id.clone(),
        existing.client_seq,
        existing.client_created_at.clone(),
        existing.signature.clone().unwrap_or_default(),
    );

    match call_create_sale(client, request_context, &candidate, true).await {
        Ok(payload) => {
            let server = server_sale(&payload, &candidate)?;
            mark_synced(session, repositories, &candidate, &server).await?;
            let view = load_view(repositories, &candidate.client_order_id).await?;
            Ok(SaleOutcome {
                sale: view,
                duplicate: true,
                synced: true,
            })
        }
        Err(error) if error.retryable => Ok(SaleOutcome {
            sale: existing_view,
            duplicate: true,
            synced: false,
        }),
        Err(error) => Err(error),
    }
}

/// Compares the stored sale payload with the new cart without re-signing.
///
/// The order signature covers the offline wire shape (no item discount), so it
/// cannot decide an online replay. This comparison includes the per-unit
/// discount and keeps the stored item/payment order.
fn payload_matches(
    existing: &LocalSale,
    stored_items: &[LocalSaleItem],
    stored_payments: &[LocalSalePayment],
    context: &CartContext,
) -> bool {
    if existing.shift_id != context.shift.client_shift_id {
        return false;
    }
    if existing.user_id != context.user.id {
        return false;
    }
    if existing.customer_id.as_deref()
        != context
            .customer
            .as_ref()
            .map(|customer| customer.id.as_str())
    {
        return false;
    }
    if existing.settlement != context.settlement
        || existing.subtotal != context.subtotal
        || existing.discount != context.discount
        || existing.total_amount != context.total_amount
    {
        return false;
    }
    if stored_items.len() != context.lines.len() || stored_payments.len() != context.payments.len()
    {
        return false;
    }

    let items_match = stored_items
        .iter()
        .zip(context.lines.iter())
        .all(|(stored, incoming)| {
            stored.product_id == incoming.product_id
                && stored.product_unit_id == incoming.product_unit_id
                && stored.qty == incoming.qty
                && stored.unit_price == incoming.unit_price
                && stored.discount == incoming.discount
        });
    if !items_match {
        return false;
    }

    stored_payments
        .iter()
        .zip(context.payments.iter())
        .all(|(stored, incoming)| {
            stored.method == incoming.method
                && stored.amount == incoming.amount
                && stored.cash_received == incoming.cash_received
                && stored.payment_ref == incoming.payment_ref
        })
}

async fn create_local_first(
    client: &ApiClient,
    session: &SessionManager,
    repositories: &Repositories,
    request_context: &crate::api::RequestContext,
    prepared: PreparedSale,
) -> Result<SaleOutcome, PosError> {
    let write = prepared_write(&prepared, SyncState::Pending, None);
    if let Err(error) = repositories
        .sales
        .insert_sale_with_items_and_outbox_applying_stock(&write)
        .await
    {
        return recover_concurrent_insert(repositories, &prepared, error).await;
    }

    match call_create_sale(client, request_context, &prepared, true).await {
        Ok(payload) => {
            let server = server_sale(&payload, &prepared)?;
            mark_synced(session, repositories, &prepared, &server).await?;
            let sale = load_view(repositories, &prepared.client_order_id).await?;
            Ok(SaleOutcome {
                sale,
                duplicate: payload.duplicate,
                synced: true,
            })
        }
        Err(error) if error.retryable => {
            let sale = load_view(repositories, &prepared.client_order_id).await?;
            Ok(SaleOutcome {
                sale,
                duplicate: false,
                synced: false,
            })
        }
        Err(error) => Err(error),
    }
}

async fn create_server_first(
    client: &ApiClient,
    repositories: &Repositories,
    request_context: &crate::api::RequestContext,
    prepared: PreparedSale,
) -> Result<SaleOutcome, PosError> {
    let payload = call_create_sale(client, request_context, &prepared, false).await?;
    let server = server_sale(&payload, &prepared)?;
    let write = prepared_write(&prepared, SyncState::Synced, Some(&server));
    if let Err(error) = repositories
        .sales
        .insert_sale_with_items_applying_stock(&write)
        .await
    {
        return recover_concurrent_insert(repositories, &prepared, error).await;
    }
    let sale = load_view(repositories, &prepared.client_order_id).await?;

    Ok(SaleOutcome {
        sale,
        duplicate: payload.duplicate,
        synced: true,
    })
}

/// Best-effort recovery when another request inserted the same client order
/// between the replay lookup and this transaction's insert.
async fn recover_concurrent_insert(
    repositories: &Repositories,
    prepared: &PreparedSale,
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
    let synced = existing.sync_state == SyncState::Synced;
    stored_outcome(repositories, existing, true, synced).await
}

async fn mark_synced(
    session: &SessionManager,
    repositories: &Repositories,
    prepared: &PreparedSale,
    server: &ServerSale,
) -> Result<(), PosError> {
    repositories
        .sales
        .mark_sale_synced(&SaleSyncUpdate {
            client_order_id: prepared.client_order_id.clone(),
            server_id: server.id.clone(),
            invoice_no: Some(server.invoice_no.clone()),
            server_received_at: Some(server.received_at.clone()),
            updated_at: session.now_rfc3339(),
        })
        .await
}

async fn call_create_sale(
    client: &ApiClient,
    request_context: &crate::api::RequestContext,
    prepared: &PreparedSale,
    include_client_identity: bool,
) -> Result<create_sale::CreateSaleCreateSale, PosError> {
    let input = create_sale::CreateSaleInput {
        client_created_at: include_client_identity.then(|| prepared.client_created_at.clone()),
        client_order_id: Some(prepared.client_order_id.clone()),
        client_seq: include_client_identity.then(|| prepared.client_seq.to_string()),
        customer_id: prepared
            .customer
            .as_ref()
            .map(|customer| customer.id.clone()),
        items: prepared
            .lines
            .iter()
            .map(|line| create_sale::CreateSaleItemInput {
                discount: Some(line.discount.clone()),
                product_id: line.product_id.clone(),
                product_unit_id: line.product_unit_id.clone(),
                qty: line.qty.clone(),
                unit_price: line.unit_price.clone(),
            })
            .collect(),
        payments: prepared
            .payments
            .iter()
            .map(|payment| create_sale::SalePaymentInput {
                amount: payment.amount.clone(),
                cash_received: payment.cash_received.clone(),
                method: wire_payment_method(payment.method),
                payment_ref: payment.payment_ref.clone(),
            })
            .collect(),
        shift_id: prepared.server_shift_id.clone().ok_or_else(|| {
            PosError::new(
                SHIFT_SYNC_REQUIRED,
                "the open shift must sync before it can sell online",
            )
        })?,
        signature: (!prepared.signature.is_empty()).then(|| prepared.signature.clone()),
    };
    let response = client
        .graphql::<CreateSale>(request_context, create_sale::Variables { input })
        .await?;
    Ok(response.create_sale)
}

fn wire_payment_method(method: PaymentMethod) -> create_sale::PaymentMethod {
    match method {
        PaymentMethod::Cash => create_sale::PaymentMethod::CASH,
        PaymentMethod::Qris => create_sale::PaymentMethod::QRIS,
        PaymentMethod::Debit => create_sale::PaymentMethod::DEBIT,
        PaymentMethod::Transfer => create_sale::PaymentMethod::TRANSFER,
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ServerSale {
    id: String,
    invoice_no: String,
    subtotal: String,
    discount: String,
    total_amount: String,
    settlement: SaleSettlement,
    source: SaleSource,
    status: SaleStatus,
    received_at: String,
    created_at: String,
}

fn server_sale(
    payload: &create_sale::CreateSaleCreateSale,
    prepared: &PreparedSale,
) -> Result<ServerSale, PosError> {
    if let Some(client_order_id) = payload.sale.client_order_id.as_deref()
        && client_order_id != prepared.client_order_id
    {
        return Err(contract_drift("clientOrderId", client_order_id));
    }
    if let Some(client_seq) = payload.sale.client_seq.as_deref()
        && client_seq != prepared.client_seq.to_string()
    {
        return Err(contract_drift("clientSeq", client_seq));
    }

    let server = ServerSale {
        id: payload.sale.id.clone(),
        invoice_no: payload.sale.invoice_no.clone(),
        subtotal: payload.sale.subtotal.clone(),
        discount: payload.sale.discount.clone(),
        total_amount: payload.sale.total_amount.clone(),
        settlement: server_settlement(payload.sale.settlement_method.clone())?,
        source: server_source(payload.sale.source.clone())?,
        status: server_status(payload.sale.status.clone())?,
        received_at: payload.sale.received_at.clone(),
        created_at: payload.sale.created_at.clone(),
    };
    verify_server_totals(&server, prepared)?;
    Ok(server)
}

fn verify_server_totals(server: &ServerSale, prepared: &PreparedSale) -> Result<(), PosError> {
    if server.subtotal != prepared.subtotal
        || server.discount != prepared.discount
        || server.total_amount != prepared.total_amount
        || server.settlement != prepared.settlement
    {
        return Err(PosError::new(
            API_INVALID_RESPONSE,
            format!(
                "server sale totals do not match the prepared sale: server subtotal={}, discount={}, total={}, settlement={:?}; prepared subtotal={}, discount={}, total={}, settlement={:?}",
                server.subtotal,
                server.discount,
                server.total_amount,
                server.settlement,
                prepared.subtotal,
                prepared.discount,
                prepared.total_amount,
                prepared.settlement,
            ),
        ));
    }
    Ok(())
}

fn server_settlement(value: create_sale::SaleSettlement) -> Result<SaleSettlement, PosError> {
    match value {
        create_sale::SaleSettlement::CASH => Ok(SaleSettlement::Cash),
        create_sale::SaleSettlement::QRIS => Ok(SaleSettlement::Qris),
        create_sale::SaleSettlement::DEBIT => Ok(SaleSettlement::Debit),
        create_sale::SaleSettlement::TRANSFER => Ok(SaleSettlement::Transfer),
        create_sale::SaleSettlement::DEBT => Ok(SaleSettlement::Debt),
        create_sale::SaleSettlement::MIXED => Ok(SaleSettlement::Mixed),
        create_sale::SaleSettlement::Other(other) => {
            Err(contract_drift("settlementMethod", &other))
        }
    }
}

fn server_source(value: create_sale::SaleSource) -> Result<SaleSource, PosError> {
    match value {
        create_sale::SaleSource::ONLINE => Ok(SaleSource::Online),
        create_sale::SaleSource::OFFLINE => Ok(SaleSource::Offline),
        create_sale::SaleSource::GRACE => Ok(SaleSource::Grace),
        create_sale::SaleSource::Other(other) => Err(contract_drift("source", &other)),
    }
}

fn server_status(value: create_sale::SaleStatus) -> Result<SaleStatus, PosError> {
    match value {
        create_sale::SaleStatus::COMPLETED => Ok(SaleStatus::Completed),
        create_sale::SaleStatus::VOIDED => Ok(SaleStatus::Voided),
        create_sale::SaleStatus::Other(other) => Err(contract_drift("status", &other)),
    }
}

pub(crate) fn prepared_write(
    prepared: &PreparedSale,
    sync_state: SyncState,
    server: Option<&ServerSale>,
) -> SaleWrite {
    let created_at = server
        .map(|server| server.created_at.clone())
        .unwrap_or_else(|| prepared.client_created_at.clone());
    let updated_at = prepared.client_created_at.clone();
    let sale = LocalSale {
        client_order_id: prepared.client_order_id.clone(),
        server_id: server.map(|server| server.id.clone()),
        invoice_no: server.map(|server| server.invoice_no.clone()),
        client_seq: prepared.client_seq,
        shift_id: prepared.shift_id.clone(),
        user_id: prepared.user.id.clone(),
        username: prepared.user.username.clone(),
        user_name: prepared.user.name.clone(),
        customer_id: prepared
            .customer
            .as_ref()
            .map(|customer| customer.id.clone()),
        customer_name: prepared
            .customer
            .as_ref()
            .map(|customer| customer.name.clone()),
        settlement: server.map_or(prepared.settlement, |server| server.settlement),
        source: server.map_or(prepared.source, |server| server.source),
        status: server.map_or(SaleStatus::Completed, |server| server.status),
        subtotal: server.map_or_else(
            || prepared.subtotal.clone(),
            |server| server.subtotal.clone(),
        ),
        discount: server.map_or_else(
            || prepared.discount.clone(),
            |server| server.discount.clone(),
        ),
        total_amount: server.map_or_else(
            || prepared.total_amount.clone(),
            |server| server.total_amount.clone(),
        ),
        refunded_amount: "0".to_owned(),
        voided_at: None,
        void_reason: None,
        returns_json: "[]".to_owned(),
        mirror_refresh_pending: false,
        signature: Some(prepared.signature.clone()),
        sync_state,
        sync_error_code: None,
        sync_error_message: None,
        client_created_at: prepared.client_created_at.clone(),
        created_at: created_at.clone(),
        server_received_at: server.map(|server| server.received_at.clone()),
        updated_at,
    };

    let items = prepared
        .lines
        .iter()
        .enumerate()
        .map(|(index, line)| LocalSaleItem {
            id: Uuid::now_v7().to_string(),
            sale_id: prepared.client_order_id.clone(),
            line_no: index as i64 + 1,
            product_id: line.product_id.clone(),
            product_unit_id: line.product_unit_id.clone(),
            sku: line.sku.clone(),
            product_name: line.product_name.clone(),
            unit_name: line.unit_name.clone(),
            qty: line.qty.clone(),
            qty_base: line.qty_base.clone(),
            unit_price: line.unit_price.clone(),
            discount: line.discount.clone(),
            subtotal: line.subtotal.clone(),
            server_item_id: None,
            created_at: created_at.clone(),
        })
        .collect::<Vec<_>>();

    let payments = prepared
        .payments
        .iter()
        .enumerate()
        .map(|(index, payment)| LocalSalePayment {
            id: Uuid::now_v7().to_string(),
            sale_id: prepared.client_order_id.clone(),
            line_no: index as i64 + 1,
            method: payment.method,
            amount: payment.amount.clone(),
            cash_received: payment.cash_received.clone(),
            change: payment.change.clone(),
            payment_ref: payment.payment_ref.clone(),
            paid_at: prepared.client_created_at.clone(),
            shift_id: (payment.method == PaymentMethod::Cash).then(|| prepared.shift_id.clone()),
            received_by_user_id: Some(prepared.user.id.clone()),
            created_at: created_at.clone(),
        })
        .collect::<Vec<_>>();

    let movements = prepared
        .lines
        .iter()
        .map(|line| StockMovement {
            id: Uuid::now_v7().to_string(),
            sale_id: Some(prepared.client_order_id.clone()),
            product_id: line.product_id.clone(),
            location: StockLocation::Store,
            movement_type: MovementType::Sale,
            qty_change: format!("-{}", line.qty_base),
            reference_type: ReferenceType::Sale,
            reference_id: Some(prepared.client_order_id.clone()),
            flagged: false,
            flag_reason: None,
            notes: None,
            created_by_user_id: Some(prepared.user.id.clone()),
            created_at: created_at.clone(),
        })
        .collect::<Vec<_>>();

    SaleWrite {
        sale,
        items,
        payments,
        movements,
        balances: Vec::new(),
    }
}

pub(crate) async fn load_view(
    repositories: &Repositories,
    client_order_id: &str,
) -> Result<SaleView, PosError> {
    let sale = repositories
        .sales
        .get_sale(client_order_id)
        .await?
        .ok_or_else(|| PosError::new(API_INVALID_RESPONSE, "the local sale disappeared"))?;
    let items = repositories.sales.list_sale_items(client_order_id).await?;
    let payments = repositories
        .sales
        .list_sale_payments(client_order_id)
        .await?;
    sale_view(&sale, &items, &payments)
}

pub(crate) fn sale_view(
    sale: &LocalSale,
    items: &[LocalSaleItem],
    payments: &[LocalSalePayment],
) -> Result<SaleView, PosError> {
    let total = decimal_value(&sale.total_amount, "total_amount")?;
    let paid: Decimal = payments
        .iter()
        .map(|payment| decimal_value(&payment.amount, "payment amount"))
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .sum();
    let change: Decimal = payments
        .iter()
        .filter_map(|payment| payment.change.as_deref())
        .map(|change| decimal_value(change, "payment change"))
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .sum();
    let returns: Vec<SaleReturnSummary> =
        serde_json::from_str(&sale.returns_json).map_err(|error| {
            PosError::new(
                DB_QUERY_FAILED,
                format!("stored returns_json is invalid: {error}"),
            )
        })?;

    Ok(SaleView {
        client_order_id: sale.client_order_id.clone(),
        local_no: format!("POS-{}", sale.client_seq),
        server_id: sale.server_id.clone(),
        invoice_no: sale.invoice_no.clone(),
        shift_id: sale.shift_id.clone(),
        user_id: sale.user_id.clone(),
        username: sale.username.clone(),
        user_name: sale.user_name.clone(),
        customer_id: sale.customer_id.clone(),
        customer_name: sale.customer_name.clone(),
        settlement: sale_settlement_view(sale.settlement),
        source: sale_source_view(sale.source),
        status: sale_status_view(sale.status),
        subtotal: sale.subtotal.clone(),
        discount: sale.discount.clone(),
        total_amount: sale.total_amount.clone(),
        refunded_amount: sale.refunded_amount.clone(),
        voided_at: sale.voided_at.clone(),
        void_reason: sale.void_reason.clone(),
        returns,
        mirror_refresh_pending: sale.mirror_refresh_pending,
        change: totals::money_string(change),
        outstanding: (sale.settlement == SaleSettlement::Debt)
            .then(|| totals::money_string(total - paid)),
        sync_state: sync_state_view(sale.sync_state),
        sync_error_code: sale.sync_error_code.clone(),
        sync_error_message: sale.sync_error_message.clone(),
        client_created_at: sale.client_created_at.clone(),
        created_at: sale.created_at.clone(),
        server_received_at: sale.server_received_at.clone(),
        items: items
            .iter()
            .map(|item| CartLineView {
                id: item.id.clone(),
                product_id: item.product_id.clone(),
                product_unit_id: item.product_unit_id.clone(),
                sku: item.sku.clone(),
                product_name: item.product_name.clone(),
                unit_name: item.unit_name.clone(),
                qty: item.qty.clone(),
                qty_base: item.qty_base.clone(),
                unit_price: item.unit_price.clone(),
                discount: item.discount.clone(),
                subtotal: item.subtotal.clone(),
                server_item_id: item.server_item_id.clone(),
            })
            .collect(),
        payments: payments
            .iter()
            .map(|payment| PaymentView {
                method: payment_method_view(payment.method),
                amount: payment.amount.clone(),
                cash_received: payment.cash_received.clone(),
                change: payment.change.clone(),
                reference: payment.payment_ref.clone(),
                paid_at: payment.paid_at.clone(),
            })
            .collect(),
    })
}

fn decimal_value(value: &str, label: &str) -> Result<Decimal, PosError> {
    Decimal::from_str(value).map_err(|error| {
        PosError::new(
            DB_QUERY_FAILED,
            format!("stored {label} is not a decimal: {error}"),
        )
    })
}

fn sale_settlement_view(value: SaleSettlement) -> SaleSettlementView {
    match value {
        SaleSettlement::Cash => SaleSettlementView::Cash,
        SaleSettlement::Qris => SaleSettlementView::Qris,
        SaleSettlement::Debit => SaleSettlementView::Debit,
        SaleSettlement::Transfer => SaleSettlementView::Transfer,
        SaleSettlement::Debt => SaleSettlementView::Debt,
        SaleSettlement::Mixed => SaleSettlementView::Mixed,
    }
}

fn sale_source_view(value: SaleSource) -> SaleSourceView {
    match value {
        SaleSource::Online => SaleSourceView::Online,
        SaleSource::Offline => SaleSourceView::Offline,
        SaleSource::Grace => SaleSourceView::Grace,
    }
}

fn sale_status_view(value: SaleStatus) -> SaleStatusView {
    match value {
        SaleStatus::Completed => SaleStatusView::Completed,
        SaleStatus::Voided => SaleStatusView::Voided,
    }
}

fn payment_method_view(value: PaymentMethod) -> PaymentMethodView {
    match value {
        PaymentMethod::Cash => PaymentMethodView::Cash,
        PaymentMethod::Qris => PaymentMethodView::Qris,
        PaymentMethod::Debit => PaymentMethodView::Debit,
        PaymentMethod::Transfer => PaymentMethodView::Transfer,
    }
}

fn sync_state_view(value: SyncState) -> SyncStateView {
    match value {
        SyncState::Pending => SyncStateView::Pending,
        SyncState::Synced => SyncStateView::Synced,
        SyncState::Quarantined => SyncStateView::Quarantined,
    }
}

fn contract_drift(label: &str, value: &str) -> PosError {
    PosError::new(
        API_INVALID_RESPONSE,
        format!("the server returned an unknown {label} {value:?}"),
    )
}

impl PreparedSale {
    fn canonical(&self) -> Result<Vec<u8>, PosError> {
        let shift_id = self.server_shift_id.as_deref().ok_or_else(|| {
            PosError::new(
                SHIFT_SYNC_REQUIRED,
                "the open shift must sync before it can sell online",
            )
        })?;
        self.canonical_for(shift_id)
    }

    /// Offline orders sign the API `syncOfflineBatch` shape, where `shiftId` is
    /// the client shift UUID the shift batch creates on the server. The online
    /// canonical keeps the server shift id unchanged.
    pub(crate) fn canonical_offline(&self) -> Result<Vec<u8>, PosError> {
        self.canonical_for(&self.shift_id)
    }

    fn canonical_for(&self, shift_id: &str) -> Result<Vec<u8>, PosError> {
        let items: Vec<OrderItem<'_>> = self
            .lines
            .iter()
            .map(|line| OrderItem {
                product_id: &line.product_id,
                product_unit_id: &line.product_unit_id,
                qty: &line.qty,
                unit_price: &line.unit_price,
            })
            .collect();
        let payments: Vec<OrderPayment<'_>> = self
            .payments
            .iter()
            .map(|payment| OrderPayment {
                method: payment.method,
                amount: &payment.amount,
                cash_received: payment.cash_received.as_deref(),
                payment_ref: payment.payment_ref.as_deref(),
            })
            .collect();
        canonical_order(&OrderSigning {
            client_order_id: &self.client_order_id,
            client_seq: &self.client_seq.to_string(),
            client_created_at: &self.client_created_at,
            shift_id,
            customer_id: self.customer.as_ref().map(|customer| customer.id.as_str()),
            items: &items,
            payments: &payments,
            user_id: &self.user.id,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use chrono::{DateTime, TimeZone, Utc};
    use serde_json::{Value, json};
    use wiremock::matchers::{body_string_contains, method, path};
    use wiremock::{Mock, MockServer, Respond, ResponseTemplate};
    use zeroize::Zeroizing;

    use super::*;
    use crate::api::ApiClient;
    use crate::db::PosDatabase;
    use crate::db::repos::Repositories;
    use crate::db::repos::call;
    use crate::db::repos::meta::DeviceStatus;
    use crate::db::repos::shifts::{LocalShift, ShiftSource, ShiftStatus};
    use crate::db::repos::stock::{StockBalance, StockLocation, StockStatus};
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, seed_catalog, temp_db};
    use crate::db::repos::users::UserRole;
    use crate::error::{AUTH_REQUIRED, DEVICE_KEY_MISSING};
    use crate::ipc::dto::{
        SaleSettlement as SaleSettlementView, SaleSource as SaleSourceView,
        SaleStatus as SaleStatusView, SyncState as SyncStateView,
    };
    use crate::sales::signature::{OrderItem, OrderPayment, OrderSigning, canonical_order};

    const DEVICE_USER: &str = "device-user";
    const ACCESS_TOKEN: &str = "access-token";
    const DEVICE_ID: &str = "device-1";
    const KEY_ID: &str = "key-1";
    const CASHIER_ID: &str = "cashier-1";
    const LOCAL_SHIFT: &str = "shift-local";
    const SERVER_SHIFT: &str = "server-shift-1";
    const SERVER_SALE: &str = "server-sale-1";
    const INVOICE: &str = "INV-0001";
    const SERVER_TIME: &str = "2026-12-09T10:05:00.000Z";
    const CLOCK_TIMESTAMP: &str = "2026-12-09T10:00:00.000Z";
    const ORDER_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e6f";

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

    fn runtime_config(server: &MockServer) -> crate::config::RuntimeConfig {
        crate::config::RuntimeConfig {
            api_base_url: reqwest::Url::parse(&format!("{}/graphql", server.uri()))
                .expect("graphql url"),
            support_phone: None,
            support_qr: None,
        }
    }

    fn client_for(server: &MockServer) -> ApiClient {
        ApiClient::new(runtime_config(server)).expect("client")
    }

    fn gates() -> SaleGates {
        SaleGates::permissive()
    }

    fn selected() -> LocalUser {
        LocalUser {
            id: CASHIER_ID.to_owned(),
            username: "kasir".to_owned(),
            name: "Budi".to_owned(),
            role: UserRole::Cashier,
            is_active: true,
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn local_shift(server_id: Option<&str>, status: ShiftStatus) -> LocalShift {
        LocalShift {
            client_shift_id: LOCAL_SHIFT.to_owned(),
            server_id: server_id.map(str::to_owned),
            user_id: CASHIER_ID.to_owned(),
            username: "kasir".to_owned(),
            user_name: "Budi".to_owned(),
            status,
            source: ShiftSource::Online,
            opening_cash: "100000".to_owned(),
            expected_cash: None,
            actual_cash: None,
            opened_at: TIMESTAMP.to_owned(),
            opened_at_client: None,
            closed_at: None,
            closed_at_client: None,
            sync_state: SyncState::Synced,
            sync_error_code: None,
            sync_error_message: None,
            server_received_at: Some(TIMESTAMP.to_owned()),
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn active_customer() -> Customer {
        Customer {
            id: "customer-1".to_owned(),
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

    async fn seed_device_key(database: &PosDatabase) -> String {
        let key =
            crate::auth::device::DeviceKey::from_seed([0x42; 32], KEY_ID).expect("device key");
        let public_key = key.public_key_b64();
        let seed = key.seed_b64();
        call(database.connection(), move |connection| {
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

    async fn rotate_active_device_key(database: &PosDatabase) {
        let key =
            crate::auth::device::DeviceKey::from_seed([0x43; 32], "key-2").expect("device key");
        let public_key = key.public_key_b64();
        let seed = key.seed_b64();
        call(database.connection(), move |connection| {
            connection.execute(
                "UPDATE device_keys SET status = 'RETIRED', retired_at = ?1
                 WHERE key_id = ?2",
                rusqlite::params![TIMESTAMP, KEY_ID],
            )?;
            connection.execute(
                "INSERT INTO device_keys (
                    key_id, device_id, key_alg, public_key, private_seed, status,
                    activated_at, created_at, updated_at
                 ) VALUES (?1, ?2, 'ed25519', ?3, ?4, 'ACTIVE', ?5, ?5, ?5)",
                rusqlite::params!["key-2", DEVICE_ID, public_key, seed.as_str(), TIMESTAMP],
            )?;
            Ok(())
        })
        .await
        .expect("rotate device key");
    }

    async fn fixture_with(
        server: &MockServer,
        access_token: Option<&str>,
        shift: Option<LocalShift>,
        device_key: bool,
    ) -> Fixture {
        let (directory, path) = temp_db();
        let database = open_migrated(&path).await;
        let repositories = Repositories::new(&database);
        repositories
            .meta
            .set_device_state(Some(DEVICE_ID), Some(DeviceStatus::Active), TIMESTAMP)
            .await
            .expect("seed device meta");
        repositories
            .users
            .upsert_user(&selected())
            .await
            .expect("seed cashier");
        seed_catalog(&database).await;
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
        repositories
            .customers
            .upsert_customer(&active_customer())
            .await
            .expect("seed customer");
        if let Some(shift) = shift {
            repositories
                .shifts
                .save_shift(&shift)
                .await
                .expect("seed shift");
        }
        let public_key = if device_key {
            seed_device_key(&database).await
        } else {
            String::new()
        };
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
            public_key,
        }
    }

    async fn fixture(server: &MockServer) -> Fixture {
        fixture_with(
            server,
            Some(ACCESS_TOKEN),
            Some(local_shift(Some(SERVER_SHIFT), ShiftStatus::Open)),
            true,
        )
        .await
    }

    fn cash_payment(amount: &str, received: &str) -> SalePaymentRequest {
        SalePaymentRequest {
            method: PaymentMethod::Cash,
            amount: amount.to_owned(),
            cash_received: Some(received.to_owned()),
            payment_ref: None,
        }
    }

    fn request(client_order_id: Option<&str>, qty: &str, price: &str) -> SaleRequest {
        SaleRequest {
            client_order_id: client_order_id.map(str::to_owned),
            customer_id: None,
            items: vec![SaleItemRequest {
                product_id: "product-1".to_owned(),
                product_unit_id: "unit-1".to_owned(),
                qty: qty.to_owned(),
                unit_price: price.to_owned(),
                discount: None,
            }],
            payments: vec![cash_payment(price, price)],
        }
    }

    fn sale_response(settlement: &str, source: &str, status: &str) -> Value {
        sale_response_with_totals(settlement, source, status, "5000", "0", "5000")
    }

    fn sale_response_with_totals(
        settlement: &str,
        source: &str,
        status: &str,
        subtotal: &str,
        discount: &str,
        total: &str,
    ) -> Value {
        json!({
            "duplicate": false,
            "sale": {
                "id": SERVER_SALE,
                "invoiceNo": INVOICE,
                "clientOrderId": null,
                "clientSeq": null,
                "subtotal": subtotal,
                "discount": discount,
                "totalAmount": total,
                "settlementMethod": settlement,
                "source": source,
                "status": status,
                "receivedAt": SERVER_TIME,
                "createdAt": SERVER_TIME
            }
        })
    }

    async fn mount_sale(server: &MockServer, response: Value) {
        mount_sale_expect(server, response, 1).await;
    }

    async fn mount_sale_expect(server: &MockServer, response: Value, times: u64) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation CreateSale"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"data": {"createSale": response}})),
            )
            .expect(times)
            .mount(server)
            .await;
    }

    async fn mount_graphql_error(server: &MockServer, code: &str) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation CreateSale"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": null,
                "errors": [{
                    "message": "server rejected the sale",
                    "extensions": {"code": code}
                }]
            })))
            .mount(server)
            .await;
    }

    async fn mount_http_status(server: &MockServer, status: u16) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation CreateSale"))
            .respond_with(ResponseTemplate::new(status))
            .mount(server)
            .await;
    }

    fn request_with_body<'a>(
        requests: &'a [wiremock::Request],
        marker: &str,
    ) -> &'a wiremock::Request {
        requests
            .iter()
            .find(|request| String::from_utf8_lossy(&request.body).contains(marker))
            .unwrap_or_else(|| panic!("missing request containing {marker}"))
    }

    fn header<'a>(request: &'a wiremock::Request, name: &str) -> &'a str {
        request
            .headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_else(|| panic!("missing header {name}"))
    }

    fn body_variable<'a>(body: &'a Value, path: &str) -> &'a str {
        body.pointer(path)
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("missing request variable {path}"))
    }

    async fn count_rows(database: &PosDatabase, table: &'static str) -> i64 {
        database
            .connection()
            .call(move |connection| {
                connection.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
            })
            .await
            .expect("count rows")
    }

    async fn stock_qty(database: &PosDatabase) -> String {
        Repositories::new(database)
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("get balance")
            .expect("balance")
            .qty
    }

    async fn update_catalog_unit(database: &PosDatabase, conversion: &str, price: &str) {
        let conversion = conversion.to_owned();
        let price = price.to_owned();
        call(database.connection(), move |connection| {
            connection.execute(
                "UPDATE catalog_product_units
                 SET conversion_qty = ?1, selling_price = ?2
                 WHERE id = 'unit-1'",
                rusqlite::params![conversion, price],
            )?;
            Ok(())
        })
        .await
        .expect("update catalog unit");
    }

    fn cash(payments: Vec<SalePaymentRequest>) -> SaleRequest {
        SaleRequest {
            client_order_id: None,
            customer_id: None,
            items: vec![SaleItemRequest {
                product_id: "product-1".to_owned(),
                product_unit_id: "unit-1".to_owned(),
                qty: "1".to_owned(),
                unit_price: "5000".to_owned(),
                discount: None,
            }],
            payments,
        }
    }

    #[tokio::test]
    async fn prepare_sale_builds_a_signed_uuidv7_snapshot() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;

        let mut sale_request = request(None, "2", "5000");
        sale_request.payments = vec![cash_payment("10000", "10000")];
        let prepared = SaleService::prepare_sale(&fixture.manager, &selected(), &sale_request)
            .await
            .expect("prepare sale");

        let parsed = Uuid::parse_str(&prepared.client_order_id).expect("uuid");
        assert_eq!(parsed.get_version_num(), 7);
        assert_eq!(prepared.client_seq, 1);
        assert_eq!(prepared.client_created_at, CLOCK_TIMESTAMP);
        assert_eq!(prepared.shift_id, LOCAL_SHIFT);
        assert_eq!(prepared.server_shift_id.as_deref(), Some(SERVER_SHIFT));
        assert_eq!(prepared.user.id, CASHIER_ID);
        assert_eq!(prepared.lines[0].sku, "SKU-1");
        assert_eq!(prepared.lines[0].product_name, "Teh");
        assert_eq!(prepared.lines[0].unit_name, "pcs");
        assert_eq!(prepared.lines[0].qty, "2.000");
        assert_eq!(prepared.lines[0].qty_base, "2.000");
        assert_eq!(prepared.lines[0].subtotal, "10000");
        assert_eq!(prepared.subtotal, "10000");
        assert_eq!(prepared.total_amount, "10000");
        assert_eq!(prepared.settlement, SaleSettlement::Cash);
        assert_eq!(prepared.source, SaleSource::Online);
        assert!(prepared.signature.starts_with(&format!("v1:{KEY_ID}:")));
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "preparing a sale must not call the API"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn cash_sale_posts_the_cashier_and_server_shift_then_marks_synced() {
        let server = MockServer::start().await;
        mount_sale(&server, sale_response("CASH", "ONLINE", "COMPLETED")).await;
        let fixture = fixture(&server).await;

        let outcome = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request(Some(ORDER_ID), "1", "5000"),
            gates(),
        )
        .await
        .expect("cash sale");

        assert!(!outcome.duplicate);
        assert!(outcome.synced);
        assert_eq!(outcome.sale.client_order_id, ORDER_ID);
        assert_eq!(outcome.sale.server_id.as_deref(), Some(SERVER_SALE));
        assert_eq!(outcome.sale.invoice_no.as_deref(), Some(INVOICE));
        assert_eq!(outcome.sale.shift_id, LOCAL_SHIFT);
        assert_eq!(outcome.sale.settlement, SaleSettlementView::Cash);
        assert_eq!(outcome.sale.source, SaleSourceView::Online);
        assert_eq!(outcome.sale.status, SaleStatusView::Completed);
        assert_eq!(outcome.sale.sync_state, SyncStateView::Synced);
        assert_eq!(outcome.sale.total_amount, "5000");
        assert_eq!(outcome.sale.change, "0");
        assert_eq!(outcome.sale.outstanding, None);
        assert_eq!(outcome.sale.items.len(), 1);
        assert_eq!(outcome.sale.payments.len(), 1);
        assert_eq!(outcome.sale.payments[0].method, PaymentMethodView::Cash);
        assert_eq!(
            outcome.sale.payments[0].cash_received.as_deref(),
            Some("5000")
        );

        let requests = server.received_requests().await.expect("requests");
        let request = request_with_body(&requests, "mutation CreateSale");
        assert_eq!(header(request, "x-acting-user-id"), CASHIER_ID);
        assert_eq!(header(request, "authorization"), "Bearer access-token");
        let body: Value = serde_json::from_slice(&request.body).expect("request body");
        assert_eq!(
            body_variable(&body, "/variables/input/shiftId"),
            SERVER_SHIFT,
            "the API receives the server shift id, not the local mirror id"
        );
        assert_eq!(
            body_variable(&body, "/variables/input/clientOrderId"),
            ORDER_ID
        );
        assert_eq!(body_variable(&body, "/variables/input/clientSeq"), "1");
        assert!(
            body.pointer("/variables/input/customerId")
                .is_some_and(Value::is_null)
        );
        assert_eq!(
            body_variable(&body, "/variables/input/items/0/productId"),
            "product-1"
        );
        assert_eq!(
            body_variable(&body, "/variables/input/items/0/productUnitId"),
            "unit-1"
        );
        assert_eq!(
            body_variable(&body, "/variables/input/items/0/qty"),
            "1.000"
        );
        assert_eq!(
            body_variable(&body, "/variables/input/items/0/unitPrice"),
            "5000"
        );
        assert_eq!(
            body_variable(&body, "/variables/input/items/0/discount"),
            "0"
        );
        assert_eq!(
            body_variable(&body, "/variables/input/payments/0/method"),
            "CASH"
        );
        assert_eq!(
            body_variable(&body, "/variables/input/payments/0/amount"),
            "5000"
        );
        assert_eq!(
            body_variable(&body, "/variables/input/payments/0/cashReceived"),
            "5000"
        );
        assert!(
            body_variable(&body, "/variables/input/signature")
                .starts_with(&format!("v1:{KEY_ID}:"))
        );

        let repositories = Repositories::new(&fixture.database);
        let stored = repositories
            .sales
            .get_sale(ORDER_ID)
            .await
            .expect("get sale")
            .expect("sale row");
        assert_eq!(stored.server_id.as_deref(), Some(SERVER_SALE));
        assert_eq!(stored.invoice_no.as_deref(), Some(INVOICE));
        assert_eq!(stored.sync_state, SyncState::Synced);
        assert!(
            stored
                .signature
                .as_deref()
                .is_some_and(|signature| signature.starts_with(&format!("v1:{KEY_ID}:"))),
            "the local sale keeps its order signature"
        );
        assert_eq!(stored.client_order_id, ORDER_ID);
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            0
        );
        assert_eq!(stock_qty(&fixture.database).await, "9");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn zero_discount_cash_sale_queues_pending_outbox_on_503() {
        let server = MockServer::start().await;
        mount_http_status(&server, 503).await;
        let fixture = fixture(&server).await;

        let outcome = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request(Some(ORDER_ID), "1", "5000"),
            gates(),
        )
        .await
        .expect("offline fallback");

        assert!(!outcome.synced);
        assert!(!outcome.duplicate);
        assert_eq!(outcome.sale.sync_state, SyncStateView::Pending);
        assert_eq!(outcome.sale.server_id, None);
        let repositories = Repositories::new(&fixture.database);
        assert!(
            repositories
                .sales
                .get_sale(ORDER_ID)
                .await
                .expect("get")
                .is_some()
        );
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            1
        );
        assert_eq!(stock_qty(&fixture.database).await, "9");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn queued_online_cash_sale_batches_with_a_later_offline_sale() {
        const OFFLINE_ORDER_ID: &str = "01939a4c-6a5b-7c3d-8e4f-1a2b3c4d5e70";

        let server = MockServer::start().await;
        mount_http_status(&server, 503).await;
        let mut shift = local_shift(Some(SERVER_SHIFT), ShiftStatus::Open);
        shift.client_shift_id = SERVER_SHIFT.to_owned();
        let fixture = fixture_with(&server, Some(ACCESS_TOKEN), Some(shift), true).await;

        let online = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request(Some(ORDER_ID), "1", "5000"),
            gates(),
        )
        .await
        .expect("online cash sale falls back locally");
        assert!(!online.synced);

        let offline = crate::sales::offline::OfflineSaleService::create_sale(
            &fixture.manager,
            &selected(),
            &request(Some(OFFLINE_ORDER_ID), "1", "5000"),
            SaleSource::Offline,
        )
        .await
        .expect("later offline sale");
        assert!(!offline.synced);

        let batch = crate::outbox::OutboxService::build_or_resume(&fixture.manager, 50)
            .await
            .expect("skipping no rows must not abort the build")
            .expect("a batch exists");
        assert_eq!(batch.shift_count, 0);
        assert_eq!(batch.order_count, 2);

        let payload: Value = serde_json::from_str(&batch.payload_json).expect("payload");
        assert_eq!(payload["orders"][0]["clientOrderId"], ORDER_ID);
        assert_eq!(payload["orders"][0]["shiftId"], SERVER_SHIFT);
        assert_eq!(payload["orders"][1]["clientOrderId"], OFFLINE_ORDER_ID);
        assert_eq!(payload["orders"][1]["shiftId"], SERVER_SHIFT);

        let repositories = Repositories::new(&fixture.database);
        let sale = repositories
            .sales
            .get_sale(ORDER_ID)
            .await
            .expect("get online sale")
            .expect("online sale row");
        assert_eq!(sale.source, SaleSource::Online);
        let items = repositories
            .sales
            .list_sale_items(ORDER_ID)
            .await
            .expect("items");
        let payments = repositories
            .sales
            .list_sale_payments(ORDER_ID)
            .await
            .expect("payments");
        let item_inputs: Vec<OrderItem<'_>> = items
            .iter()
            .map(|item| OrderItem {
                product_id: &item.product_id,
                product_unit_id: &item.product_unit_id,
                qty: &item.qty,
                unit_price: &item.unit_price,
            })
            .collect();
        let payment_inputs: Vec<OrderPayment<'_>> = payments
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
            customer_id: None,
            items: &item_inputs,
            payments: &payment_inputs,
            user_id: CASHIER_ID,
        })
        .expect("api canonical");
        let signature = sale.signature.expect("online signature");
        let (_, signature_b64) = signature.split_once(':').expect("version");
        let (_, signature_b64) = signature_b64.split_once(':').expect("key id");
        let verifying_key =
            crate::crypto::verifying_key_from_b64(&fixture.public_key).expect("public key");
        crate::crypto::verify_ed25519(&verifying_key, &canonical, signature_b64)
            .expect("the stored online signature matches the batch shiftId");

        let pending = repositories
            .outbox
            .list_pending(10)
            .await
            .expect("pending queue");
        assert!(pending.is_empty(), "both sales joined the batch");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn cash_sale_keeps_pending_outbox_on_a_client_error() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "VALIDATION_FAILED").await;
        let fixture = fixture(&server).await;

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request(Some(ORDER_ID), "1", "5000"),
            gates(),
        )
        .await
        .expect_err("server rejected");

        assert_eq!(error.code, VALIDATION_FAILED);
        let repositories = Repositories::new(&fixture.database);
        let stored = repositories
            .sales
            .get_sale(ORDER_ID)
            .await
            .expect("get")
            .expect("the local sale is never dropped");
        assert_eq!(stored.sync_state, SyncState::Pending);
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            1
        );
        assert_eq!(stock_qty(&fixture.database).await, "9");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn electronic_sale_persists_only_after_server_success() {
        let server = MockServer::start().await;
        mount_sale(&server, sale_response("QRIS", "ONLINE", "COMPLETED")).await;
        let fixture = fixture(&server).await;
        let mut request = cash(vec![SalePaymentRequest {
            method: PaymentMethod::Qris,
            amount: "5000".to_owned(),
            cash_received: None,
            payment_ref: Some("qris-ref".to_owned()),
        }]);
        request.client_order_id = Some(ORDER_ID.to_owned());

        let outcome = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            gates(),
        )
        .await
        .expect("electronic sale");

        assert!(outcome.synced);
        assert_eq!(outcome.sale.settlement, SaleSettlementView::Qris);
        assert_eq!(outcome.sale.sync_state, SyncStateView::Synced);
        let repositories = Repositories::new(&fixture.database);
        let stored = repositories
            .sales
            .get_sale(ORDER_ID)
            .await
            .expect("get")
            .expect("synced local mirror");
        assert_eq!(stored.sync_state, SyncState::Synced);
        assert_eq!(stored.server_id.as_deref(), Some(SERVER_SALE));
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            0,
            "electronic sales never enter the outbox"
        );
        assert_eq!(stock_qty(&fixture.database).await, "9");

        let requests = server.received_requests().await.expect("requests");
        let body: Value =
            serde_json::from_slice(&request_with_body(&requests, "mutation CreateSale").body)
                .expect("body");
        assert_eq!(
            body_variable(&body, "/variables/input/payments/0/method"),
            "QRIS"
        );
        assert!(
            body.pointer("/variables/input/payments/0/cashReceived")
                .is_some_and(Value::is_null)
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn electronic_sale_network_failure_leaves_no_local_sale() {
        let server = MockServer::start().await;
        mount_http_status(&server, 503).await;
        let fixture = fixture(&server).await;
        let mut request = cash(vec![SalePaymentRequest {
            method: PaymentMethod::Qris,
            amount: "5000".to_owned(),
            cash_received: None,
            payment_ref: None,
        }]);
        request.client_order_id = Some(ORDER_ID.to_owned());

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            gates(),
        )
        .await
        .expect_err("server unavailable");

        assert!(error.retryable);
        let repositories = Repositories::new(&fixture.database);
        assert!(
            repositories
                .sales
                .get_sale(ORDER_ID)
                .await
                .expect("get")
                .is_none()
        );
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            0
        );
        assert_eq!(stock_qty(&fixture.database).await, "10");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn electronic_sale_client_error_leaves_no_local_sale() {
        let server = MockServer::start().await;
        mount_http_status(&server, 400).await;
        let fixture = fixture(&server).await;
        let mut request = cash(vec![SalePaymentRequest {
            method: PaymentMethod::Debit,
            amount: "5000".to_owned(),
            cash_received: None,
            payment_ref: None,
        }]);
        request.client_order_id = Some(ORDER_ID.to_owned());

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            gates(),
        )
        .await
        .expect_err("server rejected");

        assert!(!error.retryable);
        let repositories = Repositories::new(&fixture.database);
        assert!(
            repositories
                .sales
                .get_sale(ORDER_ID)
                .await
                .expect("get")
                .is_none()
        );
        assert_eq!(stock_qty(&fixture.database).await, "10");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn server_first_requires_a_client_order_id() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        let mut sale = cash(vec![SalePaymentRequest {
            method: PaymentMethod::Qris,
            amount: "5000".to_owned(),
            cash_received: None,
            payment_ref: None,
        }]);
        sale.client_order_id = None;

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect_err("server-first without id");

        assert_eq!(error.code, VALIDATION_FAILED);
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
    async fn catalog_price_is_authoritative() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        update_catalog_unit(&fixture.database, "1", "10000").await;
        let mut sale = request(Some(ORDER_ID), "1", "1");
        sale.payments = vec![cash_payment("1", "1")];

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect_err("underpriced request");

        assert_eq!(error.code, VALIDATION_FAILED);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty()
        );
        assert!(
            Repositories::new(&fixture.database)
                .sales
                .get_sale(ORDER_ID)
                .await
                .expect("get")
                .is_none()
        );
        assert_eq!(stock_qty(&fixture.database).await, "10");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn server_totals_mismatch_fails_closed() {
        let server = MockServer::start().await;
        mount_sale(
            &server,
            sale_response_with_totals("QRIS", "ONLINE", "COMPLETED", "5000", "0", "4999"),
        )
        .await;
        let fixture = fixture(&server).await;
        let mut sale = cash(vec![SalePaymentRequest {
            method: PaymentMethod::Qris,
            amount: "5000".to_owned(),
            cash_received: None,
            payment_ref: None,
        }]);
        sale.client_order_id = Some(ORDER_ID.to_owned());

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect_err("server total mismatch");

        assert_eq!(error.code, API_INVALID_RESPONSE);
        assert!(
            Repositories::new(&fixture.database)
                .sales
                .get_sale(ORDER_ID)
                .await
                .expect("get")
                .is_none()
        );
        assert_eq!(count_rows(&fixture.database, "sync_queue").await, 0);
        assert_eq!(stock_qty(&fixture.database).await, "10");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn fractional_qty_stock_uses_quantized_qty_base() {
        let server = MockServer::start().await;
        mount_sale(
            &server,
            sale_response_with_totals("CASH", "ONLINE", "COMPLETED", "7500", "0", "7500"),
        )
        .await;
        let fixture = fixture(&server).await;
        update_catalog_unit(&fixture.database, "12", "5000").await;
        let mut sale = request(Some(ORDER_ID), "1.5", "5000");
        sale.payments = vec![cash_payment("7500", "7500")];

        let outcome = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect("fractional sale");

        assert!(outcome.synced);
        let repositories = Repositories::new(&fixture.database);
        let items = repositories
            .sales
            .list_sale_items(ORDER_ID)
            .await
            .expect("items");
        assert_eq!(items[0].qty, "1.500");
        assert_eq!(items[0].qty_base, "18.000");
        assert_eq!(stock_qty(&fixture.database).await, "-8");
        let (qty_change, flagged, reason): (String, i64, Option<String>) =
            call(fixture.database.connection(), |connection| {
                connection.query_row(
                    "SELECT qty_change, flagged, flag_reason FROM stock_movements
                     WHERE sale_id = ?1",
                    rusqlite::params![ORDER_ID],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
            })
            .await
            .expect("movement");
        assert_eq!(qty_change, "-18.000");
        assert_eq!(flagged, 1);
        assert_eq!(reason.as_deref(), Some("NEGATIVE_STOCK"));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn positive_line_discount_with_rounded_zero_total_discount_is_server_first() {
        let server = MockServer::start().await;
        mount_http_status(&server, 503).await;
        let fixture = fixture(&server).await;
        let mut sale = request(Some(ORDER_ID), "0.001", "5000");
        sale.items[0].discount = Some("1".to_owned());
        sale.payments = vec![cash_payment("5", "5")];

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect_err("discounted line must be server-first");

        assert!(error.retryable);
        assert!(
            Repositories::new(&fixture.database)
                .sales
                .get_sale(ORDER_ID)
                .await
                .expect("get")
                .is_none()
        );
        assert_eq!(count_rows(&fixture.database, "sync_queue").await, 0);
        assert_eq!(stock_qty(&fixture.database).await, "10");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn full_debt_requires_a_customer_and_tracks_outstanding() {
        let server = MockServer::start().await;
        mount_sale(&server, sale_response("DEBT", "ONLINE", "COMPLETED")).await;
        let fixture = fixture(&server).await;

        let mut request = cash(vec![]);
        request.client_order_id = Some(ORDER_ID.to_owned());
        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            gates(),
        )
        .await
        .expect_err("DEBT without customer");
        assert_eq!(error.code, VALIDATION_FAILED);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty()
        );

        request.customer_id = Some("customer-1".to_owned());
        let outcome = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            gates(),
        )
        .await
        .expect("full DEBT sale");
        assert_eq!(outcome.sale.settlement, SaleSettlementView::Debt);
        assert_eq!(outcome.sale.customer_id.as_deref(), Some("customer-1"));
        assert_eq!(outcome.sale.customer_name.as_deref(), Some("Sari"));
        assert_eq!(outcome.sale.outstanding.as_deref(), Some("5000"));
        assert_eq!(outcome.sale.payments.len(), 0);
        assert_eq!(outcome.sale.change, "0");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn partial_cash_and_debt_keeps_one_cash_payment() {
        let server = MockServer::start().await;
        mount_sale(&server, sale_response("DEBT", "ONLINE", "COMPLETED")).await;
        let fixture = fixture(&server).await;
        let mut request = cash(vec![cash_payment("2000", "2000")]);
        request.customer_id = Some("customer-1".to_owned());
        request.client_order_id = Some(ORDER_ID.to_owned());

        let outcome = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            gates(),
        )
        .await
        .expect("partial DEBT sale");

        assert_eq!(outcome.sale.settlement, SaleSettlementView::Debt);
        assert_eq!(outcome.sale.outstanding.as_deref(), Some("3000"));
        assert_eq!(outcome.sale.payments.len(), 1);
        assert_eq!(outcome.sale.payments[0].method, PaymentMethodView::Cash);
        assert_eq!(outcome.sale.change, "0");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn inactive_customer_is_rejected_with_customer_inactive() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        let mut customer = active_customer();
        customer.is_active = false;
        Repositories::new(&fixture.database)
            .customers
            .upsert_customer(&customer)
            .await
            .expect("inactive customer");
        let mut request = cash(vec![]);
        request.customer_id = Some("customer-1".to_owned());
        request.client_order_id = Some(ORDER_ID.to_owned());

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            gates(),
        )
        .await
        .expect_err("inactive DEBT customer");

        assert_eq!(error.code, CUSTOMER_INACTIVE);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty()
        );
        assert!(
            Repositories::new(&fixture.database)
                .sales
                .get_sale(ORDER_ID)
                .await
                .expect("get")
                .is_none()
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn replay_same_payload_returns_duplicate_without_double_decrement() {
        let server = MockServer::start().await;
        mount_sale(&server, sale_response("CASH", "ONLINE", "COMPLETED")).await;
        let fixture = fixture(&server).await;
        let request = request(Some(ORDER_ID), "1", "5000");

        let first = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            gates(),
        )
        .await
        .expect("first sale");
        assert!(!first.duplicate);
        let second = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            gates(),
        )
        .await
        .expect("replay");

        assert!(second.duplicate);
        assert!(second.synced);
        assert_eq!(second.sale.server_id.as_deref(), Some(SERVER_SALE));
        assert_eq!(
            server.received_requests().await.expect("requests").len(),
            1,
            "a synced replay must not call the API again"
        );
        assert_eq!(count_rows(&fixture.database, "sales").await, 1);
        assert_eq!(stock_qty(&fixture.database).await, "9");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn replay_changed_cart_conflicts() {
        let server = MockServer::start().await;
        mount_sale(&server, sale_response("CASH", "ONLINE", "COMPLETED")).await;
        let fixture = fixture(&server).await;
        SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request(Some(ORDER_ID), "1", "5000"),
            gates(),
        )
        .await
        .expect("first sale");

        let mut changed = request(Some(ORDER_ID), "2", "5000");
        changed.payments = vec![cash_payment("10000", "10000")];
        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &changed,
            gates(),
        )
        .await
        .expect_err("changed cart");

        assert_eq!(error.code, CONFLICT);
        assert_eq!(count_rows(&fixture.database, "sales").await, 1);
        assert_eq!(stock_qty(&fixture.database).await, "9");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn replay_changed_per_unit_discount_conflicts() {
        let server = MockServer::start().await;
        mount_sale(&server, sale_response("DEBT", "ONLINE", "COMPLETED")).await;
        let fixture = fixture(&server).await;
        let mut original = cash(vec![]);
        original.client_order_id = Some(ORDER_ID.to_owned());
        original.customer_id = Some("customer-1".to_owned());
        SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &original,
            gates(),
        )
        .await
        .expect("full DEBT sale");

        let mut changed = original.clone();
        changed.items[0].discount = Some("500".to_owned());
        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &changed,
            gates(),
        )
        .await
        .expect_err("changed discount");

        assert_eq!(error.code, CONFLICT);
        assert_eq!(
            server.received_requests().await.expect("requests").len(),
            1,
            "a changed discount must not reach the API"
        );
        assert_eq!(count_rows(&fixture.database, "sales").await, 1);
        assert_eq!(stock_qty(&fixture.database).await, "9");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn replay_survives_device_key_rotation() {
        let server = MockServer::start().await;
        mount_sale(&server, sale_response("CASH", "ONLINE", "COMPLETED")).await;
        let fixture = fixture(&server).await;
        let sale = request(Some(ORDER_ID), "1", "5000");
        SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect("first sale");

        rotate_active_device_key(&fixture.database).await;

        let replay = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect("replay after key rotation");

        assert!(replay.duplicate);
        assert!(replay.synced);
        assert_eq!(
            server.received_requests().await.expect("requests").len(),
            1,
            "a synced payload replay must not need a fresh key or API call"
        );
        assert_eq!(count_rows(&fixture.database, "sales").await, 1);
        assert_eq!(stock_qty(&fixture.database).await, "9");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn synced_replay_ignores_mutable_cart_and_auth_state() {
        let server = MockServer::start().await;
        mount_sale(&server, sale_response("CASH", "ONLINE", "COMPLETED")).await;
        let fixture = fixture(&server).await;
        let sale = request(Some(ORDER_ID), "1", "5000");
        SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect("first sale");

        call(fixture.database.connection(), |connection| {
            connection.execute(
                "UPDATE shifts SET status = 'CLOSED', closed_at = ?1
                 WHERE client_shift_id = ?2",
                rusqlite::params![TIMESTAMP, LOCAL_SHIFT],
            )?;
            connection.execute(
                "UPDATE catalog_products SET is_active = 0 WHERE id = 'product-1'",
                [],
            )?;
            connection.execute(
                "UPDATE local_users SET is_active = 0 WHERE id = ?1",
                rusqlite::params![CASHIER_ID],
            )?;
            Ok(())
        })
        .await
        .expect("mutate local state");
        fixture
            .manager
            .install_test_session(fixture.database.clone(), Some(DEVICE_USER), None)
            .await;

        let replay = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect("synced replay");

        assert!(replay.duplicate);
        assert!(replay.synced);
        assert_eq!(replay.sale.server_id.as_deref(), Some(SERVER_SALE));
        assert_eq!(replay.sale.sync_state, SyncStateView::Synced);
        assert_eq!(
            server.received_requests().await.expect("requests").len(),
            1,
            "a synced replay must not need cart, auth, or API work"
        );
        assert_eq!(count_rows(&fixture.database, "sales").await, 1);
        assert_eq!(stock_qty(&fixture.database).await, "9");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn quarantined_replay_returns_stored_state_without_api() {
        let server = MockServer::start().await;
        mount_sale(&server, sale_response("CASH", "ONLINE", "COMPLETED")).await;
        let fixture = fixture(&server).await;
        let sale = request(Some(ORDER_ID), "1", "5000");
        SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect("first sale");
        call(fixture.database.connection(), |connection| {
            connection.execute(
                "UPDATE sales SET sync_state = 'QUARANTINED' WHERE client_order_id = ?1",
                rusqlite::params![ORDER_ID],
            )?;
            Ok(())
        })
        .await
        .expect("quarantine sale");
        fixture
            .manager
            .install_test_session(fixture.database.clone(), Some(DEVICE_USER), None)
            .await;

        let replay = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect("quarantined replay");

        assert!(replay.duplicate);
        assert!(!replay.synced);
        assert_eq!(replay.sale.sync_state, SyncStateView::Quarantined);
        assert_eq!(
            server.received_requests().await.expect("requests").len(),
            1,
            "a quarantined replay must never call the API"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn discounted_cash_sale_is_server_first_on_network_failure() {
        let server = MockServer::start().await;
        mount_http_status(&server, 503).await;
        let fixture = fixture(&server).await;
        let mut sale = request(Some(ORDER_ID), "1", "5000");
        sale.items[0].discount = Some("500".to_owned());
        sale.payments = vec![cash_payment("4500", "4500")];

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect_err("server unavailable");

        assert!(error.retryable);
        assert_eq!(
            server.received_requests().await.expect("requests").len(),
            1,
            "the discounted sale must call the API before any local write"
        );
        assert!(
            Repositories::new(&fixture.database)
                .sales
                .get_sale(ORDER_ID)
                .await
                .expect("get")
                .is_none()
        );
        assert_eq!(count_rows(&fixture.database, "sync_queue").await, 0);
        assert_eq!(stock_qty(&fixture.database).await, "10");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn discounted_cash_sale_success_persists_synced_without_outbox() {
        let server = MockServer::start().await;
        mount_sale(
            &server,
            sale_response_with_totals("CASH", "ONLINE", "COMPLETED", "5000", "500", "4500"),
        )
        .await;
        let fixture = fixture(&server).await;
        let mut sale = request(Some(ORDER_ID), "1", "5000");
        sale.items[0].discount = Some("500".to_owned());
        sale.payments = vec![cash_payment("4500", "4500")];

        let outcome = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect("discounted cash sale");

        assert!(outcome.synced);
        assert_eq!(outcome.sale.discount, "500");
        assert_eq!(outcome.sale.total_amount, "4500");
        assert_eq!(outcome.sale.sync_state, SyncStateView::Synced);
        assert_eq!(outcome.sale.server_id.as_deref(), Some(SERVER_SALE));
        let stored = Repositories::new(&fixture.database)
            .sales
            .get_sale(ORDER_ID)
            .await
            .expect("get")
            .expect("stored sale");
        assert_eq!(stored.sync_state, SyncState::Synced);
        assert_eq!(stored.discount, "500");
        assert_eq!(stored.total_amount, "4500");
        assert_eq!(
            count_rows(&fixture.database, "sync_queue").await,
            0,
            "a discounted sale is never queued for offline sync"
        );
        assert_eq!(stock_qty(&fixture.database).await, "9");

        fixture.shutdown().await;
    }

    struct FailOnce {
        calls: AtomicUsize,
        success: Value,
    }

    impl Respond for FailOnce {
        fn respond(&self, _request: &wiremock::Request) -> ResponseTemplate {
            let success = self.success.clone();
            if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                ResponseTemplate::new(503)
            } else {
                ResponseTemplate::new(200).set_body_json(json!({"data": {"createSale": success}}))
            }
        }
    }

    #[tokio::test]
    async fn pending_replay_retries_the_api() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation CreateSale"))
            .respond_with(FailOnce {
                calls: AtomicUsize::new(0),
                success: sale_response("CASH", "ONLINE", "COMPLETED"),
            })
            .mount(&server)
            .await;
        let fixture = fixture(&server).await;
        let request = request(Some(ORDER_ID), "1", "5000");

        let first = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            gates(),
        )
        .await
        .expect("pending fallback");
        assert!(!first.synced);
        assert_eq!(first.sale.sync_state, SyncStateView::Pending);

        let second = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            gates(),
        )
        .await
        .expect("retry pending sale");
        assert!(second.duplicate);
        assert!(second.synced);
        assert_eq!(second.sale.sync_state, SyncStateView::Synced);
        assert_eq!(count_rows(&fixture.database, "sales").await, 1);
        assert_eq!(stock_qty(&fixture.database).await, "9");
        assert_eq!(server.received_requests().await.expect("requests").len(), 2);

        fixture.shutdown().await;
    }

    struct UniqueSales {
        calls: AtomicUsize,
    }

    impl Respond for UniqueSales {
        fn respond(&self, _request: &wiremock::Request) -> ResponseTemplate {
            let call = self.calls.fetch_add(1, Ordering::SeqCst);
            let mut response = sale_response("CASH", "ONLINE", "COMPLETED");
            response["sale"]["id"] = json!(format!("{SERVER_SALE}-{call}"));
            response["sale"]["invoiceNo"] = json!(format!("{INVOICE}-{call}"));
            ResponseTemplate::new(200).set_body_json(json!({"data": {"createSale": response}}))
        }
    }

    #[tokio::test]
    async fn server_first_retry_reuses_the_same_id_without_client_identity() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation CreateSale"))
            .respond_with(FailOnce {
                calls: AtomicUsize::new(0),
                success: sale_response("QRIS", "ONLINE", "COMPLETED"),
            })
            .expect(2u64)
            .mount(&server)
            .await;
        let fixture = fixture(&server).await;
        let mut sale = cash(vec![SalePaymentRequest {
            method: PaymentMethod::Qris,
            amount: "5000".to_owned(),
            cash_received: None,
            payment_ref: None,
        }]);
        sale.client_order_id = Some(ORDER_ID.to_owned());

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect_err("first attempt loses the response");
        assert!(error.retryable);
        assert!(
            Repositories::new(&fixture.database)
                .sales
                .get_sale(ORDER_ID)
                .await
                .expect("get")
                .is_none()
        );

        let outcome = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &sale,
            gates(),
        )
        .await
        .expect("retry with the same id");
        assert!(outcome.synced);
        assert_eq!(count_rows(&fixture.database, "sales").await, 1);
        assert_eq!(count_rows(&fixture.database, "sync_queue").await, 0);
        assert_eq!(stock_qty(&fixture.database).await, "9");
        let stored = Repositories::new(&fixture.database)
            .sales
            .get_sale(ORDER_ID)
            .await
            .expect("get")
            .expect("stored sale");
        assert!(stored.client_seq > 0);
        assert_eq!(stored.client_created_at, CLOCK_TIMESTAMP);

        let requests = server.received_requests().await.expect("requests");
        assert_eq!(requests.len(), 2);
        for request in requests {
            let body: Value = serde_json::from_slice(&request.body).expect("body");
            assert!(
                body.pointer("/variables/input/clientSeq")
                    .is_some_and(Value::is_null),
                "server-first requests must omit clientSeq for a stable fingerprint"
            );
            assert!(
                body.pointer("/variables/input/clientCreatedAt")
                    .is_some_and(Value::is_null),
                "server-first requests must omit clientCreatedAt for a stable fingerprint"
            );
        }

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn concurrent_cash_sales_use_unique_sequences_and_apply_both_decrements() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation CreateSale"))
            .respond_with(UniqueSales {
                calls: AtomicUsize::new(0),
            })
            .expect(2u64)
            .mount(&server)
            .await;
        let fixture = fixture(&server).await;
        let client = client_for(&server);
        let user = selected();
        let first_request = request(Some("01939a4c-6a5b-7c3d-8e4f-000000000001"), "1", "5000");
        let second_request = request(Some("01939a4c-6a5b-7c3d-8e4f-000000000002"), "1", "5000");

        let first =
            SaleService::create_sale(&client, &fixture.manager, &user, &first_request, gates());
        let second =
            SaleService::create_sale(&client, &fixture.manager, &user, &second_request, gates());
        let (first, second) = tokio::join!(first, second);
        first.expect("first sale");
        second.expect("second sale");

        assert_eq!(count_rows(&fixture.database, "sales").await, 2);
        assert_eq!(stock_qty(&fixture.database).await, "8");
        let sequences: Vec<i64> =
            crate::db::repos::call(fixture.database.connection(), |connection| {
                let mut statement =
                    connection.prepare("SELECT client_seq FROM sales ORDER BY client_seq")?;
                let rows = statement.query_map([], |row| row.get(0))?;
                rows.collect()
            })
            .await
            .expect("sequences");
        assert_eq!(sequences, vec![1, 2]);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn missing_token_is_auth_required() {
        let server = MockServer::start().await;
        let fixture = fixture_with(
            &server,
            None,
            Some(local_shift(Some(SERVER_SHIFT), ShiftStatus::Open)),
            true,
        )
        .await;

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request(Some(ORDER_ID), "1", "5000"),
            gates(),
        )
        .await
        .expect_err("no access token");

        assert_eq!(error.code, AUTH_REQUIRED);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty()
        );
        assert!(
            Repositories::new(&fixture.database)
                .sales
                .get_sale(ORDER_ID)
                .await
                .expect("get")
                .is_none()
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn shift_errors_cover_missing_closed_and_offline_only() {
        let server = MockServer::start().await;
        let missing = fixture_with(&server, Some(ACCESS_TOKEN), None, true).await;
        let error = SaleService::create_sale(
            &client_for(&server),
            &missing.manager,
            &selected(),
            &request(Some(ORDER_ID), "1", "5000"),
            gates(),
        )
        .await
        .expect_err("missing shift");
        assert_eq!(error.code, SHIFT_NOT_FOUND);
        missing.shutdown().await;

        let closed = fixture_with(
            &server,
            Some(ACCESS_TOKEN),
            Some(local_shift(Some(SERVER_SHIFT), ShiftStatus::Closed)),
            true,
        )
        .await;
        let error = SaleService::create_sale(
            &client_for(&server),
            &closed.manager,
            &selected(),
            &request(Some(ORDER_ID), "1", "5000"),
            gates(),
        )
        .await
        .expect_err("closed shift");
        assert_eq!(error.code, SHIFT_NOT_FOUND);
        closed.shutdown().await;

        let offline = fixture_with(
            &server,
            Some(ACCESS_TOKEN),
            Some(local_shift(None, ShiftStatus::Open)),
            true,
        )
        .await;
        let error = SaleService::create_sale(
            &client_for(&server),
            &offline.manager,
            &selected(),
            &request(Some(ORDER_ID), "1", "5000"),
            gates(),
        )
        .await
        .expect_err("offline-only shift");
        assert_eq!(error.code, SHIFT_SYNC_REQUIRED);
        offline.shutdown().await;
    }

    #[tokio::test]
    async fn missing_device_key_rejects_before_any_write() {
        let server = MockServer::start().await;
        let fixture = fixture_with(
            &server,
            Some(ACCESS_TOKEN),
            Some(local_shift(Some(SERVER_SHIFT), ShiftStatus::Open)),
            false,
        )
        .await;

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request(Some(ORDER_ID), "1", "5000"),
            gates(),
        )
        .await
        .expect_err("missing device key");

        assert_eq!(error.code, DEVICE_KEY_MISSING);
        assert!(
            Repositories::new(&fixture.database)
                .sales
                .get_sale(ORDER_ID)
                .await
                .expect("get")
                .is_none()
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn stored_signature_verifies_against_the_persisted_order() {
        let server = MockServer::start().await;
        mount_sale(&server, sale_response("CASH", "ONLINE", "COMPLETED")).await;
        let fixture = fixture(&server).await;
        SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request(Some(ORDER_ID), "1", "5000"),
            gates(),
        )
        .await
        .expect("sale");

        let repositories = Repositories::new(&fixture.database);
        let sale = repositories
            .sales
            .get_sale(ORDER_ID)
            .await
            .expect("get")
            .expect("sale");
        let items = repositories
            .sales
            .list_sale_items(ORDER_ID)
            .await
            .expect("items");
        let payments = repositories
            .sales
            .list_sale_payments(ORDER_ID)
            .await
            .expect("payments");
        let item_inputs: Vec<OrderItem<'_>> = items
            .iter()
            .map(|item| OrderItem {
                product_id: &item.product_id,
                product_unit_id: &item.product_unit_id,
                qty: &item.qty,
                unit_price: &item.unit_price,
            })
            .collect();
        let payment_inputs: Vec<OrderPayment<'_>> = payments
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
            shift_id: SERVER_SHIFT,
            customer_id: None,
            items: &item_inputs,
            payments: &payment_inputs,
            user_id: CASHIER_ID,
        })
        .expect("canonical");
        let signature = sale.signature.expect("signature");
        let (_, signature_b64) = signature.split_once(':').expect("version");
        let (_, signature_b64) = signature_b64.split_once(':').expect("key id");
        let verifying_key =
            crate::crypto::verifying_key_from_b64(&fixture.public_key).expect("public key");
        crate::crypto::verify_ed25519(&verifying_key, &canonical, signature_b64)
            .expect("signature verifies");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn negative_stock_is_allowed_and_flagged() {
        let server = MockServer::start().await;
        mount_sale(
            &server,
            sale_response_with_totals("CASH", "ONLINE", "COMPLETED", "60000", "0", "60000"),
        )
        .await;
        let fixture = fixture(&server).await;
        let mut request = request(Some(ORDER_ID), "12", "5000");
        request.payments = vec![cash_payment("60000", "60000")];

        let outcome = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            gates(),
        )
        .await
        .expect("negative stock sale");

        assert!(outcome.synced);
        assert_eq!(stock_qty(&fixture.database).await, "-2");
        let (flagged, reason): (i64, Option<String>) =
            call(fixture.database.connection(), |connection| {
                connection.query_row(
                    "SELECT flagged, flag_reason FROM stock_movements WHERE sale_id = ?1",
                    rusqlite::params![ORDER_ID],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
            })
            .await
            .expect("movement");
        assert_eq!(flagged, 1);
        assert_eq!(reason.as_deref(), Some("NEGATIVE_STOCK"));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn blocked_sale_gates_stop_before_any_local_or_server_write() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        let request = request(Some(ORDER_ID), "1", "5000");

        let error = SaleService::create_sale(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            &request,
            SaleGates {
                local: false,
                online: false,
            },
        )
        .await
        .expect_err("blocked sale gates");

        assert_eq!(error.code, crate::error::SALE_BLOCKED);
        let repositories = Repositories::new(&fixture.database);
        assert!(
            repositories
                .sales
                .get_sale(ORDER_ID)
                .await
                .expect("get sale")
                .is_none(),
            "a blocked sale must not be stored"
        );
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            0
        );
        assert_eq!(stock_qty(&fixture.database).await, "10");

        fixture.shutdown().await;
    }
}
