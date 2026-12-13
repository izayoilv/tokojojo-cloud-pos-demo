//! Pure POS state machine and sale gates (design §6.6).

use chrono::{DateTime, Utc};

use super::health::Connectivity;

/// Internal terminal state. Task 17 maps this to the webview-facing
/// `ConnectionState` plus a lock reason; `as_str` is the stable wire name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PosState {
    Boot,
    Enrollment,
    Pending,
    Lock,
    Online,
    OnlineSyncing,
    Offline,
    Grace,
    HardLock,
    AuthRequired,
    Blocked,
}

impl PosState {
    pub const ALL: [Self; 11] = [
        Self::Boot,
        Self::Enrollment,
        Self::Pending,
        Self::Lock,
        Self::Online,
        Self::OnlineSyncing,
        Self::Offline,
        Self::Grace,
        Self::HardLock,
        Self::AuthRequired,
        Self::Blocked,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Boot => "BOOT",
            Self::Enrollment => "ENROLLMENT",
            Self::Pending => "PENDING",
            Self::Lock => "LOCK",
            Self::Online => "ONLINE",
            Self::OnlineSyncing => "ONLINE_SYNCING",
            Self::Offline => "OFFLINE",
            Self::Grace => "GRACE",
            Self::HardLock => "HARD_LOCK",
            Self::AuthRequired => "AUTH_REQUIRED",
            Self::Blocked => "BLOCKED",
        }
    }

    /// Applies one design §6.6 event. Events that do not apply are ignored so
    /// the caller can replay idempotent observations safely.
    pub fn transition(self, event: PosEvent) -> Self {
        match event {
            PosEvent::DeviceRevoked | PosEvent::DeviceAccountDisabled => Self::Blocked,
            PosEvent::LocalCashierDisabled => self,
            PosEvent::Boot {
                database_present,
                device_enrolled,
            } => match self {
                Self::Boot if database_present && device_enrolled => Self::Lock,
                Self::Boot => Self::Enrollment,
                _ => self,
            },
            PosEvent::Enrolled => match self {
                Self::Enrollment => Self::Pending,
                _ => self,
            },
            PosEvent::LoginActive { online } => match self {
                Self::Pending | Self::AuthRequired => {
                    if online {
                        Self::Online
                    } else {
                        Self::Lock
                    }
                }
                Self::Lock | Self::Offline | Self::Grace | Self::HardLock => Self::Online,
                _ => self,
            },
            PosEvent::Unlock {
                connectivity,
                authorization,
            } => match self {
                Self::Lock => match connectivity {
                    Connectivity::Online => Self::Online,
                    Connectivity::Offline => authorization.offline_state(),
                },
                _ => self,
            },
            PosEvent::ConnectionLost | PosEvent::SaleNetworkFailure => match self {
                Self::Online | Self::OnlineSyncing => Self::Offline,
                _ => self,
            },
            PosEvent::Reconnected => match self {
                Self::Offline | Self::Grace | Self::HardLock => Self::OnlineSyncing,
                _ => self,
            },
            PosEvent::SyncCompleted => match self {
                Self::OnlineSyncing => Self::Online,
                _ => self,
            },
            PosEvent::AuthorizationChanged(authorization) => match self {
                Self::Offline => authorization.offline_state(),
                Self::Grace => match authorization {
                    OfflineAuthorization::HardLock => Self::HardLock,
                    OfflineAuthorization::Valid | OfflineAuthorization::Grace => Self::Grace,
                },
                _ => self,
            },
            PosEvent::RefreshInvalid => match self {
                Self::Online
                | Self::OnlineSyncing
                | Self::Offline
                | Self::Grace
                | Self::HardLock => Self::AuthRequired,
                _ => self,
            },
            PosEvent::Lock => match self {
                Self::Online
                | Self::OnlineSyncing
                | Self::Offline
                | Self::Grace
                | Self::HardLock => Self::Lock,
                _ => self,
            },
        }
    }
}

/// Inputs for [`PosState::transition`]. Only `Lock` is a local action; every
/// other event is an observation from startup, login, health, token expiry, or
/// server authorization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PosEvent {
    /// Startup probe: lock only when both the DB and an enrolled device exist.
    /// A DB without a device is a partial/crashed enrollment and stays on the
    /// enrollment path.
    Boot {
        database_present: bool,
        device_enrolled: bool,
    },
    /// Enrollment completed and the device is awaiting activation.
    Enrolled,
    /// Device-account login outcome.
    ///
    /// `Pending`/`AuthRequired` keep the Task 12 online→`Online`,
    /// offline→`Lock` rule. `Lock`/`Offline`/`Grace`/`HardLock` become
    /// `Online` because a successful login response proves reachability.
    LoginActive {
        online: bool,
    },
    /// PIN unlock completed with the current connectivity and offline token.
    Unlock {
        connectivity: Connectivity,
        authorization: OfflineAuthorization,
    },
    /// Health hysteresis reached its offline threshold.
    ConnectionLost,
    /// A sale hit a network/5xx failure; offline is immediate, no hysteresis.
    SaleNetworkFailure,
    /// Reconnect health/refresh succeeded and sync is about to run.
    Reconnected,
    /// The reconnect sync pass completed.
    SyncCompleted,
    /// Offline token/grace windows were re-evaluated.
    AuthorizationChanged(OfflineAuthorization),
    /// Refresh was rejected; the device account must authenticate again.
    RefreshInvalid,
    /// PIN lock or idle timeout.
    Lock,
    DeviceRevoked,
    DeviceAccountDisabled,
    /// A cashier was disabled server-side. The terminal stays usable.
    LocalCashierDisabled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfflineAuthorization {
    Valid,
    Grace,
    HardLock,
}

impl OfflineAuthorization {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Valid => "VALID",
            Self::Grace => "GRACE",
            Self::HardLock => "HARD_LOCK",
        }
    }

    pub fn offline_state(self) -> PosState {
        match self {
            Self::Valid => PosState::Offline,
            Self::Grace => PosState::Grace,
            Self::HardLock => PosState::HardLock,
        }
    }
}

/// Classifies the offline token window at `now`.
///
/// The window is half-open: `Valid` before `offline_exp`, `Grace` from
/// `offline_exp` inclusive to `grace_until` exclusive, and `HardLock` at or
/// after `grace_until`. An invalid window fails closed as `HardLock`.
pub fn apply_offline_token_expiry(
    now: DateTime<Utc>,
    offline_exp: DateTime<Utc>,
    grace_until: DateTime<Utc>,
) -> OfflineAuthorization {
    if grace_until <= offline_exp {
        tracing::warn!(
            offline_exp = %offline_exp,
            grace_until = %grace_until,
            "invalid offline token window; failing closed to hard lock"
        );
        return OfflineAuthorization::HardLock;
    }

    if now < offline_exp {
        OfflineAuthorization::Valid
    } else if now < grace_until {
        OfflineAuthorization::Grace
    } else {
        OfflineAuthorization::HardLock
    }
}

/// Local CASH/DEBT settlement, including the online-first path that writes the
/// outbox before the server acknowledges a sale.
///
/// `HardLock` is the only offline-token outcome that blocks local settlement;
/// `Lock`, `Blocked`, and `AuthRequired` have no sale session at all.
/// `Online`/`OnlineSyncing` are included because the sale engine writes the
/// local outbox even while online; electronic rails are gated separately by
/// [`allows_online_sale`].
pub fn allows_local_settlement(state: PosState, authorization: OfflineAuthorization) -> bool {
    match state {
        PosState::Online | PosState::OnlineSyncing => true,
        PosState::Offline | PosState::Grace => {
            matches!(
                authorization,
                OfflineAuthorization::Valid | OfflineAuthorization::Grace
            )
        }
        _ => false,
    }
}

/// Server-decided online sale (including electronic payment rails).
///
/// `HardLock` may still sell online while its access/refresh token is valid;
/// `Offline` and `Grace` have no live connection, so they are not online-sale
/// states even if a token exists.
pub fn allows_online_sale(state: PosState, has_valid_token: bool) -> bool {
    has_valid_token
        && matches!(
            state,
            PosState::Online | PosState::OnlineSyncing | PosState::HardLock
        )
}

/// Sync runs only with an unlocked session and an operational state. `HardLock`
/// still syncs so queued orders can drain after reconnect.
pub fn sync_allowed(unlocked: bool, state: PosState) -> bool {
    unlocked
        && matches!(
            state,
            PosState::Online
                | PosState::OnlineSyncing
                | PosState::Offline
                | PosState::Grace
                | PosState::HardLock
        )
}

#[cfg(test)]
mod tests {
    use chrono::Duration;

    use super::*;

    fn instant(seconds: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(seconds, 0).expect("valid timestamp")
    }

    #[test]
    fn boot_requires_both_database_and_enrolled_device_to_lock() {
        assert_eq!(
            PosState::Boot.transition(PosEvent::Boot {
                database_present: false,
                device_enrolled: false,
            }),
            PosState::Enrollment
        );
        assert_eq!(
            PosState::Boot.transition(PosEvent::Boot {
                database_present: true,
                device_enrolled: false,
            }),
            PosState::Enrollment
        );
        assert_eq!(
            PosState::Boot.transition(PosEvent::Boot {
                database_present: true,
                device_enrolled: true,
            }),
            PosState::Lock
        );
        assert_eq!(
            PosState::Boot.transition(PosEvent::Boot {
                database_present: false,
                device_enrolled: true,
            }),
            PosState::Enrollment
        );
        assert_eq!(
            PosState::Online.transition(PosEvent::Boot {
                database_present: true,
                device_enrolled: true,
            }),
            PosState::Online
        );
        assert_eq!(
            PosState::Online.transition(PosEvent::Boot {
                database_present: false,
                device_enrolled: false,
            }),
            PosState::Online
        );
    }

    #[test]
    fn enrollment_completion_moves_to_pending() {
        assert_eq!(
            PosState::Enrollment.transition(PosEvent::Enrolled),
            PosState::Pending
        );
        assert_eq!(
            PosState::Lock.transition(PosEvent::Enrolled),
            PosState::Lock
        );
    }

    #[test]
    fn active_login_moves_pending_and_auth_required_to_online_or_lock() {
        assert_eq!(
            PosState::Pending.transition(PosEvent::LoginActive { online: true }),
            PosState::Online
        );
        assert_eq!(
            PosState::Pending.transition(PosEvent::LoginActive { online: false }),
            PosState::Lock
        );
        assert_eq!(
            PosState::AuthRequired.transition(PosEvent::LoginActive { online: true }),
            PosState::Online
        );
        assert_eq!(
            PosState::AuthRequired.transition(PosEvent::LoginActive { online: false }),
            PosState::Lock
        );
        assert_eq!(
            PosState::Lock.transition(PosEvent::LoginActive { online: true }),
            PosState::Online
        );
        assert_eq!(
            PosState::Lock.transition(PosEvent::LoginActive { online: false }),
            PosState::Online
        );
    }

    #[test]
    fn a_successful_login_recovers_lock_and_offline_states() {
        for state in [
            PosState::Lock,
            PosState::Offline,
            PosState::Grace,
            PosState::HardLock,
        ] {
            assert_eq!(
                state.transition(PosEvent::LoginActive { online: true }),
                PosState::Online,
                "{state:?} must return online after a successful device login"
            );
        }
    }

    #[test]
    fn unlock_selects_the_state_from_connectivity_and_authorization() {
        assert_eq!(
            PosState::Lock.transition(PosEvent::Unlock {
                connectivity: Connectivity::Online,
                authorization: OfflineAuthorization::HardLock,
            }),
            PosState::Online
        );
        assert_eq!(
            PosState::Lock.transition(PosEvent::Unlock {
                connectivity: Connectivity::Offline,
                authorization: OfflineAuthorization::Valid,
            }),
            PosState::Offline
        );
        assert_eq!(
            PosState::Lock.transition(PosEvent::Unlock {
                connectivity: Connectivity::Offline,
                authorization: OfflineAuthorization::Grace,
            }),
            PosState::Grace
        );
        assert_eq!(
            PosState::Lock.transition(PosEvent::Unlock {
                connectivity: Connectivity::Offline,
                authorization: OfflineAuthorization::HardLock,
            }),
            PosState::HardLock
        );
        assert_eq!(
            PosState::Blocked.transition(PosEvent::Unlock {
                connectivity: Connectivity::Online,
                authorization: OfflineAuthorization::Valid,
            }),
            PosState::Blocked
        );
    }

    #[test]
    fn health_and_sale_failures_take_online_states_offline() {
        for online in [PosState::Online, PosState::OnlineSyncing] {
            assert_eq!(
                online.transition(PosEvent::ConnectionLost),
                PosState::Offline
            );
            assert_eq!(
                online.transition(PosEvent::SaleNetworkFailure),
                PosState::Offline
            );
        }
        for offline in [
            PosState::Offline,
            PosState::Grace,
            PosState::HardLock,
            PosState::Lock,
            PosState::Blocked,
        ] {
            assert_eq!(offline.transition(PosEvent::ConnectionLost), offline);
            assert_eq!(offline.transition(PosEvent::SaleNetworkFailure), offline);
        }
    }

    #[test]
    fn reconnect_enters_online_syncing_from_every_offline_state() {
        for offline in [PosState::Offline, PosState::Grace, PosState::HardLock] {
            assert_eq!(
                offline.transition(PosEvent::Reconnected),
                PosState::OnlineSyncing
            );
        }
        assert_eq!(
            PosState::OnlineSyncing.transition(PosEvent::Reconnected),
            PosState::OnlineSyncing
        );
        assert_eq!(
            PosState::Online.transition(PosEvent::Reconnected),
            PosState::Online
        );
    }

    #[test]
    fn completed_sync_returns_online() {
        assert_eq!(
            PosState::OnlineSyncing.transition(PosEvent::SyncCompleted),
            PosState::Online
        );
        assert_eq!(
            PosState::Online.transition(PosEvent::SyncCompleted),
            PosState::Online
        );
        assert_eq!(
            PosState::Offline.transition(PosEvent::SyncCompleted),
            PosState::Offline
        );
        assert_eq!(
            PosState::Grace.transition(PosEvent::SyncCompleted),
            PosState::Grace
        );
    }

    #[test]
    fn offline_authorization_progresses_offline_to_grace_to_hard_lock() {
        assert_eq!(
            PosState::Offline
                .transition(PosEvent::AuthorizationChanged(OfflineAuthorization::Valid)),
            PosState::Offline
        );
        assert_eq!(
            PosState::Offline
                .transition(PosEvent::AuthorizationChanged(OfflineAuthorization::Grace)),
            PosState::Grace
        );
        assert_eq!(
            PosState::Offline.transition(PosEvent::AuthorizationChanged(
                OfflineAuthorization::HardLock
            )),
            PosState::HardLock
        );
        assert_eq!(
            PosState::Grace.transition(PosEvent::AuthorizationChanged(OfflineAuthorization::Grace)),
            PosState::Grace
        );
        assert_eq!(
            PosState::Grace.transition(PosEvent::AuthorizationChanged(
                OfflineAuthorization::HardLock
            )),
            PosState::HardLock
        );
        assert_eq!(
            PosState::HardLock
                .transition(PosEvent::AuthorizationChanged(OfflineAuthorization::Grace)),
            PosState::HardLock
        );
        assert_eq!(
            PosState::Online.transition(PosEvent::AuthorizationChanged(
                OfflineAuthorization::HardLock
            )),
            PosState::Online
        );
    }

    #[test]
    fn invalid_refresh_requires_authentication_from_live_states() {
        for live in [
            PosState::Online,
            PosState::OnlineSyncing,
            PosState::Offline,
            PosState::Grace,
            PosState::HardLock,
        ] {
            assert_eq!(
                live.transition(PosEvent::RefreshInvalid),
                PosState::AuthRequired
            );
        }
        for other in [
            PosState::Boot,
            PosState::Enrollment,
            PosState::Pending,
            PosState::Lock,
            PosState::AuthRequired,
            PosState::Blocked,
        ] {
            assert_eq!(other.transition(PosEvent::RefreshInvalid), other);
        }
    }

    #[test]
    fn device_block_overrides_every_state() {
        for state in PosState::ALL {
            assert_eq!(state.transition(PosEvent::DeviceRevoked), PosState::Blocked);
            assert_eq!(
                state.transition(PosEvent::DeviceAccountDisabled),
                PosState::Blocked
            );
        }
    }

    #[test]
    fn local_cashier_disable_keeps_the_terminal_state() {
        for state in PosState::ALL {
            assert_eq!(state.transition(PosEvent::LocalCashierDisabled), state);
        }
    }

    #[test]
    fn lock_pauses_operational_states_without_overriding_blocks() {
        for state in [
            PosState::Online,
            PosState::OnlineSyncing,
            PosState::Offline,
            PosState::Grace,
            PosState::HardLock,
        ] {
            assert_eq!(state.transition(PosEvent::Lock), PosState::Lock);
        }
        for state in [
            PosState::Boot,
            PosState::Enrollment,
            PosState::Pending,
            PosState::Lock,
            PosState::Blocked,
            PosState::AuthRequired,
        ] {
            assert_eq!(state.transition(PosEvent::Lock), state);
        }
    }

    #[test]
    fn as_str_matches_the_design_names() {
        let expected = [
            (PosState::Boot, "BOOT"),
            (PosState::Enrollment, "ENROLLMENT"),
            (PosState::Pending, "PENDING"),
            (PosState::Lock, "LOCK"),
            (PosState::Online, "ONLINE"),
            (PosState::OnlineSyncing, "ONLINE_SYNCING"),
            (PosState::Offline, "OFFLINE"),
            (PosState::Grace, "GRACE"),
            (PosState::HardLock, "HARD_LOCK"),
            (PosState::AuthRequired, "AUTH_REQUIRED"),
            (PosState::Blocked, "BLOCKED"),
        ];
        assert_eq!(expected.map(|(state, _)| state), PosState::ALL);
        for (state, name) in expected {
            assert_eq!(state.as_str(), name);
        }
        assert_eq!(OfflineAuthorization::Valid.as_str(), "VALID");
        assert_eq!(OfflineAuthorization::Grace.as_str(), "GRACE");
        assert_eq!(OfflineAuthorization::HardLock.as_str(), "HARD_LOCK");
    }

    #[test]
    fn offline_token_expiry_boundaries_are_half_open() {
        let offline_exp = instant(1_800_000_000);
        let grace_until = offline_exp + Duration::days(7);

        assert_eq!(
            apply_offline_token_expiry(
                offline_exp - Duration::seconds(1),
                offline_exp,
                grace_until
            ),
            OfflineAuthorization::Valid
        );
        assert_eq!(
            apply_offline_token_expiry(offline_exp, offline_exp, grace_until),
            OfflineAuthorization::Grace
        );
        assert_eq!(
            apply_offline_token_expiry(
                grace_until - Duration::nanoseconds(1),
                offline_exp,
                grace_until
            ),
            OfflineAuthorization::Grace
        );
        assert_eq!(
            apply_offline_token_expiry(grace_until, offline_exp, grace_until),
            OfflineAuthorization::HardLock
        );
        assert_eq!(
            apply_offline_token_expiry(
                grace_until + Duration::seconds(1),
                offline_exp,
                grace_until
            ),
            OfflineAuthorization::HardLock
        );
    }

    #[test]
    fn invalid_offline_window_fails_closed_as_hard_lock() {
        let offline_exp = instant(1_800_000_000);

        assert_eq!(
            apply_offline_token_expiry(offline_exp, offline_exp, offline_exp),
            OfflineAuthorization::HardLock
        );
        assert_eq!(
            apply_offline_token_expiry(
                offline_exp,
                offline_exp,
                offline_exp - Duration::seconds(1)
            ),
            OfflineAuthorization::HardLock
        );
    }

    #[test]
    fn local_settlement_allows_online_and_valid_offline_states() {
        assert!(allows_local_settlement(
            PosState::Online,
            OfflineAuthorization::Valid
        ));
        assert!(allows_local_settlement(
            PosState::OnlineSyncing,
            OfflineAuthorization::Valid
        ));
        for authorization in [OfflineAuthorization::Valid, OfflineAuthorization::Grace] {
            assert!(allows_local_settlement(PosState::Offline, authorization));
            assert!(allows_local_settlement(PosState::Grace, authorization));
        }
    }

    #[test]
    fn hard_lock_is_the_only_offline_sale_block() {
        for authorization in [
            OfflineAuthorization::Valid,
            OfflineAuthorization::Grace,
            OfflineAuthorization::HardLock,
        ] {
            assert!(!allows_local_settlement(PosState::HardLock, authorization));
        }
        for state in [
            PosState::Boot,
            PosState::Enrollment,
            PosState::Pending,
            PosState::Lock,
            PosState::AuthRequired,
            PosState::Blocked,
        ] {
            assert!(!allows_local_settlement(state, OfflineAuthorization::Valid));
        }
        assert!(!allows_local_settlement(
            PosState::Offline,
            OfflineAuthorization::HardLock
        ));
        assert!(!allows_local_settlement(
            PosState::Grace,
            OfflineAuthorization::HardLock
        ));
    }

    #[test]
    fn online_sale_requires_an_online_state_or_hard_lock_with_a_token() {
        for state in [
            PosState::Online,
            PosState::OnlineSyncing,
            PosState::HardLock,
        ] {
            assert!(allows_online_sale(state, true));
            assert!(!allows_online_sale(state, false));
        }
        for state in [
            PosState::Boot,
            PosState::Enrollment,
            PosState::Pending,
            PosState::Lock,
            PosState::Offline,
            PosState::Grace,
            PosState::AuthRequired,
            PosState::Blocked,
        ] {
            assert!(!allows_online_sale(state, true));
        }
    }

    #[test]
    fn sync_requires_an_unlocked_operational_state() {
        for state in [
            PosState::Online,
            PosState::OnlineSyncing,
            PosState::Offline,
            PosState::Grace,
            PosState::HardLock,
        ] {
            assert!(sync_allowed(true, state));
            assert!(!sync_allowed(false, state));
        }
        for state in [
            PosState::Boot,
            PosState::Enrollment,
            PosState::Pending,
            PosState::Lock,
            PosState::Blocked,
            PosState::AuthRequired,
        ] {
            assert!(!sync_allowed(true, state));
        }
    }
}
