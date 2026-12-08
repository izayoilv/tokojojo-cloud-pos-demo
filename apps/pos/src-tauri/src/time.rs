//! Server-time tracking: wall/monotonic clock estimation with skew detection.
//!
//! The estimate is `None` until a server time is received. Wall elapsed time is
//! clamped at zero and the largest elapsed value seen is retained, so a backward
//! wall jump never moves the estimate backward or extends offline expiry. A
//! forward wall jump can expire early; the offline grace window covers it.

use chrono::{DateTime, Duration, Utc};

/// Skew larger than this is treated as a broken device clock.
pub const MAX_CLOCK_SKEW: Duration = Duration::minutes(5);

#[derive(Debug, Clone, Default)]
pub struct ServerClock {
    base: Option<ClockBase>,
}

#[derive(Debug, Clone, Copy)]
struct ClockBase {
    server_time: DateTime<Utc>,
    wall_at_update: DateTime<Utc>,
    max_elapsed: Duration,
}

impl ServerClock {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn update(&mut self, server_time: DateTime<Utc>, wall_now: DateTime<Utc>) {
        self.base = Some(ClockBase {
            server_time,
            wall_at_update: wall_now,
            max_elapsed: Duration::zero(),
        });
    }

    pub fn estimated_server_time(&mut self, wall_now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let base = self.base.as_mut()?;
        let elapsed = wall_now
            .signed_duration_since(base.wall_at_update)
            .max(Duration::zero());

        base.max_elapsed = base.max_elapsed.max(elapsed);
        Some(base.server_time + base.max_elapsed)
    }

    pub fn skewed(client_time: DateTime<Utc>, server_time: DateTime<Utc>) -> bool {
        client_time.signed_duration_since(server_time).abs() > MAX_CLOCK_SKEW
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn at(hour: u32, minute: u32, second: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 9, hour, minute, second)
            .single()
            .expect("valid test time")
    }

    #[test]
    fn estimates_server_time_from_wall_elapsed() {
        let mut clock = ServerClock::new();
        clock.update(at(12, 0, 0), at(11, 55, 0));

        assert_eq!(
            clock.estimated_server_time(at(11, 55, 0)),
            Some(at(12, 0, 0))
        );
        assert_eq!(
            clock.estimated_server_time(at(11, 55, 30)),
            Some(at(12, 0, 30))
        );
    }

    #[test]
    fn returns_none_until_first_server_update() {
        let mut clock = ServerClock::new();

        assert_eq!(clock.estimated_server_time(at(12, 0, 0)), None);
    }

    #[test]
    fn backward_wall_jump_does_not_move_time_backward_or_extend_expiry() {
        let mut clock = ServerClock::new();
        let wall = at(12, 0, 0);
        let expiry = at(12, 5, 0);
        clock.update(at(12, 0, 0), wall);

        let before_jump = clock.estimated_server_time(at(12, 2, 0)).expect("estimate");
        assert_eq!(before_jump, at(12, 2, 0));
        assert!(before_jump < expiry);

        let after_jump = clock
            .estimated_server_time(at(11, 0, 0))
            .expect("estimate after jump");

        assert_eq!(after_jump, before_jump);
        assert!(after_jump < expiry, "jump must not extend the token");
    }

    #[test]
    fn forward_wall_jump_expires_early() {
        let mut clock = ServerClock::new();
        clock.update(at(12, 0, 0), at(12, 0, 0));
        let expiry = at(12, 30, 0);

        let after_jump = clock
            .estimated_server_time(at(13, 0, 0))
            .expect("estimate after jump");

        assert!(after_jump > expiry, "forward jump may expire early");
    }

    #[test]
    fn update_resets_the_estimate_to_the_new_server_time() {
        let mut clock = ServerClock::new();
        clock.update(at(12, 0, 0), at(12, 0, 0));
        assert_eq!(
            clock.estimated_server_time(at(12, 10, 0)),
            Some(at(12, 10, 0))
        );

        clock.update(at(11, 0, 0), at(18, 0, 0));

        assert_eq!(
            clock.estimated_server_time(at(18, 0, 0)),
            Some(at(11, 0, 0))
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
