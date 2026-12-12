//! Online shift open, current, and close through the API with a local mirror.
//!
//! The server owns shift identity, expected cash, and close authorization. This
//! module only writes the `shifts` mirror; online shifts never enter the
//! outbox. Offline shifts stay out of this flow.
//!
//! `ShiftSource` is derived by the API from `OpenShiftInput.openedAtClient`
//! (`OFFLINE` when present, `ONLINE` when absent). The online open therefore
//! omits the client timestamp; only the Task 18 offline flow sends it. The
//! returned source is mirrored as-is, and `currentShift` reconciles by
//! `server_id` so a synced offline row keeps its `client_shift_id`.

use std::str::FromStr;

use rust_decimal::Decimal;

use crate::api::ApiClient;
use crate::api::error::{
    API_INVALID_RESPONSE, CONFLICT, SHIFT_NOT_FOUND, SHIFT_SYNC_REQUIRED, USER_DISABLED,
};
use crate::api::operations::{
    CloseShift, CurrentShift, OpenShift, close_shift, current_shift, open_shift,
};
use crate::auth::acting::{ActingUser, for_open_shift};
use crate::auth::session::SessionManager;
use crate::db::repos::Repositories;
use crate::db::repos::SyncState;
use crate::db::repos::shifts::{LocalShift, ShiftSource, ShiftStatus};
use crate::db::repos::users::LocalUser;
use crate::error::{AUTH_REQUIRED, PosError};
use crate::ipc::dto::{
    ShiftSource as ShiftSourceView, ShiftStatus as ShiftStatusView, ShiftView,
    SyncState as SyncStateView,
};
use crate::outbox::limits;
use crate::sales::totals;

pub struct ShiftService;

impl ShiftService {
    /// Opens an online shift for `selected` as the device-account actor.
    ///
    /// A local open shift for the cashier is rejected before the API call. The
    /// request intentionally omits `openedAtClient`: the API treats a client
    /// timestamp as an offline open, so only the offline flow sends it. The
    /// mirror trusts the server's `source` and `status`.
    pub async fn open_shift(
        client: &ApiClient,
        session: &SessionManager,
        selected: &LocalUser,
        opening_cash: &str,
    ) -> Result<ShiftView, PosError> {
        let device_id = device_user_id(session).await?;
        let database = session.database().await?;
        let shifts = Repositories::new(&database).shifts;
        if shifts.current_shift(&selected.id).await?.is_some() {
            return Err(PosError::new(
                CONFLICT,
                format!("{} already has an open shift", selected.name),
            ));
        }

        let pair = for_open_shift(&device_id, selected)?;
        let device_actor = pair.device_actor();
        let context = session.request_context(Some(&device_actor)).await?;
        let now = session.now_rfc3339();
        let request = open_shift::Variables {
            input: open_shift::OpenShiftInput {
                id: None,
                user_id: Some(pair.cashier_user_id().to_owned()),
                opening_cash: opening_cash.to_owned(),
                opened_at_client: None,
            },
        };
        let remote = client
            .graphql::<OpenShift>(&context, request)
            .await?
            .open_shift;
        let remote = remote_shift_from_open(remote)?;
        // An idempotent response may return a shift already mirrored under a
        // different client id; bind to that row instead of inserting a second
        // identity for the same server shift.
        let existing = shifts.get_shift_by_server_id(&remote.id).await?;
        let mirror = mirror_shift(remote, &now, existing.as_ref());
        shifts.save_shift(&mirror).await?;
        shift_view(&mirror)
    }

    /// Reads the selected cashier's open shift as a device-account terminal
    /// read and refreshes the local mirror.
    ///
    /// `None` means the server has no open shift; starting an offline shift is
    /// outside this online flow.
    pub async fn current_shift(
        client: &ApiClient,
        session: &SessionManager,
        user_id: &str,
    ) -> Result<Option<ShiftView>, PosError> {
        let database = session.database().await?;
        let shifts = Repositories::new(&database).shifts;

        // Never let a server read overwrite unsynced local state. A pending
        // open is the local authority; a pending close must not be reopened by
        // a stale server row.
        if let Some(local) = shifts.current_shift(user_id).await?
            && local.sync_state == SyncState::Pending
        {
            return shift_view(&local).map(Some);
        }

        let device_id = device_user_id(session).await?;
        let device_actor = ActingUser::for_terminal_read(&device_id)?;
        let context = session.request_context(Some(&device_actor)).await?;
        let request = current_shift::Variables {
            user_id: Some(user_id.to_owned()),
        };
        let Some(remote) = client
            .graphql::<CurrentShift>(&context, request)
            .await?
            .current_shift
        else {
            return Ok(None);
        };

        let remote = remote_shift_from_current(remote)?;
        // A synced offline shift keeps its offline client id and gains a
        // server id, so the response id only matches through `server_id`.
        let existing = shifts.get_shift_by_server_id(&remote.id).await?;
        if existing
            .as_ref()
            .is_some_and(|shift| shift.sync_state == SyncState::Pending)
        {
            return shifts
                .current_shift(user_id)
                .await?
                .as_ref()
                .map(shift_view)
                .transpose();
        }
        let now = session.now_rfc3339();
        let mirror = mirror_shift(remote, &now, existing.as_ref());
        shifts.save_shift(&mirror).await?;
        shift_view(&mirror).map(Some)
    }

    /// Closes the selected cashier's open shift as that cashier.
    ///
    /// A local shift without a server id must sync first (`SHIFT_SYNC_REQUIRED`);
    /// the offline close belongs to the sync flow.
    pub async fn close_shift(
        client: &ApiClient,
        session: &SessionManager,
        selected: &LocalUser,
        actual_cash: &str,
    ) -> Result<ShiftView, PosError> {
        let database = session.database().await?;
        let shifts = Repositories::new(&database).shifts;
        let local = shifts.current_shift(&selected.id).await?.ok_or_else(|| {
            PosError::new(
                SHIFT_NOT_FOUND,
                format!("{} has no open shift", selected.name),
            )
        })?;
        let server_id = local.server_id.clone().ok_or_else(|| {
            PosError::new(
                SHIFT_SYNC_REQUIRED,
                "the open shift must sync before it can be closed online",
            )
        })?;

        let cashier_actor = ActingUser::for_close_shift(selected, true)?;
        let context = session.request_context(Some(&cashier_actor)).await?;
        let now = session.now_rfc3339();
        let remote = client
            .graphql::<CloseShift>(
                &context,
                close_shift::Variables {
                    input: close_shift::CloseShiftInput {
                        actual_cash: actual_cash.to_owned(),
                        closed_at_client: Some(now.clone()),
                        shift_id: server_id,
                    },
                },
            )
            .await?
            .close_shift;

        let mirror = mirror_shift(remote_shift_from_close(remote)?, &now, Some(&local));
        shifts.save_shift(&mirror).await?;
        shift_view(&mirror)
    }

    /// Closes a stranded shift as the OWNER/ADMIN device account.
    ///
    /// Used when the cashier is inactive or lost `shifts:write`. The server is
    /// authoritative for the role and override checks; this method only picks
    /// the device actor and requires an already-synced `server_id`.
    pub async fn close_shift_device_admin(
        client: &ApiClient,
        session: &SessionManager,
        shift: &LocalShift,
        actual_cash: &str,
    ) -> Result<ShiftView, PosError> {
        let server_id = shift.server_id.clone().ok_or_else(|| {
            PosError::new(
                SHIFT_SYNC_REQUIRED,
                "the stranded shift must sync before it can be closed online",
            )
        })?;
        let device_id = device_user_id(session).await?;
        let device_actor = ActingUser::for_device_admin_close(&device_id)?;
        let context = session.request_context(Some(&device_actor)).await?;
        let now = session.now_rfc3339();
        let remote = client
            .graphql::<CloseShift>(
                &context,
                close_shift::Variables {
                    input: close_shift::CloseShiftInput {
                        actual_cash: actual_cash.to_owned(),
                        closed_at_client: Some(now.clone()),
                        shift_id: server_id,
                    },
                },
            )
            .await?
            .close_shift;

        let database = session.database().await?;
        let shifts = Repositories::new(&database).shifts;
        let mirror = mirror_shift(remote_shift_from_close(remote)?, &now, Some(shift));
        shifts.save_shift(&mirror).await?;
        shift_view(&mirror)
    }

    /// Opens a local-only CASH/DEBT shift and queues it for sync.
    ///
    /// The client UUIDv7 is the batch shift id the server will keep. Opening
    /// cash must be a non-negative whole rupiah amount because the API sync
    /// path validates `Number.isInteger`. No API call is made.
    pub async fn open_offline_shift(
        session: &SessionManager,
        selected: &LocalUser,
        opening_cash: &str,
    ) -> Result<ShiftView, PosError> {
        let opening_cash = totals::money("openingCash", opening_cash)?;
        let opening_cash = totals::money_string(opening_cash);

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
        if repositories.shifts.current_shift(&user.id).await?.is_some() {
            return Err(PosError::new(
                CONFLICT,
                format!("{} already has an open shift", user.name),
            ));
        }

        let status = limits::check(&repositories, session.data_dir()).await?;
        limits::ensure_capacity(&status)?;

        let now = session.now_rfc3339();
        let shift = LocalShift {
            client_shift_id: uuid::Uuid::now_v7().to_string(),
            server_id: None,
            user_id: user.id,
            username: user.username,
            user_name: user.name,
            status: ShiftStatus::Open,
            source: ShiftSource::Offline,
            opening_cash,
            expected_cash: None,
            actual_cash: None,
            opened_at: now.clone(),
            opened_at_client: Some(now.clone()),
            closed_at: None,
            closed_at_client: None,
            sync_state: SyncState::Pending,
            sync_error_code: None,
            sync_error_message: None,
            server_received_at: None,
            created_at: now.clone(),
            updated_at: now,
        };
        repositories.shifts.open_local_shift(&shift).await?;
        shift_view(&shift)
    }

    /// Closes any open local shift, including an online shift by its server id.
    ///
    /// Expected cash is the opening cash plus the CASH part of every completed
    /// local sale in the shift, computed inside the same transaction that
    /// writes the close and requeues the shift. Partial DEBT contributes its
    /// CASH payment; DEBT itself is never a payment. The close never calls the
    /// API.
    pub async fn close_offline_shift(
        session: &SessionManager,
        selected: &LocalUser,
        actual_cash: &str,
    ) -> Result<ShiftView, PosError> {
        let actual_cash = totals::money("actualCash", actual_cash)?;
        let actual_cash = totals::money_string(actual_cash);

        let database = session.database().await?;
        let repositories = Repositories::new(&database);
        let local = repositories
            .shifts
            .current_shift(&selected.id)
            .await?
            .ok_or_else(|| {
                PosError::new(
                    SHIFT_NOT_FOUND,
                    format!("{} has no open shift", selected.name),
                )
            })?;

        let status = limits::check(&repositories, session.data_dir()).await?;
        limits::ensure_capacity(&status)?;

        let now = session.now_rfc3339();
        let closed = LocalShift {
            status: ShiftStatus::Closed,
            expected_cash: None,
            actual_cash: Some(actual_cash),
            closed_at: Some(now.clone()),
            closed_at_client: Some(now.clone()),
            sync_state: SyncState::Pending,
            updated_at: now,
            ..local
        };
        let expected_cash = repositories
            .shifts
            .close_local_shift_computing_cash(&closed)
            .await?;
        let closed = LocalShift {
            expected_cash: Some(expected_cash),
            ..closed
        };
        shift_view(&closed)
    }
}

async fn device_user_id(session: &SessionManager) -> Result<String, PosError> {
    session.view().await.user_id.ok_or_else(|| {
        PosError::new(
            AUTH_REQUIRED,
            "the terminal session has no device account identity",
        )
    })
}

/// One server shift response shared by the three operations.
struct ServerShift {
    id: String,
    user_id: String,
    username: String,
    user_name: String,
    opening_cash: String,
    expected_cash: Option<String>,
    actual_cash: Option<String>,
    opened_at: String,
    opened_at_client: Option<String>,
    closed_at: Option<String>,
    closed_at_client: Option<String>,
    source: ShiftSource,
    status: ShiftStatus,
    received_at: String,
}

trait ShiftStatusWire {
    fn local_status(self) -> Result<ShiftStatus, PosError>;
}

trait ShiftSourceWire {
    fn local_source(self) -> Result<ShiftSource, PosError>;
}

macro_rules! wire_shift_enums {
    ($module:ident) => {
        impl ShiftStatusWire for $module::ShiftStatus {
            fn local_status(self) -> Result<ShiftStatus, PosError> {
                match self {
                    $module::ShiftStatus::OPEN => Ok(ShiftStatus::Open),
                    $module::ShiftStatus::CLOSED => Ok(ShiftStatus::Closed),
                    $module::ShiftStatus::Other(other) => {
                        Err(contract_drift("shift status", &other))
                    }
                }
            }
        }

        impl ShiftSourceWire for $module::ShiftSource {
            fn local_source(self) -> Result<ShiftSource, PosError> {
                match self {
                    $module::ShiftSource::ONLINE => Ok(ShiftSource::Online),
                    $module::ShiftSource::OFFLINE => Ok(ShiftSource::Offline),
                    $module::ShiftSource::Other(other) => {
                        Err(contract_drift("shift source", &other))
                    }
                }
            }
        }
    };
}

wire_shift_enums!(open_shift);
wire_shift_enums!(current_shift);
wire_shift_enums!(close_shift);

macro_rules! server_shift {
    ($shift:expr) => {
        ServerShift {
            id: $shift.id,
            user_id: $shift.user_id,
            username: $shift.user.username,
            user_name: $shift.user.name,
            opening_cash: $shift.opening_cash,
            expected_cash: $shift.expected_cash,
            actual_cash: $shift.actual_cash,
            opened_at: $shift.opened_at,
            opened_at_client: $shift.opened_at_client,
            closed_at: $shift.closed_at,
            closed_at_client: $shift.closed_at_client,
            source: $shift.source.local_source()?,
            status: $shift.status.local_status()?,
            received_at: $shift.received_at,
        }
    };
}

fn remote_shift_from_open(shift: open_shift::OpenShiftOpenShift) -> Result<ServerShift, PosError> {
    Ok(server_shift!(shift))
}

fn remote_shift_from_current(
    shift: current_shift::CurrentShiftCurrentShift,
) -> Result<ServerShift, PosError> {
    Ok(server_shift!(shift))
}

fn remote_shift_from_close(
    shift: close_shift::CloseShiftCloseShift,
) -> Result<ServerShift, PosError> {
    let mut remote = server_shift!(shift);
    // `closeShift` only returns a successful close; the mirror records it as
    // closed even if a future server payload lags behind that invariant.
    remote.status = ShiftStatus::Closed;
    Ok(remote)
}

fn mirror_shift(remote: ServerShift, now: &str, existing: Option<&LocalShift>) -> LocalShift {
    LocalShift {
        client_shift_id: existing
            .map(|shift| shift.client_shift_id.clone())
            .unwrap_or_else(|| remote.id.clone()),
        server_id: Some(remote.id),
        user_id: remote.user_id,
        username: remote.username,
        user_name: remote.user_name,
        status: remote.status,
        source: remote.source,
        opening_cash: remote.opening_cash,
        expected_cash: remote.expected_cash,
        actual_cash: remote.actual_cash,
        opened_at: remote.opened_at,
        opened_at_client: remote
            .opened_at_client
            .or_else(|| existing.and_then(|shift| shift.opened_at_client.clone())),
        closed_at: remote.closed_at,
        closed_at_client: remote.closed_at_client,
        sync_state: SyncState::Synced,
        sync_error_code: None,
        sync_error_message: None,
        server_received_at: Some(remote.received_at),
        created_at: existing
            .map(|shift| shift.created_at.clone())
            .unwrap_or_else(|| now.to_owned()),
        updated_at: now.to_owned(),
    }
}

pub(crate) fn shift_view(shift: &LocalShift) -> Result<ShiftView, PosError> {
    Ok(ShiftView {
        id: shift.client_shift_id.clone(),
        server_id: shift.server_id.clone(),
        user_id: shift.user_id.clone(),
        username: shift.username.clone(),
        user_name: shift.user_name.clone(),
        status: match shift.status {
            ShiftStatus::Open => ShiftStatusView::Open,
            ShiftStatus::Closed => ShiftStatusView::Closed,
        },
        source: match shift.source {
            ShiftSource::Online => ShiftSourceView::Online,
            ShiftSource::Offline => ShiftSourceView::Offline,
        },
        opening_cash: shift.opening_cash.clone(),
        expected_cash: shift.expected_cash.clone(),
        actual_cash: shift.actual_cash.clone(),
        difference: cash_difference(shift.actual_cash.as_deref(), shift.expected_cash.as_deref())?,
        opened_at: shift.opened_at.clone(),
        closed_at: shift.closed_at.clone(),
        sync_state: match shift.sync_state {
            SyncState::Pending => SyncStateView::Pending,
            SyncState::Synced => SyncStateView::Synced,
            SyncState::Quarantined => SyncStateView::Quarantined,
        },
    })
}

fn cash_difference(
    actual: Option<&str>,
    expected: Option<&str>,
) -> Result<Option<String>, PosError> {
    let (Some(actual), Some(expected)) = (actual, expected) else {
        return Ok(None);
    };
    let actual = decimal_amount("actual cash", actual)?;
    let expected = decimal_amount("expected cash", expected)?;
    Ok(Some((actual - expected).to_string()))
}

fn decimal_amount(label: &str, value: &str) -> Result<Decimal, PosError> {
    Decimal::from_str(value).map_err(|error| {
        PosError::new(
            API_INVALID_RESPONSE,
            format!("the server returned an invalid {label} amount {value:?}: {error}"),
        )
    })
}

fn contract_drift(label: &str, value: &str) -> PosError {
    PosError::new(
        API_INVALID_RESPONSE,
        format!("the server returned an unknown {label} {value:?}"),
    )
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use chrono::{DateTime, TimeZone, Utc};
    use serde_json::{Value, json};
    use wiremock::matchers::{body_string_contains, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    use zeroize::Zeroizing;

    use super::*;
    use crate::api::ApiClient;
    use crate::api::error::{
        CONFLICT, SHIFT_CLOSED, SHIFT_NOT_FOUND, SHIFT_SYNC_REQUIRED, VALIDATION_FAILED,
    };
    use crate::auth::session::SessionManager;
    use crate::config::RuntimeConfig;
    use crate::db::PosDatabase;
    use crate::db::repos::Repositories;
    use crate::db::repos::SyncState;
    use crate::db::repos::customers::Customer;
    use crate::db::repos::meta::DeviceStatus;
    use crate::db::repos::sales::{
        LocalSale, LocalSaleItem, LocalSalePayment, PaymentMethod, SaleSettlement, SaleSource,
        SaleStatus, SaleWrite,
    };
    use crate::db::repos::shifts::{ShiftSource, ShiftStatus};
    use crate::db::repos::test_support::{TIMESTAMP, open_migrated, temp_db};
    use crate::db::repos::users::{LocalUser, UserRole};
    use crate::error::{AUTH_REQUIRED, QUEUE_LIMIT};
    use crate::ipc::dto::{
        ShiftSource as ShiftSourceView, ShiftStatus as ShiftStatusView, SyncState as SyncStateView,
    };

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

    fn client_for(server: &MockServer) -> ApiClient {
        ApiClient::new(runtime_config(server)).expect("client")
    }

    async fn fixture(
        server: &MockServer,
        user_id: Option<&str>,
        access_token: Option<&str>,
    ) -> Fixture {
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
            .install_test_session(database.clone(), user_id, access_token)
            .await;

        Fixture {
            _directory: directory,
            database,
            manager,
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

    fn local_shift(client_id: &str, server_id: Option<&str>, source: ShiftSource) -> LocalShift {
        LocalShift {
            client_shift_id: client_id.to_owned(),
            server_id: server_id.map(str::to_owned),
            user_id: "cashier-1".to_owned(),
            username: "kasir".to_owned(),
            user_name: "Budi".to_owned(),
            status: ShiftStatus::Open,
            source,
            opening_cash: "100000".to_owned(),
            expected_cash: None,
            actual_cash: None,
            opened_at: TIMESTAMP.to_owned(),
            opened_at_client: Some(TIMESTAMP.to_owned()),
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

    async fn mount_error(server: &MockServer, marker: &str, code: &str) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains(marker))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": null,
                "errors": [{
                    "message": "server rejected the shift",
                    "extensions": {"code": code}
                }]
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

    fn body_variable<'a>(body: &'a Value, path: &str) -> &'a str {
        body.pointer(path)
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("missing request variable {path}"))
    }

    #[tokio::test]
    async fn open_shift_posts_the_cashier_and_saves_an_online_mirror() {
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
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;

        let view = ShiftService::open_shift(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            "100000",
        )
        .await
        .expect("open shift");

        assert_eq!(view.id, "shift-1");
        assert_eq!(view.server_id.as_deref(), Some("shift-1"));
        assert_eq!(view.user_id, "cashier-1");
        assert_eq!(view.username, "kasir");
        assert_eq!(view.user_name, "Budi");
        assert_eq!(view.status, ShiftStatusView::Open);
        assert_eq!(view.source, ShiftSourceView::Online);
        assert_eq!(view.opening_cash, "100000");
        assert_eq!(view.expected_cash.as_deref(), Some("100000"));
        assert_eq!(view.actual_cash, None);
        assert_eq!(view.difference, None);
        assert_eq!(view.opened_at, SERVER_TIME);
        assert_eq!(view.closed_at, None);
        assert_eq!(view.sync_state, SyncStateView::Synced);

        let requests = server.received_requests().await.expect("requests");
        let request = request_with_body(&requests, "mutation OpenShift");
        assert_eq!(header(request, "x-acting-user-id"), DEVICE_USER);
        assert_eq!(header(request, "authorization"), "Bearer access-token");
        let body: Value = serde_json::from_slice(&request.body).expect("request body");
        assert_eq!(body_variable(&body, "/variables/input/userId"), "cashier-1");
        assert_eq!(
            body_variable(&body, "/variables/input/openingCash"),
            "100000"
        );
        assert!(
            body.pointer("/variables/input/openedAtClient")
                .is_some_and(Value::is_null),
            "online opens must omit openedAtClient so the server stores source ONLINE"
        );
        assert!(
            body.pointer("/variables/input/id")
                .is_some_and(Value::is_null)
        );

        let repositories = Repositories::new(&fixture.database);
        let stored = repositories
            .shifts
            .current_shift("cashier-1")
            .await
            .expect("current shift")
            .expect("open shift mirror");
        assert_eq!(stored.client_shift_id, "shift-1");
        assert_eq!(stored.server_id.as_deref(), Some("shift-1"));
        assert_eq!(stored.status, ShiftStatus::Open);
        assert_eq!(stored.source, ShiftSource::Online);
        assert_eq!(stored.sync_state, SyncState::Synced);
        assert_eq!(stored.opening_cash, "100000");
        assert_eq!(stored.expected_cash.as_deref(), Some("100000"));
        assert_eq!(stored.opened_at, SERVER_TIME);
        assert_eq!(
            stored.opened_at_client, None,
            "an online open has no client open timestamp"
        );
        assert_eq!(stored.server_received_at.as_deref(), Some(SERVER_TIME));
        assert_eq!(stored.created_at, CLOCK_TIMESTAMP);
        assert_eq!(stored.updated_at, CLOCK_TIMESTAMP);
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            0,
            "online shifts must never enter the outbox"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn open_shift_mirrors_the_server_source_and_status() {
        let server = MockServer::start().await;
        mount_shift(
            &server,
            "mutation OpenShift",
            "openShift",
            shift_json(
                "shift-returned",
                "OPEN",
                "OFFLINE",
                Some("100000"),
                None,
                None,
                None,
            ),
        )
        .await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;

        let view = ShiftService::open_shift(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            "100000",
        )
        .await
        .expect("open shift");

        assert_eq!(view.source, ShiftSourceView::Offline);
        assert_eq!(view.status, ShiftStatusView::Open);

        let repositories = Repositories::new(&fixture.database);
        let stored = repositories
            .shifts
            .get_shift("shift-returned")
            .await
            .expect("get shift")
            .expect("open shift mirror");
        assert_eq!(stored.source, ShiftSource::Offline);
        assert_eq!(stored.status, ShiftStatus::Open);
        assert_eq!(stored.opened_at_client, None);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn open_shift_rejects_a_local_open_shift_before_the_api() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        Repositories::new(&fixture.database)
            .shifts
            .save_shift(&local_shift(
                "shift-existing",
                Some("server-existing"),
                ShiftSource::Online,
            ))
            .await
            .expect("seed open shift");

        let error = ShiftService::open_shift(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            "100000",
        )
        .await
        .expect_err("duplicate open shift");

        assert_eq!(error.code, CONFLICT);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "a duplicate open shift must be rejected before the API call"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn shifts_require_a_device_identity() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, None, Some(ACCESS_TOKEN)).await;

        let open = ShiftService::open_shift(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            "100000",
        )
        .await
        .expect_err("open without device identity");
        assert_eq!(open.code, AUTH_REQUIRED);

        let current =
            ShiftService::current_shift(&client_for(&server), &fixture.manager, "cashier-1")
                .await
                .expect_err("current without device identity");
        assert_eq!(current.code, AUTH_REQUIRED);

        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "missing device identity must fail before the API call"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn shifts_require_an_access_token() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, Some(DEVICE_USER), None).await;

        let open = ShiftService::open_shift(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            "100000",
        )
        .await
        .expect_err("open without token");
        assert_eq!(open.code, AUTH_REQUIRED);

        let current =
            ShiftService::current_shift(&client_for(&server), &fixture.manager, "cashier-1")
                .await
                .expect_err("current without token");
        assert_eq!(current.code, AUTH_REQUIRED);

        Repositories::new(&fixture.database)
            .shifts
            .save_shift(&local_shift(
                "shift-local",
                Some("server-shift-1"),
                ShiftSource::Online,
            ))
            .await
            .expect("seed shift");
        let close = ShiftService::close_shift(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            "100000",
        )
        .await
        .expect_err("close without token");
        assert_eq!(close.code, AUTH_REQUIRED);

        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "missing access token must fail before the API call"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn current_shift_saves_and_updates_the_online_mirror() {
        let server = MockServer::start().await;
        mount_shift(
            &server,
            "query CurrentShift",
            "currentShift",
            shift_json(
                "shift-1",
                "OPEN",
                "ONLINE",
                Some("175000"),
                None,
                None,
                None,
            ),
        )
        .await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        Repositories::new(&fixture.database)
            .shifts
            .save_shift(&local_shift(
                "shift-1",
                Some("shift-1"),
                ShiftSource::Online,
            ))
            .await
            .expect("seed mirror");

        let view = ShiftService::current_shift(&client_for(&server), &fixture.manager, "cashier-1")
            .await
            .expect("current shift")
            .expect("server shift");

        assert_eq!(view.id, "shift-1");
        assert_eq!(view.server_id.as_deref(), Some("shift-1"));
        assert_eq!(view.expected_cash.as_deref(), Some("175000"));
        assert_eq!(view.status, ShiftStatusView::Open);
        assert_eq!(view.source, ShiftSourceView::Online);
        assert_eq!(view.sync_state, SyncStateView::Synced);

        let requests = server.received_requests().await.expect("requests");
        let request = request_with_body(&requests, "query CurrentShift");
        assert_eq!(header(request, "x-acting-user-id"), DEVICE_USER);
        let body: Value = serde_json::from_slice(&request.body).expect("request body");
        assert_eq!(body_variable(&body, "/variables/userId"), "cashier-1");

        let repositories = Repositories::new(&fixture.database);
        let stored = repositories
            .shifts
            .get_shift("shift-1")
            .await
            .expect("get shift")
            .expect("mirror row");
        assert_eq!(stored.expected_cash.as_deref(), Some("175000"));
        assert_eq!(stored.server_received_at.as_deref(), Some(SERVER_TIME));
        assert_eq!(
            stored.created_at, TIMESTAMP,
            "an existing mirror keeps its creation time"
        );
        assert_eq!(
            stored.opened_at_client.as_deref(),
            Some(TIMESTAMP),
            "a server response without openedAtClient keeps the local open time"
        );
        assert_eq!(stored.updated_at, CLOCK_TIMESTAMP);
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            0
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn current_shift_reconciles_an_offline_shift_by_server_id() {
        let server = MockServer::start().await;
        mount_shift(
            &server,
            "query CurrentShift",
            "currentShift",
            shift_json(
                "server-1",
                "OPEN",
                "OFFLINE",
                Some("100000"),
                None,
                None,
                None,
            ),
        )
        .await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        Repositories::new(&fixture.database)
            .shifts
            .save_shift(&local_shift(
                "offline-1",
                Some("server-1"),
                ShiftSource::Offline,
            ))
            .await
            .expect("seed synced offline shift");

        let view = ShiftService::current_shift(&client_for(&server), &fixture.manager, "cashier-1")
            .await
            .expect("current shift")
            .expect("server shift");

        assert_eq!(view.id, "offline-1");
        assert_eq!(view.server_id.as_deref(), Some("server-1"));
        assert_eq!(view.status, ShiftStatusView::Open);
        assert_eq!(view.source, ShiftSourceView::Offline);
        assert_eq!(view.expected_cash.as_deref(), Some("100000"));

        let repositories = Repositories::new(&fixture.database);
        let stored = repositories
            .shifts
            .get_shift("offline-1")
            .await
            .expect("get shift")
            .expect("offline row");
        assert_eq!(stored.client_shift_id, "offline-1");
        assert_eq!(stored.server_id.as_deref(), Some("server-1"));
        assert_eq!(stored.status, ShiftStatus::Open);
        assert_eq!(stored.source, ShiftSource::Offline);
        assert_eq!(stored.expected_cash.as_deref(), Some("100000"));
        assert_eq!(
            stored.opened_at_client.as_deref(),
            Some(TIMESTAMP),
            "the synced offline row keeps its local open time"
        );
        assert!(
            repositories
                .shifts
                .get_shift("server-1")
                .await
                .expect("get by client id")
                .is_none(),
            "the server id must not create a second mirror row"
        );
        let rows: i64 = crate::db::repos::call(fixture.database.connection(), |connection| {
            connection.query_row("SELECT COUNT(*) FROM shifts", [], |row| row.get(0))
        })
        .await
        .expect("count shifts");
        assert_eq!(rows, 1);
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            0
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn current_shift_returns_none_without_a_server_shift() {
        let server = MockServer::start().await;
        mount_shift(&server, "query CurrentShift", "currentShift", Value::Null).await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;

        let view = ShiftService::current_shift(&client_for(&server), &fixture.manager, "cashier-1")
            .await
            .expect("current shift");

        assert!(view.is_none(), "the offline flow is not started here");
        assert!(
            Repositories::new(&fixture.database)
                .shifts
                .current_shift("cashier-1")
                .await
                .expect("current shift")
                .is_none()
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn current_shift_returns_a_pending_local_open_without_an_api_read() {
        let server = MockServer::start().await;
        mount_shift(
            &server,
            "query CurrentShift",
            "currentShift",
            shift_json(
                "server-shift-1",
                "OPEN",
                "OFFLINE",
                Some("100000"),
                None,
                None,
                None,
            ),
        )
        .await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        let mut pending = local_shift("offline-1", Some("server-shift-1"), ShiftSource::Offline);
        pending.sync_state = SyncState::Pending;
        Repositories::new(&fixture.database)
            .shifts
            .open_local_shift(&pending)
            .await
            .expect("seed pending shift");

        let view = ShiftService::current_shift(&client_for(&server), &fixture.manager, "cashier-1")
            .await
            .expect("current shift")
            .expect("local pending shift");

        assert_eq!(view.id, "offline-1");
        assert_eq!(view.status, ShiftStatusView::Open);
        assert_eq!(view.sync_state, SyncStateView::Pending);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "a pending local shift must not be refreshed from the server"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn current_shift_preserves_a_pending_local_close_and_returns_none() {
        let server = MockServer::start().await;
        mount_shift(
            &server,
            "query CurrentShift",
            "currentShift",
            shift_json(
                "server-shift-1",
                "OPEN",
                "OFFLINE",
                Some("100000"),
                None,
                None,
                None,
            ),
        )
        .await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        let repositories = Repositories::new(&fixture.database);
        let open = local_shift("offline-1", Some("server-shift-1"), ShiftSource::Offline);
        repositories
            .shifts
            .open_local_shift(&open)
            .await
            .expect("seed pending shift");
        let closed = LocalShift {
            status: ShiftStatus::Closed,
            expected_cash: Some("105000".to_owned()),
            actual_cash: Some("105000".to_owned()),
            closed_at: Some("2026-12-09T10:05:00.000Z".to_owned()),
            closed_at_client: Some("2026-12-09T10:05:00.000Z".to_owned()),
            sync_state: SyncState::Pending,
            updated_at: "2026-12-09T10:05:00.000Z".to_owned(),
            ..open
        };
        repositories
            .shifts
            .close_local_shift(&closed)
            .await
            .expect("close shift locally");

        let view = ShiftService::current_shift(&client_for(&server), &fixture.manager, "cashier-1")
            .await
            .expect("current shift");

        assert!(
            view.is_none(),
            "a queued local close stays closed even while the server says OPEN"
        );
        let stored = repositories
            .shifts
            .get_shift("offline-1")
            .await
            .expect("get shift")
            .expect("closed shift");
        assert_eq!(stored.status, ShiftStatus::Closed);
        assert_eq!(stored.expected_cash.as_deref(), Some("105000"));
        assert_eq!(stored.actual_cash.as_deref(), Some("105000"));
        assert_eq!(
            stored.closed_at.as_deref(),
            Some("2026-12-09T10:05:00.000Z")
        );
        assert_eq!(
            stored.closed_at_client.as_deref(),
            Some("2026-12-09T10:05:00.000Z")
        );
        assert_eq!(stored.sync_state, SyncState::Pending);
        let queue = repositories.outbox.list_pending(10).await.expect("queue");
        assert!(
            queue.iter().any(|item| {
                item.item_type == crate::db::repos::outbox::SyncItemType::Shift
                    && item.item_id == "offline-1"
            }),
            "the queued close must survive a server read"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn current_shift_returns_a_pending_local_open_when_the_server_has_none() {
        let server = MockServer::start().await;
        mount_shift(&server, "query CurrentShift", "currentShift", Value::Null).await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        let mut pending = local_shift("offline-1", None, ShiftSource::Offline);
        pending.sync_state = SyncState::Pending;
        Repositories::new(&fixture.database)
            .shifts
            .open_local_shift(&pending)
            .await
            .expect("seed pending shift");

        let view = ShiftService::current_shift(&client_for(&server), &fixture.manager, "cashier-1")
            .await
            .expect("current shift")
            .expect("local pending shift");
        assert_eq!(view.id, "offline-1");
        assert_eq!(view.sync_state, SyncStateView::Pending);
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
    async fn close_shift_closes_the_local_shift_and_reports_the_difference() {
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
                Some(CLOCK_TIMESTAMP),
            ),
        )
        .await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        Repositories::new(&fixture.database)
            .shifts
            .save_shift(&local_shift(
                "shift-local",
                Some("server-shift-1"),
                ShiftSource::Online,
            ))
            .await
            .expect("seed shift");

        let view = ShiftService::close_shift(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            "249000",
        )
        .await
        .expect("close shift");

        assert_eq!(view.id, "shift-local");
        assert_eq!(view.server_id.as_deref(), Some("server-shift-1"));
        assert_eq!(view.status, ShiftStatusView::Closed);
        assert_eq!(view.expected_cash.as_deref(), Some("250000"));
        assert_eq!(view.actual_cash.as_deref(), Some("249000"));
        assert_eq!(view.difference.as_deref(), Some("-1000"));
        assert_eq!(view.closed_at.as_deref(), Some(SERVER_TIME));
        assert_eq!(view.sync_state, SyncStateView::Synced);

        let requests = server.received_requests().await.expect("requests");
        let request = request_with_body(&requests, "mutation CloseShift");
        assert_eq!(
            header(request, "x-acting-user-id"),
            "cashier-1",
            "closing runs as the cashier who owns the shift, not the device"
        );
        let body: Value = serde_json::from_slice(&request.body).expect("request body");
        assert_eq!(
            body_variable(&body, "/variables/input/shiftId"),
            "server-shift-1"
        );
        assert_eq!(
            body_variable(&body, "/variables/input/actualCash"),
            "249000"
        );
        assert_eq!(
            body_variable(&body, "/variables/input/closedAtClient"),
            CLOCK_TIMESTAMP
        );

        let repositories = Repositories::new(&fixture.database);
        let stored = repositories
            .shifts
            .get_shift("shift-local")
            .await
            .expect("get shift")
            .expect("closed shift");
        assert_eq!(stored.status, ShiftStatus::Closed);
        assert_eq!(stored.expected_cash.as_deref(), Some("250000"));
        assert_eq!(stored.actual_cash.as_deref(), Some("249000"));
        assert_eq!(stored.closed_at.as_deref(), Some(SERVER_TIME));
        assert_eq!(stored.closed_at_client.as_deref(), Some(CLOCK_TIMESTAMP));
        assert_eq!(stored.sync_state, SyncState::Synced);
        assert_eq!(
            repositories
                .shifts
                .current_shift("cashier-1")
                .await
                .expect("current shift"),
            None
        );
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            0,
            "online closes must never enter the outbox"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn close_shift_requires_an_open_local_shift() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;

        let error = ShiftService::close_shift(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            "100000",
        )
        .await
        .expect_err("missing shift");

        assert_eq!(error.code, SHIFT_NOT_FOUND);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "a missing shift must fail before the API call"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn close_shift_requires_a_synced_shift() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        Repositories::new(&fixture.database)
            .shifts
            .open_local_shift(&local_shift("shift-offline", None, ShiftSource::Offline))
            .await
            .expect("seed offline shift");

        let error = ShiftService::close_shift(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            "100000",
        )
        .await
        .expect_err("offline-only shift");

        assert_eq!(error.code, SHIFT_SYNC_REQUIRED);
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "an offline-only shift must fail before the API call"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn device_admin_close_uses_the_device_account() {
        let server = MockServer::start().await;
        mount_shift(
            &server,
            "mutation CloseShift",
            "closeShift",
            shift_json(
                "server-shift-9",
                "CLOSED",
                "OFFLINE",
                Some("120000"),
                Some("100000"),
                Some(SERVER_TIME),
                Some(CLOCK_TIMESTAMP),
            ),
        )
        .await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        let shift = local_shift(
            "shift-stranded",
            Some("server-shift-9"),
            ShiftSource::Offline,
        );
        Repositories::new(&fixture.database)
            .shifts
            .save_shift(&shift)
            .await
            .expect("seed stranded shift");

        let view = ShiftService::close_shift_device_admin(
            &client_for(&server),
            &fixture.manager,
            &shift,
            "100000",
        )
        .await
        .expect("device admin close");

        assert_eq!(view.id, "shift-stranded");
        assert_eq!(view.server_id.as_deref(), Some("server-shift-9"));
        assert_eq!(view.status, ShiftStatusView::Closed);
        assert_eq!(view.source, ShiftSourceView::Offline);
        assert_eq!(view.expected_cash.as_deref(), Some("120000"));
        assert_eq!(view.actual_cash.as_deref(), Some("100000"));
        assert_eq!(view.difference.as_deref(), Some("-20000"));

        let requests = server.received_requests().await.expect("requests");
        let request = request_with_body(&requests, "mutation CloseShift");
        assert_eq!(
            header(request, "x-acting-user-id"),
            DEVICE_USER,
            "a stranded shift is closed by the device admin account"
        );
        let body: Value = serde_json::from_slice(&request.body).expect("request body");
        assert_eq!(
            body_variable(&body, "/variables/input/shiftId"),
            "server-shift-9"
        );
        assert_eq!(
            body_variable(&body, "/variables/input/actualCash"),
            "100000"
        );

        let stored = Repositories::new(&fixture.database)
            .shifts
            .get_shift("shift-stranded")
            .await
            .expect("get shift")
            .expect("closed shift");
        assert_eq!(stored.status, ShiftStatus::Closed);
        assert_eq!(stored.source, ShiftSource::Offline);
        assert_eq!(stored.sync_state, SyncState::Synced);

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn api_shift_errors_propagate() {
        let server = MockServer::start().await;
        mount_error(&server, "mutation OpenShift", CONFLICT).await;
        mount_error(&server, "query CurrentShift", "INVALID_SHIFT").await;
        mount_error(&server, "mutation CloseShift", SHIFT_CLOSED).await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;

        let open = ShiftService::open_shift(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            "100000",
        )
        .await
        .expect_err("server conflict");
        assert_eq!(open.code, CONFLICT);

        let current =
            ShiftService::current_shift(&client_for(&server), &fixture.manager, "cashier-1")
                .await
                .expect_err("server invalid shift");
        assert_eq!(current.code, "INVALID_SHIFT");

        Repositories::new(&fixture.database)
            .shifts
            .save_shift(&local_shift(
                "shift-local",
                Some("server-shift-1"),
                ShiftSource::Online,
            ))
            .await
            .expect("seed shift");
        let close = ShiftService::close_shift(
            &client_for(&server),
            &fixture.manager,
            &selected(),
            "100000",
        )
        .await
        .expect_err("server closed shift");
        assert_eq!(close.code, SHIFT_CLOSED);

        fixture.shutdown().await;
    }

    async fn seed_cashier(fixture: &Fixture) {
        Repositories::new(&fixture.database)
            .users
            .upsert_user(&LocalUser {
                id: "cashier-1".to_owned(),
                username: "kasir".to_owned(),
                name: "Budi".to_owned(),
                role: UserRole::Cashier,
                is_active: true,
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed cashier");
    }

    fn sale_write(
        order_id: &str,
        client_seq: i64,
        shift_id: &str,
        total: &str,
        settlement: SaleSettlement,
        sync_state: SyncState,
        cash: Option<&str>,
    ) -> SaleWrite {
        let created_at = TIMESTAMP.to_owned();
        let cash = cash.map(str::to_owned);
        let payments = cash
            .iter()
            .enumerate()
            .map(|(index, amount)| LocalSalePayment {
                id: format!("{order_id}-payment-{index}"),
                sale_id: order_id.to_owned(),
                line_no: index as i64 + 1,
                method: PaymentMethod::Cash,
                amount: amount.clone(),
                cash_received: Some(amount.clone()),
                change: Some("0".to_owned()),
                payment_ref: None,
                paid_at: created_at.clone(),
                shift_id: Some(shift_id.to_owned()),
                received_by_user_id: Some("cashier-1".to_owned()),
                created_at: created_at.clone(),
            })
            .collect::<Vec<_>>();
        SaleWrite {
            sale: LocalSale {
                client_order_id: order_id.to_owned(),
                server_id: None,
                invoice_no: None,
                client_seq,
                shift_id: shift_id.to_owned(),
                user_id: "cashier-1".to_owned(),
                username: "kasir".to_owned(),
                user_name: "Budi".to_owned(),
                customer_id: (settlement == SaleSettlement::Debt).then(|| "customer-1".to_owned()),
                customer_name: (settlement == SaleSettlement::Debt).then(|| "Sari".to_owned()),
                settlement,
                source: SaleSource::Offline,
                status: SaleStatus::Completed,
                subtotal: total.to_owned(),
                discount: "0".to_owned(),
                total_amount: total.to_owned(),
                refunded_amount: "0".to_owned(),
                voided_at: None,
                void_reason: None,
                returns_json: "[]".to_owned(),
                mirror_refresh_pending: false,
                signature: Some("v1:key-1:signature".to_owned()),
                sync_state,
                sync_error_code: None,
                sync_error_message: None,
                client_created_at: created_at.clone(),
                created_at: created_at.clone(),
                server_received_at: None,
                updated_at: created_at.clone(),
            },
            items: vec![LocalSaleItem {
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
                unit_price: total.to_owned(),
                discount: "0".to_owned(),
                subtotal: total.to_owned(),
                server_item_id: None,
                created_at,
            }],
            payments,
            movements: vec![],
            balances: vec![],
        }
    }

    #[tokio::test]
    async fn offline_open_writes_a_uuidv7_shift_and_shift_queue_row() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        seed_cashier(&fixture).await;

        let view = ShiftService::open_offline_shift(&fixture.manager, &selected(), "100000")
            .await
            .expect("open offline shift");

        let parsed = uuid::Uuid::parse_str(&view.id).expect("client shift is a UUID");
        assert_eq!(
            parsed.get_version_num(),
            7,
            "client shift id must be UUIDv7"
        );
        assert_eq!(view.server_id, None);
        assert_eq!(view.status, ShiftStatusView::Open);
        assert_eq!(view.source, ShiftSourceView::Offline);
        assert_eq!(view.opening_cash, "100000");
        assert_eq!(view.expected_cash, None);
        assert_eq!(view.actual_cash, None);
        assert_eq!(view.sync_state, SyncStateView::Pending);
        assert_eq!(view.opened_at, CLOCK_TIMESTAMP);

        let repositories = Repositories::new(&fixture.database);
        let stored = repositories
            .shifts
            .get_shift(&view.id)
            .await
            .expect("get shift")
            .expect("offline shift");
        assert_eq!(stored.server_id, None);
        assert_eq!(stored.source, ShiftSource::Offline);
        assert_eq!(stored.sync_state, SyncState::Pending);
        assert_eq!(stored.opened_at, CLOCK_TIMESTAMP);
        assert_eq!(stored.opened_at_client.as_deref(), Some(CLOCK_TIMESTAMP));
        let queued = repositories.outbox.list_pending(10).await.expect("queue");
        assert_eq!(queued.len(), 1);
        assert_eq!(
            queued[0].item_type,
            crate::db::repos::outbox::SyncItemType::Shift
        );
        assert_eq!(queued[0].item_id, view.id);

        let repeat = ShiftService::open_offline_shift(&fixture.manager, &selected(), "100000")
            .await
            .expect_err("second open shift");
        assert_eq!(repeat.code, CONFLICT);
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            1,
            "a rejected second open must not queue another shift"
        );
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "offline open must make no API call"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn offline_open_requires_a_non_negative_integral_opening_cash() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        seed_cashier(&fixture).await;

        for value in ["-1", "1000.5", "abc", ""] {
            let error = ShiftService::open_offline_shift(&fixture.manager, &selected(), value)
                .await
                .expect_err("invalid opening cash");
            assert_eq!(error.code, VALIDATION_FAILED, "opening cash {value:?}");
        }
        assert_eq!(
            Repositories::new(&fixture.database)
                .outbox
                .pending_count()
                .await
                .expect("pending"),
            0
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
    async fn offline_close_computes_expected_cash_from_cash_and_partial_debt_only() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        seed_cashier(&fixture).await;
        let repositories = Repositories::new(&fixture.database);
        let opened = ShiftService::open_offline_shift(&fixture.manager, &selected(), "100000")
            .await
            .expect("open offline shift");
        repositories
            .customers
            .upsert_customer(&Customer {
                id: "customer-1".to_owned(),
                name: "Sari".to_owned(),
                phone: None,
                address: None,
                notes: None,
                is_active: true,
                outstanding_receivable: "0".to_owned(),
                created_at: TIMESTAMP.to_owned(),
                updated_at: TIMESTAMP.to_owned(),
            })
            .await
            .expect("seed debt customer");

        repositories
            .sales
            .insert_sale_with_items_and_outbox(&sale_write(
                "sale-cash",
                1,
                &opened.id,
                "5000",
                SaleSettlement::Cash,
                SyncState::Pending,
                Some("5000"),
            ))
            .await
            .expect("queue cash sale");
        repositories
            .sales
            .insert_sale_with_items_and_outbox(&sale_write(
                "sale-partial-debt",
                2,
                &opened.id,
                "10000",
                SaleSettlement::Debt,
                SyncState::Pending,
                Some("3000"),
            ))
            .await
            .expect("queue partial debt sale");
        repositories
            .sales
            .insert_sale_with_items_and_outbox(&sale_write(
                "sale-full-debt",
                3,
                &opened.id,
                "7000",
                SaleSettlement::Debt,
                SyncState::Pending,
                None,
            ))
            .await
            .expect("queue full debt sale");
        repositories
            .sales
            .insert_sale_with_items_and_outbox(&sale_write(
                "sale-synced-cash",
                4,
                &opened.id,
                "2000",
                SaleSettlement::Cash,
                SyncState::Pending,
                Some("2000"),
            ))
            .await
            .expect("queue synced cash sale");
        repositories
            .sales
            .mark_sale_synced(&crate::db::repos::sales::SaleSyncUpdate {
                client_order_id: "sale-synced-cash".to_owned(),
                server_id: "server-sale-2".to_owned(),
                invoice_no: Some("INV-2".to_owned()),
                server_received_at: Some(SERVER_TIME.to_owned()),
                updated_at: SERVER_TIME.to_owned(),
            })
            .await
            .expect("mark synced");

        let view = ShiftService::close_offline_shift(&fixture.manager, &selected(), "110000")
            .await
            .expect("close offline shift");

        assert_eq!(
            view.expected_cash.as_deref(),
            Some("110000"),
            "opening 100000 + cash 5000 + partial-debt cash 3000 + synced cash 2000"
        );
        assert_eq!(view.actual_cash.as_deref(), Some("110000"));
        assert_eq!(view.difference.as_deref(), Some("0"));
        assert_eq!(view.status, ShiftStatusView::Closed);
        assert_eq!(view.source, ShiftSourceView::Offline);
        assert_eq!(view.sync_state, SyncStateView::Pending);

        let stored = repositories
            .shifts
            .get_shift(&opened.id)
            .await
            .expect("get shift")
            .expect("closed shift");
        assert_eq!(stored.status, ShiftStatus::Closed);
        assert_eq!(stored.expected_cash.as_deref(), Some("110000"));
        assert_eq!(stored.actual_cash.as_deref(), Some("110000"));
        assert_eq!(stored.closed_at.as_deref(), Some(CLOCK_TIMESTAMP));
        assert_eq!(stored.closed_at_client.as_deref(), Some(CLOCK_TIMESTAMP));
        assert_eq!(stored.sync_state, SyncState::Pending);
        let queue = repositories.outbox.list_pending(100).await.expect("queue");
        assert!(
            queue.iter().any(|item| {
                item.item_type == crate::db::repos::outbox::SyncItemType::Shift
                    && item.item_id == opened.id
            }),
            "the closed shift must stay queued"
        );
        assert_eq!(
            queue
                .iter()
                .filter(|item| item.item_type == crate::db::repos::outbox::SyncItemType::Sale)
                .count(),
            3,
            "synced sales leave the queue; unsynced sales are never deleted"
        );
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "offline close must make no API call"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn offline_close_accepts_an_online_shift_by_its_existing_id() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        seed_cashier(&fixture).await;
        let online = local_shift(
            "server-shift-1",
            Some("server-shift-1"),
            ShiftSource::Online,
        );
        Repositories::new(&fixture.database)
            .shifts
            .save_shift(&online)
            .await
            .expect("seed online shift");
        Repositories::new(&fixture.database)
            .sales
            .insert_sale_with_items_and_outbox(&sale_write(
                "sale-online-cash",
                1,
                "server-shift-1",
                "5000",
                SaleSettlement::Cash,
                SyncState::Pending,
                Some("5000"),
            ))
            .await
            .expect("seed cash sale");

        let view = ShiftService::close_offline_shift(&fixture.manager, &selected(), "104000")
            .await
            .expect("close online shift offline");

        assert_eq!(view.id, "server-shift-1");
        assert_eq!(view.server_id.as_deref(), Some("server-shift-1"));
        assert_eq!(view.source, ShiftSourceView::Online);
        assert_eq!(view.status, ShiftStatusView::Closed);
        assert_eq!(view.expected_cash.as_deref(), Some("105000"));
        assert_eq!(view.sync_state, SyncStateView::Pending);
        let queue = Repositories::new(&fixture.database)
            .outbox
            .list_pending(10)
            .await
            .expect("queue");
        assert!(queue.iter().any(|item| {
            item.item_type == crate::db::repos::outbox::SyncItemType::Shift
                && item.item_id == "server-shift-1"
        }));
        assert!(
            server
                .received_requests()
                .await
                .expect("requests")
                .is_empty(),
            "an online shift closed locally must not call closeShift"
        );

        fixture.shutdown().await;
    }

    #[tokio::test]
    async fn offline_close_requires_an_open_local_shift() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        seed_cashier(&fixture).await;

        let error = ShiftService::close_offline_shift(&fixture.manager, &selected(), "100000")
            .await
            .expect_err("missing shift");
        assert_eq!(error.code, SHIFT_NOT_FOUND);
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
    async fn a_full_queue_blocks_offline_close_without_touching_the_shift() {
        let server = MockServer::start().await;
        let fixture = fixture(&server, Some(DEVICE_USER), Some(ACCESS_TOKEN)).await;
        seed_cashier(&fixture).await;
        let repositories = Repositories::new(&fixture.database);
        let opened = ShiftService::open_offline_shift(&fixture.manager, &selected(), "100000")
            .await
            .expect("open offline shift");
        fixture
            .database
            .connection()
            .call(|connection| {
                let transaction = connection.transaction()?;
                for index in 0..9_999 {
                    transaction.execute(
                        "INSERT INTO sync_queue (
                            item_type, item_id, status, created_at, updated_at
                         ) VALUES ('SALE', ?1, 'PENDING', ?2, ?2)",
                        rusqlite::params![format!("sale-{index}"), TIMESTAMP],
                    )?;
                }
                transaction.commit()
            })
            .await
            .expect("fill queue");

        let error = ShiftService::close_offline_shift(&fixture.manager, &selected(), "100000")
            .await
            .expect_err("queue full");
        assert_eq!(error.code, QUEUE_LIMIT);

        let stored = repositories
            .shifts
            .get_shift(&opened.id)
            .await
            .expect("get shift")
            .expect("shift stays open");
        assert_eq!(stored.status, ShiftStatus::Open);
        assert_eq!(
            repositories.outbox.pending_count().await.expect("pending"),
            10_000,
            "a blocked close must not delete unsynced rows"
        );

        fixture.shutdown().await;
    }
}
