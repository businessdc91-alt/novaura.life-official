//! What the built-in Tor client is doing, as the UI sees it: off, connecting (with a
//! percent and Arti's own progress text), ready, or failed (with a reason). And the
//! lifecycle rules around it: when a bootstrap may start, when a start has waited too
//! long, and that nothing changes once Sovereign is shutting Tor down.
//! Tauri-free, so `pure-tests` can run it.

use std::time::Duration;

/// How long one start (or retry) may take before it counts as failed. A first run
/// downloads the network directory, which takes about a minute.
pub const BOOTSTRAP_BUDGET: Duration = Duration::from_secs(180);

/// The status message while a start waits for Arti's first progress report.
pub const STARTING: &str = "Starting Tor";

/// Why a start failed when its budget ran out. Arti keeps trying in the background
/// (it never gives up on a network failure), so Tor can still connect later on its own.
pub const TIMEOUT_REASON: &str =
    "Couldn't reach the Tor network within 3 minutes. Sovereign keeps trying; check the internet connection.";

/// The client's state. It reaches the UI as `{"state": "connecting", "percent": 42, "message": ...}`.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum TorStatus {
    Off,
    Connecting { percent: u8, message: String },
    Ready,
    Failed { reason: String },
}

impl TorStatus {
    /// Bootstrap progress, `fraction` from 0.0 to 1.0. The percent stays below 100,
    /// because only a finished bootstrap (`on_ready`) means Tor can be used. Progress
    /// that arrives after that changes nothing.
    pub fn on_progress(&self, fraction: f32, message: &str) -> TorStatus {
        match self {
            TorStatus::Ready => TorStatus::Ready,
            _ => TorStatus::Connecting {
                // A NaN fraction casts to 0.
                percent: (fraction * 100.0).round().clamp(0.0, 99.0) as u8,
                message: message.to_string(),
            },
        }
    }

    /// Bootstrap finished: Tor can carry traffic.
    pub fn on_ready(&self) -> TorStatus {
        TorStatus::Ready
    }

    /// Bootstrap failed.
    pub fn on_error(&self, reason: &str) -> TorStatus {
        TorStatus::Failed { reason: reason.to_string() }
    }

    /// Whether a new bootstrap may start: never while one runs or once Tor is ready,
    /// so two callers can't start two clients. A failure can be retried.
    pub fn may_start(&self) -> bool {
        matches!(self, TorStatus::Off | TorStatus::Failed { .. })
    }
}

/// What a start decided.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Started {
    /// Identifies this start, so only its own budget timer can fail it.
    pub generation: u64,
    /// Whether to run a new Arti bootstrap. False when the last attempt is still
    /// running (Arti keeps trying with no network): the retry then waits for that
    /// attempt, because calling Arti's `bootstrap()` while one is pending returns
    /// early with no directory.
    pub run_attempt: bool,
}

/// The status plus what decides each change to it. Every method that changes the
/// status returns the new status, for the caller to announce; `None` means nothing
/// changed. After `stop` nothing starts and nothing changes.
#[derive(Debug)]
pub struct Lifecycle {
    status: TorStatus,
    stopped: bool,
    starts: u64,
    attempt_running: bool,
}

impl Lifecycle {
    pub fn new() -> Self {
        Lifecycle { status: TorStatus::Off, stopped: false, starts: 0, attempt_running: false }
    }

    pub fn status(&self) -> &TorStatus {
        &self.status
    }

    /// Sovereign is shutting Tor down; no client may be kept from here on.
    pub fn is_stopped(&self) -> bool {
        self.stopped
    }

    /// Starts connecting, when Tor is off or failed and not stopped.
    pub fn start(&mut self) -> Option<Started> {
        if self.stopped || !self.status.may_start() {
            return None;
        }
        self.starts += 1;
        self.status = self.status.on_progress(0.0, STARTING);
        let run_attempt = !self.attempt_running;
        self.attempt_running = true;
        Some(Started { generation: self.starts, run_attempt })
    }

    /// Arti's progress. It shows only while connecting: never over a failure (which
    /// only a new start clears) or once ready.
    pub fn progress(&mut self, fraction: f32, message: &str) -> Option<TorStatus> {
        if !matches!(self.status, TorStatus::Connecting { .. }) {
            return None;
        }
        let next = self.status.on_progress(fraction, message);
        self.set(next)
    }

    /// Arti's bootstrap succeeded, even after the budget ran out.
    pub fn attempt_ready(&mut self) -> Option<TorStatus> {
        self.attempt_running = false;
        let next = self.status.on_ready();
        self.set(next)
    }

    /// The attempt ended in an error (Arti's, or the client couldn't be created).
    pub fn attempt_failed(&mut self, reason: &str) -> Option<TorStatus> {
        self.attempt_running = false;
        if self.status == TorStatus::Ready {
            return None;
        }
        let next = self.status.on_error(reason);
        self.set(next)
    }

    /// Start `generation`'s budget ran out. It fails only that start, and only while
    /// it is still connecting.
    pub fn budget_spent(&mut self, generation: u64) -> Option<TorStatus> {
        if generation != self.starts || !matches!(self.status, TorStatus::Connecting { .. }) {
            return None;
        }
        let next = self.status.on_error(TIMEOUT_REASON);
        self.set(next)
    }

    /// Sovereign is closing: Tor is off for good.
    pub fn stop(&mut self) {
        self.stopped = true;
        self.status = TorStatus::Off;
    }

    fn set(&mut self, next: TorStatus) -> Option<TorStatus> {
        if self.stopped || next == self.status {
            return None;
        }
        self.status = next.clone();
        Some(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_progress_rounds_and_caps_below_100() {
        assert_eq!(
            TorStatus::Off.on_progress(0.425, "Fetching consensus"),
            TorStatus::Connecting { percent: 43, message: "Fetching consensus".into() }
        );
        assert!(matches!(TorStatus::Off.on_progress(1.0, "x"), TorStatus::Connecting { percent: 99, .. }));
    }

    #[test]
    fn ready_is_not_downgraded_by_late_progress() {
        assert_eq!(TorStatus::Ready.on_progress(0.5, "late"), TorStatus::Ready);
    }

    #[test]
    fn failure_allows_retry() {
        let c = TorStatus::Off.on_progress(0.1, "x");
        assert!(!c.may_start());
        assert!(!TorStatus::Ready.may_start());
        assert!(TorStatus::Off.may_start());
        assert!(c.on_error("no network").may_start());
    }

    #[test]
    fn status_serializes_for_the_ui() {
        assert_eq!(
            serde_json::to_value(TorStatus::Connecting { percent: 42, message: "x".into() }).unwrap(),
            serde_json::json!({"state":"connecting","percent":42,"message":"x"})
        );
        assert_eq!(serde_json::to_value(TorStatus::Off).unwrap(), serde_json::json!({"state":"off"}));
        assert_eq!(
            serde_json::to_value(TorStatus::Failed { reason: "r".into() }).unwrap(),
            serde_json::json!({"state":"failed","reason":"r"})
        );
    }

    fn connecting(message: &str) -> TorStatus {
        TorStatus::Connecting { percent: 0, message: message.into() }
    }

    #[test]
    fn nothing_starts_after_stop() {
        let mut life = Lifecycle::new();
        life.stop();
        assert_eq!(life.start(), None);
        assert_eq!(life.status(), &TorStatus::Off);

        // Stopped while connecting: a later need can't start Tor again.
        let mut life = Lifecycle::new();
        assert!(life.start().is_some());
        life.stop();
        assert!(life.is_stopped());
        assert_eq!(life.status(), &TorStatus::Off);
        assert_eq!(life.start(), None);
    }

    #[test]
    fn no_status_write_after_stop() {
        let mut life = Lifecycle::new();
        let started = life.start().unwrap();
        life.stop();
        assert_eq!(life.progress(0.5, "late"), None);
        assert_eq!(life.attempt_ready(), None);
        assert_eq!(life.attempt_failed("couldn't create the client"), None);
        assert_eq!(life.budget_spent(started.generation), None);
        assert_eq!(life.status(), &TorStatus::Off);
    }

    #[test]
    fn a_start_connects_and_announces_each_change() {
        let mut life = Lifecycle::new();
        assert_eq!(life.start(), Some(Started { generation: 1, run_attempt: true }));
        assert_eq!(life.status(), &connecting(STARTING));
        assert_eq!(
            life.progress(0.425, "Fetching consensus"),
            Some(TorStatus::Connecting { percent: 43, message: "Fetching consensus".into() })
        );
        assert_eq!(life.progress(0.425, "Fetching consensus"), None, "unchanged: nothing to announce");
        assert_eq!(life.attempt_ready(), Some(TorStatus::Ready));
        // Connecting or ready: a second need starts nothing.
        assert_eq!(life.start(), None);
    }

    #[test]
    fn failure_is_retried_with_a_new_attempt() {
        let mut life = Lifecycle::new();
        life.start();
        assert_eq!(
            life.attempt_failed("no network"),
            Some(TorStatus::Failed { reason: "no network".into() })
        );
        // Arti's attempt has ended, so the retry runs a new one.
        assert_eq!(life.start(), Some(Started { generation: 2, run_attempt: true }));
        assert_eq!(life.status(), &connecting(STARTING));
    }

    #[test]
    fn spent_budget_fails_and_a_retry_waits_for_the_running_attempt() {
        let mut life = Lifecycle::new();
        let first = life.start().unwrap();
        assert_eq!(
            life.budget_spent(first.generation),
            Some(TorStatus::Failed { reason: TIMEOUT_REASON.into() })
        );
        // Arti is still trying; its progress doesn't hide the failure.
        assert_eq!(life.progress(0.5, "still trying"), None);
        // The retry gets a new budget but no second bootstrap (one would return early with
        // no directory, so Tor would look ready when it isn't).
        let retry = life.start().unwrap();
        assert_eq!(retry, Started { generation: 2, run_attempt: false });
        assert_eq!(life.status(), &connecting(STARTING));
        // The first start's timer can't fail the retry; the retry's own can.
        assert_eq!(life.budget_spent(first.generation), None);
        assert!(life.budget_spent(retry.generation).is_some());
    }

    #[test]
    fn late_success_after_the_budget_is_ready() {
        let mut life = Lifecycle::new();
        let started = life.start().unwrap();
        life.budget_spent(started.generation);
        assert_eq!(life.attempt_ready(), Some(TorStatus::Ready));
    }

    #[test]
    fn ready_is_not_downgraded() {
        let mut life = Lifecycle::new();
        let started = life.start().unwrap();
        life.attempt_ready();
        assert_eq!(life.progress(0.5, "late"), None);
        assert_eq!(life.budget_spent(started.generation), None);
        assert_eq!(life.attempt_failed("late"), None);
        assert_eq!(life.status(), &TorStatus::Ready);
    }

    #[test]
    fn the_budget_is_the_bootstrap_wait() {
        assert_eq!(BOOTSTRAP_BUDGET, std::time::Duration::from_secs(180));
    }
}
