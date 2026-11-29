//! The app's Tauri-free modules, compiled on their own so `cargo test` can run them.

#[path = "../../src/native_build_rules.rs"]
pub mod native_build_rules;

#[path = "../../src/local_ai_stream_rules.rs"]
pub mod local_ai_stream_rules;

#[path = "../../src/addition_csp_rules.rs"]
pub mod addition_csp_rules;

#[path = "../../src/addition_sessions_rules.rs"]
pub mod addition_sessions_rules;

#[path = "../../src/sentinel_runner_rules.rs"]
pub mod sentinel_runner_rules;

#[path = "../../src/repair_rules.rs"]
pub mod repair_rules;

#[path = "../../src/tor_status_rules.rs"]
pub mod tor_status_rules;

#[path = "../../src/tor_url_rules.rs"]
pub mod tor_url_rules;

#[path = "../../src/tor_tls_rules.rs"]
pub mod tor_tls_rules;

#[path = "../../src/tor_http_rules.rs"]
pub mod tor_http_rules;

#[path = "../../src/tor_cookie_rules.rs"]
pub mod tor_cookie_rules;

#[path = "../../src/tor_rewrite_rules.rs"]
pub mod tor_rewrite_rules;

#[path = "../../src/aunlock_devices_rules.rs"]
pub mod aunlock_devices_rules;

#[path = "../../src/aunlock_recover_rules.rs"]
pub mod aunlock_recover_rules;
