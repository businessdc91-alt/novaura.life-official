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
//! Without a network Arti's `bootstrap()` keeps retrying, with waits that grow, for a
//! long time before it gives up. So a start fails when its 180 s budget runs out, and a
//! retry aborts that attempt and starts over with a fresh client, which starts Arti's
//! waits over too. A client whose bootstrap didn't reach Ready is never bootstrapped
//! again (Arti can then return early with no directory).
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
/// Under one lock: a retry aborts the previous attempt and takes its client, then the
/// new attempt and its budget timer are spawned and the attempt's handle is stored, so
/// `shutdown` always aborts the attempt that is actually running.
fn start() -> TorStatus {
    let Some(m) = MANAGER.get() else { return TorStatus::Off };
    let (now, replaced) = {
        let mut state = lock(m);
        let Some(started) = state.life.start() else { return state.life.status().clone() };
        let mut replaced = None;
        if started.replace_previous {
            if let Some(attempt) = state.attempt.take() {
                attempt.abort();
            }
            replaced = state.client.take();
        }
        let generation = started.generation;
        state.attempt = Some(tauri::async_runtime::spawn(bootstrap(m, generation)));
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(BOOTSTRAP_BUDGET).await;
            if apply(m, |life| life.budget_spent(generation)) {
                log::warn!("Tor: {TIMEOUT_REASON}");
            }
        });
        (state.life.status().clone(), replaced)
    };
    // The replaced client goes outside the lock; aborting its attempt released the
    // state lock, and Arti's own tasks for it wind down on their own.
    drop(replaced);
    announce(m, now.clone());
    now
}

/// Attempt `generation`: creates a fresh client, then bootstraps it, forwarding Arti's
/// progress until the bootstrap finishes. Once a later start or `shutdown` has replaced
/// it, nothing it reports changes the status.
async fn bootstrap(m: &'static TorManager, generation: u64) {
    let client = match new_client(m, generation) {
        Ok(Some(c)) => c,
        Ok(None) => return,
        Err(reason) => {
            log::warn!("Tor: {reason}");
            apply(m, |life| life.attempt_failed(generation, &reason));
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
                    apply(m, |life| life.progress(generation, event.as_frac(), &event.to_string()));
                }
            }
        }
    };
    match outcome {
        Ok(()) => {
            if apply(m, |life| life.attempt_ready(generation)) {
                log::info!("Tor: ready");
            }
        }
        Err(e) => {
            let reason = format!("Couldn't connect to Tor: {e}");
            log::warn!("Tor: {reason}");
            apply(m, |life| life.attempt_failed(generation, &reason));
        }
    }
}

/// A new client on the same state and cache directories. If the replaced client still
/// holds their locks, Arti copes: the state opens read-only until the lock frees, and
/// the directory cache waits for its previous owner. It is stored only while attempt
/// `generation` is still current; otherwise (a retry or `shutdown` came first) it is
/// dropped and `None` returned.
fn new_client(m: &TorManager, generation: u64) -> Result<Option<Client>, String> {
    if !lock(m).life.accepts(generation) {
        return Ok(None);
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
    if !state.life.accepts(generation) {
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
