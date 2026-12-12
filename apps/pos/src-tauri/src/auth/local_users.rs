//! Local sales-user refresh, reconciliation, and default cashier selection.
//!
//! The server is the source of truth for user identity and roles. This module
//! refreshes the encrypted `local_users` mirror from `Me` + `posUsers`, then
//! persists the selected cashier so the next unlock can restore it.

use crate::api::ApiClient;
use crate::api::error::{FORBIDDEN, NOT_FOUND, USER_DISABLED};
use crate::api::operations::{Me, PosUsers, me, pos_users};
use crate::auth::acting::{ActingUser, is_sales_role};
use crate::auth::session::SessionManager;
use crate::db::PosDatabase;
use crate::db::repos::Repositories;
use crate::db::repos::users::{LocalUser, UserRole};
use crate::error::{AUTH_REQUIRED, PosError};
use crate::ipc::dto::{PosUserView, Role};

/// Settings key holding the last cashier selected on this terminal.
pub const LAST_LOCAL_USER_KEY: &str = "last_local_user_id";

/// Proves that the device account behind the current access token is active.
///
/// Runs `Me` as the token subject with no acting header. Only an identity that
/// matches the session account is proof; every other result fails closed.
pub(crate) async fn verify_device_account_active(
    client: &ApiClient,
    session: &SessionManager,
) -> Result<(), PosError> {
    let context = session.request_context(None).await?;
    let device = client.graphql::<Me>(&context, me::Variables {}).await?.me;
    match session.view().await.user_id {
        Some(user_id) if user_id == device.id && device.is_active => Ok(()),
        Some(user_id) if user_id == device.id => Err(PosError::new(
            USER_DISABLED,
            "the device account is disabled",
        )),
        Some(_) => Err(PosError::new(
            FORBIDDEN,
            "the device account identity does not match the terminal session",
        )),
        None => Err(PosError::new(
            AUTH_REQUIRED,
            "the terminal session has no stored account identity",
        )),
    }
}

/// Refreshes the local mirror with the sales users this device account may use.
///
/// `Me` identifies the device account and runs header-free by contract; the
/// device account id is then compared with the session's stored account id so
/// an unexpected API identity can never seed the local mirror. `PosUsers` runs
/// as the device account and requires the validated acting header. Rows for the
/// device itself, roles outside OWNER/ADMIN/CASHIER, and owners on an ADMIN
/// device are excluded. The caller passes the client built from the session's
/// runtime config/origin; the parameter stays explicit so services and tests
/// share one transport.
pub async fn refresh_local_users(
    client: &ApiClient,
    session: &SessionManager,
) -> Result<Vec<PosUserView>, PosError> {
    let me_context = session.request_context(None).await?;
    let device = client
        .graphql::<Me>(&me_context, me::Variables {})
        .await?
        .me;

    match session.view().await.user_id {
        Some(user_id) if user_id == device.id && device.is_active => {}
        Some(user_id) if user_id == device.id => {
            return Err(PosError::new(
                USER_DISABLED,
                "the device account is disabled",
            ));
        }
        Some(_) => {
            return Err(PosError::new(
                FORBIDDEN,
                "the API identity does not match the terminal session account",
            ));
        }
        None => {
            return Err(PosError::new(
                AUTH_REQUIRED,
                "the terminal session has no stored account identity",
            ));
        }
    }

    let users_actor = ActingUser::for_terminal_read(&device.id)?;
    let users_context = session.request_context(Some(&users_actor)).await?;
    let remote_users = client
        .graphql::<PosUsers>(&users_context, pos_users::Variables {})
        .await?
        .pos_users;

    let updated_at = session.now_rfc3339();
    let exclude_owner = matches!(device.role, me::UserRole::ADMIN);
    let mut snapshot = Vec::new();
    for remote in remote_users {
        if remote.id == device.id {
            continue;
        }
        let Some((role, db_role)) = sales_role(&remote.id, &remote.role) else {
            continue;
        };
        if exclude_owner && role == Role::Owner {
            continue;
        }
        snapshot.push(LocalUser {
            id: remote.id,
            username: remote.username,
            name: remote.name,
            role: db_role,
            is_active: true,
            created_at: updated_at.clone(),
            updated_at: updated_at.clone(),
        });
    }
    snapshot.sort_by(|left, right| {
        left.name
            .cmp(&right.name)
            .then_with(|| left.id.cmp(&right.id))
    });

    let database = session.database().await?;
    Repositories::new(&database)
        .users
        .sync_local_users(&snapshot, &updated_at)
        .await?;

    Ok(snapshot.iter().map(view_from_local).collect())
}

/// Persists and returns an active sales user.
///
/// Missing users fail with `NOT_FOUND`, inactive users with `USER_DISABLED`,
/// and active non-sales roles with `FORBIDDEN`. The setting is written only
/// after every policy check passes, so a failed selection leaves the previous
/// value unchanged.
///
/// These free selection functions cannot know the device role. They rely on
/// the refreshed mirror: an OWNER row on an ADMIN device was already excluded
/// by [`refresh_local_users`], and the server plus the acting-user policy stay
/// authoritative for that case.
pub async fn select_local_user(
    database: &PosDatabase,
    id: &str,
    updated_at: &str,
) -> Result<LocalUser, PosError> {
    let repositories = Repositories::new(database);
    let user = repositories
        .users
        .find_user(id)
        .await?
        .ok_or_else(|| PosError::new(NOT_FOUND, "the selected local user does not exist"))?;
    if !user.is_active {
        return Err(PosError::new(
            USER_DISABLED,
            "the selected local user is disabled",
        ));
    }
    if !is_sales_role(user.role) {
        return Err(PosError::new(
            FORBIDDEN,
            "the selected local user is not a sales user",
        ));
    }

    repositories
        .settings
        .set(LAST_LOCAL_USER_KEY, id, updated_at)
        .await?;
    Ok(user)
}

/// Returns the persisted selection only while it resolves to an active sales
/// user; a stale, disabled, or non-sales selection is cleared.
///
/// The compare-and-delete removes the key only when it still holds the value
/// that was just rejected, so a concurrent new selection is not lost. Like
/// [`select_local_user`], this relies on the refreshed mirror rather than the
/// device role; an OWNER row on an ADMIN device is filtered by
/// [`refresh_local_users`].
pub async fn default_local_user(database: &PosDatabase) -> Result<Option<LocalUser>, PosError> {
    let repositories = Repositories::new(database);
    let Some(id) = repositories.settings.get(LAST_LOCAL_USER_KEY).await? else {
        return Ok(None);
    };

    match repositories.users.find_user(&id).await? {
        Some(user) if user.is_active && is_sales_role(user.role) => Ok(Some(user)),
        _ => {
            repositories
                .settings
                .delete_if_value(LAST_LOCAL_USER_KEY, &id)
                .await?;
            Ok(None)
        }
    }
}

fn sales_role(user_id: &str, role: &pos_users::UserRole) -> Option<(Role, UserRole)> {
    match role {
        pos_users::UserRole::OWNER => Some((Role::Owner, UserRole::Owner)),
        pos_users::UserRole::ADMIN => Some((Role::Admin, UserRole::Admin)),
        pos_users::UserRole::CASHIER => Some((Role::Cashier, UserRole::Cashier)),
        pos_users::UserRole::WAREHOUSE => {
            tracing::debug!(user_id, "skipping a WAREHOUSE user; it is not a sales user");
            None
        }
        pos_users::UserRole::Other(other) => {
            tracing::warn!(user_id, role = %other, "skipping an unknown local-user role");
            None
        }
    }
}

pub(crate) fn view_from_local(user: &LocalUser) -> PosUserView {
    PosUserView {
        id: user.id.clone(),
        username: user.username.clone(),
        name: user.name.clone(),
        role: match user.role {
            UserRole::Owner => Role::Owner,
            UserRole::Admin => Role::Admin,
            UserRole::Cashier => Role::Cashier,
            UserRole::Warehouse => Role::Warehouse,
        },
    }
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
    use crate::api::error::{FORBIDDEN, NOT_FOUND, USER_DISABLED};
    use crate::auth::session::SessionManager;
    use crate::config::RuntimeConfig;
    use crate::db::PosDatabase;
    use crate::db::repos::Repositories;
    use crate::db::repos::SyncState;
    use crate::db::repos::meta::DeviceStatus;
    use crate::db::repos::outbox::SyncItemType;
    use crate::db::repos::sales::{LocalSale, SaleSettlement, SaleSource, SaleStatus, SaleWrite};
    use crate::db::repos::shifts::{LocalShift, ShiftSource, ShiftStatus};
    use crate::db::repos::test_support::{TEST_KEY, TIMESTAMP, open_migrated, temp_db};
    use crate::db::repos::users::{LocalUser, UserRole};
    use crate::ipc::dto::Role;

    const DEVICE_USER: &str = "device-user";
    const ACCESS_TOKEN: &str = "access-token";
    const DEVICE_ID: &str = "device-1";
    const OLD_CREATED_AT: &str = "2026-01-01T00:00:00.000Z";
    const CLOCK_TIMESTAMP: &str = "2026-12-09T10:00:00.000Z";

    struct Fixture {
        directory: tempfile::TempDir,
        path: std::path::PathBuf,
        database: PosDatabase,
        manager: SessionManager,
    }

    fn runtime_config(server: &MockServer) -> RuntimeConfig {
        RuntimeConfig {
            api_base_url: reqwest::Url::parse(&format!("{}/graphql", server.uri()))
                .expect("graphql url"),
            support_phone: None,
            support_qr: None,
        }
    }

    fn fixed_now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 9, 10, 0, 0)
            .single()
            .expect("fixed test time")
    }

    fn manager_for(server: &MockServer, directory: &tempfile::TempDir) -> SessionManager {
        SessionManager::new_with_clock(
            ApiClient::new(runtime_config(server)).expect("client"),
            directory.path(),
            Zeroizing::new([0x42; 32]),
            Arc::new(fixed_now),
        )
    }

    fn client_for(server: &MockServer) -> ApiClient {
        ApiClient::new(runtime_config(server)).expect("client")
    }

    async fn fixture(server: &MockServer) -> Fixture {
        let (directory, path) = temp_db();
        let database = open_migrated(&path).await;
        Repositories::new(&database)
            .meta
            .set_device_state(Some(DEVICE_ID), Some(DeviceStatus::Active), TIMESTAMP)
            .await
            .expect("seed device meta");
        let manager = manager_for(server, &directory);
        manager
            .install_test_session(database.clone(), Some(DEVICE_USER), Some(ACCESS_TOKEN))
            .await;

        Fixture {
            directory,
            path,
            database,
            manager,
        }
    }

    async fn mount_me(server: &MockServer, id: &str, role: &str) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Me"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "me": {
                        "id": id,
                        "username": "perangkat",
                        "name": "Akun Perangkat",
                        "role": role,
                        "isActive": true
                    }
                }
            })))
            .mount(server)
            .await;
    }

    async fn mount_me_inactive(server: &MockServer, id: &str, role: &str) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query Me"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "me": {
                        "id": id,
                        "username": "perangkat",
                        "name": "Akun Perangkat",
                        "role": role,
                        "isActive": false
                    }
                }
            })))
            .mount(server)
            .await;
    }

    async fn mount_users(server: &MockServer, users: Value) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query PosUsers"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"data": {"posUsers": users}})),
            )
            .mount(server)
            .await;
    }

    async fn mount_users_error(server: &MockServer, code: &str) {
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(body_string_contains("query PosUsers"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": null,
                "errors": [{
                    "message": "server menolak daftar pengguna",
                    "extensions": {"code": code}
                }]
            })))
            .mount(server)
            .await;
    }

    fn user(id: &str, username: &str, name: &str, role: UserRole) -> LocalUser {
        LocalUser {
            id: id.to_owned(),
            username: username.to_owned(),
            name: name.to_owned(),
            role,
            is_active: true,
            created_at: TIMESTAMP.to_owned(),
            updated_at: TIMESTAMP.to_owned(),
        }
    }

    fn view(id: &str, username: &str, name: &str, role: Role) -> PosUserView {
        PosUserView {
            id: id.to_owned(),
            username: username.to_owned(),
            name: name.to_owned(),
            role,
        }
    }

    fn shift(id: &str, user_id: &str) -> LocalShift {
        LocalShift {
            client_shift_id: id.to_owned(),
            server_id: None,
            user_id: user_id.to_owned(),
            username: "stale".to_owned(),
            user_name: "Kasir Lama".to_owned(),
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

    fn sale(id: &str, user_id: &str) -> LocalSale {
        LocalSale {
            client_order_id: id.to_owned(),
            server_id: None,
            invoice_no: None,
            client_seq: 1,
            shift_id: "shift-1".to_owned(),
            user_id: user_id.to_owned(),
            username: "stale".to_owned(),
            user_name: "Kasir Lama".to_owned(),
            customer_id: None,
            customer_name: None,
            settlement: SaleSettlement::Cash,
            source: SaleSource::Offline,
            status: SaleStatus::Completed,
            subtotal: "5000".to_owned(),
            discount: "0".to_owned(),
            total_amount: "5000".to_owned(),
            refunded_amount: "0".to_owned(),
            voided_at: None,
            void_reason: None,
            returns_json: "[]".to_owned(),
            mirror_refresh_pending: false,
            signature: None,
            sync_state: SyncState::Pending,
            sync_error_code: None,
            sync_error_message: None,
            client_created_at: TIMESTAMP.to_owned(),
            created_at: TIMESTAMP.to_owned(),
            server_received_at: None,
            updated_at: TIMESTAMP.to_owned(),
        }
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

    async fn setting_updated_at(database: &PosDatabase, key: &'static str) -> String {
        crate::db::repos::call(database.connection(), move |connection| {
            connection.query_row(
                "SELECT updated_at FROM settings WHERE key = ?1",
                rusqlite::params![key],
                |row| row.get(0),
            )
        })
        .await
        .expect("read setting updated_at")
    }

    #[tokio::test]
    async fn owner_device_excludes_only_itself_and_sorts_sales_users() {
        let server = MockServer::start().await;
        mount_me(&server, DEVICE_USER, "OWNER").await;
        mount_users(
            &server,
            json!([
                {"id": DEVICE_USER, "username": "perangkat", "name": "Akun Perangkat", "role": "OWNER"},
                {"id": "user-cashier", "username": "kasir", "name": "Budi", "role": "CASHIER"},
                {"id": "user-admin", "username": "admin", "name": "Ani", "role": "ADMIN"},
                {"id": "user-warehouse", "username": "gudang", "name": "Gudang", "role": "WAREHOUSE"},
                {"id": "user-auditor", "username": "auditor", "name": "Auditor", "role": "AUDITOR"}
            ]),
        )
        .await;
        let fixture = fixture(&server).await;

        let views = refresh_local_users(&client_for(&server), &fixture.manager)
            .await
            .expect("refresh users");

        assert_eq!(
            views,
            vec![
                view("user-admin", "admin", "Ani", Role::Admin),
                view("user-cashier", "kasir", "Budi", Role::Cashier),
            ]
        );

        let requests = server.received_requests().await.expect("requests");
        let users_request = request_with_body(&requests, "query PosUsers");
        assert_eq!(
            users_request
                .headers
                .get("x-acting-user-id")
                .expect("acting user header")
                .to_str()
                .expect("header text"),
            DEVICE_USER
        );
        let me_request = request_with_body(&requests, "query Me");
        // Me is a header-free terminal read by API contract; only PosUsers
        // uses the validated acting header.
        assert!(
            me_request.headers.get("x-acting-user-id").is_none(),
            "Me is header-free by contract; only PosUsers requires the acting header"
        );

        let stored = Repositories::new(&fixture.database)
            .users
            .list_users()
            .await
            .expect("list users");
        let active: Vec<&str> = stored
            .iter()
            .filter(|user| user.is_active)
            .map(|user| user.id.as_str())
            .collect();
        assert_eq!(active, vec!["user-admin", "user-cashier"]);
    }

    #[tokio::test]
    async fn admin_device_excludes_owner_rows() {
        let server = MockServer::start().await;
        mount_me(&server, DEVICE_USER, "ADMIN").await;
        mount_users(
            &server,
            json!([
                {"id": DEVICE_USER, "username": "perangkat", "name": "Akun Perangkat", "role": "ADMIN"},
                {"id": "user-owner", "username": "owner", "name": "Owner", "role": "OWNER"},
                {"id": "user-admin-2", "username": "admin2", "name": "Admin Dua", "role": "ADMIN"},
                {"id": "user-cashier", "username": "kasir", "name": "Kasir", "role": "CASHIER"}
            ]),
        )
        .await;
        let fixture = fixture(&server).await;
        let repositories = Repositories::new(&fixture.database);
        repositories
            .users
            .upsert_user(&user("user-owner", "owner", "Owner", UserRole::Owner))
            .await
            .expect("seed owner");

        let views = refresh_local_users(&client_for(&server), &fixture.manager)
            .await
            .expect("refresh users");

        assert_eq!(
            views,
            vec![
                view("user-admin-2", "admin2", "Admin Dua", Role::Admin),
                view("user-cashier", "kasir", "Kasir", Role::Cashier),
            ]
        );

        let owner = repositories
            .users
            .find_user("user-owner")
            .await
            .expect("find owner")
            .expect("owner row retained");
        assert!(
            !owner.is_active,
            "an ADMIN device must deactivate OWNER rows"
        );
        for id in ["user-admin-2", "user-cashier"] {
            let active = repositories
                .users
                .find_user(id)
                .await
                .expect("find sales user")
                .expect("sales user stored");
            assert!(active.is_active, "{id} must stay active");
        }
    }

    #[tokio::test]
    async fn failed_pos_users_leaves_the_local_mirror_untouched() {
        let server = MockServer::start().await;
        mount_me(&server, DEVICE_USER, "OWNER").await;
        mount_users_error(&server, FORBIDDEN).await;
        let fixture = fixture(&server).await;
        let repositories = Repositories::new(&fixture.database);
        let mut existing = user("user-1", "kasir", "Kasir Lama", UserRole::Cashier);
        existing.created_at = OLD_CREATED_AT.to_owned();
        existing.updated_at = OLD_CREATED_AT.to_owned();
        repositories
            .users
            .upsert_user(&existing)
            .await
            .expect("seed mirror");

        let error = refresh_local_users(&client_for(&server), &fixture.manager)
            .await
            .expect_err("posUsers failure must propagate");
        assert_eq!(error.code, FORBIDDEN);

        let stored = repositories
            .users
            .find_user("user-1")
            .await
            .expect("find mirror")
            .expect("mirror row retained");
        assert_eq!(stored.name, "Kasir Lama");
        assert!(stored.is_active);
        assert_eq!(stored.created_at, OLD_CREATED_AT);
        assert_eq!(stored.updated_at, OLD_CREATED_AT);
    }

    #[tokio::test]
    async fn inactive_device_account_fails_closed_in_the_preflight_and_refresh() {
        let server = MockServer::start().await;
        mount_me_inactive(&server, DEVICE_USER, "OWNER").await;
        let fixture = fixture(&server).await;

        let preflight = verify_device_account_active(&client_for(&server), &fixture.manager)
            .await
            .expect_err("inactive device account must fail the preflight");
        assert_eq!(preflight.code, USER_DISABLED);

        let refresh = refresh_local_users(&client_for(&server), &fixture.manager)
            .await
            .expect_err("inactive device account must fail the refresh");
        assert_eq!(refresh.code, USER_DISABLED);

        let requests = server.received_requests().await.expect("requests");
        assert!(
            !requests
                .iter()
                .any(|request| String::from_utf8_lossy(&request.body).contains("query PosUsers")),
            "posUsers must not run for an inactive device account"
        );
    }

    #[tokio::test]
    async fn active_device_account_passes_the_preflight() {
        let server = MockServer::start().await;
        mount_me(&server, DEVICE_USER, "OWNER").await;
        let fixture = fixture(&server).await;

        verify_device_account_active(&client_for(&server), &fixture.manager)
            .await
            .expect("active device account passes");
    }

    #[tokio::test]
    async fn refresh_rejects_an_api_identity_that_differs_from_the_session_account() {
        let server = MockServer::start().await;
        mount_me(&server, "another-user", "OWNER").await;
        let fixture = fixture(&server).await;

        let error = refresh_local_users(&client_for(&server), &fixture.manager)
            .await
            .expect_err("mismatched identity must fail");

        assert_eq!(error.code, FORBIDDEN);
        let requests = server.received_requests().await.expect("requests");
        assert!(
            !requests
                .iter()
                .any(|request| String::from_utf8_lossy(&request.body).contains("query PosUsers")),
            "posUsers must not run for a mismatched device account"
        );
    }

    #[tokio::test]
    async fn refresh_without_a_stored_account_identity_fails_before_pos_users() {
        let server = MockServer::start().await;
        mount_me(&server, DEVICE_USER, "OWNER").await;
        let fixture = fixture(&server).await;
        fixture
            .manager
            .install_test_session(fixture.database.clone(), None, Some(ACCESS_TOKEN))
            .await;

        let error = refresh_local_users(&client_for(&server), &fixture.manager)
            .await
            .expect_err("missing account identity must fail");
        assert_eq!(error.code, AUTH_REQUIRED);

        let requests = server.received_requests().await.expect("requests");
        assert!(
            !requests
                .iter()
                .any(|request| String::from_utf8_lossy(&request.body).contains("query PosUsers")),
            "posUsers must not run without a stored account identity"
        );
    }

    #[tokio::test]
    async fn refresh_reconciles_deactivates_and_keeps_queued_references() {
        let server = MockServer::start().await;
        mount_me(&server, DEVICE_USER, "OWNER").await;
        mount_users(
            &server,
            json!([
                {"id": "user-admin", "username": "admin", "name": "Admin Baru", "role": "ADMIN"},
                {"id": "user-cashier", "username": "kasir", "name": "Kasir Baru", "role": "CASHIER"}
            ]),
        )
        .await;
        let fixture = fixture(&server).await;
        let repositories = Repositories::new(&fixture.database);

        let mut existing = user("user-admin", "admin", "Admin Lama", UserRole::Admin);
        existing.created_at = OLD_CREATED_AT.to_owned();
        existing.updated_at = OLD_CREATED_AT.to_owned();
        repositories
            .users
            .upsert_user(&existing)
            .await
            .expect("seed existing user");
        repositories
            .users
            .upsert_user(&user(
                "user-stale",
                "stale",
                "Kasir Lama",
                UserRole::Cashier,
            ))
            .await
            .expect("seed stale user");
        repositories
            .shifts
            .open_local_shift(&shift("shift-1", "user-stale"))
            .await
            .expect("queue shift for stale user");
        repositories
            .sales
            .insert_sale_with_items_and_outbox(&SaleWrite {
                sale: sale("sale-1", "user-stale"),
                items: vec![],
                payments: vec![],
                movements: vec![],
                balances: vec![],
            })
            .await
            .expect("queue sale for stale user");

        let views = refresh_local_users(&client_for(&server), &fixture.manager)
            .await
            .expect("refresh users");
        assert_eq!(views.len(), 2);

        let existing = repositories
            .users
            .find_user("user-admin")
            .await
            .expect("find existing")
            .expect("existing user exists");
        assert_eq!(existing.name, "Admin Baru");
        assert_eq!(
            existing.created_at, OLD_CREATED_AT,
            "created_at must survive reconciliation"
        );
        assert_eq!(
            existing.updated_at, CLOCK_TIMESTAMP,
            "the session clock owns reconciliation timestamps"
        );
        assert!(existing.is_active);

        let stale = repositories
            .users
            .find_user("user-stale")
            .await
            .expect("find stale")
            .expect("stale user is retained");
        assert!(!stale.is_active);
        assert_eq!(stale.updated_at, CLOCK_TIMESTAMP);

        let queued_shift = repositories
            .shifts
            .get_shift("shift-1")
            .await
            .expect("get shift")
            .expect("queued shift survives reconciliation");
        assert_eq!(queued_shift.user_id, "user-stale");
        let queued_sale = repositories
            .sales
            .get_sale("sale-1")
            .await
            .expect("get sale")
            .expect("queued sale survives reconciliation");
        assert_eq!(queued_sale.user_id, "user-stale");
        let pending = repositories
            .outbox
            .list_pending(10)
            .await
            .expect("list pending");
        assert!(
            pending
                .iter()
                .any(|item| item.item_type == SyncItemType::Shift && item.item_id == "shift-1"),
            "queued shift must stay queued: {pending:?}"
        );
        assert!(
            pending
                .iter()
                .any(|item| item.item_type == SyncItemType::Sale && item.item_id == "sale-1"),
            "queued sale must stay queued: {pending:?}"
        );
    }

    #[tokio::test]
    async fn selection_persists_across_a_new_manager() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        Repositories::new(&fixture.database)
            .users
            .upsert_user(&user("user-1", "kasir", "Kasir Satu", UserRole::Cashier))
            .await
            .expect("seed user");

        let selected = fixture
            .manager
            .select_local_user("user-1")
            .await
            .expect("select user");
        assert_eq!(selected.id, "user-1");
        assert_eq!(
            Repositories::new(&fixture.database)
                .settings
                .get(LAST_LOCAL_USER_KEY)
                .await
                .expect("read selection"),
            Some("user-1".to_owned())
        );
        assert_eq!(
            setting_updated_at(&fixture.database, LAST_LOCAL_USER_KEY).await,
            CLOCK_TIMESTAMP,
            "selection must use the session clock"
        );

        let Fixture {
            directory,
            path,
            database,
            manager,
        } = fixture;
        drop(database);
        manager.lock().await.expect("lock");
        let reopened = PosDatabase::open(&path, &TEST_KEY)
            .await
            .expect("reopen database");
        let second = manager_for(&server, &directory);
        second
            .install_test_session(reopened, Some(DEVICE_USER), Some(ACCESS_TOKEN))
            .await;

        let restored = second
            .default_local_user()
            .await
            .expect("default user")
            .expect("selection restored");
        assert_eq!(restored.id, "user-1");
        assert_eq!(restored.name, "Kasir Satu");
    }

    #[tokio::test]
    async fn stale_and_disabled_selections_return_none_and_clear_the_key() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        let repositories = Repositories::new(&fixture.database);
        repositories
            .users
            .upsert_user(&user("user-1", "kasir", "Kasir Satu", UserRole::Cashier))
            .await
            .expect("seed user");
        fixture
            .manager
            .select_local_user("user-1")
            .await
            .expect("select user");

        repositories
            .users
            .set_user_active("user-1", false, TIMESTAMP)
            .await
            .expect("disable user");
        assert_eq!(
            fixture
                .manager
                .default_local_user()
                .await
                .expect("default disabled user"),
            None
        );
        assert_eq!(
            repositories
                .settings
                .get(LAST_LOCAL_USER_KEY)
                .await
                .expect("read cleared key"),
            None
        );

        repositories
            .users
            .upsert_user(&user(
                "warehouse-1",
                "gudang",
                "Gudang",
                UserRole::Warehouse,
            ))
            .await
            .expect("seed warehouse user");
        repositories
            .settings
            .set(LAST_LOCAL_USER_KEY, "warehouse-1", TIMESTAMP)
            .await
            .expect("seed non-sales selection");
        assert_eq!(
            fixture
                .manager
                .default_local_user()
                .await
                .expect("default non-sales user"),
            None
        );
        assert_eq!(
            repositories
                .settings
                .get(LAST_LOCAL_USER_KEY)
                .await
                .expect("read non-sales key"),
            None
        );

        repositories
            .settings
            .set(LAST_LOCAL_USER_KEY, "missing-user", TIMESTAMP)
            .await
            .expect("seed stale selection");
        assert_eq!(
            fixture
                .manager
                .default_local_user()
                .await
                .expect("default stale user"),
            None
        );
        assert_eq!(
            repositories
                .settings
                .get(LAST_LOCAL_USER_KEY)
                .await
                .expect("read stale key"),
            None
        );
    }

    #[tokio::test]
    async fn select_rejects_missing_inactive_and_non_sales_users_without_persisting() {
        let server = MockServer::start().await;
        let fixture = fixture(&server).await;
        let repositories = Repositories::new(&fixture.database);
        let mut disabled = user("user-2", "disabled", "Kasir Nonaktif", UserRole::Cashier);
        disabled.is_active = false;
        repositories
            .users
            .upsert_user(&disabled)
            .await
            .expect("seed disabled user");
        repositories
            .users
            .upsert_user(&user(
                "warehouse-1",
                "gudang",
                "Gudang",
                UserRole::Warehouse,
            ))
            .await
            .expect("seed warehouse user");
        repositories
            .settings
            .set(LAST_LOCAL_USER_KEY, "user-keep", TIMESTAMP)
            .await
            .expect("seed existing selection");

        let missing = fixture
            .manager
            .select_local_user("missing")
            .await
            .expect_err("missing user");
        assert_eq!(missing.code, NOT_FOUND);

        let inactive = fixture
            .manager
            .select_local_user("user-2")
            .await
            .expect_err("inactive user");
        assert_eq!(inactive.code, USER_DISABLED);

        let non_sales = fixture
            .manager
            .select_local_user("warehouse-1")
            .await
            .expect_err("non-sales user");
        assert_eq!(non_sales.code, FORBIDDEN);

        assert_eq!(
            repositories
                .settings
                .get(LAST_LOCAL_USER_KEY)
                .await
                .expect("read selection"),
            Some("user-keep".to_owned()),
            "a failed selection must leave the previous selection unchanged"
        );
    }
}
