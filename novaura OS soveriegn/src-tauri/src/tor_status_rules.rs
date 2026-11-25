//! What the built-in Tor client is doing, as the UI sees it: off, connecting (with a
//! percent and Arti's own progress text), ready, or failed (with a reason).
//! Tauri-free, so `pure-tests` can run it.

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
}
