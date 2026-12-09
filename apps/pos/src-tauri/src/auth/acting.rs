//! Acting-user policy for native API requests.
//!
//! The webview never supplies an acting user id. Native service code derives it
//! from one of the constructors below and forwards only [`ActingUser::user_id`]
//! to [`crate::api::RequestContext::acting_user`].

use crate::api::error::{SHIFT_NOT_FOUND, USER_DISABLED, VALIDATION_FAILED};
use crate::db::repos::users::{LocalUser, UserRole};
use crate::error::PosError;

/// A validated acting user for one request, produced only by policy
/// constructors. The private field prevents arbitrary construction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActingUser {
    user_id: String,
}

impl ActingUser {
    /// Open-shift requests run as the device account; the selected cashier goes
    /// in `OpenShiftInput.userId`.
    pub fn for_open_shift(device_user_id: &str) -> Result<Self, PosError> {
        Self::for_device(device_user_id)
    }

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
        if !selected.is_active
            || !matches!(
                selected.role,
                UserRole::Owner | UserRole::Admin | UserRole::Cashier
            )
        {
            return Err(PosError::new(
                USER_DISABLED,
                "the selected local user is not an active sales user",
            ));
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::error::{SHIFT_NOT_FOUND, USER_DISABLED, VALIDATION_FAILED};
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
    fn open_shift_and_terminal_reads_use_the_device_account() {
        assert_eq!(
            ActingUser::for_open_shift("device-user")
                .expect("open shift")
                .user_id(),
            "device-user"
        );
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
            USER_DISABLED
        );
    }

    #[test]
    fn blank_device_user_ids_are_rejected() {
        for error in [
            ActingUser::for_open_shift("").expect_err("blank open shift"),
            ActingUser::for_terminal_read("  ").expect_err("blank terminal read"),
        ] {
            assert_eq!(error.code, VALIDATION_FAILED);
        }
    }
}
