//! Tauri commands for the online POS flow.
//!
//! Every command returns a sanitized DTO or a [`PosErrorView`] code. Selection,
//! shift, device, and acting-user identity stay in Rust; the webview supplies
//! only its cart, customer fields, and local UI preferences.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use tauri::{AppHandle, State};

use crate::api::HealthStatus;
use crate::api::error::{DEVICE_REVOKED, USER_DISABLED};
use crate::auth::enroll::{
    EnrollmentMarker, automatic_device_name, enroll_device, enrollment_complete,
    enrollment_incomplete, enrollment_reconcile_required, reset_incomplete_enrollment,
    write_enrollment_marker,
};
use crate::auth::local_users::{
    LAST_LOCAL_USER_KEY, refresh_local_users, verify_device_account_active, view_from_local,
};
use crate::auth::session::{AuthOutcome, RotatedKey, UnlockOutcome};
use crate::catalog::{
    CatalogService, CatalogSyncOptions, CatalogSyncOutcome, NewCustomer,
    create_customer as create_customer_service,
};
use crate::db::repos::Repositories;
use crate::db::repos::customers::Customer;
use crate::db::repos::meta::DeviceStatus as DbDeviceStatus;
use crate::db::repos::sales::{
    PaymentMethod as DbPaymentMethod, SaleHistoryFilter, SaleSource as DbSaleSource,
};
use crate::db::repos::users::LocalUser;
use crate::error::{AUTH_REQUIRED, BLOCKED, PosError, SALE_BLOCKED, SESSION_LOCKED, SHIFT_BLOCKED};
use crate::ipc::AppState;
use crate::ipc::dto::{
    AppBootstrap, ConnectionState, CustomerInputView, CustomerView, DiscardPendingReturnView,
    EnrollmentView, LocalSettingsUpdateView, LocalSettingsView, PaymentMethod as PaymentMethodView,
    PendingReturnView, PosErrorView, PosUserView, ProductUnitView, ProductView, SaleRequestView,
    SaleReturnRequestView, SaleView, SalesFilterView, SalesPageView, ShiftView, SyncStatusView,
    TextScale, Theme,
};
use crate::ipc::events;
use crate::printing::{PaperSize, ReceiptPrinter, SystemDialogPrinter};
use crate::sales::offline::OfflineSaleService;
use crate::sales::receipt::{ReceiptPrintView, ReceiptService};
use crate::sales::returns::{
    MIRROR_REFRESH_RETRY_LIMIT, ReturnGates, ReturnService, SaleMutationOutcome,
    SaleReturnItemRequest, SaleReturnRequest,
};
use crate::sales::service::{
    SaleItemRequest, SaleOutcome, SalePaymentRequest, SaleRequest, SaleService, sale_view,
};
use crate::shifts::service::{ShiftService, shift_view};
use crate::sync::health::Connectivity;
use crate::sync::reconcile::ReconcileService;
use crate::sync::reconnect::ReconnectService;
use crate::sync::state::{
    OfflineAuthorization, PosEvent, PosState, allows_local_settlement, allows_online_sale,
    apply_offline_token_expiry,
};

pub(crate) const LOCAL_PAPER_SIZE_KEY: &str = "local.paper_size";
pub(crate) const LOCAL_AUTO_PRINT_KEY: &str = "local.auto_print";
pub(crate) const LOCAL_THEME_KEY: &str = "local.theme";
pub(crate) const LOCAL_TEXT_SCALE_KEY: &str = "local.text_scale";

pub async fn bootstrap_impl(state: &AppState) -> Result<AppBootstrap, PosError> {
    let auth = state.auth_view().await;
    let unlocked = auth.unlocked;
    let sync = state.sync_status().await?;
    let session = if unlocked {
        state.app_session().await?
    } else {
        None
    };
    let users = if unlocked {
        state.active_local_users().await?
    } else {
        Vec::new()
    };
    let device_name = if unlocked {
        state.device_name().await?
    } else {
        None
    };

    Ok(AppBootstrap {
        device_name,
        device_status: sync.device_status,
        enrollment_reset_available: enrollment_incomplete(state.data_dir()),
        enrollment_reconcile_required: enrollment_reconcile_required(state.data_dir()),
        session,
        auth,
        users,
        connection: state.connection(),
        sync,
        support_phone: state.config().support_phone.clone(),
        support_qr: state.config().support_qr.clone(),
        pin_lockout: state.session().pin_lockout_view(),
        state: events::state_event(state),
    })
}

pub async fn enroll_impl(
    state: &AppState,
    admin_username: &str,
    admin_password: &str,
    pin: &str,
) -> Result<EnrollmentView, PosError> {
    let _enrollment_guard = state.enrollment_guard().await;
    let device_name = automatic_device_name();
    let outcome = enroll_device(
        state.client(),
        state.enrollment(),
        admin_username,
        admin_password,
        &device_name,
        pin,
    )
    .await?;
    let unlocked = state.session().unlock(pin).await?;
    if !unlocked.unlocked {
        return Err(PosError::new(
            crate::error::DB_KEY_INVALID,
            "the new terminal PIN could not open the local database",
        ));
    }
    match outcome.device_status {
        DbDeviceStatus::Pending => {
            set_state_unless_blocked(state, PosState::Pending, "device pending activation");
        }
        DbDeviceStatus::Active => {
            set_state_unless_blocked(state, PosState::Lock, "device active; sign in");
        }
        DbDeviceStatus::Revoked => {
            state.set_state(PosState::Blocked, Some("device revoked; support required"));
        }
    }
    Ok(EnrollmentView {
        device_id: outcome.device_id,
        device_status: device_status_view(outcome.device_status),
    })
}

pub async fn login_impl(
    state: &AppState,
    username: &str,
    password: &str,
) -> Result<AuthOutcome, PosError> {
    match state.session().login(username, password).await {
        Ok(outcome) => {
            if outcome.tokens_issued {
                state.apply(PosEvent::LoginActive { online: true }, None);
                state.notify_sync();
            } else {
                state.set_state(PosState::Pending, Some("device pending activation"));
            }
            Ok(outcome)
        }
        Err(error) => Err(map_device_api_error(state, error).await),
    }
}

pub async fn unlock_impl(state: &AppState, pin: &str) -> Result<UnlockOutcome, PosError> {
    let outcome = state.session().unlock(pin).await?;
    if outcome.unlocked {
        let auth = state.auth_view().await;
        if auth.device_id.is_some() {
            migrate_legacy_enrollment_marker(state, &auth).await;
        }
        if auth.device_id.is_none() {
            set_state_unless_blocked(state, PosState::Enrollment, "no device enrollment");
        } else {
            match auth.device_status {
                Some(crate::ipc::dto::DeviceStatus::Revoked) => {
                    state.set_state(PosState::Blocked, Some("device revoked; support required"));
                }
                Some(crate::ipc::dto::DeviceStatus::Pending) => {
                    set_state_unless_blocked(state, PosState::Pending, "device pending activation");
                }
                Some(crate::ipc::dto::DeviceStatus::Active) => {
                    // An ACTIVE device with no refresh/offline token has no device
                    // session yet. Stay off ONLINE until the device account logs in.
                    if !auth.has_refresh && !auth.has_offline {
                        set_state_unless_blocked(
                            state,
                            PosState::AuthRequired,
                            "device login required",
                        );
                    } else {
                        if matches!(
                            state.pos_state(),
                            PosState::Boot
                                | PosState::Enrollment
                                | PosState::Pending
                                | PosState::AuthRequired
                        ) {
                            state.set_state(PosState::Lock, Some("terminal locked"));
                        }
                        let connectivity = match state.client().health().await {
                            Ok(health) if health.status == HealthStatus::Ok => Connectivity::Online,
                            _ => Connectivity::Offline,
                        };
                        state.apply(
                            PosEvent::Unlock {
                                connectivity,
                                authorization: offline_authorization(&auth),
                            },
                            None,
                        );
                    }
                }
                None => {
                    set_state_unless_blocked(
                        state,
                        PosState::Lock,
                        "device status unavailable; unlock is not operational",
                    );
                }
            }
        }
    } else if outcome.support_required {
        state.set_state(PosState::Blocked, Some("unlock attempts exhausted"));
    } else {
        state.set_state(PosState::Lock, Some("unlock failed"));
    }
    if outcome.unlocked {
        state.notify_sync();
    }
    Ok(outcome)
}

pub async fn lock_impl(state: &AppState) -> Result<(), PosError> {
    state.session().lock().await?;
    if state.apply(PosEvent::Lock, None) == PosState::Lock {
        state.set_state(PosState::Lock, Some("locked"));
    }
    Ok(())
}

pub async fn logout_impl(state: &AppState) -> Result<(), PosError> {
    if let Err(error) = state.session().logout().await {
        return Err(map_device_api_error(state, error).await);
    }
    if state.pos_state() != PosState::Blocked {
        state.set_state(PosState::AuthRequired, Some("logged out"));
    }
    Ok(())
}

pub async fn rotate_key_impl(state: &AppState) -> Result<RotatedKey, PosError> {
    match state.session().rotate_key().await {
        Ok(key) => Ok(key),
        Err(error) => Err(map_device_api_error(state, error).await),
    }
}

pub async fn change_pin_impl(
    state: &AppState,
    old_pin: &str,
    new_pin: &str,
) -> Result<(), PosError> {
    state.session().change_pin(old_pin, new_pin).await
}

pub async fn pos_users_impl(state: &AppState) -> Result<Vec<PosUserView>, PosError> {
    let auth = state.auth_view().await;
    if !auth.unlocked {
        return Err(session_locked());
    }
    if state.connection() == ConnectionState::Online && auth.has_access {
        match refresh_local_users(state.client(), state.session()).await {
            Ok(users) => return Ok(users),
            Err(error) => {
                let error = map_device_api_error(state, error).await;
                if error.code == BLOCKED {
                    return Err(error);
                }
            }
        }
    }
    state.active_local_users().await
}

pub async fn select_user_impl(state: &AppState, id: &str) -> Result<PosUserView, PosError> {
    let user = state.session().select_local_user(id).await?;
    Ok(view_from_local(&user))
}

pub async fn catalog_sync_impl(state: &AppState) -> Result<CatalogSyncOutcome, PosError> {
    match CatalogService::sync(
        state.client(),
        state.session(),
        CatalogSyncOptions::default(),
    )
    .await
    {
        Ok(outcome) => Ok(outcome),
        Err(error) => Err(map_device_api_error(state, error).await),
    }
}

pub async fn products_impl(
    state: &AppState,
    query: Option<&str>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Vec<ProductView>, PosError> {
    let database = state.session().database().await?;
    let repositories = Repositories::new(&database);
    let entries = repositories
        .catalog
        .list_products(query, list_limit(limit), list_offset(offset))
        .await?;
    let categories: HashMap<String, String> = repositories
        .catalog
        .list_categories()
        .await?
        .into_iter()
        .map(|category| (category.id, category.name))
        .collect();
    let stock: HashMap<String, String> = repositories
        .stock
        .list_stock_balances()
        .await?
        .into_iter()
        .filter(|balance| balance.location == crate::db::repos::stock::StockLocation::Store)
        .map(|balance| (balance.product_id, balance.qty))
        .collect();

    Ok(entries
        .into_iter()
        .map(|entry| ProductView {
            id: entry.product.id.clone(),
            sku: entry.product.sku.clone(),
            name: entry.product.name.clone(),
            category_name: categories
                .get(&entry.product.category_id)
                .cloned()
                .unwrap_or_default(),
            category_id: entry.product.category_id.clone(),
            base_unit: entry.product.base_unit.clone(),
            stock: stock
                .get(&entry.product.id)
                .cloned()
                .unwrap_or_else(|| "0".to_owned()),
            is_active: entry.product.is_active,
            units: entry
                .units
                .into_iter()
                .map(|unit| ProductUnitView {
                    id: unit.id,
                    unit_name: unit.unit_name,
                    conversion_qty: unit.conversion_qty,
                    selling_price: unit.selling_price,
                    barcode: unit.barcode,
                })
                .collect(),
        })
        .collect())
}

pub async fn customers_impl(
    state: &AppState,
    query: Option<&str>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Vec<CustomerView>, PosError> {
    let database = state.session().database().await?;
    let customers = Repositories::new(&database)
        .customers
        .list_customers(query, list_limit(limit), list_offset(offset))
        .await?;
    Ok(customers.iter().map(customer_view).collect())
}

pub async fn create_customer_impl(
    state: &AppState,
    input: &CustomerInputView,
) -> Result<CustomerView, PosError> {
    let selected = selected_user(state).await?;
    let customer = match create_customer_service(
        state.client(),
        state.session(),
        &selected,
        NewCustomer {
            name: input.name.clone(),
            phone: input.phone.clone(),
            address: input.address.clone(),
            notes: input.notes.clone(),
        },
    )
    .await
    {
        Ok(customer) => customer,
        Err(error) => return Err(map_cashier_api_error(state, &selected, error).await),
    };
    Ok(customer_view(&customer))
}

pub async fn local_settings_impl(state: &AppState) -> Result<LocalSettingsView, PosError> {
    load_local_settings(state).await
}

pub async fn update_settings_impl(
    state: &AppState,
    update: &LocalSettingsUpdateView,
) -> Result<LocalSettingsView, PosError> {
    let current = load_local_settings(state).await?;
    let next = LocalSettingsView {
        paper_size: update.paper_size.unwrap_or(current.paper_size),
        auto_print: update.auto_print.unwrap_or(current.auto_print),
        theme: update.theme.unwrap_or(current.theme),
        text_scale: update.text_scale.unwrap_or(current.text_scale),
    };
    let database = state.session().database().await?;
    let auto_print = if next.auto_print { "true" } else { "false" };
    Repositories::new(&database)
        .settings
        .set_many(
            &[
                (LOCAL_PAPER_SIZE_KEY, next.paper_size.as_str()),
                (LOCAL_AUTO_PRINT_KEY, auto_print),
                (LOCAL_THEME_KEY, theme_key(next.theme)),
                (LOCAL_TEXT_SCALE_KEY, text_scale_key(next.text_scale)),
            ],
            &state.session().now_rfc3339(),
        )
        .await?;
    Ok(next)
}

pub async fn open_shift_impl(state: &AppState, opening_cash: &str) -> Result<ShiftView, PosError> {
    let selected = selected_user(state).await?;
    match state.pos_state() {
        PosState::Offline | PosState::Grace => {
            match ShiftService::open_offline_shift(state.session(), &selected, opening_cash).await {
                Ok(shift) => Ok(shift),
                Err(error) => Err(map_local_cashier_error(state, &selected, error).await),
            }
        }
        PosState::Online | PosState::OnlineSyncing => {
            match ShiftService::open_shift(state.client(), state.session(), &selected, opening_cash)
                .await
            {
                Ok(shift) => Ok(shift),
                Err(error) => Err(map_cashier_api_error(state, &selected, error).await),
            }
        }
        _ => Err(PosError::new(
            SHIFT_BLOCKED,
            "the terminal cannot open a shift in its current state",
        )),
    }
}

pub async fn current_shift_impl(state: &AppState) -> Result<Option<ShiftView>, PosError> {
    let selected = selected_user(state).await?;
    let auth = state.auth_view().await;
    if auth.has_access && state.connection() == ConnectionState::Online {
        match ShiftService::current_shift(state.client(), state.session(), &selected.id).await {
            Ok(shift) => return Ok(shift),
            Err(error) => {
                let error = map_device_api_error(state, error).await;
                if error.code == BLOCKED || !error.retryable {
                    return Err(error);
                }
            }
        }
    }
    let database = state.session().database().await?;
    let shift = Repositories::new(&database)
        .shifts
        .current_shift(&selected.id)
        .await?;
    shift.as_ref().map(shift_view).transpose()
}

pub async fn close_shift_impl(state: &AppState, actual_cash: &str) -> Result<ShiftView, PosError> {
    let selected = selected_user(state).await?;
    let database = state.session().database().await?;
    let repositories = Repositories::new(&database);
    let local = repositories.shifts.current_shift(&selected.id).await?;
    let offline = match state.pos_state() {
        PosState::Offline | PosState::Grace => true,
        PosState::Online | PosState::OnlineSyncing => match local.as_ref() {
            Some(shift) => {
                shift.server_id.is_none()
                    || repositories
                        .sales
                        .has_pending_sales_for_shift(&shift.client_shift_id)
                        .await?
            }
            None => false,
        },
        _ => {
            return Err(PosError::new(
                SHIFT_BLOCKED,
                "the terminal cannot close a shift in its current state",
            ));
        }
    };
    if offline {
        return match ShiftService::close_offline_shift(state.session(), &selected, actual_cash)
            .await
        {
            Ok(shift) => Ok(shift),
            Err(error) => Err(map_local_cashier_error(state, &selected, error).await),
        };
    }
    match ShiftService::close_shift(state.client(), state.session(), &selected, actual_cash).await {
        Ok(shift) => Ok(shift),
        Err(error) => Err(map_cashier_api_error(state, &selected, error).await),
    }
}

pub async fn create_sale_impl(
    state: &AppState,
    request: &SaleRequestView,
) -> Result<SaleOutcome, PosError> {
    let selected = selected_user(state).await?;
    let auth = state.auth_view().await;
    let authorization = offline_authorization(&auth);
    let gates = crate::sales::service::SaleGates {
        local: allows_local_settlement(state.pos_state(), authorization),
        online: allows_online_sale(state.pos_state(), auth.has_access),
    };
    let request = sale_request_from_view(request);

    match state.pos_state() {
        PosState::Offline | PosState::Grace => {
            if !gates.local {
                return Err(PosError::new(
                    SALE_BLOCKED,
                    "this terminal cannot settle sales in its current state",
                ));
            }
            let source = if state.pos_state() == PosState::Grace {
                DbSaleSource::Grace
            } else {
                DbSaleSource::Offline
            };
            match OfflineSaleService::create_sale(state.session(), &selected, &request, source)
                .await
            {
                Ok(outcome) => Ok(outcome),
                Err(error) => Err(map_local_cashier_error(state, &selected, error).await),
            }
        }
        PosState::Online | PosState::OnlineSyncing => {
            create_online_sale(state, &selected, &request, gates).await
        }
        _ => {
            // Task 17 gate policy: Lock/Blocked/AuthRequired/Pending/Enrollment
            // have no sale session. HardLock still may sell online with a valid
            // access token; the online engine then applies `gates.local`.
            if !gates.local && !gates.online {
                return Err(PosError::new(
                    SALE_BLOCKED,
                    "this terminal cannot settle sales in its current state",
                ));
            }
            create_online_sale(state, &selected, &request, gates).await
        }
    }
}

async fn create_online_sale(
    state: &AppState,
    selected: &LocalUser,
    request: &SaleRequest,
    gates: crate::sales::service::SaleGates,
) -> Result<SaleOutcome, PosError> {
    match SaleService::create_sale(state.client(), state.session(), selected, request, gates).await
    {
        Ok(outcome) => {
            if !outcome.synced {
                state.apply(
                    PosEvent::SaleNetworkFailure,
                    Some("sale queued because the server was unreachable"),
                );
            }
            Ok(outcome)
        }
        Err(error) => {
            if error.retryable {
                state.apply(
                    PosEvent::SaleNetworkFailure,
                    Some("sale could not reach the server"),
                );
                return Err(error);
            }
            Err(map_cashier_api_error(state, selected, error).await)
        }
    }
}

/// Returns and voids are online-only and never enter the outbox.
fn return_gates(state: &AppState, auth: &crate::ipc::dto::AuthSessionView) -> ReturnGates {
    ReturnGates {
        online: matches!(
            state.pos_state(),
            PosState::Online | PosState::OnlineSyncing
        ) && auth.has_access,
    }
}

pub async fn pending_return_impl(
    state: &AppState,
    sale_id: &str,
) -> Result<Option<PendingReturnView>, PosError> {
    let selected = selected_user(state).await?;
    crate::auth::acting::ActingUser::for_return_read(&selected)?;
    ReturnService::pending_return(state.session(), sale_id).await
}

pub async fn refresh_sale_impl(state: &AppState, sale_id: &str) -> Result<SaleView, PosError> {
    let selected = selected_user(state).await?;
    crate::auth::acting::ActingUser::for_return_read(&selected)?;
    let auth = state.auth_view().await;
    if !return_gates(state, &auth).online {
        return Err(PosError::new(
            SALE_BLOCKED,
            "sale refresh requires an online terminal",
        ));
    }
    match ReturnService::refresh_sale(state.client(), state.session(), sale_id).await {
        Ok(sale) => Ok(sale),
        Err(error) => Err(map_cashier_api_error(state, &selected, error).await),
    }
}

pub async fn discard_pending_return_impl(
    state: &AppState,
    sale_id: &str,
) -> Result<DiscardPendingReturnView, PosError> {
    let selected = selected_user(state).await?;
    crate::auth::acting::ActingUser::for_return_read(&selected)?;
    let auth = state.auth_view().await;
    if !return_gates(state, &auth).online {
        return Err(PosError::new(
            SALE_BLOCKED,
            "discarding a pending return requires an online terminal",
        ));
    }
    match ReturnService::discard_pending_return(state.client(), state.session(), sale_id).await {
        Ok(outcome) => Ok(outcome),
        Err(error) => Err(map_cashier_api_error(state, &selected, error).await),
    }
}

pub async fn create_sale_return_impl(
    state: &AppState,
    request: &SaleReturnRequestView,
) -> Result<SaleMutationOutcome, PosError> {
    let selected = selected_user(state).await?;
    let auth = state.auth_view().await;
    let request = SaleReturnRequest {
        client_order_id: request.client_order_id.clone(),
        items: request
            .items
            .iter()
            .map(|item| SaleReturnItemRequest {
                sale_item_id: item.sale_item_id.clone(),
                qty: item.qty.clone(),
            })
            .collect(),
        reason: request.reason.clone(),
        refund_method: request.refund_method.map(payment_method_from_view),
    };
    match ReturnService::create_return(
        state.client(),
        state.session(),
        &selected,
        &request,
        return_gates(state, &auth),
    )
    .await
    {
        Ok(outcome) => Ok(outcome),
        Err(error) => Err(map_cashier_api_error(state, &selected, error).await),
    }
}

pub async fn void_sale_impl(
    state: &AppState,
    client_order_id: &str,
    reason: &str,
) -> Result<SaleMutationOutcome, PosError> {
    let selected = selected_user(state).await?;
    let auth = state.auth_view().await;
    match ReturnService::void_sale(
        state.client(),
        state.session(),
        &selected,
        client_order_id,
        reason,
        return_gates(state, &auth),
    )
    .await
    {
        Ok(outcome) => Ok(outcome),
        Err(error) => Err(map_cashier_api_error(state, &selected, error).await),
    }
}

fn payment_method_from_view(method: PaymentMethodView) -> DbPaymentMethod {
    match method {
        PaymentMethodView::Cash => DbPaymentMethod::Cash,
        PaymentMethodView::Qris => DbPaymentMethod::Qris,
        PaymentMethodView::Debit => DbPaymentMethod::Debit,
        PaymentMethodView::Transfer => DbPaymentMethod::Transfer,
    }
}

pub async fn receipt_impl(
    state: &AppState,
    client_order_id: &str,
) -> Result<ReceiptPrintView, PosError> {
    let database = state.session().database().await?;
    let receipt = ReceiptService::for_sale(&database, client_order_id).await?;
    let document = SystemDialogPrinter.print_system_dialog(&receipt);
    Ok(ReceiptPrintView { receipt, document })
}

pub async fn sales_impl(
    state: &AppState,
    filter: Option<&SalesFilterView>,
) -> Result<SalesPageView, PosError> {
    let auth = state.auth_view().await;
    if auth.has_access
        && state.connection() == ConnectionState::Online
        && let Err(error) = ReturnService::retry_pending_mirrors(
            state.client(),
            state.session(),
            MIRROR_REFRESH_RETRY_LIMIT,
        )
        .await
    {
        tracing::debug!(
            code = error.code,
            "failed to retry a pending return/void mirror"
        );
    }
    let database = state.session().database().await?;
    let page = Repositories::new(&database)
        .sales
        .list_sales(&SaleHistoryFilter {
            search: filter.and_then(|filter| filter.search.clone()),
            from: filter.and_then(|filter| filter.from.clone()),
            to: filter.and_then(|filter| filter.to.clone()),
            limit: list_limit(filter.and_then(|filter| filter.limit)),
            offset: list_offset(filter.and_then(|filter| filter.offset)),
        })
        .await?;
    let mut items = Vec::with_capacity(page.items.len());
    for detail in page.items {
        items.push(sale_view(&detail.sale, &detail.items, &detail.payments)?);
    }
    Ok(SalesPageView {
        items,
        total: page.total,
    })
}

pub async fn sync_status_impl(state: &AppState) -> Result<SyncStatusView, PosError> {
    state.sync_status().await
}

pub async fn sync_now_impl(state: &AppState) -> Result<SyncStatusView, PosError> {
    ReconnectService::sync_now(state).await
}

pub async fn retry_quarantine_impl(state: &AppState) -> Result<SyncStatusView, PosError> {
    ReconcileService::retry_quarantine(state.session()).await?;
    state.notify_sync();
    state.sync_status().await
}

pub fn sale_request_from_view(view: &SaleRequestView) -> SaleRequest {
    SaleRequest {
        client_order_id: view.client_order_id.clone(),
        customer_id: view.customer_id.clone(),
        items: view
            .items
            .iter()
            .map(|item| SaleItemRequest {
                product_id: item.product_id.clone(),
                product_unit_id: item.product_unit_id.clone(),
                qty: item.qty.clone(),
                unit_price: item.unit_price.clone(),
                discount: item.discount.clone(),
            })
            .collect(),
        payments: view
            .payments
            .iter()
            .map(|payment| SalePaymentRequest {
                method: payment_method(payment.method),
                amount: payment.amount.clone(),
                cash_received: payment.cash_received.clone(),
                payment_ref: payment.payment_ref.clone(),
            })
            .collect(),
    }
}

async fn selected_user(state: &AppState) -> Result<LocalUser, PosError> {
    state
        .session()
        .default_local_user()
        .await?
        .ok_or_else(|| PosError::new(AUTH_REQUIRED, "select a local user before continuing"))
}

async fn map_device_api_error(state: &AppState, error: PosError) -> PosError {
    let error = state.session().apply_api_error(error).await;
    if error.code == BLOCKED {
        state.set_state(PosState::Blocked, Some("device blocked"));
    }
    error
}

/// Maps an error from an offline service that never called the API.
///
/// A local `USER_DISABLED` is a disabled cashier row, not a device-account
/// answer: deactivate that cashier and clear the selection without the `Me`
/// preflight, and never block the terminal for it.
async fn map_local_cashier_error(
    state: &AppState,
    selected: &LocalUser,
    error: PosError,
) -> PosError {
    if error.code == USER_DISABLED {
        deactivate_local_cashier(state, &selected.id).await;
    }
    error
}

/// Maps an error from a command whose acting user is the selected cashier.
///
/// `USER_DISABLED` belongs to that cashier: deactivate the local mirror and
/// clear the selection without touching device tokens or terminal state. Other
/// errors keep the device-account policy, so revocation still blocks.
async fn map_cashier_api_error(
    state: &AppState,
    selected: &LocalUser,
    error: PosError,
) -> PosError {
    if error.code != USER_DISABLED {
        return map_device_api_error(state, error).await;
    }

    match verify_device_account_active(state.client(), state.session()).await {
        Ok(()) => {
            deactivate_local_cashier(state, &selected.id).await;
            error
        }
        Err(me_error) if matches!(me_error.code, USER_DISABLED | DEVICE_REVOKED) => {
            map_device_api_error(state, me_error).await
        }
        Err(me_error) => block_unverified_device(state, me_error).await,
    }
}

async fn block_unverified_device(state: &AppState, cause: PosError) -> PosError {
    let error = state.session().block_unverified_device(cause).await;
    state.set_state(
        PosState::Blocked,
        Some("device account could not be verified"),
    );
    error
}

async fn migrate_legacy_enrollment_marker(
    state: &AppState,
    auth: &crate::ipc::dto::AuthSessionView,
) {
    if enrollment_complete(state.data_dir()) {
        return;
    }
    let (Some(device_id), Some(device_status)) = (&auth.device_id, auth.device_status) else {
        return;
    };
    let marker = EnrollmentMarker {
        device_id: device_id.clone(),
        device_status: device_status_name(device_status).to_owned(),
        completed_at: auth
            .server_time
            .clone()
            .unwrap_or_else(|| state.session().now_rfc3339()),
    };
    if let Err(error) = write_enrollment_marker(state.data_dir(), &marker) {
        tracing::warn!(
            code = error.code,
            "failed to migrate the legacy enrollment marker"
        );
    }
}

fn device_status_name(status: crate::ipc::dto::DeviceStatus) -> &'static str {
    match status {
        crate::ipc::dto::DeviceStatus::Pending => "PENDING",
        crate::ipc::dto::DeviceStatus::Active => "ACTIVE",
        crate::ipc::dto::DeviceStatus::Revoked => "REVOKED",
    }
}

async fn deactivate_local_cashier(state: &AppState, user_id: &str) {
    let result = async {
        let database = state.session().database().await?;
        let repositories = Repositories::new(&database);
        let now = state.session().now_rfc3339();
        repositories
            .users
            .set_user_active(user_id, false, &now)
            .await?;
        repositories
            .settings
            .delete_if_value(LAST_LOCAL_USER_KEY, user_id)
            .await?;
        Ok::<(), PosError>(())
    }
    .await;
    if let Err(error) = result {
        tracing::warn!(
            code = error.code,
            user_id,
            "failed to deactivate a disabled local cashier"
        );
    }
}

fn set_state_unless_blocked(state: &AppState, next: PosState, reason: &str) {
    if state.pos_state() != PosState::Blocked {
        state.set_state(next, Some(reason));
    }
}

fn session_locked() -> PosError {
    PosError::new(
        SESSION_LOCKED,
        "the terminal is locked; unlock it before continuing",
    )
}

fn list_limit(limit: Option<u32>) -> usize {
    usize::try_from(limit.unwrap_or(50).clamp(1, 200)).unwrap_or(200)
}

fn list_offset(offset: Option<u32>) -> usize {
    usize::try_from(offset.unwrap_or(0)).unwrap_or(usize::MAX)
}

fn customer_view(customer: &Customer) -> CustomerView {
    CustomerView {
        id: customer.id.clone(),
        name: customer.name.clone(),
        phone: customer.phone.clone(),
        address: customer.address.clone(),
        notes: customer.notes.clone(),
        is_active: customer.is_active,
        outstanding_receivable: customer.outstanding_receivable.clone(),
        created_at: customer.created_at.clone(),
        updated_at: customer.updated_at.clone(),
    }
}

fn device_status_view(status: DbDeviceStatus) -> crate::ipc::dto::DeviceStatus {
    match status {
        DbDeviceStatus::Pending => crate::ipc::dto::DeviceStatus::Pending,
        DbDeviceStatus::Active => crate::ipc::dto::DeviceStatus::Active,
        DbDeviceStatus::Revoked => crate::ipc::dto::DeviceStatus::Revoked,
    }
}

fn payment_method(method: PaymentMethodView) -> DbPaymentMethod {
    match method {
        PaymentMethodView::Cash => DbPaymentMethod::Cash,
        PaymentMethodView::Qris => DbPaymentMethod::Qris,
        PaymentMethodView::Debit => DbPaymentMethod::Debit,
        PaymentMethodView::Transfer => DbPaymentMethod::Transfer,
    }
}

fn offline_authorization(auth: &crate::ipc::dto::AuthSessionView) -> OfflineAuthorization {
    if !auth.has_offline {
        return OfflineAuthorization::HardLock;
    }
    let (Some(offline_expires_at), Some(grace_until)) = (
        auth.offline_expires_at.as_deref().and_then(parse_timestamp),
        auth.grace_until.as_deref().and_then(parse_timestamp),
    ) else {
        return OfflineAuthorization::HardLock;
    };
    apply_offline_token_expiry(Utc::now(), offline_expires_at, grace_until)
}

fn parse_timestamp(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|timestamp| timestamp.with_timezone(&Utc))
}

async fn load_local_settings(state: &AppState) -> Result<LocalSettingsView, PosError> {
    let database = state.session().database().await?;
    let settings = Repositories::new(&database).settings;
    let paper_size = settings
        .get(LOCAL_PAPER_SIZE_KEY)
        .await?
        .map(|value| PaperSize::from_setting(&value))
        .unwrap_or(PaperSize::Mm80);
    let auto_print = settings
        .get(LOCAL_AUTO_PRINT_KEY)
        .await?
        .is_some_and(|value| value == "true");
    let theme = parse_theme(settings.get(LOCAL_THEME_KEY).await?.as_deref());
    let text_scale = parse_text_scale(settings.get(LOCAL_TEXT_SCALE_KEY).await?.as_deref());
    Ok(LocalSettingsView {
        paper_size,
        auto_print,
        theme,
        text_scale,
    })
}

fn parse_theme(value: Option<&str>) -> Theme {
    match value {
        Some("LIGHT") => Theme::Light,
        Some("DARK") => Theme::Dark,
        _ => Theme::System,
    }
}

fn parse_text_scale(value: Option<&str>) -> TextScale {
    match value {
        Some("LARGE") => TextScale::Large,
        _ => TextScale::Normal,
    }
}

fn theme_key(theme: Theme) -> &'static str {
    match theme {
        Theme::System => "SYSTEM",
        Theme::Light => "LIGHT",
        Theme::Dark => "DARK",
    }
}

fn text_scale_key(scale: TextScale) -> &'static str {
    match scale {
        TextScale::Normal => "NORMAL",
        TextScale::Large => "LARGE",
    }
}

#[tauri::command]
pub async fn bootstrap(state: State<'_, AppState>) -> Result<AppBootstrap, PosErrorView> {
    bootstrap_impl(state.inner())
        .await
        .map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn enroll(
    app: AppHandle,
    state: State<'_, AppState>,
    admin_username: String,
    admin_password: String,
    pin: String,
) -> Result<EnrollmentView, PosErrorView> {
    let result = enroll_impl(state.inner(), &admin_username, &admin_password, &pin).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

pub async fn reset_local_enrollment_impl(state: &AppState) -> Result<String, PosError> {
    let _enrollment_guard = state.enrollment_guard().await;
    let result = reset_incomplete_enrollment(state.data_dir());
    if result.is_ok() {
        state.set_state(PosState::Enrollment, Some("local enrollment reset"));
    }
    result.map(|reset| reset.quarantine_dir.display().to_string())
}

#[tauri::command]
pub async fn reset_local_enrollment(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, PosErrorView> {
    let result = reset_local_enrollment_impl(state.inner()).await;
    events::emit_state(&app, state.inner());
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn login(
    app: AppHandle,
    state: State<'_, AppState>,
    username: String,
    password: String,
) -> Result<AuthOutcome, PosErrorView> {
    let result = login_impl(state.inner(), &username, &password).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn unlock(
    app: AppHandle,
    state: State<'_, AppState>,
    pin: String,
) -> Result<UnlockOutcome, PosErrorView> {
    let result = unlock_impl(state.inner(), &pin).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn lock(app: AppHandle, state: State<'_, AppState>) -> Result<(), PosErrorView> {
    let result = lock_impl(state.inner()).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn logout(app: AppHandle, state: State<'_, AppState>) -> Result<(), PosErrorView> {
    let result = logout_impl(state.inner()).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn rotate_key(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<RotatedKey, PosErrorView> {
    let result = rotate_key_impl(state.inner()).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn change_pin(
    app: AppHandle,
    state: State<'_, AppState>,
    old_pin: String,
    new_pin: String,
) -> Result<(), PosErrorView> {
    let result = change_pin_impl(state.inner(), &old_pin, &new_pin).await;
    events::emit_auth(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn pos_users(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<PosUserView>, PosErrorView> {
    let result = pos_users_impl(state.inner()).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn select_user(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<PosUserView, PosErrorView> {
    let result = select_user_impl(state.inner(), &id).await;
    events::emit_auth(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn catalog_sync(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<CatalogSyncOutcome, PosErrorView> {
    let result = catalog_sync_impl(state.inner()).await;
    if let Ok(outcome) = &result {
        events::emit_catalog(&app, &events::catalog_event_from_sync(outcome));
    }
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn products(
    state: State<'_, AppState>,
    query: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Vec<ProductView>, PosErrorView> {
    products_impl(state.inner(), query.as_deref(), limit, offset)
        .await
        .map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn customers(
    state: State<'_, AppState>,
    query: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Vec<CustomerView>, PosErrorView> {
    customers_impl(state.inner(), query.as_deref(), limit, offset)
        .await
        .map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn create_customer(
    app: AppHandle,
    state: State<'_, AppState>,
    input: CustomerInputView,
) -> Result<CustomerView, PosErrorView> {
    let result = create_customer_impl(state.inner(), &input).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    if result.is_ok() {
        events::emit_store_catalog(&app, state.inner()).await;
    }
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn local_settings(state: State<'_, AppState>) -> Result<LocalSettingsView, PosErrorView> {
    local_settings_impl(state.inner())
        .await
        .map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn update_settings(
    state: State<'_, AppState>,
    update: LocalSettingsUpdateView,
) -> Result<LocalSettingsView, PosErrorView> {
    update_settings_impl(state.inner(), &update)
        .await
        .map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn open_shift(
    app: AppHandle,
    state: State<'_, AppState>,
    opening_cash: String,
) -> Result<ShiftView, PosErrorView> {
    let result = open_shift_impl(state.inner(), &opening_cash).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn current_shift(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<ShiftView>, PosErrorView> {
    let result = current_shift_impl(state.inner()).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn close_shift(
    app: AppHandle,
    state: State<'_, AppState>,
    actual_cash: String,
) -> Result<ShiftView, PosErrorView> {
    let result = close_shift_impl(state.inner(), &actual_cash).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn create_sale(
    app: AppHandle,
    state: State<'_, AppState>,
    request: SaleRequestView,
) -> Result<SaleOutcome, PosErrorView> {
    let result = create_sale_impl(state.inner(), &request).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    if let Ok(outcome) = &result {
        events::emit_sale(&app, outcome);
    }
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn create_sale_return(
    app: AppHandle,
    state: State<'_, AppState>,
    request: SaleReturnRequestView,
) -> Result<SaleMutationOutcome, PosErrorView> {
    let result = create_sale_return_impl(state.inner(), &request).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    if let Ok(outcome) = &result {
        events::emit_sale(
            &app,
            &SaleOutcome {
                sale: outcome.sale.clone(),
                duplicate: false,
                synced: true,
            },
        );
        events::emit_store_catalog(&app, state.inner()).await;
    }
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn pending_return(
    state: State<'_, AppState>,
    sale_id: String,
) -> Result<Option<PendingReturnView>, PosErrorView> {
    pending_return_impl(state.inner(), &sale_id)
        .await
        .map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn refresh_sale(
    app: AppHandle,
    state: State<'_, AppState>,
    sale_id: String,
) -> Result<SaleView, PosErrorView> {
    let result = refresh_sale_impl(state.inner(), &sale_id).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    if let Ok(sale) = &result {
        events::emit_sale(
            &app,
            &SaleOutcome {
                sale: sale.clone(),
                duplicate: false,
                synced: true,
            },
        );
        events::emit_store_catalog(&app, state.inner()).await;
    }
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn discard_pending_return(
    app: AppHandle,
    state: State<'_, AppState>,
    sale_id: String,
) -> Result<DiscardPendingReturnView, PosErrorView> {
    let result = discard_pending_return_impl(state.inner(), &sale_id).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    if let Ok(outcome) = &result {
        events::emit_sale(
            &app,
            &SaleOutcome {
                sale: outcome.sale.clone(),
                duplicate: false,
                synced: true,
            },
        );
        events::emit_store_catalog(&app, state.inner()).await;
    }
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn void_sale(
    app: AppHandle,
    state: State<'_, AppState>,
    client_order_id: String,
    reason: String,
) -> Result<SaleMutationOutcome, PosErrorView> {
    let result = void_sale_impl(state.inner(), &client_order_id, &reason).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    if let Ok(outcome) = &result {
        events::emit_sale(
            &app,
            &SaleOutcome {
                sale: outcome.sale.clone(),
                duplicate: false,
                synced: true,
            },
        );
        events::emit_store_catalog(&app, state.inner()).await;
    }
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn receipt(
    state: State<'_, AppState>,
    client_order_id: String,
) -> Result<ReceiptPrintView, PosErrorView> {
    receipt_impl(state.inner(), &client_order_id)
        .await
        .map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn sales(
    state: State<'_, AppState>,
    filter: Option<SalesFilterView>,
) -> Result<SalesPageView, PosErrorView> {
    sales_impl(state.inner(), filter.as_ref())
        .await
        .map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn history(
    state: State<'_, AppState>,
    filter: Option<SalesFilterView>,
) -> Result<SalesPageView, PosErrorView> {
    sales_impl(state.inner(), filter.as_ref())
        .await
        .map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn sync_status(state: State<'_, AppState>) -> Result<SyncStatusView, PosErrorView> {
    sync_status_impl(state.inner())
        .await
        .map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn sync_now(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SyncStatusView, PosErrorView> {
    let result = sync_now_impl(state.inner()).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[tauri::command]
pub async fn retry_quarantine(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SyncStatusView, PosErrorView> {
    let result = retry_quarantine_impl(state.inner()).await;
    events::emit_state(&app, state.inner());
    events::emit_auth(&app, state.inner()).await;
    events::emit_sync(&app, state.inner()).await;
    result.map_err(PosErrorView::from)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use chrono::{DateTime, Duration, SecondsFormat, TimeZone, Utc};
    use serde_json::{Value, json};
    use wiremock::matchers::{body_string_contains, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    use zeroize::Zeroizing;

    use super::*;
    use crate::api::ApiClient;
    use crate::auth::device::DeviceKey;
    use crate::auth::enroll::{
        DATABASE_FILE_NAME, DEVICE_NAME_KEY, EnrollmentMarker, EnrollmentStore,
        enrollment_complete, write_enrollment_marker,
    };
    use crate::auth::local_users::LAST_LOCAL_USER_KEY;
    use crate::auth::session::SessionManager;
    use crate::catalog::{RECEIPT_SETTINGS_KEY, STORE_SETTINGS_KEY};
    use crate::config::RuntimeConfig;
    use crate::crypto::{derive_db_key, derive_pin_key};
    use crate::db::PosDatabase;
    use crate::db::repos::SyncState;
    use crate::db::repos::auth::AuthState;
    use crate::db::repos::meta::DeviceStatus;
    use crate::db::repos::returns::PendingReturnRow;
    use crate::db::repos::sales::{LocalSale, LocalSaleItem, LocalSalePayment, SaleWrite};
    use crate::db::repos::shifts::{LocalShift, ShiftSource, ShiftStatus};
    use crate::db::repos::stock::{StockBalance, StockLocation, StockStatus};
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, seed_catalog, temp_db};
    use crate::db::repos::users::{LocalUser, UserRole};
    use crate::ipc::dto::{PinLockoutView, SaleItemRequestView, SalePaymentRequestView};
    use crate::ipc::events;
    use crate::metadata::{
        DbMeta, LockState, db_meta_path, lock_state_path, write_db_meta_atomic,
        write_lock_state_atomic,
    };

    const DEVICE_USER: &str = "device-user";
    const ACCESS_TOKEN: &str = "access-token";
    const DEVICE_ID: &str = "device-1";
    const KEY_ID: &str = "key-1";
    const PIN: &str = "123456";
    const SERVER_TIME: &str = "2026-12-09T10:05:00.000Z";
    const LOGIN_SERVER_TIME: &str = "2026-12-09T10:00:00.000Z";

    struct Fixture {
        _directory: tempfile::TempDir,
        state: AppState,
        database: PosDatabase,
    }

    impl Fixture {
        async fn shutdown(self) {
            let _ = self.state.session().lock().await;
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
            support_phone: Some("+62 812 0000 0000".to_owned()),
            support_qr: Some("https://support.example.test/qr".to_owned()),
        }
    }

    fn app_state_for(
        directory: &tempfile::TempDir,
        client: ApiClient,
        manager: SessionManager,
        config: RuntimeConfig,
    ) -> AppState {
        let pepper = Zeroizing::new([0x42; 32]);
        AppState::new(
            client,
            manager,
            EnrollmentStore::new(directory.path(), Some(pepper)),
            directory.path(),
            config,
        )
    }

    async fn fixture(server: &MockServer, unlocked: bool) -> Fixture {
        let (directory, path) = temp_db();
        let database = open_migrated(&path).await;
        Repositories::new(&database)
            .meta
            .set_device_state(Some(DEVICE_ID), Some(DeviceStatus::Active), TIMESTAMP)
            .await
            .expect("seed device meta");
        let config = runtime_config(server);
        let client = ApiClient::new(config.clone()).expect("client");
        let manager = SessionManager::new_with_clock(
            client.clone(),
            directory.path(),
            Zeroizing::new([0x42; 32]),
            Arc::new(fixed_now),
        );
        if unlocked {
            manager
                .install_test_session(database.clone(), Some(DEVICE_USER), Some(ACCESS_TOKEN))
                .await;
        }
        let state = app_state_for(&directory, client, manager, config);
        if unlocked {
            state.set_state(PosState::Online, None);
        }
        Fixture {
            _directory: directory,
            state,
            database,
        }
    }

    /// Closes the current database/session and reopens the same data directory,
    /// as a process restart would.
    async fn reopen_fixture(fixture: Fixture, server: &MockServer) -> Fixture {
        let Fixture {
            _directory,
            state,
            database,
        } = fixture;
        let _ = state.session().lock().await;
        database.close().await.expect("close database");
        drop(state);

        let path = _directory.path().join(DATABASE_FILE_NAME);
        let database = PosDatabase::open_existing(&path, &crate::db::repos::test_support::TEST_KEY)
            .await
            .expect("reopen database");
        let config = runtime_config(server);
        let client = ApiClient::new(config.clone()).expect("client");
        let manager = SessionManager::new_with_clock(
            client.clone(),
            _directory.path(),
            Zeroizing::new([0x42; 32]),
            Arc::new(fixed_now),
        );
        manager
            .install_test_session(database.clone(), Some(DEVICE_USER), Some(ACCESS_TOKEN))
            .await;
        let state = app_state_for(&_directory, client, manager, config);
        state.set_state(PosState::Online, None);
        Fixture {
            _directory,
            state,
            database,
        }
    }

    async fn empty_fixture(server: &MockServer) -> Fixture {
        let directory = tempfile::tempdir().expect("temp data dir");
        let config = runtime_config(server);
        let client = ApiClient::new(config.clone()).expect("client");
        let manager = SessionManager::new_with_clock(
            client.clone(),
            directory.path(),
            Zeroizing::new([0x42; 32]),
            Arc::new(fixed_now),
        );
        let state = app_state_for(&directory, client, manager, config);
        let database = PosDatabase::open(
            directory.path().join("unused.sqlite3").as_path(),
            &[0x42; 32],
        )
        .await
        .expect("placeholder database");
        Fixture {
            _directory: directory,
            state,
            database,
        }
    }

    async fn pin_fixture(server: &MockServer, status: DeviceStatus) -> Fixture {
        pin_fixture_with_auth(server, status, None).await
    }

    async fn pin_fixture_with_auth(
        server: &MockServer,
        status: DeviceStatus,
        auth: Option<AuthState>,
    ) -> Fixture {
        pin_fixture_with_markers(server, status, auth, true).await
    }

    async fn pin_fixture_legacy(server: &MockServer, status: DeviceStatus) -> Fixture {
        pin_fixture_with_markers(server, status, None, false).await
    }

    async fn pin_fixture_with_markers(
        server: &MockServer,
        status: DeviceStatus,
        auth: Option<AuthState>,
        write_completion: bool,
    ) -> Fixture {
        let directory = tempfile::tempdir().expect("temp data dir");
        let path = directory.path().join("pos.sqlite3");
        let pepper = Zeroizing::new([0x42; 32]);
        let meta = DbMeta::generate(&pepper).expect("db-meta");
        write_db_meta_atomic(&db_meta_path(directory.path()), &meta, &pepper)
            .expect("write db-meta");
        if write_completion {
            write_enrollment_marker(
                directory.path(),
                &EnrollmentMarker {
                    device_id: DEVICE_ID.to_owned(),
                    device_status: status.as_str().to_owned(),
                    completed_at: TIMESTAMP.to_owned(),
                },
            )
            .expect("write enrollment marker");
        }
        let pin_key = derive_pin_key(PIN, &meta).expect("pin key");
        let db_key = derive_db_key(pin_key.as_slice(), &pepper);
        let database = PosDatabase::open(&path, db_key.as_slice())
            .await
            .expect("open pin database");
        database.migrate().await.expect("migrate pin database");
        Repositories::new(&database)
            .meta
            .set_device_state(Some(DEVICE_ID), Some(status), TIMESTAMP)
            .await
            .expect("seed device meta");
        if let Some(auth) = auth {
            Repositories::new(&database)
                .auth
                .save_auth_state(&auth)
                .await
                .expect("seed auth state");
        }
        seed_device_key(&database).await;
        database.close().await.expect("close pin database");

        let config = runtime_config(server);
        let client = ApiClient::new(config.clone()).expect("client");
        let manager = SessionManager::new_with_clock(
            client.clone(),
            directory.path(),
            Zeroizing::new([0x42; 32]),
            Arc::new(fixed_now),
        );
        let state = app_state_for(&directory, client, manager, config);
        let database = PosDatabase::open(&path, db_key.as_slice())
            .await
            .expect("reopen seed handle");
        Fixture {
            _directory: directory,
            state,
            database,
        }
    }

    async fn mount_health_ok(server: &MockServer) {
        Mock::given(method("GET"))
            .and(path("/healthz"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "status": "ok",
                "time": LOGIN_SERVER_TIME,
                "version": "0.1.0"
            })))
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

    fn assert_no_secret_keys(value: &Value) {
        match value {
            Value::Object(map) => {
                for (key, nested) in map {
                    assert!(
                        !matches!(
                            key.as_str(),
                            "accessToken"
                                | "refreshToken"
                                | "offlineToken"
                                | "privateSeed"
                                | "authState"
                                | "signature"
                                | "password"
                                | "pin"
                        ),
                        "event payload leaked secret key {key}: {value}"
                    );
                    assert_no_secret_keys(nested);
                }
            }
            Value::Array(items) => {
                for item in items {
                    assert_no_secret_keys(item);
                }
            }
            _ => {}
        }
    }

    fn local_user(id: &str, name: &str, role: UserRole) -> LocalUser {
        LocalUser {
            id: id.to_owned(),
            username: id.to_owned(),
            name: name.to_owned(),
            role,
            is_active: true,
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    async fn seed_user(fixture: &Fixture, user: &LocalUser) {
        Repositories::new(&fixture.database)
            .users
            .upsert_user(user)
            .await
            .expect("seed user");
    }

    async fn select_user(fixture: &Fixture, id: &str) {
        fixture
            .state
            .session()
            .select_local_user(id)
            .await
            .expect("select user");
    }

    fn local_shift(client_id: &str, server_id: Option<&str>, user_id: &str) -> LocalShift {
        LocalShift {
            client_shift_id: client_id.to_owned(),
            server_id: server_id.map(str::to_owned),
            user_id: user_id.to_owned(),
            username: "kasir".to_owned(),
            user_name: "Budi".to_owned(),
            status: ShiftStatus::Open,
            source: ShiftSource::Online,
            opening_cash: "100000".to_owned(),
            expected_cash: None,
            actual_cash: None,
            opened_at: TIMESTAMP.to_owned(),
            opened_at_client: None,
            closed_at: None,
            closed_at_client: None,
            sync_state: if server_id.is_some() {
                SyncState::Synced
            } else {
                SyncState::Pending
            },
            sync_error_code: None,
            sync_error_message: None,
            server_received_at: server_id.map(|_| TIMESTAMP.to_owned()),
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    async fn seed_shift(fixture: &Fixture, shift: &LocalShift) {
        Repositories::new(&fixture.database)
            .shifts
            .save_shift(shift)
            .await
            .expect("seed shift");
    }

    fn shift_json(
        id: &str,
        status: &str,
        source: &str,
        expected_cash: Option<&str>,
        actual_cash: Option<&str>,
        closed_at: Option<&str>,
        closed_at_client: Option<&str>,
    ) -> Value {
        json!({
            "id": id,
            "userId": "cashier-1",
            "openingCash": "100000",
            "expectedCash": expected_cash,
            "actualCash": actual_cash,
            "openedAt": SERVER_TIME,
            "openedAtClient": null,
            "closedAt": closed_at,
            "closedAtClient": closed_at_client,
            "source": source,
            "status": status,
            "receivedAt": SERVER_TIME,
            "createdAt": TIMESTAMP,
            "updatedAt": SERVER_TIME,
            "user": {"id": "cashier-1", "username": "kasir", "name": "Budi"}
        })
    }

    async fn mount_shift(server: &MockServer, marker: &str, field: &str, shift: Value) {
        let mut data = serde_json::Map::new();
        data.insert(field.to_owned(), shift);
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains(marker))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"data": Value::Object(data)})),
            )
            .mount(server)
            .await;
    }

    async fn seed_device_key(database: &PosDatabase) {
        let key = DeviceKey::from_seed([0x42; 32], KEY_ID).expect("device key");
        let public_key = key.public_key_b64();
        let seed = key.seed_b64();
        let seed_column = concat!("private", "_seed");
        let sql = format!(
            "INSERT INTO device_keys (
                key_id, device_id, key_alg, public_key, {seed_column}, status,
                activated_at, created_at, updated_at
             ) VALUES (?1, ?2, 'ed25519', ?3, ?4, 'ACTIVE', ?5, ?5, ?5)"
        );
        database
            .connection()
            .call(move |connection| {
                connection.execute(
                    &sql,
                    rusqlite::params![KEY_ID, DEVICE_ID, public_key, seed.as_str(), TIMESTAMP],
                )?;
                Ok::<(), rusqlite::Error>(())
            })
            .await
            .expect("seed device key");
    }

    async fn seed_customer(fixture: &Fixture, customer: Customer) {
        Repositories::new(&fixture.database)
            .customers
            .upsert_customer(&customer)
            .await
            .expect("seed customer");
    }

    async fn seed_stock(fixture: &Fixture, qty: &str) {
        Repositories::new(&fixture.database)
            .stock
            .set_stock_balance(&StockBalance {
                product_id: "product-1".to_owned(),
                location: StockLocation::Store,
                qty: qty.to_owned(),
                min_qty: Some("2".to_owned()),
                status: StockStatus::Ok,
                is_negative: false,
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed stock");
    }

    fn stored_sale(
        order_id: &str,
        client_seq: i64,
        created_at: &str,
        customer_name: Option<&str>,
    ) -> (LocalSale, Vec<LocalSaleItem>, Vec<LocalSalePayment>) {
        let sale = LocalSale {
            client_order_id: order_id.to_owned(),
            server_id: None,
            invoice_no: None,
            client_seq,
            shift_id: "shift-1".to_owned(),
            user_id: "cashier-1".to_owned(),
            username: "kasir".to_owned(),
            user_name: "Budi".to_owned(),
            customer_id: None,
            customer_name: customer_name.map(str::to_owned),
            settlement: crate::db::repos::sales::SaleSettlement::Cash,
            source: crate::db::repos::sales::SaleSource::Online,
            status: crate::db::repos::sales::SaleStatus::Completed,
            subtotal: "5000".to_owned(),
            discount: "0".to_owned(),
            total_amount: "5000".to_owned(),
            refunded_amount: "0".to_owned(),
            voided_at: None,
            void_reason: None,
            returns_json: "[]".to_owned(),
            mirror_refresh_pending: false,
            signature: Some("device-signature-secret".to_owned()),
            sync_state: SyncState::Pending,
            sync_error_code: None,
            sync_error_message: None,
            client_created_at: created_at.to_owned(),
            created_at: created_at.to_owned(),
            server_received_at: None,
            updated_at: TIMESTAMP.to_owned(),
        };
        let item = LocalSaleItem {
            id: format!("{order_id}-item-1"),
            sale_id: order_id.to_owned(),
            line_no: 1,
            product_id: "product-1".to_owned(),
            product_unit_id: "unit-1".to_owned(),
            sku: "SKU-1".to_owned(),
            product_name: "Teh".to_owned(),
            unit_name: "pcs".to_owned(),
            qty: "1".to_owned(),
            qty_base: "1".to_owned(),
            unit_price: "5000".to_owned(),
            discount: "0".to_owned(),
            subtotal: "5000".to_owned(),
            server_item_id: None,
            created_at: TIMESTAMP.to_owned(),
        };
        let payment = LocalSalePayment {
            id: format!("{order_id}-payment-1"),
            sale_id: order_id.to_owned(),
            line_no: 1,
            method: crate::db::repos::sales::PaymentMethod::Cash,
            amount: "5000".to_owned(),
            cash_received: Some("5000".to_owned()),
            change: Some("0".to_owned()),
            payment_ref: None,
            paid_at: TIMESTAMP.to_owned(),
            shift_id: Some("shift-1".to_owned()),
            received_by_user_id: Some("cashier-1".to_owned()),
            created_at: TIMESTAMP.to_owned(),
        };
        (sale, vec![item], vec![payment])
    }

    async fn seed_sale(
        fixture: &Fixture,
        sale: LocalSale,
        items: Vec<LocalSaleItem>,
        payments: Vec<LocalSalePayment>,
    ) {
        Repositories::new(&fixture.database)
            .sales
            .insert_sale_with_items(&SaleWrite {
                sale,
                items,
                payments,
                movements: vec![],
                balances: vec![],
            })
            .await
            .expect("seed sale");
    }

    async fn seed_return_ready(fixture: &Fixture, order_id: &str) -> String {
        seed_catalog(&fixture.database).await;
        seed_stock(fixture, "10").await;
        seed_user(fixture, &local_user("owner-1", "Owner", UserRole::Owner)).await;
        select_user(fixture, "owner-1").await;
        seed_shift(
            fixture,
            &local_shift("shift-1", Some("server-shift-1"), "owner-1"),
        )
        .await;
        seed_return_sale(
            fixture,
            order_id,
            &[Some("server-item-1")],
            true,
            Some("server-sale-1"),
        )
        .await
    }

    async fn seed_return_sale(
        fixture: &Fixture,
        order_id: &str,
        server_item_ids: &[Option<&str>],
        with_payment: bool,
        server_id: Option<&str>,
    ) -> String {
        let client_seq = Repositories::new(&fixture.database)
            .meta
            .next_client_seq(TIMESTAMP)
            .await
            .expect("client seq");
        let (mut sale, mut items, payments) = stored_sale(order_id, client_seq, TIMESTAMP, None);
        sale.server_id = server_id.map(str::to_owned);
        sale.invoice_no = server_id.map(|_| "INV-RET-1".to_owned());
        sale.sync_state = if server_id.is_some() {
            SyncState::Synced
        } else {
            SyncState::Pending
        };
        sale.server_received_at = server_id.map(|_| TIMESTAMP.to_owned());
        items[0].server_item_id = server_item_ids
            .first()
            .and_then(|value| value.map(str::to_owned));
        while items.len() < server_item_ids.len() {
            let line_no = items.len() as i64 + 1;
            let mut item = items[0].clone();
            item.id = format!("{order_id}-item-{line_no}");
            item.line_no = line_no;
            item.server_item_id = server_item_ids
                .get(items.len())
                .and_then(|value| value.map(str::to_owned));
            items.push(item);
        }
        seed_sale(
            fixture,
            sale,
            items,
            if with_payment { payments } else { Vec::new() },
        )
        .await;
        order_id.to_owned()
    }

    fn sale_query_body(
        client_order_id: &str,
        status: &str,
        refunded_returns: Value,
        voided_at: Option<&str>,
        void_reason: Option<&str>,
    ) -> Value {
        json!({
            "id": "server-sale-1",
            "invoiceNo": "INV-RET-1",
            "clientOrderId": client_order_id,
            "receivedAt": SERVER_TIME,
            "status": status,
            "totalAmount": "5000",
            "voidedAt": voided_at,
            "voidReason": void_reason,
            "items": [
                {
                    "id": "server-item-b",
                    "productId": "product-1",
                    "productUnitId": "unit-1",
                    "qty": "1.000",
                    "qtyBase": "1.000",
                    "unitPrice": "5000",
                    "discount": "0",
                    "subtotal": "5000"
                },
                {
                    "id": "server-item-a",
                    "productId": "product-1",
                    "productUnitId": "unit-1",
                    "qty": "1.000",
                    "qtyBase": "1.000",
                    "unitPrice": "5000",
                    "discount": "0",
                    "subtotal": "5000"
                }
            ],
            "returns": refunded_returns
        })
    }

    async fn mount_sale_query(server: &MockServer, sale: Value) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Sale"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {"sale": sale}
            })))
            .mount(server)
            .await;
    }

    async fn mount_return_mutation(server: &MockServer, response: Value) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation CreateSaleReturn"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {"createSaleReturn": response}
            })))
            .mount(server)
            .await;
    }

    async fn mount_void_mutation(server: &MockServer, response: Value) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation VoidSale"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {"voidSale": response}
            })))
            .mount(server)
            .await;
    }

    async fn mount_stock_refresh(server: &MockServer) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query StockBalances"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "stockBalances": {
                        "items": [
                            {
                                "productId": "product-1",
                                "location": "STORE",
                                "qty": "8",
                                "minQty": "2",
                                "status": "OK",
                                "isNegative": false
                            },
                            {
                                "productId": "product-1",
                                "location": "WAREHOUSE",
                                "qty": "20",
                                "minQty": "2",
                                "status": "OK",
                                "isNegative": false
                            }
                        ],
                        "pageInfo": {
                            "page": 1,
                            "pageSize": 100,
                            "total": 2,
                            "totalPages": 1
                        }
                    }
                }
            })))
            .mount(server)
            .await;
    }

    fn single_sale_query_body(
        client_order_id: &str,
        status: &str,
        refunded_returns: Value,
        voided_at: Option<&str>,
        void_reason: Option<&str>,
    ) -> Value {
        json!({
            "id": "server-sale-1",
            "invoiceNo": "INV-RET-1",
            "clientOrderId": client_order_id,
            "receivedAt": SERVER_TIME,
            "status": status,
            "totalAmount": "5000",
            "voidedAt": voided_at,
            "voidReason": void_reason,
            "items": [{
                "id": "server-item-1",
                "productId": "product-1",
                "productUnitId": "unit-1",
                "qty": "1.000",
                "qtyBase": "1.000",
                "unitPrice": "5000",
                "discount": "0",
                "subtotal": "5000"
            }],
            "returns": refunded_returns
        })
    }

    fn return_summary_json() -> Value {
        json!({
            "id": "return-1",
            "returnNo": "RET-1",
            "saleId": "server-sale-1",
            "clientReturnId": null,
            "reason": "rusak",
            "totalRefund": "5000",
            "cashRefund": "5000",
            "refundMethod": "CASH",
            "refundedAt": SERVER_TIME,
            "shiftId": "server-shift-1",
            "createdAt": SERVER_TIME,
            "items": [{
                "saleItemId": "server-item-a",
                "qty": "1.000",
                "qtyBase": "1.000",
                "refundAmount": "5000"
            }]
        })
    }

    fn keyed_return_summary_json(client_return_id: &str) -> Value {
        let mut summary = return_summary_json();
        summary["clientReturnId"] = json!(client_return_id);
        summary
    }

    fn pending_payload_json(sale_id: &str, sale_item_id: &str, qty: &str, reason: &str) -> String {
        json!({
            "saleId": sale_id,
            "items": [{"saleItemId": sale_item_id, "qty": qty}],
            "reason": reason,
            "refundMethod": "CASH",
        })
        .to_string()
    }

    async fn seed_pending_return(
        fixture: &Fixture,
        sale_id: &str,
        client_return_id: &str,
        payload_json: &str,
    ) {
        Repositories::new(&fixture.database)
            .returns
            .insert_pending(&PendingReturnRow {
                sale_id: sale_id.to_owned(),
                client_return_id: client_return_id.to_owned(),
                payload_json: payload_json.to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed pending return");
    }

    async fn pending_return_key(fixture: &Fixture, sale_id: &str) -> Option<String> {
        Repositories::new(&fixture.database)
            .returns
            .load_pending(sale_id)
            .await
            .expect("load pending return")
            .map(|row| row.client_return_id)
    }

    fn return_request(client_order_id: &str, sale_item_id: &str) -> SaleReturnRequestView {
        SaleReturnRequestView {
            client_order_id: client_order_id.to_owned(),
            items: vec![crate::ipc::dto::SaleReturnItemRequestView {
                sale_item_id: sale_item_id.to_owned(),
                qty: "1".to_owned(),
            }],
            reason: "rusak".to_owned(),
            refund_method: Some(PaymentMethodView::Cash),
        }
    }

    fn sale_request() -> SaleRequestView {
        SaleRequestView {
            client_order_id: Some("018f5a2e-0000-7000-8000-000000000001".to_owned()),
            customer_id: None,
            items: vec![SaleItemRequestView {
                product_id: "product-1".to_owned(),
                product_unit_id: "unit-1".to_owned(),
                qty: "1".to_owned(),
                unit_price: "5000".to_owned(),
                discount: None,
            }],
            payments: vec![SalePaymentRequestView {
                method: PaymentMethodView::Cash,
                amount: "5000".to_owned(),
                cash_received: Some("5000".to_owned()),
                payment_ref: None,
            }],
        }
    }

    fn enrollment_body(status: &str) -> Value {
        json!({
            "data": {
                "enrollDevice": {
                    "accessToken": null,
                    "refreshToken": null,
                    "offlineToken": null,
                    "serverTime": SERVER_TIME,
                    "keySet": [{
                        "alg": "Ed25519",
                        "kid": "paseto-key-1",
                        "publicKey": "paseto-public-key"
                    }],
                    "user": {
                        "id": "user-1",
                        "username": "owner",
                        "name": "Owner",
                        "role": "OWNER",
                        "isActive": true
                    },
                    "device": {
                        "id": "device-1",
                        "name": "Kasir Depan",
                        "platform": "TAURI",
                        "status": status
                    }
                }
            }
        })
    }

    async fn mount_login(server: &MockServer) {
        Mock::given(method("GET"))
            .and(path("/auth/nonce"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "nonce": "server-nonce",
                "serverTime": LOGIN_SERVER_TIME,
                "expiresAt": "2026-12-09T10:02:00.000Z"
            })))
            .mount(server)
            .await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation Login"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "login": {
                        "accessToken": "access-after-login",
                        "refreshToken": "refresh-after-login",
                        "offlineToken": "offline-after-login",
                        "accessExpiresAt": "2026-12-09T11:00:00.000Z",
                        "refreshExpiresAt": "2026-12-10T11:00:00.000Z",
                        "offlineExpiresAt": "2026-12-12T11:00:00.000Z",
                        "graceUntil": "2026-12-19T11:00:00.000Z",
                        "serverTime": LOGIN_SERVER_TIME,
                        "keySet": [],
                        "user": {
                            "id": "user-1",
                            "username": "owner",
                            "name": "Owner",
                            "role": "OWNER",
                            "isActive": true
                        },
                        "device": {
                            "id": DEVICE_ID,
                            "name": "Kasir Depan",
                            "platform": "TAURI",
                            "status": "ACTIVE"
                        }
                    }
                }
            })))
            .mount(server)
            .await;
    }

    async fn seed_sale_cart(fixture: &Fixture) {
        seed_device_key(&fixture.database).await;
        seed_catalog(&fixture.database).await;
        seed_stock(fixture, "10").await;
        seed_user(fixture, &local_user("cashier-1", "Budi", UserRole::Cashier)).await;
        select_user(fixture, "cashier-1").await;
        seed_shift(
            fixture,
            &local_shift("shift-1", Some("server-shift-1"), "cashier-1"),
        )
        .await;
    }

    async fn seed_offline_cart(fixture: &Fixture) {
        seed_device_key(&fixture.database).await;
        seed_catalog(&fixture.database).await;
        seed_stock(fixture, "10").await;
        seed_user(fixture, &local_user("cashier-1", "Budi", UserRole::Cashier)).await;
        select_user(fixture, "cashier-1").await;
        let shift = local_shift("offline-shift-1", None, "cashier-1");
        Repositories::new(&fixture.database)
            .shifts
            .open_local_shift(&shift)
            .await
            .expect("seed offline shift");
    }

    async fn install_offline_window(fixture: &Fixture) {
        let now = Utc::now();
        fixture
            .state
            .session()
            .install_test_offline_window(
                &(now + Duration::hours(1)).to_rfc3339(),
                &(now + Duration::days(1)).to_rfc3339(),
            )
            .await;
    }

    async fn fill_queue(fixture: &Fixture, target: i64) {
        let pending = Repositories::new(&fixture.database)
            .outbox
            .pending_count()
            .await
            .expect("pending");
        let needed = target - pending;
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
                        rusqlite::params![format!("filler-{target}-{index}"), TIMESTAMP],
                    )?;
                }
                transaction.commit()
            })
            .await
            .expect("fill queue");
    }

    fn electronic_request() -> SaleRequestView {
        let mut request = sale_request();
        request.payments = vec![SalePaymentRequestView {
            method: PaymentMethodView::Qris,
            amount: "5000".to_owned(),
            cash_received: None,
            payment_ref: Some("qris-ref".to_owned()),
        }];
        request
    }

    fn sale_response() -> Value {
        json!({
            "duplicate": false,
            "sale": {
                "id": "server-sale-1",
                "invoiceNo": "INV-1",
                "clientOrderId": null,
                "clientSeq": null,
                "subtotal": "5000",
                "discount": "0",
                "totalAmount": "5000",
                "settlementMethod": "QRIS",
                "source": "ONLINE",
                "status": "COMPLETED",
                "receivedAt": SERVER_TIME,
                "createdAt": SERVER_TIME
            }
        })
    }

    async fn mount_sale_success(server: &MockServer) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation CreateSale"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {"createSale": sale_response()}
            })))
            .mount(server)
            .await;
    }

    async fn mount_graphql_error(server: &MockServer, marker: &str, code: &str) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains(marker))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": null,
                "errors": [{
                    "message": "server menolak permintaan",
                    "extensions": {"code": code}
                }]
            })))
            .mount(server)
            .await;
    }

    async fn mount_graphql_status(server: &MockServer, marker: &str, status: u16) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains(marker))
            .respond_with(ResponseTemplate::new(status))
            .mount(server)
            .await;
    }

    async fn mount_me_active(server: &MockServer) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Me"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "me": {
                        "id": DEVICE_USER,
                        "username": "perangkat",
                        "name": "Akun Perangkat",
                        "role": "OWNER",
                        "isActive": true
                    }
                }
            })))
            .mount(server)
            .await;
    }

    async fn mount_me_inactive(server: &MockServer) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Me"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "me": {
                        "id": DEVICE_USER,
                        "username": "perangkat",
                        "name": "Akun Perangkat",
                        "role": "OWNER",
                        "isActive": false
                    }
                }
            })))
            .mount(server)
            .await;
    }

    fn customer_json() -> Value {
        json!({
            "data": {
                "createCustomer": {
                    "id": "customer-9",
                    "name": "Sari",
                    "phone": "0811000111",
                    "address": "Jl. Mawar 1",
                    "notes": null,
                    "isActive": true,
                    "outstandingReceivable": "0",
                    "createdAt": SERVER_TIME,
                    "updatedAt": SERVER_TIME
                }
            }
        })
    }

    #[tokio::test]
    async fn bootstrap_locked_reports_enrollment_and_support_contacts() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, false).await;

        let bootstrap = bootstrap_impl(&fixture.state)
            .await
            .expect("locked bootstrap");

        assert_eq!(bootstrap.state.pos_state, events::PosStateView::Enrollment);
        assert_eq!(bootstrap.connection, ConnectionState::Locked);
        assert!(bootstrap.session.is_none());
        assert!(!bootstrap.auth.unlocked);
        assert!(bootstrap.users.is_empty());
        assert!(bootstrap.device_name.is_none());
        assert!(!bootstrap.enrollment_reset_available);
        assert!(!bootstrap.enrollment_reconcile_required);
        assert_eq!(bootstrap.sync.pending, 0);
        assert_eq!(
            bootstrap.support_phone.as_deref(),
            Some("+62 812 0000 0000")
        );
        assert_eq!(
            bootstrap.support_qr.as_deref(),
            Some("https://support.example.test/qr")
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn bootstrap_unlocked_reports_session_users_device_name_and_local_sync() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let repositories = Repositories::new(&fixture.database);
        repositories
            .settings
            .set(DEVICE_NAME_KEY, "Kasir Depan", TIMESTAMP)
            .await
            .expect("seed device name");
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        seed_user(
            &fixture,
            &local_user("warehouse-1", "Gudang", UserRole::Warehouse),
        )
        .await;
        select_user(&fixture, "cashier-1").await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "cashier-1"),
        )
        .await;
        repositories
            .outbox
            .insert_outbox_item(&crate::db::repos::outbox::NewOutboxItem {
                item_type: crate::db::repos::outbox::SyncItemType::Sale,
                item_id: "sale-queued".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed queued sale");

        let bootstrap = bootstrap_impl(&fixture.state)
            .await
            .expect("unlocked bootstrap");

        assert_eq!(bootstrap.state.pos_state, events::PosStateView::Online);
        assert_eq!(bootstrap.connection, ConnectionState::Online);
        assert!(bootstrap.auth.unlocked);
        assert!(bootstrap.auth.has_access);
        assert_eq!(bootstrap.device_name.as_deref(), Some("Kasir Depan"));
        assert_eq!(
            bootstrap.device_status,
            Some(crate::ipc::dto::DeviceStatus::Active)
        );
        let session = bootstrap.session.expect("selected session");
        assert_eq!(session.user.id, "cashier-1");
        assert_eq!(session.shift.expect("open shift").id, "shift-1");
        assert_eq!(
            bootstrap.users.len(),
            1,
            "warehouse users are not sales users"
        );
        assert_eq!(bootstrap.users[0].id, "cashier-1");
        assert_eq!(bootstrap.sync.pending, 1);
        assert_eq!(
            bootstrap.sync.device_status,
            Some(crate::ipc::dto::DeviceStatus::Active)
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn pos_users_falls_back_to_the_local_mirror_when_offline() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        fixture.state.set_state(PosState::Offline, None);
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        seed_user(
            &fixture,
            &local_user("warehouse-1", "Gudang", UserRole::Warehouse),
        )
        .await;

        let users = pos_users_impl(&fixture.state).await.expect("local users");

        assert_eq!(users.len(), 1);
        assert_eq!(users[0].id, "cashier-1");
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "offline user listing must not call the API"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn products_maps_the_local_catalog_units_and_store_stock() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_catalog(&fixture.database).await;
        seed_stock(&fixture, "7").await;

        let products = products_impl(&fixture.state, None, None, None)
            .await
            .expect("products");

        assert_eq!(products.len(), 1);
        let product = &products[0];
        assert_eq!(product.id, "product-1");
        assert_eq!(product.sku, "SKU-1");
        assert_eq!(product.name, "Teh");
        assert_eq!(product.category_name, "Minuman");
        assert_eq!(product.stock, "7");
        assert_eq!(product.units.len(), 1);
        assert_eq!(product.units[0].id, "unit-1");
        assert_eq!(product.units[0].selling_price, "5000");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn customers_lists_the_local_mirror() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_customer(
            &fixture,
            Customer {
                id: "customer-1".to_owned(),
                name: "Sari".to_owned(),
                phone: Some("0811000111".to_owned()),
                address: None,
                notes: None,
                is_active: true,
                outstanding_receivable: "0".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            },
        )
        .await;

        let customers = customers_impl(&fixture.state, Some("sari"), None, None)
            .await
            .expect("customers");

        assert_eq!(customers.len(), 1);
        assert_eq!(customers[0].id, "customer-1");
        assert_eq!(customers[0].name, "Sari");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn create_customer_round_trips_through_the_api_and_local_mirror() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation CreateCustomer"))
            .respond_with(ResponseTemplate::new(200).set_body_json(customer_json()))
            .mount(&server)
            .await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;

        let input = CustomerInputView {
            name: "Sari".to_owned(),
            phone: Some("0811000111".to_owned()),
            address: Some("Jl. Mawar 1".to_owned()),
            notes: None,
        };
        let customer = create_customer_impl(&fixture.state, &input)
            .await
            .expect("create customer");

        assert_eq!(customer.id, "customer-9");
        assert_eq!(customer.name, "Sari");
        assert!(customer.is_active);
        assert_eq!(customer.created_at, SERVER_TIME);

        let stored = Repositories::new(&fixture.database)
            .customers
            .get_customer("customer-9")
            .await
            .expect("get customer")
            .expect("local mirror");
        assert_eq!(stored.name, "Sari");
        assert_eq!(stored.phone.as_deref(), Some("0811000111"));

        let requests = server.received_requests().await.expect("requests");
        let request = requests
            .iter()
            .find(|request| String::from_utf8_lossy(&request.body).contains("CreateCustomer"))
            .expect("create customer request");
        assert_eq!(
            request
                .headers
                .get("x-acting-user-id")
                .expect("acting user header"),
            "cashier-1"
        );
        let body: Value = serde_json::from_slice(&request.body).expect("request body");
        let mut fields: Vec<&str> = body
            .pointer("/variables/input")
            .and_then(Value::as_object)
            .expect("customer input")
            .keys()
            .map(String::as_str)
            .collect();
        fields.sort_unstable();
        assert_eq!(
            fields,
            ["address", "clientRequestId", "name", "notes", "phone"]
        );
        assert!(
            body.pointer("/variables/input/clientRequestId")
                .is_some_and(Value::is_null)
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn update_settings_stores_only_local_preferences() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let repositories = Repositories::new(&fixture.database);
        let server_receipt = json!({
            "paperSize": "MM80",
            "showPrice": true,
            "footerText": "Terima kasih",
            "autoPrint": false,
            "updatedAt": SERVER_TIME
        })
        .to_string();
        repositories
            .settings
            .set(RECEIPT_SETTINGS_KEY, &server_receipt, TIMESTAMP)
            .await
            .expect("seed server receipt settings");

        let settings = update_settings_impl(
            &fixture.state,
            &LocalSettingsUpdateView {
                paper_size: Some(PaperSize::Mm58),
                auto_print: Some(true),
                theme: Some(Theme::Dark),
                text_scale: Some(TextScale::Large),
            },
        )
        .await
        .expect("update settings");

        assert_eq!(settings.paper_size, PaperSize::Mm58);
        assert!(settings.auto_print);
        assert_eq!(settings.theme, Theme::Dark);
        assert_eq!(settings.text_scale, TextScale::Large);

        let loaded = local_settings_impl(&fixture.state)
            .await
            .expect("load settings after the update");
        assert_eq!(
            loaded, settings,
            "a fresh read must return the stored values"
        );

        assert_eq!(
            repositories
                .settings
                .get(LOCAL_PAPER_SIZE_KEY)
                .await
                .expect("local paper"),
            Some("MM58".to_owned())
        );
        assert_eq!(
            repositories
                .settings
                .get(LOCAL_AUTO_PRINT_KEY)
                .await
                .expect("local auto print"),
            Some("true".to_owned())
        );
        assert_eq!(
            repositories
                .settings
                .get(LOCAL_THEME_KEY)
                .await
                .expect("local theme"),
            Some("DARK".to_owned())
        );
        assert_eq!(
            repositories
                .settings
                .get(LOCAL_TEXT_SCALE_KEY)
                .await
                .expect("local text scale"),
            Some("LARGE".to_owned())
        );
        assert_eq!(
            repositories
                .settings
                .get(RECEIPT_SETTINGS_KEY)
                .await
                .expect("server receipt settings"),
            Some(server_receipt),
            "local preferences must not rewrite the cached server document"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn bootstrap_defaults_pin_lockout_without_persisted_state() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, false).await;

        let bootstrap = bootstrap_impl(&fixture.state)
            .await
            .expect("bootstrap without lock state");

        assert_eq!(bootstrap.pin_lockout, PinLockoutView::default());
        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn bootstrap_defaults_pin_lockout_for_invalid_state() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, false).await;
        std::fs::write(
            lock_state_path(fixture._directory.path()),
            br#"{"failed_attempts":10,"locked_until":null,"mac_b64":"invalid"}"#,
        )
        .expect("write invalid lock state");

        let bootstrap = bootstrap_impl(&fixture.state)
            .await
            .expect("bootstrap with invalid lock state");

        assert_eq!(bootstrap.pin_lockout, PinLockoutView::default());
        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn bootstrap_reports_five_failures_and_locked_until() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, false).await;
        let pepper = Zeroizing::new([0x42; 32]);
        let locked_until = fixed_now() + Duration::minutes(5);
        let mut lock_state = LockState {
            failed_attempts: 5,
            locked_until: Some(locked_until),
            mac_b64: String::new(),
        };
        lock_state.sign_mac(&pepper).expect("sign lock state");
        write_lock_state_atomic(
            &lock_state_path(fixture._directory.path()),
            &lock_state,
            &pepper,
        )
        .expect("write lock state");

        let bootstrap = bootstrap_impl(&fixture.state)
            .await
            .expect("bootstrap with lockout");

        assert_eq!(bootstrap.pin_lockout.failed_attempts, 5);
        assert_eq!(bootstrap.pin_lockout.attempts_remaining, 5);
        assert!(!bootstrap.pin_lockout.support_required);
        assert_eq!(
            bootstrap.pin_lockout.locked_until,
            Some(locked_until.to_rfc3339_opts(SecondsFormat::Millis, true))
        );
        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn bootstrap_reports_support_after_ten_failures() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, false).await;
        let pepper = Zeroizing::new([0x42; 32]);
        let mut lock_state = LockState {
            failed_attempts: 10,
            locked_until: None,
            mac_b64: String::new(),
        };
        lock_state.sign_mac(&pepper).expect("sign lock state");
        write_lock_state_atomic(
            &lock_state_path(fixture._directory.path()),
            &lock_state,
            &pepper,
        )
        .expect("write lock state");

        let bootstrap = bootstrap_impl(&fixture.state)
            .await
            .expect("bootstrap with support lock");

        assert_eq!(bootstrap.pin_lockout.failed_attempts, 10);
        assert_eq!(bootstrap.pin_lockout.attempts_remaining, 0);
        assert!(bootstrap.pin_lockout.support_required);
        assert!(bootstrap.pin_lockout.locked_until.is_none());
        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn current_shift_reads_the_local_mirror_when_offline() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        fixture.state.set_state(PosState::Offline, None);
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "cashier-1"),
        )
        .await;

        let shift = current_shift_impl(&fixture.state)
            .await
            .expect("current shift")
            .expect("open shift");

        assert_eq!(shift.id, "shift-1");
        assert_eq!(shift.server_id.as_deref(), Some("server-shift-1"));
        assert_eq!(shift.user_name, "Budi");
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "offline shift reads must stay local"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn open_shift_command_uses_the_selected_cashier() {
        let server = MockServer::start().await;
        mount_shift(
            &server,
            "mutation OpenShift",
            "openShift",
            shift_json(
                "shift-1",
                "OPEN",
                "ONLINE",
                Some("100000"),
                None,
                None,
                None,
            ),
        )
        .await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;

        let view = open_shift_impl(&fixture.state, "100000")
            .await
            .expect("open shift");

        assert_eq!(view.id, "shift-1");
        assert_eq!(view.user_id, "cashier-1");
        assert_eq!(view.status, crate::ipc::dto::ShiftStatus::Open);
        assert_eq!(view.source, crate::ipc::dto::ShiftSource::Online);

        let requests = server.received_requests().await.expect("requests");
        let request = requests
            .iter()
            .find(|request| String::from_utf8_lossy(&request.body).contains("OpenShift"))
            .expect("open shift request");
        assert_eq!(
            request
                .headers
                .get("x-acting-user-id")
                .expect("acting header"),
            DEVICE_USER
        );
        let body: Value = serde_json::from_slice(&request.body).expect("request body");
        assert_eq!(body["variables"]["input"]["userId"], "cashier-1");
        assert_eq!(body["variables"]["input"]["openingCash"], "100000");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn close_shift_command_closes_the_selected_users_local_shift() {
        let server = MockServer::start().await;
        mount_shift(
            &server,
            "mutation CloseShift",
            "closeShift",
            shift_json(
                "server-shift-1",
                "CLOSED",
                "ONLINE",
                Some("250000"),
                Some("249000"),
                Some(SERVER_TIME),
                Some("2026-12-09T10:00:00.000Z"),
            ),
        )
        .await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "cashier-1"),
        )
        .await;

        let view = close_shift_impl(&fixture.state, "249000")
            .await
            .expect("close shift");

        assert_eq!(view.id, "shift-1");
        assert_eq!(view.status, crate::ipc::dto::ShiftStatus::Closed);
        assert_eq!(view.expected_cash.as_deref(), Some("250000"));
        assert_eq!(view.actual_cash.as_deref(), Some("249000"));
        assert_eq!(view.difference.as_deref(), Some("-1000"));

        let requests = server.received_requests().await.expect("requests");
        let request = requests
            .iter()
            .find(|request| String::from_utf8_lossy(&request.body).contains("CloseShift"))
            .expect("close shift request");
        assert_eq!(
            request
                .headers
                .get("x-acting-user-id")
                .expect("acting header"),
            "cashier-1"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn offline_open_shift_routes_to_the_local_shift_without_an_api_attempt() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;
        fixture.state.set_state(PosState::Offline, None);

        let view = open_shift_impl(&fixture.state, "100000")
            .await
            .expect("offline open shift");

        let parsed = uuid::Uuid::parse_str(&view.id).expect("client shift uuid");
        assert_eq!(parsed.get_version_num(), 7);
        assert_eq!(view.server_id, None);
        assert_eq!(view.source, crate::ipc::dto::ShiftSource::Offline);
        assert_eq!(view.sync_state, crate::ipc::dto::SyncState::Pending);
        let repositories = Repositories::new(&fixture.database);
        let queue = repositories.outbox.list_pending(10).await.expect("queue");
        assert_eq!(queue.len(), 1);
        assert_eq!(
            queue[0].item_type,
            crate::db::repos::outbox::SyncItemType::Shift
        );
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "OFFLINE open must not attempt the API"
        );

        let repeat = open_shift_impl(&fixture.state, "100000")
            .await
            .expect_err("duplicate offline open");
        assert_eq!(repeat.code, crate::api::error::CONFLICT);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn offline_close_shift_routes_to_the_local_close_without_an_api_attempt() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_offline_cart(&fixture).await;
        fixture.state.set_state(PosState::Offline, None);

        let view = close_shift_impl(&fixture.state, "100000")
            .await
            .expect("offline close shift");

        assert_eq!(view.id, "offline-shift-1");
        assert_eq!(view.status, crate::ipc::dto::ShiftStatus::Closed);
        assert_eq!(view.expected_cash.as_deref(), Some("100000"));
        assert_eq!(view.actual_cash.as_deref(), Some("100000"));
        assert_eq!(view.sync_state, crate::ipc::dto::SyncState::Pending);
        let repositories = Repositories::new(&fixture.database);
        let queue = repositories.outbox.list_pending(10).await.expect("queue");
        assert!(queue.iter().any(|item| {
            item.item_type == crate::db::repos::outbox::SyncItemType::Shift
                && item.item_id == "offline-shift-1"
        }));
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "OFFLINE close must not attempt the API"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn offline_sale_routes_to_the_local_engine_without_an_api_attempt() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_offline_cart(&fixture).await;
        install_offline_window(&fixture).await;
        fixture.state.set_state(PosState::Offline, None);

        let outcome = create_sale_impl(&fixture.state, &sale_request())
            .await
            .expect("offline cash sale");

        assert!(!outcome.synced);
        assert!(!outcome.duplicate);
        assert_eq!(outcome.sale.source, crate::ipc::dto::SaleSource::Offline);
        assert_eq!(outcome.sale.sync_state, crate::ipc::dto::SyncState::Pending);
        assert_eq!(outcome.sale.shift_id, "offline-shift-1");
        let repositories = Repositories::new(&fixture.database);
        assert_eq!(
            repositories
                .stock
                .get_stock_balance("product-1", StockLocation::Store)
                .await
                .expect("stock")
                .expect("balance")
                .qty,
            "9"
        );
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            2,
            "shift + sale are queued"
        );
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "OFFLINE sale must not attempt the API"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn grace_sale_routes_to_the_local_engine_and_keeps_the_grace_source() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_offline_cart(&fixture).await;
        install_offline_window(&fixture).await;
        fixture.state.set_state(PosState::Grace, None);

        let outcome = create_sale_impl(&fixture.state, &sale_request())
            .await
            .expect("grace cash sale");

        assert_eq!(outcome.sale.source, crate::ipc::dto::SaleSource::Grace);
        assert!(!outcome.synced);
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
    async fn blocked_states_reject_shift_commands_before_any_write() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;
        fixture.state.set_state(PosState::HardLock, None);

        let open = open_shift_impl(&fixture.state, "100000")
            .await
            .expect_err("hard-locked open");
        assert_eq!(open.code, crate::error::SHIFT_BLOCKED);
        let close = close_shift_impl(&fixture.state, "100000")
            .await
            .expect_err("hard-locked close");
        assert_eq!(close.code, crate::error::SHIFT_BLOCKED);

        let repositories = Repositories::new(&fixture.database);
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            0
        );
        assert!(
            repositories
                .shifts
                .current_shift("cashier-1")
                .await
                .expect("current shift")
                .is_none()
        );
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
    async fn local_cashier_disabled_error_deactivates_without_the_me_preflight() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let user = local_user("cashier-1", "Budi", UserRole::Cashier);
        seed_user(&fixture, &user).await;
        select_user(&fixture, "cashier-1").await;
        fixture.state.set_state(PosState::Offline, None);

        let error = map_local_cashier_error(
            &fixture.state,
            &user,
            PosError::new(USER_DISABLED, "the selected local user is disabled"),
        )
        .await;

        assert_eq!(error.code, USER_DISABLED);
        let repositories = Repositories::new(&fixture.database);
        let stored = repositories
            .users
            .find_user("cashier-1")
            .await
            .expect("find user")
            .expect("user row");
        assert!(!stored.is_active, "the disabled cashier is deactivated");
        assert_eq!(
            repositories
                .settings
                .get(crate::auth::local_users::LAST_LOCAL_USER_KEY)
                .await
                .expect("selection"),
            None,
            "the disabled cashier selection is cleared"
        );
        assert_eq!(
            fixture.state.pos_state(),
            PosState::Offline,
            "a local cashier error must not block the device"
        );
        assert!(fixture.state.auth_view().await.has_access);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "no Me preflight for a local cashier error"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn sync_status_exposes_queue_warning_and_blocked_flags() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        fill_queue(&fixture, 500).await;

        let status = sync_status_impl(&fixture.state).await.expect("sync status");
        assert_eq!(status.pending, 500);
        assert!(status.queue_warning);
        assert!(!status.queue_blocked);

        fill_queue(&fixture, 10_000).await;
        let blocked = sync_status_impl(&fixture.state)
            .await
            .expect("blocked status");
        assert_eq!(blocked.pending, 10_000);
        assert!(blocked.queue_warning);
        assert!(blocked.queue_blocked);

        let bootstrap = bootstrap_impl(&fixture.state).await.expect("bootstrap");
        assert!(bootstrap.sync.queue_warning);
        assert!(bootstrap.sync.queue_blocked);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn close_shift_with_pending_sales_stays_local_and_includes_them_in_expected_cash() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "cashier-1"),
        )
        .await;
        let (sale, items, payments) = stored_sale("sale-1", 1, "2026-12-09T10:00:00.000Z", None);
        seed_sale(&fixture, sale, items, payments).await;
        Repositories::new(&fixture.database)
            .outbox
            .insert_outbox_item(&crate::db::repos::outbox::NewOutboxItem {
                item_type: crate::db::repos::outbox::SyncItemType::Sale,
                item_id: "sale-1".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("queue pending sale");

        let view = close_shift_impl(&fixture.state, "105000")
            .await
            .expect("local close with pending sales");

        assert_eq!(
            view.expected_cash.as_deref(),
            Some("105000"),
            "opening 100000 + the queued CASH sale 5000"
        );
        assert_eq!(view.actual_cash.as_deref(), Some("105000"));
        assert_eq!(view.sync_state, crate::ipc::dto::SyncState::Pending);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "a shift with pending local sales must not call closeShift"
        );
        let repositories = Repositories::new(&fixture.database);
        let queue = repositories.outbox.list_pending(10).await.expect("queue");
        assert!(queue.iter().any(|item| {
            item.item_type == crate::db::repos::outbox::SyncItemType::Shift
                && item.item_id == "shift-1"
        }));
        assert!(queue.iter().any(|item| {
            item.item_type == crate::db::repos::outbox::SyncItemType::Sale
                && item.item_id == "sale-1"
        }));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn shift_commands_require_a_selected_user() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;

        for error in [
            open_shift_impl(&fixture.state, "100000")
                .await
                .expect_err("open without user"),
            current_shift_impl(&fixture.state)
                .await
                .expect_err("current without user"),
            close_shift_impl(&fixture.state, "100000")
                .await
                .expect_err("close without user"),
        ] {
            assert_eq!(error.code, AUTH_REQUIRED);
        }

        fixture.shutdown().await;
    }

    #[test]
    fn sale_request_mapping_keeps_webview_fields_and_never_identity() {
        let request = sale_request_from_view(&sale_request());

        assert_eq!(
            request.client_order_id.as_deref(),
            Some("018f5a2e-0000-7000-8000-000000000001")
        );
        assert_eq!(request.items.len(), 1);
        assert_eq!(request.items[0].product_id, "product-1");
        assert_eq!(request.items[0].product_unit_id, "unit-1");
        assert_eq!(request.items[0].qty, "1");
        assert_eq!(request.items[0].unit_price, "5000");
        assert_eq!(request.items[0].discount, None);
        assert_eq!(request.payments.len(), 1);
        assert_eq!(
            request.payments[0].method,
            crate::db::repos::sales::PaymentMethod::Cash
        );
        assert_eq!(request.payments[0].amount, "5000");
        assert_eq!(request.payments[0].cash_received.as_deref(), Some("5000"));
    }

    #[tokio::test]
    async fn sale_network_failure_queues_locally_and_takes_the_terminal_offline() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation CreateSale"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&server)
            .await;
        let fixture = fixture(&server, true).await;
        seed_device_key(&fixture.database).await;
        seed_catalog(&fixture.database).await;
        seed_stock(&fixture, "10").await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "cashier-1"),
        )
        .await;

        let outcome = create_sale_impl(&fixture.state, &sale_request())
            .await
            .expect("local-first sale survives the network failure");

        assert!(!outcome.synced);
        assert!(!outcome.duplicate);
        assert_eq!(outcome.sale.total_amount, "5000");
        assert_eq!(fixture.state.pos_state(), PosState::Offline);
        assert_eq!(
            Repositories::new(&fixture.database)
                .outbox
                .pending_count()
                .await
                .expect("pending"),
            1
        );

        let event = events::sale_event(&outcome);
        let json = serde_json::to_value(&event).expect("sale event json");
        assert_eq!(json["synced"], false);
        assert_eq!(json["sale"]["totalAmount"], "5000");
        assert!(json.get("signature").is_none());

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn receipt_returns_the_receipt_and_print_document() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let repositories = Repositories::new(&fixture.database);
        repositories
            .settings
            .set_many(
                &[
                    (
                        STORE_SETTINGS_KEY,
                        r#"{"storeName":"Toko Jojo","tagline":null,"address":null,"city":null,"phone":null,"npwp":null,"defaultLocation":"STORE","lowStockGuidance":null,"updatedAt":"2026-12-09T00:00:00.000Z"}"#,
                    ),
                    (
                        RECEIPT_SETTINGS_KEY,
                        r#"{"paperSize":"MM58","showPrice":true,"footerText":"Terima kasih","autoPrint":false,"updatedAt":"2026-12-09T00:00:00.000Z"}"#,
                    ),
                ],
                TIMESTAMP,
            )
            .await
            .expect("seed settings");
        let (sale, items, payments) = stored_sale("sale-1", 7, "2026-12-09T10:00:00.000Z", None);
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "cashier-1"),
        )
        .await;
        seed_sale(&fixture, sale, items, payments).await;

        let view = receipt_impl(&fixture.state, "sale-1")
            .await
            .expect("receipt");

        assert_eq!(view.receipt.local_no, "POS-7");
        assert_eq!(view.receipt.total_amount, "5000");
        assert_eq!(view.document.paper_size, PaperSize::Mm58);
        assert!(view.document.text.contains("POS-7"));
        assert!(view.document.html.starts_with("<!DOCTYPE html>"));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn sales_history_returns_paged_views_with_items_and_payments() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "cashier-1"),
        )
        .await;
        let (first, first_items, first_payments) =
            stored_sale("sale-1", 1, "2026-12-09T09:00:00.000Z", Some("Sari"));
        seed_sale(&fixture, first, first_items, first_payments).await;
        let (second, second_items, second_payments) =
            stored_sale("sale-2", 2, "2026-12-09T10:00:00.000Z", Some("Budi"));
        seed_sale(&fixture, second, second_items, second_payments).await;

        let page = sales_impl(&fixture.state, None).await.expect("history");

        assert_eq!(page.total, 2);
        assert_eq!(page.items.len(), 2);
        assert_eq!(page.items[0].client_order_id, "sale-2");
        assert_eq!(page.items[0].items.len(), 1);
        assert_eq!(page.items[0].payments.len(), 1);

        let filtered = sales_impl(
            &fixture.state,
            Some(&SalesFilterView {
                search: Some("sari".to_owned()),
                from: None,
                to: None,
                limit: Some(1),
                offset: Some(0),
            }),
        )
        .await
        .expect("filtered history");
        assert_eq!(filtered.total, 1);
        assert_eq!(filtered.items[0].client_order_id, "sale-1");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn sync_status_reports_queue_and_batch_counts() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let repositories = Repositories::new(&fixture.database);
        repositories
            .outbox
            .insert_outbox_item(&crate::db::repos::outbox::NewOutboxItem {
                item_type: crate::db::repos::outbox::SyncItemType::Sale,
                item_id: "sale-pending".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("queue pending sale");
        repositories
            .outbox
            .insert_outbox_item(&crate::db::repos::outbox::NewOutboxItem {
                item_type: crate::db::repos::outbox::SyncItemType::Sale,
                item_id: "sale-quarantined".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("queue quarantined sale");
        repositories
            .outbox
            .insert_outbox_item(&crate::db::repos::outbox::NewOutboxItem {
                item_type: crate::db::repos::outbox::SyncItemType::Sale,
                item_id: "sale-rejected".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("queue rejected sale");
        fixture
            .database
            .connection()
            .call(|connection| {
                connection.execute(
                    "UPDATE sync_queue
                     SET status = 'QUARANTINED', last_error_message = 'stok tidak cocok'
                     WHERE item_id = 'sale-quarantined'",
                    [],
                )?;
                connection.execute(
                    "UPDATE sync_queue
                     SET status = 'QUARANTINED', last_error_message = 'ditolak'
                     WHERE item_id = 'sale-rejected'",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO sync_batches (
                        client_batch_id, batch_hash, payload_json, order_count,
                        shift_count, status, created_at, updated_at
                     ) VALUES ('batch-1', 'hash', '{}', 2, 0, 'COMPLETED', ?1, ?1)",
                    rusqlite::params![TIMESTAMP],
                )?;
                for (item_id, status) in
                    [("sale-accepted", "ACCEPTED"), ("sale-rejected", "REJECTED")]
                {
                    connection.execute(
                        "INSERT INTO sync_batch_items (
                            batch_id, item_type, item_id, status, quarantined,
                            created_at, updated_at
                         ) VALUES ('batch-1', 'SALE', ?1, ?2, 0, ?3, ?3)",
                        rusqlite::params![item_id, status, TIMESTAMP],
                    )?;
                }
                connection.execute(
                    "UPDATE meta SET last_sync_at = ?1 WHERE id = 1",
                    rusqlite::params![SERVER_TIME],
                )?;
                Ok::<(), rusqlite::Error>(())
            })
            .await
            .expect("seed sync status");

        let status = sync_status_impl(&fixture.state).await.expect("sync status");

        assert_eq!(status.connection, ConnectionState::Online);
        assert_eq!(status.pending, 1);
        assert_eq!(status.accepted, 1);
        assert_eq!(status.rejected, 1);
        assert_eq!(status.last_sync_at.as_deref(), Some(SERVER_TIME));
        assert_eq!(status.quarantine.len(), 2);
        assert!(
            status
                .quarantine
                .iter()
                .any(|issue| issue.item_id == "sale-quarantined"
                    && issue.reason == "stok tidak cocok")
        );
        assert_eq!(status.rejected_items.len(), 1);
        assert_eq!(
            status.device_status,
            Some(crate::ipc::dto::DeviceStatus::Active)
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn sync_actions_are_wired_without_fake_connectivity() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;

        fixture
            .state
            .set_state(PosState::Lock, Some("terminal locked"));
        let status = sync_now_impl(&fixture.state)
            .await
            .expect("a locked sync_now returns the live status");
        assert_eq!(status.connection, ConnectionState::Locked);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn retry_quarantine_resets_rows_and_returns_the_live_status() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let repositories = Repositories::new(&fixture.database);
        repositories
            .outbox
            .insert_outbox_item(&crate::db::repos::outbox::NewOutboxItem {
                item_type: crate::db::repos::outbox::SyncItemType::Sale,
                item_id: "sale-quarantined".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("queue row");
        fixture
            .database
            .connection()
            .call(|connection| {
                connection.execute(
                    "UPDATE sync_queue SET status = 'QUARANTINED'
                     WHERE item_id = 'sale-quarantined'",
                    [],
                )?;
                Ok::<(), rusqlite::Error>(())
            })
            .await
            .expect("quarantine row");

        let status = retry_quarantine_impl(&fixture.state)
            .await
            .expect("retry quarantine");
        assert_eq!(status.pending, 1);
        let queue = Repositories::new(&fixture.database)
            .outbox
            .list_pending(10)
            .await
            .expect("pending queue");
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].attempts, 0);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn errors_keep_pos_error_codes_across_the_ipc_boundary() {
        let server = MockServer::start().await;
        let locked = fixture(&server, false).await;
        let error = products_impl(&locked.state, None, None, None)
            .await
            .expect_err("locked catalog");
        assert_eq!(PosErrorView::from(error).code, SESSION_LOCKED);
        locked.shutdown().await;

        let fixture = fixture(&server, true).await;
        let error = create_customer_impl(
            &fixture.state,
            &CustomerInputView {
                name: "Sari".to_owned(),
                phone: None,
                address: None,
                notes: None,
            },
        )
        .await
        .expect_err("create customer without a selected user");
        assert_eq!(PosErrorView::from(error).code, AUTH_REQUIRED);
        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn enroll_returns_the_device_status_and_updates_the_terminal_state() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation EnrollDevice"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "enrollDevice": {
                        "accessToken": null,
                        "refreshToken": null,
                        "offlineToken": null,
                        "serverTime": SERVER_TIME,
                        "keySet": [{
                            "alg": "Ed25519",
                            "kid": "paseto-key-1",
                            "publicKey": "paseto-public-key"
                        }],
                        "user": {
                            "id": "user-1",
                            "username": "owner",
                            "name": "Owner",
                            "role": "OWNER",
                            "isActive": true
                        },
                        "device": {
                            "id": "device-1",
                            "name": "Kasir Depan",
                            "platform": "TAURI",
                            "status": "PENDING"
                        }
                    }
                }
            })))
            .mount(&server)
            .await;
        let fixture = empty_fixture(&server).await;

        let enrollment = enroll_impl(&fixture.state, "owner", "admin-password", "123456")
            .await
            .expect("enrollment");

        assert_eq!(enrollment.device_id, "device-1");
        assert_eq!(
            enrollment.device_status,
            crate::ipc::dto::DeviceStatus::Pending
        );
        assert_eq!(fixture.state.pos_state(), PosState::Pending);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn reset_waits_for_in_flight_enrollment_before_moving_files() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation EnrollDevice"))
            .respond_with(
                ResponseTemplate::new(503).set_delay(std::time::Duration::from_millis(300)),
            )
            .mount(&server)
            .await;
        let fixture = empty_fixture(&server).await;
        let data_dir = fixture.state.data_dir().to_path_buf();
        let started_path = crate::auth::enroll::enrollment_started_marker_path(&data_dir);
        let db_path = data_dir.join(DATABASE_FILE_NAME);
        // Seed a legacy incomplete enrollment so reset is allowed and the
        // enrollment takes the legacy path while reset waits on the guard.
        crate::auth::enroll::write_enrollment_started_marker(&data_dir)
            .expect("legacy started marker");

        let enroll = enroll_impl(&fixture.state, "owner", "admin-password", PIN);
        let reset = async {
            while !db_path.is_file() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            reset_local_enrollment_impl(&fixture.state).await
        };
        let observe = async {
            while !db_path.is_file() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            (started_path.is_file(), db_path.is_file())
        };

        let ((enroll_result, reset_result), still_in_place) =
            tokio::join!(async { tokio::join!(enroll, reset) }, observe);

        assert_eq!(
            still_in_place,
            (true, true),
            "reset must not move files while enrollment is in flight"
        );
        assert!(enroll_result.is_err(), "503 enrollment must fail");
        let quarantine_dir = reset_result.expect("reset runs after enrollment settles");
        assert!(!started_path.exists());
        assert!(!db_path.exists());
        assert!(
            std::path::Path::new(&quarantine_dir)
                .join(DATABASE_FILE_NAME)
                .is_file()
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn bootstrap_reports_persisted_reconcile_guidance() {
        let server = MockServer::start().await;
        let fixture = empty_fixture(&server).await;
        let data_dir = fixture.state.data_dir().to_path_buf();
        crate::auth::enroll::write_enrollment_reconcile_marker(&data_dir)
            .expect("reconcile marker");

        let bootstrap = bootstrap_impl(&fixture.state)
            .await
            .expect("bootstrap after reconcile marker");

        assert!(bootstrap.enrollment_reconcile_required);
        assert!(!bootstrap.enrollment_reset_available);
        assert_eq!(bootstrap.state.pos_state, events::PosStateView::Enrollment);

        fixture.shutdown().await;
    }

    async fn mount_pending_nonce(server: &MockServer) {
        Mock::given(method("GET"))
            .and(path("/auth/nonce"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "nonce": "server-nonce",
                "serverTime": LOGIN_SERVER_TIME,
                "expiresAt": "2026-12-09T10:02:00.000Z"
            })))
            .mount(server)
            .await;
    }

    fn pending_login_body() -> Value {
        json!({
            "data": {
                "login": {
                    "accessToken": null,
                    "refreshToken": null,
                    "offlineToken": null,
                    "accessExpiresAt": LOGIN_SERVER_TIME,
                    "refreshExpiresAt": null,
                    "offlineExpiresAt": null,
                    "graceUntil": null,
                    "serverTime": LOGIN_SERVER_TIME,
                    "keySet": [],
                    "user": {
                        "id": "user-1",
                        "username": "owner",
                        "name": "Owner",
                        "role": "OWNER",
                        "isActive": true
                    },
                    "device": {
                        "id": "device-1",
                        "name": "Kasir Depan",
                        "platform": "TAURI",
                        "status": "PENDING"
                    }
                }
            }
        })
    }

    #[tokio::test]
    async fn pending_enrollment_keeps_the_session_for_status_checks() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation EnrollDevice"))
            .respond_with(ResponseTemplate::new(200).set_body_json(enrollment_body("PENDING")))
            .mount(&server)
            .await;
        mount_pending_nonce(&server).await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation Login"))
            .respond_with(ResponseTemplate::new(200).set_body_json(pending_login_body()))
            .mount(&server)
            .await;
        let fixture = empty_fixture(&server).await;

        enroll_impl(&fixture.state, "owner", "admin-password", PIN)
            .await
            .expect("enrollment");

        let auth = fixture.state.auth_view().await;
        assert!(auth.unlocked);
        assert_eq!(
            auth.device_status,
            Some(crate::ipc::dto::DeviceStatus::Pending)
        );
        assert_eq!(fixture.state.pos_state(), PosState::Pending);

        let login = login_impl(&fixture.state, "owner", "admin-password")
            .await
            .expect("pending login check");
        assert!(!login.tokens_issued);
        assert_eq!(login.device_status, crate::ipc::dto::DeviceStatus::Pending);
        assert_eq!(fixture.state.pos_state(), PosState::Pending);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn revoked_device_is_blocked_by_the_pending_status_check() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation EnrollDevice"))
            .respond_with(ResponseTemplate::new(200).set_body_json(enrollment_body("PENDING")))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/auth/nonce"))
            .respond_with(ResponseTemplate::new(403).set_body_json(json!({
                "error": {
                    "code": "DEVICE_REVOKED",
                    "message": "Perangkat ini sudah dicabut aksesnya.",
                    "requestId": "request-1"
                }
            })))
            .mount(&server)
            .await;
        let fixture = empty_fixture(&server).await;

        enroll_impl(&fixture.state, "owner", "admin-password", PIN)
            .await
            .expect("enrollment");

        let error = login_impl(&fixture.state, "owner", "admin-password")
            .await
            .expect_err("revoked status check");
        assert_eq!(error.code, BLOCKED);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        let auth = fixture.state.auth_view().await;
        assert!(!auth.has_access);
        assert_eq!(
            auth.device_status,
            Some(crate::ipc::dto::DeviceStatus::Revoked)
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn approved_device_logs_in_from_the_pending_status_check() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation EnrollDevice"))
            .respond_with(ResponseTemplate::new(200).set_body_json(enrollment_body("PENDING")))
            .mount(&server)
            .await;
        mount_login(&server).await;
        let fixture = empty_fixture(&server).await;

        enroll_impl(&fixture.state, "owner", "admin-password", PIN)
            .await
            .expect("enrollment");
        let outcome = login_impl(&fixture.state, "owner", "admin-password")
            .await
            .expect("approved login check");

        assert!(outcome.tokens_issued);
        assert_eq!(outcome.device_status, crate::ipc::dto::DeviceStatus::Active);
        assert_eq!(fixture.state.pos_state(), PosState::Online);
        let auth = fixture.state.auth_view().await;
        assert!(auth.has_access);
        assert_eq!(
            auth.device_status,
            Some(crate::ipc::dto::DeviceStatus::Active)
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn enrollment_uses_the_automatic_host_device_name() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation EnrollDevice"))
            .respond_with(ResponseTemplate::new(200).set_body_json(enrollment_body("PENDING")))
            .mount(&server)
            .await;
        let fixture = empty_fixture(&server).await;

        enroll_impl(&fixture.state, "owner", "admin-password", PIN)
            .await
            .expect("enrollment");

        let requests = server.received_requests().await.expect("requests");
        let request: Value =
            serde_json::from_slice(&requests[0].body).expect("enrollment request body");
        assert_eq!(
            request["variables"]["input"]["name"],
            automatic_device_name()
        );
        let bootstrap = bootstrap_impl(&fixture.state).await.expect("bootstrap");
        assert_eq!(
            bootstrap.device_name.as_deref(),
            Some(automatic_device_name().as_str())
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn active_enrollment_moves_to_lock() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation EnrollDevice"))
            .respond_with(ResponseTemplate::new(200).set_body_json(enrollment_body("ACTIVE")))
            .mount(&server)
            .await;
        let fixture = empty_fixture(&server).await;

        let enrollment = enroll_impl(&fixture.state, "owner", "admin-password", PIN)
            .await
            .expect("enrollment");

        assert_eq!(
            enrollment.device_status,
            crate::ipc::dto::DeviceStatus::Active
        );
        assert_eq!(fixture.state.pos_state(), PosState::Lock);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn revoked_enrollment_blocks_the_terminal() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation EnrollDevice"))
            .respond_with(ResponseTemplate::new(200).set_body_json(enrollment_body("REVOKED")))
            .mount(&server)
            .await;
        let fixture = empty_fixture(&server).await;

        let enrollment = enroll_impl(&fixture.state, "owner", "admin-password", PIN)
            .await
            .expect("enrollment");

        assert_eq!(
            enrollment.device_status,
            crate::ipc::dto::DeviceStatus::Revoked
        );
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn locked_bootstrap_stays_locked_with_a_completed_enrollment_marker() {
        let server = MockServer::start().await;
        let fixture = pin_fixture(&server, DeviceStatus::Active).await;

        assert_eq!(fixture.state.pos_state(), PosState::Lock);
        let bootstrap = bootstrap_impl(&fixture.state)
            .await
            .expect("locked bootstrap");

        assert_eq!(bootstrap.state.pos_state, events::PosStateView::Lock);
        assert_eq!(bootstrap.connection, ConnectionState::Locked);
        assert!(bootstrap.session.is_none());
        assert!(!bootstrap.auth.unlocked);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn unlock_with_a_pending_device_enters_pending() {
        let server = MockServer::start().await;
        let fixture = pin_fixture(&server, DeviceStatus::Pending).await;

        let outcome = unlock_impl(&fixture.state, PIN)
            .await
            .expect("pending device unlock");

        assert!(outcome.unlocked);
        assert_eq!(fixture.state.pos_state(), PosState::Pending);
        assert!(fixture.state.session().is_unlocked().await);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn unlock_with_a_revoked_device_blocks_the_terminal() {
        let server = MockServer::start().await;
        let fixture = pin_fixture(&server, DeviceStatus::Revoked).await;

        let outcome = unlock_impl(&fixture.state, PIN)
            .await
            .expect("revoked device unlock");

        assert!(outcome.unlocked);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        assert!(fixture.state.session().is_unlocked().await);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn successful_login_from_lock_returns_online() {
        let server = MockServer::start().await;
        mount_login(&server).await;
        let fixture = fixture(&server, true).await;
        seed_device_key(&fixture.database).await;
        fixture
            .state
            .set_state(PosState::Lock, Some("terminal locked"));

        let outcome = login_impl(&fixture.state, "owner", "admin-password")
            .await
            .expect("login");

        assert!(outcome.tokens_issued);
        assert_eq!(fixture.state.pos_state(), PosState::Online);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn apply_preserves_the_reason_when_the_state_does_not_change() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        fixture
            .state
            .set_state(PosState::Blocked, Some("device blocked"));

        fixture.state.apply(PosEvent::Lock, Some("ignored"));

        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        assert_eq!(fixture.state.reason().as_deref(), Some("device blocked"));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn sale_device_revoked_blocks_and_clears_tokens() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "mutation CreateSale", "DEVICE_REVOKED").await;
        let fixture = fixture(&server, true).await;
        seed_sale_cart(&fixture).await;

        let error = create_sale_impl(&fixture.state, &sale_request())
            .await
            .expect_err("revoked device sale");

        assert_eq!(error.code, crate::error::BLOCKED);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        let auth = fixture.state.auth_view().await;
        assert!(!auth.has_access);
        assert_eq!(
            auth.device_status,
            Some(crate::ipc::dto::DeviceStatus::Revoked)
        );
        assert_no_secret_keys(
            &serde_json::to_value(events::auth_event(&fixture.state).await).expect("auth json"),
        );
        let repositories = Repositories::new(&fixture.database);
        assert_eq!(
            repositories
                .sales
                .list_sales(&SaleHistoryFilter::default())
                .await
                .expect("sales")
                .total,
            1,
            "the local-first sale stays visible for later reconciliation"
        );
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            1
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn catalog_device_revoked_blocks_and_clears_tokens() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "query CatalogSync", "DEVICE_REVOKED").await;
        let fixture = fixture(&server, true).await;

        let error = catalog_sync_impl(&fixture.state)
            .await
            .expect_err("revoked device catalog sync");

        assert_eq!(error.code, crate::error::BLOCKED);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        let auth = fixture.state.auth_view().await;
        assert!(!auth.has_access);
        assert_eq!(
            auth.device_status,
            Some(crate::ipc::dto::DeviceStatus::Revoked)
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn pos_users_falls_back_on_a_forbidden_refresh_without_flipping_state() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Me"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "me": {
                        "id": DEVICE_USER,
                        "username": "perangkat",
                        "name": "Akun Perangkat",
                        "role": "OWNER",
                        "isActive": true
                    }
                }
            })))
            .mount(&server)
            .await;
        mount_graphql_error(&server, "query PosUsers", "FORBIDDEN").await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;

        let users = pos_users_impl(&fixture.state)
            .await
            .expect("local fallback after forbidden refresh");

        assert_eq!(users.len(), 1);
        assert_eq!(users[0].id, "cashier-1");
        assert_eq!(
            fixture.state.pos_state(),
            PosState::Online,
            "a transient user-refresh failure must not flip connectivity"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn catalog_network_failure_does_not_flip_connectivity() {
        let server = MockServer::start().await;
        mount_graphql_status(&server, "query CatalogSync", 503).await;
        let fixture = fixture(&server, true).await;

        let error = catalog_sync_impl(&fixture.state)
            .await
            .expect_err("catalog network failure");

        assert!(error.retryable);
        assert_eq!(
            fixture.state.pos_state(),
            PosState::Online,
            "command failures do not own the health transition"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn current_shift_retryable_failure_stays_local_without_flipping_state() {
        let server = MockServer::start().await;
        mount_graphql_status(&server, "query CurrentShift", 503).await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "cashier-1"),
        )
        .await;

        let shift = current_shift_impl(&fixture.state)
            .await
            .expect("local fallback")
            .expect("open shift");

        assert_eq!(shift.id, "shift-1");
        assert_eq!(fixture.state.pos_state(), PosState::Online);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn hard_lock_cash_sale_is_blocked_before_writes() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_sale_cart(&fixture).await;
        fixture.state.set_state(PosState::HardLock, None);

        let error = create_sale_impl(&fixture.state, &sale_request())
            .await
            .expect_err("hard-locked cash sale");

        assert_eq!(error.code, crate::error::SALE_BLOCKED);
        let repositories = Repositories::new(&fixture.database);
        assert_eq!(
            repositories
                .sales
                .list_sales(&SaleHistoryFilter::default())
                .await
                .expect("sales")
                .total,
            0
        );
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            0
        );
        assert_eq!(
            repositories
                .stock
                .get_stock_balance("product-1", StockLocation::Store)
                .await
                .expect("stock")
                .expect("balance")
                .qty,
            "10"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn hard_lock_electronic_sale_with_an_access_token_is_allowed() {
        let server = MockServer::start().await;
        mount_sale_success(&server).await;
        let fixture = fixture(&server, true).await;
        seed_sale_cart(&fixture).await;
        fixture.state.set_state(PosState::HardLock, None);

        let outcome = create_sale_impl(&fixture.state, &electronic_request())
            .await
            .expect("online electronic sale at hard lock");

        assert!(outcome.synced);
        assert_eq!(
            outcome.sale.settlement,
            crate::ipc::dto::SaleSettlement::Qris
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn offline_electronic_sale_is_blocked() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_sale_cart(&fixture).await;
        fixture.state.set_state(PosState::Offline, None);

        let error = create_sale_impl(&fixture.state, &electronic_request())
            .await
            .expect_err("offline electronic sale");

        assert_eq!(error.code, crate::error::SALE_BLOCKED);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn lock_blocked_and_auth_required_sales_are_blocked() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_sale_cart(&fixture).await;

        for state in [PosState::Lock, PosState::Blocked, PosState::AuthRequired] {
            fixture.state.set_state(state, None);
            let error = create_sale_impl(&fixture.state, &sale_request())
                .await
                .expect_err("sale without a sale session");
            assert_eq!(error.code, crate::error::SALE_BLOCKED, "state {state:?}");
        }

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn disabled_cashier_during_a_sale_deactivates_only_the_local_user() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "mutation CreateSale", "USER_DISABLED").await;
        mount_me_active(&server).await;
        let fixture = fixture(&server, true).await;
        seed_sale_cart(&fixture).await;

        let error = create_sale_impl(&fixture.state, &sale_request())
            .await
            .expect_err("disabled cashier sale");

        assert_eq!(error.code, crate::api::error::USER_DISABLED);
        assert_eq!(fixture.state.pos_state(), PosState::Online);
        let auth = fixture.state.auth_view().await;
        assert!(
            auth.has_access,
            "the device token must survive a cashier disable"
        );
        assert_eq!(
            auth.device_status,
            Some(crate::ipc::dto::DeviceStatus::Active)
        );
        let repositories = Repositories::new(&fixture.database);
        let cashier = repositories
            .users
            .find_user("cashier-1")
            .await
            .expect("find cashier")
            .expect("cashier");
        assert!(!cashier.is_active);
        assert_eq!(
            repositories
                .settings
                .get(LAST_LOCAL_USER_KEY)
                .await
                .expect("selection"),
            None
        );
        let event = events::auth_event(&fixture.state).await;
        assert!(
            event.session.is_none(),
            "the picker selection must be cleared"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn disabled_cashier_during_customer_create_keeps_the_device_session() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "mutation CreateCustomer", "USER_DISABLED").await;
        mount_me_active(&server).await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;

        let error = create_customer_impl(
            &fixture.state,
            &CustomerInputView {
                name: "Sari".to_owned(),
                phone: None,
                address: None,
                notes: None,
            },
        )
        .await
        .expect_err("disabled cashier customer create");

        assert_eq!(error.code, crate::api::error::USER_DISABLED);
        assert_eq!(fixture.state.pos_state(), PosState::Online);
        assert!(fixture.state.auth_view().await.has_access);
        let repositories = Repositories::new(&fixture.database);
        assert!(
            !repositories
                .users
                .find_user("cashier-1")
                .await
                .expect("find cashier")
                .expect("cashier")
                .is_active
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn disabled_cashier_during_open_shift_keeps_the_device_session() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "mutation OpenShift", "USER_DISABLED").await;
        mount_me_active(&server).await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;

        let error = open_shift_impl(&fixture.state, "100000")
            .await
            .expect_err("disabled cashier open shift");

        assert_eq!(error.code, crate::api::error::USER_DISABLED);
        assert_eq!(fixture.state.pos_state(), PosState::Online);
        assert!(fixture.state.auth_view().await.has_access);
        let repositories = Repositories::new(&fixture.database);
        assert!(
            !repositories
                .users
                .find_user("cashier-1")
                .await
                .expect("find cashier")
                .expect("cashier")
                .is_active
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn disabled_cashier_during_close_shift_keeps_the_device_session() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "mutation CloseShift", "USER_DISABLED").await;
        mount_me_active(&server).await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "cashier-1"),
        )
        .await;

        let error = close_shift_impl(&fixture.state, "100000")
            .await
            .expect_err("disabled cashier close shift");

        assert_eq!(error.code, crate::api::error::USER_DISABLED);
        assert_eq!(fixture.state.pos_state(), PosState::Online);
        assert!(fixture.state.auth_view().await.has_access);
        let repositories = Repositories::new(&fixture.database);
        assert!(
            !repositories
                .users
                .find_user("cashier-1")
                .await
                .expect("find cashier")
                .expect("cashier")
                .is_active
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn disabled_device_during_cashier_sale_fails_closed() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "mutation CreateSale", "USER_DISABLED").await;
        mount_graphql_error(&server, "query Me", "USER_DISABLED").await;
        let fixture = fixture(&server, true).await;
        seed_sale_cart(&fixture).await;

        let error = create_sale_impl(&fixture.state, &sale_request())
            .await
            .expect_err("disabled device sale");

        assert_eq!(error.code, crate::error::BLOCKED);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        assert!(!fixture.state.auth_view().await.has_access);
        let repositories = Repositories::new(&fixture.database);
        assert!(
            repositories
                .users
                .find_user("cashier-1")
                .await
                .expect("find cashier")
                .expect("cashier")
                .is_active,
            "an unverified device account must not deactivate the cashier"
        );
        assert_eq!(
            repositories
                .sales
                .list_sales(&SaleHistoryFilter::default())
                .await
                .expect("sales")
                .total,
            1,
            "the local-first sale is preserved for support"
        );
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            1
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn disabled_device_during_customer_create_fails_closed() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "mutation CreateCustomer", "USER_DISABLED").await;
        mount_graphql_error(&server, "query Me", "USER_DISABLED").await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;

        let error = create_customer_impl(
            &fixture.state,
            &CustomerInputView {
                name: "Sari".to_owned(),
                phone: None,
                address: None,
                notes: None,
            },
        )
        .await
        .expect_err("disabled device customer");

        assert_eq!(error.code, crate::error::BLOCKED);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        assert!(!fixture.state.auth_view().await.has_access);
        assert!(
            Repositories::new(&fixture.database)
                .users
                .find_user("cashier-1")
                .await
                .expect("find cashier")
                .expect("cashier")
                .is_active
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn disabled_device_during_open_shift_fails_closed() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "mutation OpenShift", "USER_DISABLED").await;
        mount_graphql_error(&server, "query Me", "USER_DISABLED").await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;

        let error = open_shift_impl(&fixture.state, "100000")
            .await
            .expect_err("disabled device open shift");

        assert_eq!(error.code, crate::error::BLOCKED);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        assert!(!fixture.state.auth_view().await.has_access);
        assert!(
            Repositories::new(&fixture.database)
                .users
                .find_user("cashier-1")
                .await
                .expect("find cashier")
                .expect("cashier")
                .is_active
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn disabled_device_during_close_shift_fails_closed() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "mutation CloseShift", "USER_DISABLED").await;
        mount_graphql_error(&server, "query Me", "USER_DISABLED").await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "cashier-1"),
        )
        .await;

        let error = close_shift_impl(&fixture.state, "100000")
            .await
            .expect_err("disabled device close shift");

        assert_eq!(error.code, crate::error::BLOCKED);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        assert!(!fixture.state.auth_view().await.has_access);
        assert!(
            Repositories::new(&fixture.database)
                .users
                .find_user("cashier-1")
                .await
                .expect("find cashier")
                .expect("cashier")
                .is_active
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn unverifiable_me_preflight_fails_closed() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "mutation CreateCustomer", "USER_DISABLED").await;
        mount_graphql_error(&server, "query Me", "UNAUTHENTICATED").await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;

        let error = create_customer_impl(
            &fixture.state,
            &CustomerInputView {
                name: "Sari".to_owned(),
                phone: None,
                address: None,
                notes: None,
            },
        )
        .await
        .expect_err("unverifiable device account");

        assert_eq!(error.code, crate::error::BLOCKED);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        assert!(!fixture.state.auth_view().await.has_access);
        assert!(
            Repositories::new(&fixture.database)
                .users
                .find_user("cashier-1")
                .await
                .expect("find cashier")
                .expect("cashier")
                .is_active
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn inactive_me_reply_blocks_the_terminal_instead_of_disabling_the_cashier() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "mutation CreateSale", "USER_DISABLED").await;
        mount_me_inactive(&server).await;
        let fixture = fixture(&server, true).await;
        seed_sale_cart(&fixture).await;

        let error = create_sale_impl(&fixture.state, &sale_request())
            .await
            .expect_err("inactive device account");

        assert_eq!(error.code, crate::error::BLOCKED);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        assert!(!fixture.state.auth_view().await.has_access);
        let cashier = Repositories::new(&fixture.database)
            .users
            .find_user("cashier-1")
            .await
            .expect("find cashier")
            .expect("cashier row");
        assert!(
            cashier.is_active,
            "an inactive device account must not be mistaken for a disabled cashier"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn disabled_device_account_still_blocks_and_clears_tokens() {
        let server = MockServer::start().await;
        mount_graphql_error(&server, "query CatalogSync", "USER_DISABLED").await;
        let fixture = fixture(&server, true).await;

        let error = catalog_sync_impl(&fixture.state)
            .await
            .expect_err("disabled device account");

        assert_eq!(error.code, crate::error::BLOCKED);
        assert_eq!(fixture.state.pos_state(), PosState::Blocked);
        assert!(!fixture.state.auth_view().await.has_access);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn unlock_active_without_session_requires_login_then_login_returns_online() {
        let server = MockServer::start().await;
        mount_login(&server).await;
        let fixture = pin_fixture(&server, DeviceStatus::Active).await;

        let outcome = unlock_impl(&fixture.state, PIN)
            .await
            .expect("unlock active device without tokens");

        assert!(outcome.unlocked);
        assert_eq!(fixture.state.pos_state(), PosState::AuthRequired);

        let login = login_impl(&fixture.state, "owner", "admin-password")
            .await
            .expect("device login");

        assert!(login.tokens_issued);
        assert_eq!(fixture.state.pos_state(), PosState::Online);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn unlock_active_with_a_stored_refresh_token_keeps_connection_mapping() {
        let server = MockServer::start().await;
        mount_health_ok(&server).await;
        let fixture = pin_fixture_with_auth(
            &server,
            DeviceStatus::Active,
            Some(AuthState {
                user_id: Some(DEVICE_USER.to_owned()),
                refresh_token: Some(Zeroizing::new("refresh-token".to_owned())),
                refresh_expires_at: Some("2026-12-10T10:00:00.000Z".to_owned()),
                updated_at: TIMESTAMP.to_owned(),
                ..AuthState::default()
            }),
        )
        .await;

        let outcome = unlock_impl(&fixture.state, PIN)
            .await
            .expect("unlock active device with refresh");

        assert!(outcome.unlocked);
        assert_eq!(fixture.state.pos_state(), PosState::Online);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn unlock_wakes_the_loop_only_after_the_state_transition() {
        let server = MockServer::start().await;
        mount_health_ok(&server).await;
        Mock::given(method("GET"))
            .and(path("/auth/nonce"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "nonce": "nonce-1",
                "serverTime": LOGIN_SERVER_TIME,
                "expiresAt": "2026-12-09T10:02:00.000Z"
            })))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation Refresh"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {"refresh": {
                    "accessToken": "access-1",
                    "refreshToken": "refresh-2",
                    "offlineToken": "offline-1",
                    "accessExpiresAt": "2026-12-09T10:20:00.000Z",
                    "refreshExpiresAt": "2026-12-16T10:00:00.000Z",
                    "offlineExpiresAt": "2026-12-16T10:00:00.000Z",
                    "graceUntil": "2026-12-23T10:00:00.000Z",
                    "serverTime": LOGIN_SERVER_TIME,
                    "keySet": [],
                    "user": {
                        "id": DEVICE_USER,
                        "username": "owner",
                        "name": "Owner",
                        "role": "OWNER",
                        "isActive": true
                    },
                    "device": {
                        "id": DEVICE_ID,
                        "name": "Kasir Depan",
                        "platform": "TAURI",
                        "status": "ACTIVE"
                    }
                }}
            })))
            .mount(&server)
            .await;
        let fixture = pin_fixture_with_auth(
            &server,
            DeviceStatus::Active,
            Some(AuthState {
                user_id: Some(DEVICE_USER.to_owned()),
                refresh_token: Some(Zeroizing::new("refresh-token".to_owned())),
                refresh_expires_at: Some("2026-12-10T10:00:00.000Z".to_owned()),
                updated_at: TIMESTAMP.to_owned(),
                ..AuthState::default()
            }),
        )
        .await;
        Repositories::new(&fixture.database)
            .outbox
            .insert_outbox_item(&crate::db::repos::outbox::NewOutboxItem {
                item_type: crate::db::repos::outbox::SyncItemType::Sale,
                item_id: "missing-sale".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("queue an unbatchable row to skip the catalog pull");
        let Fixture {
            _directory,
            state,
            database,
        } = fixture;
        let state = Arc::new(state);
        let loop_state = state.clone();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let handle = tokio::spawn(async move {
            let mut monitor = crate::sync::health::HealthMonitor::default();
            ready_tx.send(()).ok();
            tokio::select! {
                _ = loop_state.wait_for_sync_wake() => {}
                _ = tokio::time::sleep(monitor.next_interval()) => {}
            }
            let outcome = ReconnectService::tick(&loop_state, &mut monitor).await;
            done_tx.send(outcome.map(|outcome| outcome.paused)).ok();
        });
        ready_rx.await.expect("loop ready");
        tokio::task::yield_now().await;

        let outcome = unlock_impl(&state, PIN).await.expect("unlock");
        assert!(outcome.unlocked);
        let paused = tokio::time::timeout(std::time::Duration::from_secs(5), done_rx)
            .await
            .expect("unlock must wake the loop promptly")
            .expect("loop tick result")
            .expect("tick result");
        assert!(
            !paused,
            "the loop must not wake while the terminal is still LOCK"
        );
        handle.await.expect("loop task");
        assert_eq!(state.pos_state(), PosState::Online);

        let _ = state.session().lock().await;
        let _ = database.close().await;
        drop(_directory);
    }

    #[tokio::test]
    async fn legacy_unlock_migrates_the_enrollment_marker() {
        let server = MockServer::start().await;
        let fixture = pin_fixture_legacy(&server, DeviceStatus::Active).await;
        let directory = fixture._directory.path().to_owned();

        assert_eq!(crate::ipc::boot_pos_state(&directory), PosState::Lock);
        assert!(
            !enrollment_complete(&directory),
            "a legacy terminal has no completion marker yet"
        );

        unlock_impl(&fixture.state, PIN)
            .await
            .expect("legacy unlock");

        assert!(
            enrollment_complete(&directory),
            "unlock must migrate the completion marker"
        );
        assert_eq!(crate::ipc::boot_pos_state(&directory), PosState::Lock);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn lock_closes_the_session_and_moves_to_lock() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;

        lock_impl(&fixture.state).await.expect("lock");

        assert_eq!(fixture.state.pos_state(), PosState::Lock);
        assert!(
            !fixture.state.session().is_unlocked().await,
            "locking must close the database session"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn logout_clears_the_session_and_requires_device_login() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation Logout"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {"logout": true}
            })))
            .mount(&server)
            .await;
        let fixture = fixture(&server, true).await;

        logout_impl(&fixture.state).await.expect("logout");

        assert_eq!(fixture.state.pos_state(), PosState::AuthRequired);
        let auth = fixture.state.auth_view().await;
        assert!(!auth.has_access);
        assert!(!auth.has_refresh);
        assert!(
            auth.unlocked,
            "logout clears tokens but keeps the database open"
        );

        fixture.shutdown().await;
    }

    #[test]
    fn offline_authorization_classifies_the_token_window_and_fails_closed() {
        let now = Utc::now();
        let mut auth = crate::ipc::dto::AuthSessionView {
            unlocked: true,
            has_offline: true,
            offline_expires_at: Some((now + Duration::hours(1)).to_rfc3339()),
            grace_until: Some((now + Duration::days(1)).to_rfc3339()),
            ..Default::default()
        };
        assert_eq!(
            offline_authorization(&auth),
            crate::sync::state::OfflineAuthorization::Valid
        );

        auth.offline_expires_at = Some((now - Duration::hours(1)).to_rfc3339());
        assert_eq!(
            offline_authorization(&auth),
            crate::sync::state::OfflineAuthorization::Grace
        );

        auth.grace_until = Some((now - Duration::hours(1)).to_rfc3339());
        assert_eq!(
            offline_authorization(&auth),
            crate::sync::state::OfflineAuthorization::HardLock
        );

        auth.has_offline = false;
        assert_eq!(
            offline_authorization(&auth),
            crate::sync::state::OfflineAuthorization::HardLock
        );

        auth.has_offline = true;
        auth.offline_expires_at = Some("not-a-timestamp".to_owned());
        assert_eq!(
            offline_authorization(&auth),
            crate::sync::state::OfflineAuthorization::HardLock
        );
    }

    #[tokio::test]
    async fn state_and_auth_events_are_sanitized() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        select_user(&fixture, "cashier-1").await;

        let state_event = events::state_event(&fixture.state);
        assert_eq!(state_event.pos_state, events::PosStateView::Online);
        assert_eq!(state_event.connection, ConnectionState::Online);
        assert_eq!(state_event.reason, None);

        let auth_event = events::auth_event(&fixture.state).await;
        assert!(auth_event.auth.unlocked);
        assert_eq!(
            auth_event
                .session
                .as_ref()
                .expect("selected session")
                .user
                .id,
            "cashier-1"
        );
        let auth_json = serde_json::to_value(&auth_event).expect("auth json");
        for forbidden in [
            "accessToken",
            "refreshToken",
            "offlineToken",
            "privateSeed",
            "requestContext",
        ] {
            assert!(
                auth_json.get(forbidden).is_none(),
                "auth event leaked {forbidden}: {auth_json}"
            );
        }
        assert_eq!(auth_json["auth"]["hasAccess"], true);
        assert_no_secret_keys(&auth_json);
        assert_no_secret_keys(
            &serde_json::to_value(events::state_event(&fixture.state)).expect("state json"),
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn online_returns_enforce_manager_shift_and_sync_policy() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_catalog(&fixture.database).await;
        seed_user(&fixture, &local_user("owner-1", "Owner", UserRole::Owner)).await;
        seed_user(&fixture, &local_user("admin-1", "Admin", UserRole::Admin)).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "owner-1"),
        )
        .await;
        let order_id = seed_return_sale(
            &fixture,
            "sale-return-1",
            &[None],
            true,
            Some("server-sale-1"),
        )
        .await;

        select_user(&fixture, "cashier-1").await;
        let cashier = create_sale_return_impl(
            &fixture.state,
            &return_request(&order_id, &format!("{order_id}-item-1")),
        )
        .await
        .expect_err("cashier return");
        assert_eq!(cashier.code, crate::api::error::FORBIDDEN);

        fixture.state.set_state(PosState::Offline, None);
        let offline = create_sale_return_impl(
            &fixture.state,
            &return_request(&order_id, &format!("{order_id}-item-1")),
        )
        .await
        .expect_err("offline return");
        assert_eq!(offline.code, SALE_BLOCKED);

        fixture.state.set_state(PosState::Online, None);
        select_user(&fixture, "admin-1").await;
        let no_shift = create_sale_return_impl(
            &fixture.state,
            &return_request(&order_id, &format!("{order_id}-item-1")),
        )
        .await
        .expect_err("cash return without shift");
        assert_eq!(
            no_shift.code,
            crate::api::error::SHIFT_NOT_FOUND,
            "the sale owner's shift must not satisfy the acting manager"
        );

        let pending = seed_return_sale(&fixture, "sale-pending-1", &[None], true, None).await;
        let mut non_cash = return_request(&pending, &format!("{pending}-item-1"));
        non_cash.refund_method = Some(PaymentMethodView::Qris);
        let pending_error = create_sale_return_impl(&fixture.state, &non_cash)
            .await
            .expect_err("pending sale");
        assert_eq!(pending_error.code, crate::api::error::SYNC_REQUIRED);

        let no_reason = void_sale_impl(&fixture.state, &order_id, " ")
            .await
            .expect_err("empty void reason");
        assert_eq!(no_reason.code, crate::api::error::VALIDATION_FAILED);

        select_user(&fixture, "cashier-1").await;
        let cashier_void = void_sale_impl(&fixture.state, &order_id, "salah")
            .await
            .expect_err("cashier void");
        assert_eq!(cashier_void.code, crate::api::error::FORBIDDEN);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn return_maps_duplicate_lines_and_mirrors_the_refund_without_voiding() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_catalog(&fixture.database).await;
        seed_stock(&fixture, "10").await;
        seed_user(&fixture, &local_user("owner-1", "Owner", UserRole::Owner)).await;
        select_user(&fixture, "owner-1").await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "owner-1"),
        )
        .await;
        let order_id = seed_return_sale(
            &fixture,
            "sale-return-1",
            &[None, None],
            true,
            Some("server-sale-1"),
        )
        .await;

        mount_sale_query(
            &server,
            sale_query_body(
                &order_id,
                "COMPLETED",
                json!([return_summary_json()]),
                None,
                None,
            ),
        )
        .await;
        mount_return_mutation(&server, return_summary_json()).await;
        mount_stock_refresh(&server).await;

        let second_item_id = format!("{order_id}-item-2");
        let outcome =
            create_sale_return_impl(&fixture.state, &return_request(&order_id, &second_item_id))
                .await
                .expect("return succeeds");

        assert_eq!(outcome.sale.status, crate::ipc::dto::SaleStatus::Completed);
        assert_eq!(outcome.sale.refunded_amount, "5000");
        assert_eq!(outcome.sale.returns.len(), 1);
        assert_eq!(outcome.sale.returns[0].return_no, "RET-1");
        assert_eq!(outcome.sale.voided_at, None);
        assert!(!outcome.sale.mirror_refresh_pending);
        assert_eq!(
            outcome.sale.items[0].server_item_id.as_deref(),
            Some("server-item-b")
        );
        assert_eq!(
            outcome.sale.items[1].server_item_id.as_deref(),
            Some("server-item-a")
        );

        let requests = server.received_requests().await.expect("requests");
        let request = request_with_body(&requests, "mutation CreateSaleReturn");
        let body: Value = serde_json::from_slice(&request.body).expect("return body");
        assert_eq!(
            body.pointer("/variables/input/saleId")
                .and_then(Value::as_str),
            Some("server-sale-1")
        );
        assert_eq!(
            body.pointer("/variables/input/items/0/saleItemId")
                .and_then(Value::as_str),
            Some("server-item-a"),
            "Line 2 claims the first unused matching server item"
        );
        assert_eq!(
            body.pointer("/variables/input/refundMethod")
                .and_then(Value::as_str),
            Some("CASH")
        );
        assert_eq!(
            header(request, "x-acting-user-id"),
            "owner-1",
            "the return acts as the selected manager"
        );

        let repositories = Repositories::new(&fixture.database);
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            0,
            "returns never enter the outbox"
        );
        let balance = repositories
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("stock")
            .expect("store balance");
        assert_eq!(balance.qty, "8");

        let stored = repositories
            .sales
            .get_sale(&order_id)
            .await
            .expect("sale")
            .expect("sale row");
        assert_eq!(
            stored.status,
            crate::db::repos::sales::SaleStatus::Completed
        );
        assert_eq!(stored.refunded_amount, "5000");
        assert_eq!(stored.voided_at, None);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn void_mirrors_status_reason_and_refreshes_stock() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_catalog(&fixture.database).await;
        seed_stock(&fixture, "10").await;
        seed_user(&fixture, &local_user("owner-1", "Owner", UserRole::Owner)).await;
        select_user(&fixture, "owner-1").await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "owner-1"),
        )
        .await;
        let order_id = seed_return_sale(
            &fixture,
            "sale-return-1",
            &[Some("server-item-1")],
            false,
            Some("server-sale-1"),
        )
        .await;

        mount_void_mutation(
            &server,
            json!({
                "id": "server-sale-1",
                "invoiceNo": "INV-RET-1",
                "status": "VOIDED",
                "totalAmount": "5000",
                "voidedAt": SERVER_TIME,
                "voidReason": "salah input",
                "receivedAt": SERVER_TIME
            }),
        )
        .await;
        mount_sale_query(
            &server,
            single_sale_query_body(
                &order_id,
                "VOIDED",
                json!([]),
                Some(SERVER_TIME),
                Some("salah input"),
            ),
        )
        .await;
        mount_stock_refresh(&server).await;

        let outcome = void_sale_impl(&fixture.state, &order_id, "salah input")
            .await
            .expect("void succeeds");
        assert_eq!(outcome.sale.status, crate::ipc::dto::SaleStatus::Voided);
        assert_eq!(outcome.sale.voided_at.as_deref(), Some(SERVER_TIME));
        assert_eq!(outcome.sale.void_reason.as_deref(), Some("salah input"));
        assert_eq!(outcome.sale.refunded_amount, "0");

        let repositories = Repositories::new(&fixture.database);
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            0
        );
        let balance = repositories
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("stock")
            .expect("store balance");
        assert_eq!(balance.qty, "8");
        let stored = repositories
            .sales
            .get_sale(&order_id)
            .await
            .expect("sale")
            .expect("sale row");
        assert_eq!(stored.status, crate::db::repos::sales::SaleStatus::Voided);
        assert_eq!(stored.void_reason.as_deref(), Some("salah input"));

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn failed_mirror_fetch_keeps_the_return_and_retries_later() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_catalog(&fixture.database).await;
        seed_stock(&fixture, "10").await;
        seed_user(&fixture, &local_user("owner-1", "Owner", UserRole::Owner)).await;
        select_user(&fixture, "owner-1").await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "owner-1"),
        )
        .await;
        let order_id = seed_return_sale(
            &fixture,
            "sale-return-1",
            &[Some("server-item-1")],
            true,
            Some("server-sale-1"),
        )
        .await;

        mount_return_mutation(&server, return_summary_json()).await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Sale"))
            .respond_with(ResponseTemplate::new(500))
            .mount(&server)
            .await;
        mount_stock_refresh(&server).await;

        let outcome = create_sale_return_impl(
            &fixture.state,
            &return_request(&order_id, &format!("{order_id}-item-1")),
        )
        .await
        .expect("server return wins");
        assert_eq!(outcome.sale.refunded_amount, "5000");
        assert!(outcome.sale.mirror_refresh_pending);
        assert!(
            outcome
                .warning
                .as_deref()
                .is_some_and(|warning| warning.contains("belum dimuat ulang"))
        );

        server.reset().await;
        mount_sale_query(
            &server,
            single_sale_query_body(
                &order_id,
                "COMPLETED",
                json!([return_summary_json()]),
                None,
                None,
            ),
        )
        .await;
        mount_stock_refresh(&server).await;

        let page = sales_impl(&fixture.state, None)
            .await
            .expect("history retries pending mirrors");
        assert_eq!(page.total, 1);
        let stored = Repositories::new(&fixture.database)
            .sales
            .get_sale(&order_id)
            .await
            .expect("sale")
            .expect("sale row");
        assert!(!stored.mirror_refresh_pending);
        assert_eq!(stored.invoice_no.as_deref(), Some("INV-RET-1"));
        assert_eq!(stored.refunded_amount, "5000");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn pending_return_survives_restart_and_reuses_its_key_on_retry() {
        let server = MockServer::start().await;
        let mut fixture = fixture(&server, true).await;
        let order_id = seed_return_ready(&fixture, "sale-pending-1").await;
        let item_id = format!("{order_id}-item-1");

        mount_graphql_status(&server, "mutation CreateSaleReturn", 500).await;
        let first = create_sale_return_impl(&fixture.state, &return_request(&order_id, &item_id))
            .await
            .expect_err("lost response");
        assert_eq!(first.code, crate::api::error::API_UNAVAILABLE);
        let key = pending_return_key(&fixture, &order_id)
            .await
            .expect("pending key survives a retryable failure");

        fixture = reopen_fixture(fixture, &server).await;
        assert_eq!(
            pending_return_key(&fixture, &order_id).await,
            Some(key.clone()),
            "the pending key is in SQLCipher, not process memory"
        );

        server.reset().await;
        mount_return_mutation(&server, keyed_return_summary_json(&key)).await;
        mount_sale_query(
            &server,
            single_sale_query_body(
                &order_id,
                "COMPLETED",
                json!([keyed_return_summary_json(&key)]),
                None,
                None,
            ),
        )
        .await;
        mount_stock_refresh(&server).await;

        let outcome = create_sale_return_impl(&fixture.state, &return_request(&order_id, &item_id))
            .await
            .expect("same-payload retry succeeds");
        let requests = server.received_requests().await.expect("requests");
        let request = request_with_body(&requests, "mutation CreateSaleReturn");
        let body: Value = serde_json::from_slice(&request.body).expect("return body");
        assert_eq!(
            body.pointer("/variables/input/clientReturnId")
                .and_then(Value::as_str),
            Some(key.as_str()),
            "the retry reuses the persisted key"
        );
        assert_eq!(outcome.sale.returns.len(), 1);
        assert_eq!(outcome.sale.refunded_amount, "5000");
        assert_eq!(pending_return_key(&fixture, &order_id).await, None);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn a_new_return_attempt_generates_a_new_key() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let order_id = seed_return_ready(&fixture, "sale-pending-6").await;
        let item_id = format!("{order_id}-item-1");
        mount_return_mutation(&server, return_summary_json()).await;
        mount_sale_query(
            &server,
            single_sale_query_body(&order_id, "COMPLETED", json!([]), None, None),
        )
        .await;
        mount_stock_refresh(&server).await;

        let request = return_request(&order_id, &item_id);
        create_sale_return_impl(&fixture.state, &request)
            .await
            .expect("first return");
        let first_key = {
            let requests = server.received_requests().await.expect("requests");
            let request = request_with_body(&requests, "mutation CreateSaleReturn");
            let body: Value = serde_json::from_slice(&request.body).expect("first body");
            body.pointer("/variables/input/clientReturnId")
                .and_then(Value::as_str)
                .expect("first key")
                .to_owned()
        };
        assert_eq!(pending_return_key(&fixture, &order_id).await, None);

        create_sale_return_impl(&fixture.state, &request)
            .await
            .expect("second return");
        let second_key = {
            let requests = server.received_requests().await.expect("requests");
            let body = requests
                .iter()
                .rfind(|request| {
                    String::from_utf8_lossy(&request.body).contains("mutation CreateSaleReturn")
                })
                .and_then(|request| serde_json::from_slice::<Value>(&request.body).ok())
                .expect("second body");
            body.pointer("/variables/input/clientReturnId")
                .and_then(Value::as_str)
                .expect("second key")
                .to_owned()
        };
        assert_ne!(second_key, first_key);
        assert_eq!(pending_return_key(&fixture, &order_id).await, None);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn editing_a_pending_return_payload_conflicts_without_api_calls() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let order_id = seed_return_ready(&fixture, "sale-pending-2").await;
        let item_id = format!("{order_id}-item-1");
        let key = "018f5a2e-0000-7000-8000-0000000000aa";
        seed_pending_return(
            &fixture,
            &order_id,
            key,
            &pending_payload_json(&order_id, &item_id, "1", "rusak"),
        )
        .await;

        let mut edited = return_request(&order_id, &item_id);
        edited.items[0].qty = "2".to_owned();
        let error = create_sale_return_impl(&fixture.state, &edited)
            .await
            .expect_err("edited payload is refused");
        assert_eq!(error.code, crate::error::PENDING_RETURN_CONFLICT);
        assert_eq!(
            pending_return_key(&fixture, &order_id).await.as_deref(),
            Some(key),
            "the original pending payload is not overwritten"
        );
        let requests = server.received_requests().await.unwrap_or_default();
        assert!(
            requests
                .iter()
                .all(|request| !String::from_utf8_lossy(&request.body)
                    .contains("mutation CreateSaleReturn")),
            "the edited payload never reaches the API"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn definitive_return_errors_clear_the_pending_row() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let order_id = seed_return_ready(&fixture, "sale-pending-3").await;
        let item_id = format!("{order_id}-item-1");
        let key = "018f5a2e-0000-7000-8000-0000000000bb";
        seed_pending_return(
            &fixture,
            &order_id,
            key,
            &pending_payload_json(&order_id, &item_id, "1", "rusak"),
        )
        .await;
        mount_graphql_error(&server, "mutation CreateSaleReturn", "VALIDATION_FAILED").await;

        let error = create_sale_return_impl(&fixture.state, &return_request(&order_id, &item_id))
            .await
            .expect_err("definitive failure");
        assert_eq!(error.code, crate::api::error::VALIDATION_FAILED);
        assert_eq!(pending_return_key(&fixture, &order_id).await, None);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn ambiguous_response_keeps_pending_and_retry_reuses_the_key() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let order_id = seed_return_ready(&fixture, "sale-pending-7").await;
        let item_id = format!("{order_id}-item-1");

        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("mutation CreateSaleReturn"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {"createSaleReturn": {"id": "return-1"}}
            })))
            .mount(&server)
            .await;
        let first = create_sale_return_impl(&fixture.state, &return_request(&order_id, &item_id))
            .await
            .expect_err("unreadable success response");
        assert_eq!(first.code, crate::api::error::API_INVALID_RESPONSE);
        let key = pending_return_key(&fixture, &order_id)
            .await
            .expect("ambiguous error keeps the pending key");

        server.reset().await;
        mount_return_mutation(&server, keyed_return_summary_json(&key)).await;
        mount_sale_query(
            &server,
            single_sale_query_body(
                &order_id,
                "COMPLETED",
                json!([keyed_return_summary_json(&key)]),
                None,
                None,
            ),
        )
        .await;
        mount_stock_refresh(&server).await;

        let outcome = create_sale_return_impl(&fixture.state, &return_request(&order_id, &item_id))
            .await
            .expect("same-payload retry");
        let requests = server.received_requests().await.expect("requests");
        let request = request_with_body(&requests, "mutation CreateSaleReturn");
        let body: Value = serde_json::from_slice(&request.body).expect("return body");
        assert_eq!(
            body.pointer("/variables/input/clientReturnId")
                .and_then(Value::as_str),
            Some(key.as_str())
        );
        assert_eq!(outcome.sale.returns.len(), 1);
        assert_eq!(pending_return_key(&fixture, &order_id).await, None);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn local_mirror_failure_after_the_mutation_keeps_pending() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let order_id = seed_return_ready(&fixture, "sale-pending-8").await;
        let item_id = format!("{order_id}-item-1");
        let update_order = order_id.clone();
        fixture
            .database
            .connection()
            .call(move |connection| {
                connection.execute(
                    "UPDATE sales SET returns_json = ?1 WHERE client_order_id = ?2",
                    rusqlite::params![r#"{"bad":true}"#, update_order],
                )
            })
            .await
            .expect("corrupt returns_json");
        mount_return_mutation(&server, return_summary_json()).await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Sale"))
            .respond_with(ResponseTemplate::new(500))
            .mount(&server)
            .await;

        let first = create_sale_return_impl(&fixture.state, &return_request(&order_id, &item_id))
            .await
            .expect_err("local mirror parse failure");
        assert_eq!(first.code, crate::error::DB_QUERY_FAILED);
        let key = pending_return_key(&fixture, &order_id)
            .await
            .expect("mirror failure keeps the pending key");

        server.reset().await;
        let fix_order = order_id.clone();
        fixture
            .database
            .connection()
            .call(move |connection| {
                connection.execute(
                    "UPDATE sales SET returns_json = '[]' WHERE client_order_id = ?1",
                    rusqlite::params![fix_order],
                )
            })
            .await
            .expect("repair returns_json");
        mount_return_mutation(&server, keyed_return_summary_json(&key)).await;
        mount_sale_query(
            &server,
            single_sale_query_body(
                &order_id,
                "COMPLETED",
                json!([keyed_return_summary_json(&key)]),
                None,
                None,
            ),
        )
        .await;
        mount_stock_refresh(&server).await;

        create_sale_return_impl(&fixture.state, &return_request(&order_id, &item_id))
            .await
            .expect("same-payload retry");
        assert_eq!(pending_return_key(&fixture, &order_id).await, None);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn pending_return_view_exposes_the_payload_without_the_key() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let order_id = seed_return_ready(&fixture, "sale-pending-4").await;
        let item_id = format!("{order_id}-item-1");
        let key = "018f5a2e-0000-7000-8000-0000000000cc";
        seed_pending_return(
            &fixture,
            &order_id,
            key,
            &pending_payload_json(&order_id, &item_id, "1", "rusak"),
        )
        .await;

        let pending = pending_return_impl(&fixture.state, &order_id)
            .await
            .expect("pending view")
            .expect("pending row");
        assert_eq!(pending.sale_id, order_id);
        assert_eq!(pending.items.len(), 1);
        assert_eq!(pending.items[0].sale_item_id, item_id);
        assert_eq!(pending.items[0].qty, "1");
        assert_eq!(pending.reason, "rusak");
        assert_eq!(pending.refund_method, Some(PaymentMethodView::Cash));
        assert_eq!(pending.created_at, TIMESTAMP);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn refresh_sale_clears_a_pending_return_only_when_the_key_matches() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let order_id = seed_return_ready(&fixture, "sale-pending-5").await;
        let item_id = format!("{order_id}-item-1");
        let key = "018f5a2e-0000-7000-8000-0000000000dd";
        seed_pending_return(
            &fixture,
            &order_id,
            key,
            &pending_payload_json(&order_id, &item_id, "1", "rusak"),
        )
        .await;
        mount_sale_query(
            &server,
            single_sale_query_body(
                &order_id,
                "COMPLETED",
                json!([keyed_return_summary_json(key)]),
                None,
                None,
            ),
        )
        .await;
        mount_stock_refresh(&server).await;

        let sale = refresh_sale_impl(&fixture.state, &order_id)
            .await
            .expect("refresh applies the return");
        assert_eq!(sale.returns.len(), 1);
        assert_eq!(sale.returns[0].client_return_id.as_deref(), Some(key));
        assert_eq!(pending_return_key(&fixture, &order_id).await, None);

        server.reset().await;
        let other_key = "018f5a2e-0000-7000-8000-0000000000ee";
        seed_pending_return(
            &fixture,
            &order_id,
            other_key,
            &pending_payload_json(&order_id, &item_id, "1", "rusak"),
        )
        .await;
        mount_sale_query(
            &server,
            single_sale_query_body(
                &order_id,
                "COMPLETED",
                json!([keyed_return_summary_json(key)]),
                None,
                None,
            ),
        )
        .await;
        mount_stock_refresh(&server).await;
        refresh_sale_impl(&fixture.state, &order_id)
            .await
            .expect("refresh without a matching key");
        assert_eq!(
            pending_return_key(&fixture, &order_id).await.as_deref(),
            Some(other_key),
            "a different server return leaves the pending row intact"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn discard_pending_return_reports_applied_and_clears_the_key() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let order_id = seed_return_ready(&fixture, "sale-discard-1").await;
        let item_id = format!("{order_id}-item-1");
        let key = "018f5a2e-0000-7000-8000-0000000000f1";
        seed_pending_return(
            &fixture,
            &order_id,
            key,
            &pending_payload_json(&order_id, &item_id, "1", "rusak"),
        )
        .await;
        mount_sale_query(
            &server,
            single_sale_query_body(
                &order_id,
                "COMPLETED",
                json!([keyed_return_summary_json(key)]),
                None,
                None,
            ),
        )
        .await;
        mount_stock_refresh(&server).await;

        let outcome = discard_pending_return_impl(&fixture.state, &order_id)
            .await
            .expect("discard applied pending");
        assert!(outcome.applied);
        assert_eq!(outcome.sale.returns.len(), 1);
        assert_eq!(outcome.sale.refunded_amount, "5000");
        assert_eq!(pending_return_key(&fixture, &order_id).await, None);
        let balance = Repositories::new(&fixture.database)
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("stock")
            .expect("store balance");
        assert_eq!(balance.qty, "8");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn discard_pending_return_uncommitted_clears_and_allows_voided_sales() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let order_id = seed_return_ready(&fixture, "sale-discard-2").await;
        let item_id = format!("{order_id}-item-1");
        let key = "018f5a2e-0000-7000-8000-0000000000f2";
        seed_pending_return(
            &fixture,
            &order_id,
            key,
            &pending_payload_json(&order_id, &item_id, "1", "rusak"),
        )
        .await;
        mount_sale_query(
            &server,
            single_sale_query_body(
                &order_id,
                "VOIDED",
                json!([]),
                Some(SERVER_TIME),
                Some("salah input"),
            ),
        )
        .await;
        mount_stock_refresh(&server).await;

        let outcome = discard_pending_return_impl(&fixture.state, &order_id)
            .await
            .expect("discard uncommitted pending on a voided sale");
        assert!(!outcome.applied);
        assert_eq!(outcome.sale.status, crate::ipc::dto::SaleStatus::Voided);
        assert_eq!(pending_return_key(&fixture, &order_id).await, None);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn discard_clears_pending_before_a_mirror_failure() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let order_id = seed_return_ready(&fixture, "sale-discard-3").await;
        let item_id = format!("{order_id}-item-1");
        let old_key = "018f5a2e-0000-7000-8000-0000000000f3";
        seed_pending_return(
            &fixture,
            &order_id,
            old_key,
            &pending_payload_json(&order_id, &item_id, "1", "rusak"),
        )
        .await;

        let mut broken = single_sale_query_body(
            &order_id,
            "COMPLETED",
            json!([keyed_return_summary_json(old_key)]),
            None,
            None,
        );
        broken["items"] = json!([]);
        mount_sale_query(&server, broken).await;

        let error = discard_pending_return_impl(&fixture.state, &order_id)
            .await
            .expect_err("mirror mapping failure is surfaced");
        assert_eq!(error.code, crate::api::error::API_INVALID_RESPONSE);
        assert_eq!(
            pending_return_key(&fixture, &order_id).await,
            None,
            "abandon clears the key even when the mirror cannot be applied"
        );

        server.reset().await;
        mount_return_mutation(&server, return_summary_json()).await;
        mount_sale_query(
            &server,
            single_sale_query_body(&order_id, "COMPLETED", json!([]), None, None),
        )
        .await;
        mount_stock_refresh(&server).await;
        create_sale_return_impl(&fixture.state, &return_request(&order_id, &item_id))
            .await
            .expect("a new return is allowed after abandon");
        let requests = server.received_requests().await.expect("requests");
        let request = request_with_body(&requests, "mutation CreateSaleReturn");
        let body: Value = serde_json::from_slice(&request.body).expect("return body");
        assert_ne!(
            body.pointer("/variables/input/clientReturnId")
                .and_then(Value::as_str),
            Some(old_key),
            "the new attempt gets a new key"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn stock_refresh_failure_keeps_pending_and_retry_reuses_key() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        let order_id = seed_return_ready(&fixture, "sale-return-1").await;
        let item_id = format!("{order_id}-item-1");

        mount_return_mutation(&server, return_summary_json()).await;
        mount_sale_query(
            &server,
            single_sale_query_body(
                &order_id,
                "COMPLETED",
                json!([return_summary_json()]),
                None,
                None,
            ),
        )
        .await;

        create_sale_return_impl(&fixture.state, &return_request(&order_id, &item_id))
            .await
            .expect_err("stock refresh failure is ambiguous");
        let key = pending_return_key(&fixture, &order_id)
            .await
            .expect("stock failure keeps the pending key");

        server.reset().await;
        mount_return_mutation(&server, keyed_return_summary_json(&key)).await;
        mount_sale_query(
            &server,
            single_sale_query_body(
                &order_id,
                "COMPLETED",
                json!([keyed_return_summary_json(&key)]),
                None,
                None,
            ),
        )
        .await;
        mount_stock_refresh(&server).await;

        create_sale_return_impl(&fixture.state, &return_request(&order_id, &item_id))
            .await
            .expect("retry after stock recovers");
        let requests = server.received_requests().await.expect("requests");
        let request = request_with_body(&requests, "mutation CreateSaleReturn");
        let body: Value = serde_json::from_slice(&request.body).expect("return body");
        assert_eq!(
            body.pointer("/variables/input/clientReturnId")
                .and_then(Value::as_str),
            Some(key.as_str())
        );
        assert_eq!(pending_return_key(&fixture, &order_id).await, None);
        let balance = Repositories::new(&fixture.database)
            .stock
            .get_stock_balance("product-1", StockLocation::Store)
            .await
            .expect("stock")
            .expect("store balance");
        assert_eq!(balance.qty, "8");

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn void_rejects_unsynced_sales_and_cashiers() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, true).await;
        seed_user(
            &fixture,
            &local_user("cashier-1", "Budi", UserRole::Cashier),
        )
        .await;
        seed_user(&fixture, &local_user("owner-1", "Owner", UserRole::Owner)).await;
        seed_shift(
            &fixture,
            &local_shift("shift-1", Some("server-shift-1"), "owner-1"),
        )
        .await;
        let order_id = seed_return_sale(&fixture, "sale-pending-1", &[None], false, None).await;

        select_user(&fixture, "owner-1").await;
        let pending = void_sale_impl(&fixture.state, &order_id, "salah")
            .await
            .expect_err("pending void");
        assert_eq!(pending.code, crate::api::error::SYNC_REQUIRED);

        let synced = seed_return_sale(
            &fixture,
            "sale-synced-1",
            &[Some("server-item-1")],
            false,
            Some("server-sale-1"),
        )
        .await;
        select_user(&fixture, "cashier-1").await;
        let cashier = void_sale_impl(&fixture.state, &synced, "salah")
            .await
            .expect_err("cashier void");
        assert_eq!(cashier.code, crate::api::error::FORBIDDEN);

        fixture.shutdown().await;
    }

    #[test]
    fn ipc_sources_never_read_secret_material() {
        fn production(source: &'static str) -> &'static str {
            source.split("#[cfg(test)]").next().unwrap_or(source)
        }
        let sources = [
            production(include_str!("commands.rs")),
            production(include_str!("events.rs")),
            production(include_str!("dto.rs")),
            production(include_str!("mod.rs")),
            production(include_str!("../lib.rs")),
        ];
        let forbidden_patterns = [
            concat!("Auth", "State"),
            concat!("request_", "context("),
            concat!("private", "_seed"),
            concat!(".access", "_token"),
            concat!(".refresh", "_token"),
            concat!(".offline", "_token"),
        ];
        for source in sources {
            for forbidden in forbidden_patterns {
                assert!(
                    !source.contains(forbidden),
                    "IPC source must not reach secret material: {forbidden}"
                );
            }
        }
    }
}
