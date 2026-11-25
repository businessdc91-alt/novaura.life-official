//! Built-in Tor: one Arti `TorClient` inside Sovereign. Nothing is downloaded, no
//! other program runs and no SOCKS port is opened.
//!
//! The client starts the first time something needs Tor (`tor_connect`, or
//! `ensure_ready` from a Tor tab or a research fetch) and is dropped as Sovereign exits.
//! Arti keeps only its own directory cache and guard state, under
//! `%APPDATA%\novaura-sovereign\tor\{state,cache}`. Progress reaches the UI as
//! `novaura://tor-status` events whose payload is a `TorStatus`.
//!
//! Arti talks to relays over rustls. Its crypto provider (ring) is installed once at the
//! top of `run()`, before anything here runs; never native-tls or SChannel.

use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use arti_client::TorClient;
use arti_client::config::TorClientConfigBuilder;
use futures::StreamExt;
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;
use tor_rtcompat::PreferredRuntime;

use crate::tor_status_rules::TorStatus;

const STATUS_EVENT: &str = "novaura://tor-status";

type Client = Arc<TorClient<PreferredRuntime>>;

struct TorManager {
    app: AppHandle,
    status: Mutex<TorStatus>,
    client: Mutex<Option<Client>>,
    /// Wakes `ensure_ready` callers on every status change.
    changed: Notify,
}

static MANAGER: OnceLock<TorManager> = OnceLock::new();

/// Lock order, wherever both are held: `client`, then `status`.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Called once from `run()`'s setup. Tor stays off until something needs it.
pub fn init(app: AppHandle) {
    let _ = MANAGER.set(TorManager {
        app,
        status: Mutex::new(TorStatus::Off),
        client: Mutex::new(None),
        changed: Notify::new(),
    });
}

/// Runs as Sovereign exits: the client is dropped, which closes its circuits. A
/// bootstrap still running can no longer change the status. No event is sent; the
/// windows are closing.
pub fn shutdown() {
    let Some(m) = MANAGER.get() else { return };
    let client = {
        let mut slot = lock(&m.client);
        *lock(&m.status) = TorStatus::Off;
        slot.take()
    };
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
    // A first run downloads the network directory, which takes about a minute.
    const WAIT: Duration = Duration::from_secs(180);
    let m = MANAGER.get().ok_or("Tor isn't available yet.")?;
    start();
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        // Registered before the status is read, so a change in between still wakes us.
        let changed = m.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        {
            let client = lock(&m.client);
            match &*lock(&m.status) {
                TorStatus::Ready => {
                    if let Some(c) = client.as_ref() {
                        return Ok(c.clone());
                    }
                }
                TorStatus::Failed { reason } => return Err(reason.clone()),
                TorStatus::Off => return Err("Tor has stopped.".to_string()),
                TorStatus::Connecting { .. } => {}
            }
        }
        if tokio::time::timeout_at(deadline, changed).await.is_err() {
            return Err("Tor didn't connect within 3 minutes.".to_string());
        }
    }
}

/// The client's status now.
#[tauri::command]
pub fn tor_status() -> TorStatus {
    MANAGER.get().map_or(TorStatus::Off, |m| lock(&m.status).clone())
}

/// Starts connecting to Tor unless it is connecting or connected already, and returns
/// at once. Progress arrives as `novaura://tor-status` events.
#[tauri::command]
pub async fn tor_connect() -> TorStatus {
    start()
}

/// Starts a bootstrap when the status allows one, and returns the status after.
fn start() -> TorStatus {
    let Some(m) = MANAGER.get() else { return TorStatus::Off };
    let now = {
        let mut status = lock(&m.status);
        if !status.may_start() {
            return status.clone();
        }
        *status = status.on_progress(0.0, "Starting Tor");
        status.clone()
    };
    announce(m, now.clone());
    tauri::async_runtime::spawn(bootstrap(m));
    now
}

/// Creates the client if there is none yet, then bootstraps it, forwarding Arti's
/// progress to the status until the bootstrap finishes.
async fn bootstrap(m: &'static TorManager) {
    let client = match current_or_new_client(m) {
        Ok(c) => c,
        Err(reason) => {
            log::warn!("Tor: {reason}");
            let failed = {
                let mut status = lock(&m.status);
                *status = status.on_error(&reason);
                status.clone()
            };
            announce(m, failed);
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
                    update(m, &client, |s| s.on_progress(event.as_frac(), &event.to_string()));
                }
            }
        }
    };
    match outcome {
        Ok(()) => {
            log::info!("Tor: ready");
            update(m, &client, TorStatus::on_ready);
        }
        Err(e) => {
            let reason = format!("Couldn't connect to Tor: {e}");
            log::warn!("Tor: {reason}");
            update(m, &client, |s| s.on_error(&reason));
        }
    }
}

/// The existing client (a retry after a failure reuses it, since a second client
/// couldn't take the state directory's lock), or a new one.
fn current_or_new_client(m: &TorManager) -> Result<Client, String> {
    if let Some(c) = lock(&m.client).clone() {
        return Ok(c);
    }
    let dir = crate::get_app_data_dir().join("tor");
    let config = TorClientConfigBuilder::from_directories(dir.join("state"), dir.join("cache"))
        .build()
        .map_err(|e| format!("Tor's settings are invalid: {e}"))?;
    let client = TorClient::builder()
        .config(config)
        .create_unbootstrapped()
        .map_err(|e| format!("Couldn't start Tor: {e}"))?;
    *lock(&m.client) = Some(client.clone());
    Ok(client)
}

/// Applies `next` to the status, unless `client` is no longer Sovereign's client
/// (`shutdown` dropped it), and announces a change.
fn update(m: &TorManager, client: &Client, next: impl FnOnce(&TorStatus) -> TorStatus) {
    let changed = {
        let slot = lock(&m.client);
        if !slot.as_ref().is_some_and(|c| Arc::ptr_eq(c, client)) {
            return;
        }
        let mut status = lock(&m.status);
        let new = next(&status);
        if new == *status {
            return;
        }
        *status = new.clone();
        new
    };
    announce(m, changed);
}

/// Tells `ensure_ready` callers and the UI about a new status. Called with no lock held.
fn announce(m: &TorManager, status: TorStatus) {
    m.changed.notify_waiters();
    emit(STATUS_EVENT, status);
}
