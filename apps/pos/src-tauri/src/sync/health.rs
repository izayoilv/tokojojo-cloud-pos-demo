//! Connectivity health probing for the POS state machine.

use std::time::Duration;

/// Probe interval while the terminal is online.
pub const ONLINE_INTERVAL: Duration = Duration::from_secs(30);

/// Backoff schedule used while the terminal is offline.
pub const OFFLINE_BACKOFF: [Duration; 5] = [
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(20),
    Duration::from_secs(40),
    Duration::from_secs(60),
];

/// Current health-probe perspective used to choose the retry cadence and the
/// state after unlock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Connectivity {
    Online,
    Offline,
}

/// Result of recording one health observation for the state machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HealthTransition {
    /// Connectivity did not change (counters and backoff may have).
    Unchanged,
    /// Three online failures were reached.
    WentOffline,
    /// Two offline successes were reached; a reconnect pass should run.
    Reconnecting,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HealthMonitor {
    connectivity: Connectivity,
    consecutive_failures: u8,
    consecutive_successes: u8,
    backoff_step: usize,
}

impl Default for HealthMonitor {
    fn default() -> Self {
        Self::new(Connectivity::Online)
    }
}

impl HealthMonitor {
    pub fn new(connectivity: Connectivity) -> Self {
        Self {
            connectivity,
            consecutive_failures: 0,
            consecutive_successes: 0,
            backoff_step: 0,
        }
    }

    pub fn connectivity(&self) -> Connectivity {
        self.connectivity
    }

    /// Delay before the next probe. The caller sleeps on this, never the
    /// monitor.
    pub fn next_interval(&self) -> Duration {
        match self.connectivity {
            Connectivity::Online => ONLINE_INTERVAL,
            Connectivity::Offline => {
                OFFLINE_BACKOFF[self.backoff_step.min(OFFLINE_BACKOFF.len() - 1)]
            }
        }
    }

    /// A connectivity probe succeeded. Two consecutive successes while offline
    /// trigger reconnect; a success while online clears the failure streak.
    ///
    /// Auth outcomes (401/403) are not connectivity results: route them to the
    /// session layer and do not call this method for them.
    pub fn record_success(&mut self) -> HealthTransition {
        match self.connectivity {
            Connectivity::Online => {
                self.consecutive_failures = 0;
                HealthTransition::Unchanged
            }
            Connectivity::Offline => {
                self.consecutive_failures = 0;
                self.consecutive_successes = self.consecutive_successes.saturating_add(1);
                if self.consecutive_successes >= 2 {
                    self.connectivity = Connectivity::Online;
                    self.consecutive_successes = 0;
                    self.backoff_step = 0;
                    HealthTransition::Reconnecting
                } else {
                    HealthTransition::Unchanged
                }
            }
        }
    }

    /// A connectivity probe failed. Three consecutive failures while online
    /// enter offline; each failure while offline advances the backoff.
    ///
    /// 401/403 responses are auth outcomes, not connectivity failures: the
    /// caller must not call this method for them.
    pub fn record_failure(&mut self) -> HealthTransition {
        match self.connectivity {
            Connectivity::Online => {
                self.consecutive_successes = 0;
                self.consecutive_failures = self.consecutive_failures.saturating_add(1);
                if self.consecutive_failures >= 3 {
                    self.connectivity = Connectivity::Offline;
                    self.consecutive_failures = 0;
                    self.backoff_step = 0;
                    HealthTransition::WentOffline
                } else {
                    HealthTransition::Unchanged
                }
            }
            Connectivity::Offline => {
                self.consecutive_successes = 0;
                self.consecutive_failures = 0;
                self.backoff_step = (self.backoff_step + 1).min(OFFLINE_BACKOFF.len() - 1);
                HealthTransition::Unchanged
            }
        }
    }

    /// A sale hit a network/5xx error: connectivity is forced offline without
    /// waiting for the three-failure hysteresis.
    pub fn record_sale_failure(&mut self) -> HealthTransition {
        self.connectivity = Connectivity::Offline;
        self.consecutive_failures = 0;
        self.consecutive_successes = 0;
        self.backoff_step = 0;
        HealthTransition::WentOffline
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn online_probe_interval_is_thirty_seconds() {
        let monitor = HealthMonitor::default();

        assert_eq!(monitor.connectivity(), Connectivity::Online);
        assert_eq!(monitor.next_interval(), Duration::from_secs(30));
    }

    #[test]
    fn three_consecutive_failures_take_the_monitor_offline() {
        let mut monitor = HealthMonitor::default();

        assert_eq!(monitor.record_failure(), HealthTransition::Unchanged);
        assert_eq!(monitor.record_failure(), HealthTransition::Unchanged);
        assert_eq!(monitor.record_failure(), HealthTransition::WentOffline);
        assert_eq!(monitor.connectivity(), Connectivity::Offline);
        assert_eq!(monitor.next_interval(), Duration::from_secs(5));
    }

    #[test]
    fn an_online_success_resets_the_failure_counter() {
        let mut monitor = HealthMonitor::default();

        assert_eq!(monitor.record_failure(), HealthTransition::Unchanged);
        assert_eq!(monitor.record_failure(), HealthTransition::Unchanged);
        assert_eq!(monitor.record_success(), HealthTransition::Unchanged);
        assert_eq!(monitor.record_failure(), HealthTransition::Unchanged);
        assert_eq!(monitor.record_failure(), HealthTransition::Unchanged);
        assert_eq!(monitor.connectivity(), Connectivity::Online);
        assert_eq!(monitor.record_failure(), HealthTransition::WentOffline);
    }

    #[test]
    fn two_consecutive_successes_reconnect() {
        let mut monitor = HealthMonitor::default();
        for _ in 0..3 {
            monitor.record_failure();
        }

        assert_eq!(monitor.record_success(), HealthTransition::Unchanged);
        assert_eq!(monitor.record_success(), HealthTransition::Reconnecting);
        assert_eq!(monitor.connectivity(), Connectivity::Online);
        assert_eq!(monitor.next_interval(), Duration::from_secs(30));
    }

    #[test]
    fn an_offline_failure_resets_the_success_counter() {
        let mut monitor = HealthMonitor::default();
        for _ in 0..3 {
            monitor.record_failure();
        }

        assert_eq!(monitor.record_success(), HealthTransition::Unchanged);
        assert_eq!(monitor.record_failure(), HealthTransition::Unchanged);
        assert_eq!(monitor.record_success(), HealthTransition::Unchanged);
        assert_eq!(monitor.record_success(), HealthTransition::Reconnecting);
    }

    #[test]
    fn a_sale_network_failure_forces_offline_immediately() {
        let mut monitor = HealthMonitor::default();

        assert_eq!(monitor.record_sale_failure(), HealthTransition::WentOffline);
        assert_eq!(monitor.connectivity(), Connectivity::Offline);
        assert_eq!(monitor.next_interval(), Duration::from_secs(5));
    }

    #[test]
    fn offline_backoff_grows_five_ten_twenty_forty_sixty_and_caps() {
        let mut monitor = HealthMonitor::default();
        monitor.record_sale_failure();

        let expected = [5, 10, 20, 40, 60, 60];
        for seconds in expected {
            assert_eq!(monitor.next_interval(), Duration::from_secs(seconds));
            assert_eq!(monitor.record_failure(), HealthTransition::Unchanged);
        }
    }

    #[test]
    fn reconnect_resets_the_offline_backoff() {
        let mut monitor = HealthMonitor::default();
        for _ in 0..3 {
            monitor.record_failure();
        }
        for _ in 0..3 {
            monitor.record_failure();
        }
        assert_eq!(monitor.next_interval(), Duration::from_secs(40));

        assert_eq!(monitor.record_success(), HealthTransition::Unchanged);
        assert_eq!(monitor.record_success(), HealthTransition::Reconnecting);
        assert_eq!(monitor.next_interval(), Duration::from_secs(30));
    }

    #[tokio::test(start_paused = true)]
    async fn schedule_advances_with_virtual_time_not_wall_clock() {
        let start = tokio::time::Instant::now();
        let mut monitor = HealthMonitor::default();

        tokio::time::sleep(monitor.next_interval()).await;
        assert_eq!(start.elapsed(), Duration::from_secs(30));

        monitor.record_sale_failure();
        tokio::time::sleep(monitor.next_interval()).await;
        assert_eq!(start.elapsed(), Duration::from_secs(35));
    }
}
