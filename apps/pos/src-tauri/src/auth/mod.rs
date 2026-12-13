//! Device keys, enrollment, and login/refresh/offline-token lifecycle.

pub mod acting;
pub mod device;
pub mod enroll;
pub mod local_users;
pub mod nonce;
pub mod session;

pub use acting::{ActingUser, OpenShiftActing, for_open_shift};
pub use device::DeviceKey;
pub use enroll::{EnrollmentOutcome, EnrollmentStore, enroll_device};
pub use local_users::{default_local_user, refresh_local_users, select_local_user};
pub use session::{
    AuthOutcome, OfflineTokenState, RotatedKey, SessionManager, SessionView, UnlockOutcome,
    VerifiedOfflineToken, verify_offline_token,
};

use crate::error::{PIN_INVALID, PosError};

/// Validates the operator-facing PIN policy: exactly 4 to 6 ASCII digits.
pub fn validate_pin(pin: &str) -> Result<(), PosError> {
    let valid = (4..=6).contains(&pin.len()) && pin.bytes().all(|byte| byte.is_ascii_digit());
    if valid {
        Ok(())
    } else {
        Err(PosError::new(
            PIN_INVALID,
            "PIN must be exactly 4 to 6 ASCII digits",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::PIN_INVALID;

    #[test]
    fn pin_policy_accepts_only_four_to_six_ascii_digits() {
        for valid in ["1234", "12345", "123456"] {
            validate_pin(valid).expect("valid PIN");
        }

        for invalid in ["", "123", "1234567", "12a45", "12 34", "１２３４"] {
            let error = validate_pin(invalid).expect_err("invalid PIN must be rejected");
            assert_eq!(error.code, PIN_INVALID, "PIN {invalid:?}");
        }
    }
}
