//! Built-in Tor: one Arti `TorClient` inside Sovereign. Nothing is downloaded, no
//! other program runs and no SOCKS port is opened.
//!
//! The client starts the first time something needs Tor (`tor_connect`, or
//! `ensure_ready` from a Tor tab or a research fetch) and is dropped as Sovereign exits.
//! Arti keeps only its own directory cache and guard state, under
//! `%APPDATA%\novaura-sovereign\tor\{state,cache}`. Progress reaches the UI as
//! `novaura://tor-status` events whose payload is a `TorStatus`.
//!
//! When each start may run, how long it may take and what may change after shutdown
//! are decided by `tor_status_rules::Lifecycle`; this file carries those decisions out.
//! Without a network Arti's `bootstrap()` never returns (it keeps retrying), so a start
//! fails when its budget runs out while Arti keeps trying, and a retry waits for that
//! same attempt.
//!
//! Arti talks to relays over rustls. Its crypto provider (ring) is installed once at the
//! top of `run()`, before anything here runs; never native-tls or SChannel.

use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use arti_client::TorClient;
use arti_client::config::TorClientConfigBuilder;
use futures::StreamExt;
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;
use tor_rtcompat::PreferredRuntime;

use crate::tor_status_rules::{BOOTSTRAP_BUDGET, Lifecycle, TIMEOUT_REASON, TorStatus};

const STATUS_EVENT: &str = "novaura://tor-status";

type Client = Arc<TorClient<PreferredRuntime>>;

struct TorManager {
    app: AppHandle,
    state: Mutex<State>,
    /// Wakes `ensure_ready` callers on every status change.
    changed: Notify,
}

struct State {
    life: Lifecycle,
    client: Option<Client>,
    /// The running bootstrap, which `shutdown` aborts.
    attempt: Option<JoinHandle<()>>,
}

static MANAGER: OnceLock<TorManager> = OnceLock::new();

fn lock(m: &TorManager) -> MutexGuard<'_, State> {
    m.state.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Called once from `run()`'s setup. Tor stays off until something needs it.
pub fn init(app: AppHandle) {
    let _ = MANAGER.set(TorManager {
        app,
        state: Mutex::new(State { life: Lifecycle::new(), client: None, attempt: None }),
        changed: Notify::new(),
    });
}

/// Runs as Sovereign exits. From here on nothing starts Tor and nothing changes its
/// status. A running bootstrap is aborted, so its copy of the client goes too, and the
/// client is dropped, which closes its circuits. No event is sent; the windows are closing.
pub fn shutdown() {
    let Some(m) = MANAGER.get() else { return };
    let (client, attempt) = {
        let mut state = lock(m);
        state.life.stop();
        (state.client.take(), state.attempt.take())
    };
    if let Some(attempt) = attempt {
        attempt.abort();
    }
    m.changed.notify_waiters();
    drop(client);
}

/// Sends an event to every window, once `init` has run.
pub(crate) fn emit<S: serde::Serialize + Clone>(event: &str, payload: S) {
    if let Some(m) = MANAGER.get() {
        let _ = m.app.emit(event, payload);
    }
}

/// The client once it can carry traffic. Starts a bootstrap if none is running (a
/// failed one is retried) and waits up to 180 s for it.
#[expect(dead_code, reason = "first callers are the torweb scheme and Tor research fetches (Plan A Task 9)")]
pub(crate) async fn ensure_ready() -> Result<Arc<TorClient<PreferredRuntime>>, String> {
    const STOPPED: &str = "Tor has stopped.";
    let m = MANAGER.get().ok_or("Tor isn't available yet.")?;
    start();
    // A backstop: the start's own budget fails it by then.
    let deadline = tokio::time::Instant::now() + BOOTSTRAP_BUDGET;
    loop {
        // Registered before the status is read, so a change in between still wakes us.
        let changed = m.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        {
            let state = lock(m);
            if state.life.is_stopped() {
                return Err(STOPPED.to_string());
            }
            match state.life.status() {
                TorStatus::Ready => {
                    if let Some(c) = state.client.as_ref() {
                        return Ok(c.clone());
                    }
                }
                TorStatus::Failed { reason } => return Err(reason.clone()),
                TorStatus::Off => return Err(STOPPED.to_string()),
                TorStatus::Connecting { .. } => {}
            }
        }
        if tokio::time::timeout_at(deadline, changed).await.is_err() {
            return Err(TIMEOUT_REASON.to_string());
        }
    }
}

/// The client's status now.
#[tauri::command]
pub fn tor_status() -> TorStatus {
    MANAGER.get().map_or(TorStatus::Off, |m| lock(m).life.status().clone())
}

/// Starts connecting to Tor unless it is connecting or connected already, and returns
/// at once. Progress arrives as `novaura://tor-status` events.
#[tauri::command]
pub async fn tor_connect() -> TorStatus {
    start()
}

/// Starts (or retries) when the lifecycle allows it, and returns the status after.
/// Each start gets its own budget timer; a new bootstrap runs only if the last one
/// has ended.
fn start() -> TorStatus {
    let Some(m) = MANAGER.get() else { return TorStatus::Off };
    let (started, now) = {
        let mut state = lock(m);
        let started = state.life.start();
        (started, state.life.status().clone())
    };
    let Some(started) = started else { return now };
    announce(m, now.clone());
    if started.run_attempt {
        let attempt = tauri::async_runtime::spawn(bootstrap(m));
        let mut state = lock(m);
        if state.life.is_stopped() {
            attempt.abort();
        } else {
            state.attempt = Some(attempt);
        }
    }
    let generation = started.generation;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(BOOTSTRAP_BUDGET).await;
        if apply(m, |life| life.budget_spent(generation)) {
            log::warn!("Tor: {TIMEOUT_REASON}");
        }
    });
    now
}

/// One Arti attempt: creates the client if there is none yet, then bootstraps it,
/// forwarding Arti's progress until the bootstrap finishes.
async fn bootstrap(m: &'static TorManager) {
    let client = match current_or_new_client(m) {
        Ok(Some(c)) => c,
        Ok(None) => return,
        Err(reason) => {
            log::warn!("Tor: {reason}");
            apply(m, |life| life.attempt_failed(&reason));
            return;
        }
    };
    let mut events = client.bootstrap_events();
    let outcome = {
        let bootstrap = client.bootstrap();
        tokio::pin!(bootstrap);
        loop {
            tokio::select! {
                outcome = &mut bootstrap => break outcome,
                Some(event) = events.next() => {
                    apply(m, |life| life.progress(event.as_frac(), &event.to_string()));
                }
            }
        }
    };
    match outcome {
        Ok(()) => {
            log::info!("Tor: ready");
            apply(m, Lifecycle::attempt_ready);
        }
        Err(e) => {
            let reason = format!("Couldn't connect to Tor: {e}");
            log::warn!("Tor: {reason}");
            apply(m, |life| life.attempt_failed(&reason));
        }
    }
}

/// The existing client (a retry after a failure reuses it, since a second client
/// couldn't take the state directory's lock), or a new one. `None` once Sovereign is
/// shutting Tor down: a client made meanwhile is dropped, not kept.
fn current_or_new_client(m: &TorManager) -> Result<Option<Client>, String> {
    {
        let state = lock(m);
        if state.life.is_stopped() {
            return Ok(None);
        }
        if let Some(c) = state.client.clone() {
            return Ok(Some(c));
        }
    }
    let dir = crate::get_app_data_dir().join("tor");
    let config = TorClientConfigBuilder::from_directories(dir.join("state"), dir.join("cache"))
        .build()
        .map_err(|e| format!("Tor's settings are invalid: {e}"))?;
    let client = TorClient::builder()
        .config(config)
        .create_unbootstrapped()
        .map_err(|e| format!("Couldn't start Tor: {e}"))?;
    let mut state = lock(m);
    if state.life.is_stopped() {
        return Ok(None);
    }
    state.client = Some(client.clone());
    Ok(Some(client))
}

/// Lets the lifecycle decide a change and announces it. Returns whether it changed.
fn apply(m: &TorManager, change: impl FnOnce(&mut Lifecycle) -> Option<TorStatus>) -> bool {
    let changed = change(&mut lock(m).life);
    let Some(status) = changed else { return false };
    announce(m, status);
    true
}

/// Tells `ensure_ready` callers and the UI about a new status. Called with no lock held.
fn announce(m: &TorManager, status: TorStatus) {
    m.changed.notify_waiters();
    emit(STATUS_EVENT, status);
}
