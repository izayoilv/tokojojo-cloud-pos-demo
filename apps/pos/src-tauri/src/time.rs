//! Server-time tracking: monotonic in-process elapsed time and persisted wall base.
//!
//! `estimated_server_time` uses [`std::time::Instant`] for elapsed time while
//! the process is running. [`ClockSnapshot`] carries the explicit wall receipt
//! base so a restart can reconstruct elapsed time. A backward wall-clock jump
//! beyond a small tolerance, a backward server time, or an overflowing
//! calculation fails closed (`None` or `CLOCK_ANOMALY`) instead of freezing an
//! estimate. A forward wall jump may expire a token early after a restart; the
//! offline grace window covers it.

use std::time::Instant;

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};

use crate::error::{CLOCK_ANOMALY, PosError};

/// Skew larger than this is treated as a broken device clock.
pub const MAX_CLOCK_SKEW: Duration = Duration::minutes(5);

const WALL_REWIND_TOLERANCE: Duration = Duration::seconds(2);
const SERVER_REWIND_TOLERANCE: Duration = Duration::minutes(5);

/// Persisted server time and the wall-clock instant it belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClockSnapshot {
    pub server_time: DateTime<Utc>,
    pub wall_base: DateTime<Utc>,
}

#[derive(Debug, Clone, Default)]
pub struct ServerClock {
    base: Option<ClockBase>,
}

#[derive(Debug, Clone, Copy)]
struct ClockBase {
    server_time: DateTime<Utc>,
    wall_base: DateTime<Utc>,
    started_at: Instant,
}

impl ServerClock {
    pub fn new() -> Self {
        Self::default()
    }

    /// Restores a persisted snapshot, accounting for wall time since it was
    /// taken. A backward wall clock or overflowing server time fails closed.
    pub fn restore(snapshot: ClockSnapshot, wall_now: DateTime<Utc>) -> Result<Self, PosError> {
        Self::restore_at(snapshot, wall_now, Instant::now())
    }

    fn restore_at(
        snapshot: ClockSnapshot,
        wall_now: DateTime<Utc>,
        now: Instant,
    ) -> Result<Self, PosError> {
        let elapsed = wall_now.signed_duration_since(snapshot.wall_base);
        if elapsed < Duration::zero() {
            return Err(clock_anomaly(
                "wall clock moved backward since the persisted snapshot",
            ));
        }

        let server_time = snapshot
            .server_time
            .checked_add_signed(elapsed)
            .ok_or_else(|| clock_anomaly("persisted server time overflows the supported range"))?;

        Ok(Self {
            base: Some(ClockBase {
                server_time,
                wall_base: wall_now,
                started_at: now,
            }),
        })
    }

    /// Records an authoritative server time. A server time that would rewind the
    /// estimate beyond the latency tolerance is rejected; a smaller rewind is
    /// gated to the current estimate. A backward wall clock is rejected.
    pub fn update(
        &mut self,
        server_time: DateTime<Utc>,
        wall_now: DateTime<Utc>,
    ) -> Result<(), PosError> {
        self.update_at(server_time, wall_now, Instant::now())
    }

    fn update_at(
        &mut self,
        server_time: DateTime<Utc>,
        wall_now: DateTime<Utc>,
        now: Instant,
    ) -> Result<(), PosError> {
        let Some(base) = self.base else {
            self.base = Some(ClockBase {
                server_time,
                wall_base: wall_now,
                started_at: now,
            });
            return Ok(());
        };

        let elapsed = now
            .checked_duration_since(base.started_at)
            .ok_or_else(|| clock_anomaly("monotonic clock moved backward"))?;
        let elapsed = Duration::from_std(elapsed)
            .map_err(|_| clock_anomaly("monotonic elapsed time overflows the supported range"))?;
        let expected_wall = base
            .wall_base
            .checked_add_signed(elapsed)
            .ok_or_else(|| clock_anomaly("wall clock estimate overflows the supported range"))?;

        if expected_wall.signed_duration_since(wall_now) > WALL_REWIND_TOLERANCE {
            return Err(clock_anomaly("wall clock moved backward"));
        }

        let current_estimate = base
            .server_time
            .checked_add_signed(elapsed)
            .ok_or_else(|| clock_anomaly("server clock estimate overflows the supported range"))?;

        if current_estimate.signed_duration_since(server_time) > SERVER_REWIND_TOLERANCE {
            return Err(clock_anomaly("server time moved backward"));
        }

        self.base = Some(ClockBase {
            server_time: current_estimate.max(server_time),
            wall_base: wall_now,
            started_at: now,
        });
        Ok(())
    }

    /// Returns the estimated server time, or `None` before the first update or
    /// when the wall clock, monotonic clock, or arithmetic is anomalous.
    pub fn estimated_server_time(&self, wall_now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        self.estimated_server_time_at(wall_now, Instant::now())
    }

    fn estimated_server_time_at(
        &self,
        wall_now: DateTime<Utc>,
        now: Instant,
    ) -> Option<DateTime<Utc>> {
        let base = self.base.as_ref()?;
        let elapsed = now.checked_duration_since(base.started_at)?;
        let elapsed = Duration::from_std(elapsed).ok()?;
        let expected_wall = base.wall_base.checked_add_signed(elapsed)?;

        if expected_wall.signed_duration_since(wall_now) > WALL_REWIND_TOLERANCE {
            return None;
        }

        base.server_time.checked_add_signed(elapsed)
    }

    /// Returns the server time and wall base to persist for a restart.
    pub fn snapshot(&self) -> Option<ClockSnapshot> {
        self.base.map(|base| ClockSnapshot {
            server_time: base.server_time,
            wall_base: base.wall_base,
        })
    }

    pub fn skewed(client_time: DateTime<Utc>, server_time: DateTime<Utc>) -> bool {
        client_time.signed_duration_since(server_time).abs() > MAX_CLOCK_SKEW
    }
}

fn clock_anomaly(message: impl Into<String>) -> PosError {
    PosError::new(CLOCK_ANOMALY, message)
}

#[cfg(test)]
mod tests {
    use std::thread;
    use std::time::{Duration as StdDuration, Instant};

    use chrono::TimeZone;

    use super::*;
    use crate::error::CLOCK_ANOMALY;

    fn at(hour: u32, minute: u32, second: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 9, hour, minute, second)
            .single()
            .expect("valid test time")
    }

    fn later(start: Instant, seconds: u64) -> Instant {
        start + StdDuration::from_secs(seconds)
    }

    fn expired(estimate: Option<DateTime<Utc>>, expiry: DateTime<Utc>) -> bool {
        match estimate {
            Some(now) => now >= expiry,
            None => true,
        }
    }

    #[test]
    fn estimates_server_time_from_monotonic_elapsed() {
        let start = Instant::now();
        let mut clock = ServerClock::new();
        clock
            .update_at(at(12, 0, 0), at(11, 55, 0), start)
            .expect("initial update");

        assert_eq!(
            clock.estimated_server_time_at(at(11, 55, 0), start),
            Some(at(12, 0, 0))
        );
        assert_eq!(
            clock.estimated_server_time_at(at(11, 56, 0), later(start, 60)),
            Some(at(12, 1, 0))
        );
    }

    #[test]
    fn returns_none_until_first_server_update() {
        let clock = ServerClock::new();

        assert_eq!(clock.estimated_server_time(at(12, 0, 0)), None);
    }

    #[test]
    fn real_elapsed_time_fails_closed_while_wall_clock_is_behind() {
        let mut clock = ServerClock::new();
        let wall = at(12, 0, 0);
        let expiry = at(12, 0, 0) + Duration::milliseconds(10);

        clock.update(at(12, 0, 0), wall).expect("initial update");
        thread::sleep(StdDuration::from_millis(30));

        let healthy_wall = wall + Duration::seconds(1);
        assert!(
            expired(clock.estimated_server_time(healthy_wall), expiry),
            "real elapsed time must still expire the token"
        );

        let wall_behind = wall - Duration::hours(1);
        assert_eq!(
            clock.estimated_server_time(wall_behind),
            None,
            "a backward wall clock must fail closed"
        );
        assert!(
            expired(clock.estimated_server_time(wall_behind), expiry),
            "a fail-closed clock must count as expired"
        );
    }

    #[test]
    fn forward_wall_jump_does_not_move_the_in_process_estimate() {
        let start = Instant::now();
        let mut clock = ServerClock::new();
        clock
            .update_at(at(12, 0, 0), at(12, 0, 0), start)
            .expect("initial update");

        assert_eq!(
            clock.estimated_server_time_at(at(13, 0, 0), later(start, 60),),
            Some(at(12, 1, 0))
        );
    }

    #[test]
    fn backward_wall_jump_fails_closed_without_freezing_a_usable_estimate() {
        let start = Instant::now();
        let mut clock = ServerClock::new();
        clock
            .update_at(at(12, 0, 0), at(12, 0, 0), start)
            .expect("initial update");

        assert_eq!(
            clock.estimated_server_time_at(at(11, 0, 0), later(start, 120)),
            None
        );
        assert_eq!(
            clock.estimated_server_time_at(at(12, 2, 0), later(start, 120)),
            Some(at(12, 2, 0)),
            "a healthy wall clock remains usable"
        );
    }

    #[test]
    fn update_rejects_backward_server_time_without_rewinding() {
        let start = Instant::now();
        let mut clock = ServerClock::new();
        clock
            .update_at(at(12, 0, 0), at(12, 0, 0), start)
            .expect("initial update");
        let now = later(start, 60);
        let before = clock
            .estimated_server_time_at(at(12, 1, 0), now)
            .expect("before estimate");
        let snapshot_before = clock.snapshot();

        let error = clock
            .update_at(at(11, 0, 0), at(12, 1, 0), now)
            .expect_err("backward server time must be rejected");

        assert_eq!(error.code, CLOCK_ANOMALY);
        assert_eq!(clock.snapshot(), snapshot_before);
        assert!(
            clock
                .estimated_server_time_at(at(12, 1, 0), now)
                .expect("after estimate")
                >= before
        );
    }

    #[test]
    fn update_gates_small_server_rewind_without_moving_backward() {
        let start = Instant::now();
        let mut clock = ServerClock::new();
        clock
            .update_at(at(12, 0, 0), at(12, 0, 0), start)
            .expect("initial update");
        let now = later(start, 60);
        let before = clock
            .estimated_server_time_at(at(12, 1, 0), now)
            .expect("before estimate");

        clock
            .update_at(at(12, 0, 30), at(12, 1, 0), now)
            .expect("small latency is gated, not rejected");

        assert_eq!(clock.snapshot().expect("snapshot").server_time, before);
        assert_eq!(
            clock.estimated_server_time_at(at(12, 1, 0), now),
            Some(before)
        );
    }

    #[test]
    fn update_rejects_backward_wall_clock() {
        let start = Instant::now();
        let mut clock = ServerClock::new();
        clock
            .update_at(at(12, 0, 0), at(12, 0, 0), start)
            .expect("initial update");
        let snapshot_before = clock.snapshot();

        let error = clock
            .update_at(at(12, 1, 1), at(11, 0, 0), later(start, 60))
            .expect_err("backward wall clock must be rejected");

        assert_eq!(error.code, CLOCK_ANOMALY);
        assert_eq!(clock.snapshot(), snapshot_before);
    }

    #[test]
    fn snapshot_restores_the_persisted_server_time_and_wall_base() {
        let start = Instant::now();
        let mut clock = ServerClock::new();
        clock
            .update_at(at(12, 0, 0), at(12, 0, 0), start)
            .expect("initial update");

        let snapshot = clock.snapshot().expect("snapshot");
        assert_eq!(
            snapshot,
            ClockSnapshot {
                server_time: at(12, 0, 0),
                wall_base: at(12, 0, 0),
            }
        );

        let restored = ServerClock::restore_at(snapshot, at(12, 0, 0), start).expect("restore");
        assert_eq!(
            restored.estimated_server_time_at(at(12, 0, 0), start),
            Some(at(12, 0, 0))
        );
    }

    #[test]
    fn snapshot_serializes_round_trip_for_persistence() {
        let snapshot = ClockSnapshot {
            server_time: at(12, 0, 0),
            wall_base: at(12, 0, 0),
        };

        let raw = serde_json::to_string(&snapshot).expect("serialize snapshot");
        let decoded: ClockSnapshot = serde_json::from_str(&raw).expect("deserialize snapshot");

        assert_eq!(decoded, snapshot);
    }

    #[test]
    fn restore_uses_wall_elapsed_and_can_expire_early_after_forward_jump() {
        let snapshot = ClockSnapshot {
            server_time: at(12, 0, 0),
            wall_base: at(12, 0, 0),
        };
        let now = Instant::now();
        let restored = ServerClock::restore_at(snapshot, at(13, 0, 0), now).expect("restore");
        let expiry = at(12, 30, 0);

        assert!(expired(
            restored.estimated_server_time_at(at(13, 0, 0), now),
            expiry
        ));
    }

    #[test]
    fn restore_fails_closed_on_backward_wall_clock() {
        let snapshot = ClockSnapshot {
            server_time: at(12, 0, 0),
            wall_base: at(12, 0, 0),
        };

        let error = ServerClock::restore_at(snapshot, at(11, 59, 59), Instant::now())
            .expect_err("backward wall clock must fail closed");

        assert_eq!(error.code, CLOCK_ANOMALY);
    }

    #[test]
    fn restore_rejects_datetime_overflow() {
        let snapshot = ClockSnapshot {
            server_time: DateTime::<Utc>::MAX_UTC,
            wall_base: at(12, 0, 0),
        };

        let error = ServerClock::restore_at(snapshot, at(13, 0, 0), Instant::now())
            .expect_err("overflow must fail closed");

        assert_eq!(error.code, CLOCK_ANOMALY);
    }

    #[test]
    fn estimate_fails_closed_on_datetime_overflow() {
        let start = Instant::now();
        let clock = ServerClock::restore_at(
            ClockSnapshot {
                server_time: DateTime::<Utc>::MAX_UTC,
                wall_base: at(12, 0, 0),
            },
            at(12, 0, 0),
            start,
        )
        .expect("restore at max time");

        assert_eq!(
            clock.estimated_server_time_at(at(12, 0, 0), later(start, 1)),
            None
        );
    }

    #[test]
    fn skew_is_detected_beyond_five_minutes_in_either_direction() {
        let server = at(12, 0, 0);

        assert!(!ServerClock::skewed(server, server));
        assert!(!ServerClock::skewed(server + Duration::minutes(5), server));
        assert!(!ServerClock::skewed(server - Duration::minutes(5), server));
        assert!(ServerClock::skewed(
            server + Duration::minutes(5) + Duration::seconds(1),
            server
        ));
        assert!(ServerClock::skewed(
            server - Duration::minutes(5) - Duration::seconds(1),
            server
        ));
    }
}
