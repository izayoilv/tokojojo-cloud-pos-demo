//! Acting-user policy for native API requests.
//!
//! The webview never supplies an acting user id. Native service code derives it
//! from one of the constructors below and forwards only [`ActingUser::user_id`]
//! to [`crate::api::RequestContext::acting_user`].

use crate::api::error::{FORBIDDEN, SHIFT_NOT_FOUND, USER_DISABLED, VALIDATION_FAILED};
use crate::db::repos::users::{LocalUser, UserRole};
use crate::error::PosError;

/// Roles that may act as a cashier on this terminal.
pub(crate) fn is_sales_role(role: UserRole) -> bool {
    matches!(role, UserRole::Owner | UserRole::Admin | UserRole::Cashier)
}

/// A validated acting user for one request, produced only by policy
/// constructors. The private field prevents arbitrary construction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActingUser {
    user_id: String,
}

impl ActingUser {
    /// Sales run as the selected cashier only while that cashier's shift is
    /// open.
    pub fn for_sale(selected: &LocalUser, shift_open: bool) -> Result<Self, PosError> {
        Self::for_cashier(selected, shift_open)
    }

    /// Closing a shift runs as the selected cashier only while the shift is
    /// open.
    pub fn for_close_shift(selected: &LocalUser, shift_open: bool) -> Result<Self, PosError> {
        Self::for_cashier(selected, shift_open)
    }

    /// Terminal-scoped reads and post-close sale reads run as the device
    /// account.
    pub fn for_terminal_read(device_user_id: &str) -> Result<Self, PosError> {
        Self::for_device(device_user_id)
    }

    /// Returns run as the selected local OWNER/ADMIN with an open shift.
    ///
    /// The API binds a non-device acting user to an open shift on this device
    /// for every return/void, not only cash refunds.
    pub fn for_return(selected: &LocalUser, shift_open: bool) -> Result<Self, PosError> {
        Self::for_return_manager(selected, shift_open)
    }

    /// Voids use the same OWNER/ADMIN plus open-shift binding as returns.
    pub fn for_void(selected: &LocalUser, shift_open: bool) -> Result<Self, PosError> {
        Self::for_return_manager(selected, shift_open)
    }

    /// Reading or refreshing a pending return needs an active manager, but not
    /// an open shift; the mutating return still enforces the shift.
    pub fn for_return_read(selected: &LocalUser) -> Result<Self, PosError> {
        validate_return_manager(selected)?;
        Ok(Self {
            user_id: selected.id.clone(),
        })
    }

    fn for_return_manager(selected: &LocalUser, shift_open: bool) -> Result<Self, PosError> {
        validate_return_manager(selected)?;
        if !shift_open {
            return Err(PosError::new(
                SHIFT_NOT_FOUND,
                "returns and voids require the selected manager's open shift",
            ));
        }
        Ok(Self {
            user_id: selected.id.clone(),
        })
    }

    /// Customer creation runs as the selected cashier; it does not require an
    /// open shift, leaving the server's `customers:write` policy authoritative.
    pub fn for_customer_write(selected: &LocalUser) -> Result<Self, PosError> {
        validate_sales_user(selected)?;
        Ok(Self {
            user_id: selected.id.clone(),
        })
    }

    /// Device principal closing a stranded shift whose cashier is inactive or
    /// whose shift write scope was lost.
    ///
    /// Only an OWNER/ADMIN device may use this override; the API enforces that
    /// restriction. The webview never chooses this actor.
    pub fn for_device_admin_close(device_user_id: &str) -> Result<Self, PosError> {
        Self::for_device(device_user_id)
    }

    pub fn user_id(&self) -> &str {
        &self.user_id
    }

    fn for_device(device_user_id: &str) -> Result<Self, PosError> {
        if device_user_id.trim().is_empty() {
            return Err(PosError::new(
                VALIDATION_FAILED,
                "a device user id is required for terminal requests",
            ));
        }
        Ok(Self {
            user_id: device_user_id.to_owned(),
        })
    }

    fn for_cashier(selected: &LocalUser, shift_open: bool) -> Result<Self, PosError> {
        validate_sales_user(selected)?;
        if !shift_open {
            return Err(PosError::new(
                SHIFT_NOT_FOUND,
                "the selected cashier has no open shift",
            ));
        }
        Ok(Self {
            user_id: selected.id.clone(),
        })
    }
}

/// Validated actor pair for opening a shift.
///
/// The request header is the device account while `OpenShiftInput.userId`
/// carries the selected cashier. Keeping both values together prevents a
/// header/input mismatch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenShiftActing {
    header_user_id: String,
    cashier_user_id: String,
}

impl OpenShiftActing {
    pub fn header_user_id(&self) -> &str {
        &self.header_user_id
    }

    pub fn cashier_user_id(&self) -> &str {
        &self.cashier_user_id
    }

    /// The validated device account used for the `X-Acting-User-Id` header.
    ///
    /// `OpenShiftInput.userId` carries the cashier from
    /// [`OpenShiftActing::cashier_user_id`]; the header always identifies the
    /// device account that is opening the shift for them.
    pub fn device_actor(&self) -> ActingUser {
        ActingUser {
            user_id: self.header_user_id.clone(),
        }
    }
}

/// Builds the validated open-shift actor pair.
pub fn for_open_shift(
    device_user_id: &str,
    selected: &LocalUser,
) -> Result<OpenShiftActing, PosError> {
    let header_user_id = device_user_id.trim();
    if header_user_id.is_empty() {
        return Err(PosError::new(
            VALIDATION_FAILED,
            "a device user id is required for terminal requests",
        ));
    }
    validate_sales_user(selected)?;

    Ok(OpenShiftActing {
        header_user_id: header_user_id.to_owned(),
        cashier_user_id: selected.id.clone(),
    })
}

fn validate_return_manager(selected: &LocalUser) -> Result<(), PosError> {
    if !selected.is_active {
        return Err(PosError::new(
            USER_DISABLED,
            "the selected local user is disabled",
        ));
    }
    if !matches!(selected.role, UserRole::Owner | UserRole::Admin) {
        return Err(PosError::new(
            FORBIDDEN,
            "returns and voids require an OWNER or ADMIN local user",
        ));
    }
    Ok(())
}

fn validate_sales_user(selected: &LocalUser) -> Result<(), PosError> {
    if !selected.is_active {
        return Err(PosError::new(
            USER_DISABLED,
            "the selected local user is disabled",
        ));
    }
    if !is_sales_role(selected.role) {
        return Err(PosError::new(
            FORBIDDEN,
            "the selected local user is not a sales user",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::error::{FORBIDDEN, SHIFT_NOT_FOUND, USER_DISABLED, VALIDATION_FAILED};
    use crate::db::repos::users::UserRole;

    fn user(id: &str, role: UserRole, is_active: bool) -> LocalUser {
        LocalUser {
            id: id.to_owned(),
            username: id.to_owned(),
            name: id.to_owned(),
            role,
            is_active,
            created_at: "2026-12-09T00:00:00.000Z".to_owned(),
            updated_at: "2026-12-09T00:00:00.000Z".to_owned(),
        }
    }

    #[test]
    fn open_shift_pairs_the_device_header_with_the_cashier_input() {
        let cashier = user("cashier-1", UserRole::Cashier, true);

        let pair = for_open_shift("device-user", &cashier).expect("open shift pair");

        assert_eq!(pair.header_user_id(), "device-user");
        assert_eq!(pair.cashier_user_id(), "cashier-1");
    }

    #[test]
    fn open_shift_rejects_blank_devices_inactive_and_non_sales_cashiers() {
        let cashier = user("cashier-1", UserRole::Cashier, true);
        assert_eq!(
            for_open_shift("", &cashier).expect_err("blank device").code,
            VALIDATION_FAILED
        );

        let inactive = user("cashier-1", UserRole::Cashier, false);
        assert_eq!(
            for_open_shift("device-user", &inactive)
                .expect_err("inactive cashier")
                .code,
            USER_DISABLED
        );

        let warehouse = user("warehouse-1", UserRole::Warehouse, true);
        assert_eq!(
            for_open_shift("device-user", &warehouse)
                .expect_err("non-sales cashier")
                .code,
            FORBIDDEN
        );
    }

    #[test]
    fn terminal_reads_use_the_device_account() {
        assert_eq!(
            ActingUser::for_terminal_read("device-user")
                .expect("terminal read")
                .user_id(),
            "device-user"
        );
    }

    #[test]
    fn sale_and_close_use_the_selected_cashier_while_the_shift_is_open() {
        let cashier = user("cashier-1", UserRole::Cashier, true);
        assert_eq!(
            ActingUser::for_sale(&cashier, true)
                .expect("sale")
                .user_id(),
            "cashier-1"
        );
        assert_eq!(
            ActingUser::for_close_shift(&cashier, true)
                .expect("close shift")
                .user_id(),
            "cashier-1"
        );

        let admin = user("admin-1", UserRole::Admin, true);
        assert_eq!(
            ActingUser::for_sale(&admin, true)
                .expect("admin sale")
                .user_id(),
            "admin-1"
        );
    }

    #[test]
    fn closed_shift_fails_sales_and_close_attempts() {
        let cashier = user("cashier-1", UserRole::Cashier, true);
        for error in [
            ActingUser::for_sale(&cashier, false).expect_err("closed-shift sale"),
            ActingUser::for_close_shift(&cashier, false).expect_err("closed-shift close"),
        ] {
            assert_eq!(error.code, SHIFT_NOT_FOUND);
        }
    }

    #[test]
    fn inactive_and_non_sales_users_fail_closed() {
        let inactive = user("cashier-1", UserRole::Cashier, false);
        assert_eq!(
            ActingUser::for_sale(&inactive, true)
                .expect_err("inactive sale")
                .code,
            USER_DISABLED
        );
        assert_eq!(
            ActingUser::for_close_shift(&inactive, true)
                .expect_err("inactive close")
                .code,
            USER_DISABLED
        );

        let warehouse = user("warehouse-1", UserRole::Warehouse, true);
        assert_eq!(
            ActingUser::for_sale(&warehouse, true)
                .expect_err("warehouse sale")
                .code,
            FORBIDDEN
        );
    }

    #[test]
    fn returns_require_an_active_owner_or_admin_and_an_open_shift() {
        let owner = user("owner-1", UserRole::Owner, true);
        let admin = user("admin-1", UserRole::Admin, true);
        let cashier = user("cashier-1", UserRole::Cashier, true);
        let inactive = user("admin-1", UserRole::Admin, false);

        assert_eq!(
            ActingUser::for_return(&owner, true)
                .expect("owner return")
                .user_id(),
            "owner-1"
        );
        assert_eq!(
            ActingUser::for_return(&admin, true)
                .expect("admin return")
                .user_id(),
            "admin-1"
        );
        assert_eq!(
            ActingUser::for_void(&admin, true)
                .expect("admin void")
                .user_id(),
            "admin-1"
        );

        for error in [
            ActingUser::for_return(&admin, false).expect_err("return without a shift"),
            ActingUser::for_void(&admin, false).expect_err("void without a shift"),
        ] {
            assert_eq!(error.code, SHIFT_NOT_FOUND);
        }
        assert_eq!(
            ActingUser::for_return(&cashier, true)
                .expect_err("cashier return")
                .code,
            FORBIDDEN
        );
        assert_eq!(
            ActingUser::for_void(&cashier, true)
                .expect_err("cashier void")
                .code,
            FORBIDDEN
        );
        assert_eq!(
            ActingUser::for_return(&inactive, true)
                .expect_err("inactive return")
                .code,
            USER_DISABLED
        );
    }

    #[test]
    fn device_admin_close_uses_the_device_actor() {
        assert_eq!(
            ActingUser::for_device_admin_close("device-user")
                .expect("device close")
                .user_id(),
            "device-user"
        );
        assert_eq!(
            ActingUser::for_device_admin_close("")
                .expect_err("blank device")
                .code,
            VALIDATION_FAILED
        );
    }

    #[test]
    fn customer_writes_use_the_selected_sales_user() {
        let cashier = user("cashier-1", UserRole::Cashier, true);
        assert_eq!(
            ActingUser::for_customer_write(&cashier)
                .expect("customer write")
                .user_id(),
            "cashier-1"
        );

        let inactive = user("cashier-1", UserRole::Cashier, false);
        assert_eq!(
            ActingUser::for_customer_write(&inactive)
                .expect_err("inactive customer write")
                .code,
            USER_DISABLED
        );

        let warehouse = user("warehouse-1", UserRole::Warehouse, true);
        assert_eq!(
            ActingUser::for_customer_write(&warehouse)
                .expect_err("warehouse customer write")
                .code,
            FORBIDDEN
        );
    }

    #[test]
    fn blank_device_user_ids_are_rejected() {
        for error in [
            ActingUser::for_terminal_read("").expect_err("blank terminal read"),
            ActingUser::for_terminal_read("  ").expect_err("blank terminal read"),
        ] {
            assert_eq!(error.code, VALIDATION_FAILED);
        }
    }
}
