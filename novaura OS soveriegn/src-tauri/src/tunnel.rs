//! Embedded Tokio HTTP/1.1 Commerce Storefront Server + Cloudflare Tunnel Supervisor.
//!
//! Security & Lifecycle Guarantees:
//! - Loopback-only (`127.0.0.1`) by default; LAN (`0.0.0.0`) only when explicitly enabled.
//! - Hard-blocks external `cloudflared` tunnels when Sovereign Air-Gap Lock (`cloud::is_airgapped()`) is active.
//! - Named tunnel tokens are passed exclusively via `TUNNEL_TOKEN` env var (never argv).
//! - Authoritative server-side integer-cent pricing (never trusts client-submitted prices).
//! - Constant-time HMAC-SHA256 verification on Stripe & Square webhooks before recording paid orders.
//! - Clean teardown on `commerce_tunnel_stop` and Tauri `RunEvent::Exit` (zero orphan child processes).

#[path = "tunnel_rules.rs"]
pub mod rules;

use crate::cloud;
use rules::{
    allowed_payment_gateway_url, classify_tunnel_route, classify_webhook_event, constant_time_eq,
    decide_mark_paid, decode_chunked_body, escape_html_text, extract_quick_tunnel_url,
    find_webhook_order, hex_encode, hmac_sha256, is_allowed_request_origin, is_json_content_type,
    is_safe_header_secret, parse_http_head,
    effective_public_origin, public_url_source, sandbox_checkout_permitted, validate_host_header,
    validate_port, validate_public_origin_for_mode, validate_sandbox_checkout, validate_store_slug,
    validate_tunnel_launch, verify_square_signature_bytes, verify_stripe_signature_bytes,
    ChunkDecodeState, MarkPaidDecision, TunnelMode, TunnelRoute, WebhookEventAction,
    WebhookOrderRef, COMMERCE_STOREFRONT_CSP, MAX_HTTP_BODY_BYTES, MAX_HTTP_HEADER_BYTES,
    MAX_STORED_EVENTS, MAX_STORE_HTML_BYTES, PAID_ORDER_STATUS, choose_order_to_evict,
    checkout_return_view, is_live_checkout_rail, ReturnView,
    conn_admission, rate_limit_client_key, ConnAdmission, OrderSlotView, RateLimiter,
    CHECKOUT_RATE_BURST, CHECKOUT_RATE_PER_MINUTE, CONFIRM_RATE_BURST, CONFIRM_RATE_PER_MINUTE,
    HEADER_READ_TIMEOUT_SECS, MAX_CONNS_PER_IP, MAX_PENDING_SANDBOX_ORDERS, RATE_LIMIT_MAX_CLIENTS,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Semaphore};

const MAX_STORED_ORDERS: usize = 2000;
/// Status of a sandbox test order (no payment taken). Mirrors `SANDBOX_HOLD_STATUS` in pricingEngine.js.
const SANDBOX_HOLD_STATUS: &str = "HOLD_SANDBOX_TEST";
const MAX_SEEN_WEBHOOK_EVENTS: usize = 2000;
/// Requests being processed at once (complete heads only; more wait in a FIFO queue).
const MAX_CONCURRENT_HTTP_CONNS: usize = 64;
/// Open sockets server-wide (idle ones included); past this new sockets are closed at once.
const MAX_OPEN_HTTP_CONNS: usize = 1024;
const MAX_CONCURRENT_GATEWAY_CALLS: usize = 16;
const REQUEST_TOTAL_TIMEOUT_SECS: u64 = 15;
const MAX_GATEWAY_REPLY_BYTES: usize = 4 * 1024 * 1024;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn hidden(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn generate_ephemeral_secret() -> [u8; 32] {
    use chacha20poly1305::aead::{KeyInit, OsRng};
    use chacha20poly1305::ChaCha20Poly1305;
    let generated = ChaCha20Poly1305::generate_key(&mut OsRng);
    let mut key = [0u8; 32];
    key.copy_from_slice(generated.as_slice());
    key
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelCatalogItem {
    pub id: String,
    #[serde(default)]
    pub sku: String,
    pub title: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub description: String,
    pub retail_cents: i64,
    #[serde(default)]
    pub shipping_cents: i64,
    #[serde(default)]
    pub supplier_cost_cents: i64,
    #[serde(default)]
    pub supplier_shipping_cents: i64,
    #[serde(default)]
    pub supplier: String,
    #[serde(default)]
    pub variants: Vec<String>,
    #[serde(default)]
    pub image: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelWebhookSecrets {
    #[serde(default)]
    pub stripe_webhook_secret: String,
    #[serde(default)]
    pub square_signature_key: String,
    #[serde(default)]
    pub square_notification_url: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelGatewayCredentials {
    #[serde(default)]
    pub stripe_secret_key: String,
    #[serde(default)]
    pub stripe_connect_account_id: String,
    #[serde(default)]
    pub square_access_token: String,
    #[serde(default)]
    pub square_location_id: String,
    #[serde(default)]
    pub square_sandbox: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStoreInput {
    pub store_id: String,
    pub slug: String,
    pub name: String,
    #[serde(default = "default_rail")]
    pub primary_rail: String,
    #[serde(default = "default_funding_mode")]
    pub funding_mode: String,
    pub html: String,
    #[serde(default)]
    pub products: Vec<TunnelCatalogItem>,
    #[serde(default)]
    pub allow_local_test_checkout: bool,
    #[serde(default)]
    pub webhook_secrets: TunnelWebhookSecrets,
    #[serde(default)]
    pub gateway_creds: TunnelGatewayCredentials,
    #[serde(default)]
    pub clear_secrets: bool,
}

fn default_rail() -> String {
    "square".into()
}

fn default_funding_mode() -> String {
    "instant_float".into()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStartRequest {
    pub mode: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub allow_lan: bool,
    #[serde(default)]
    pub named_token: Option<String>,
    #[serde(default)]
    pub custom_public_url: Option<String>,
    pub store: TunnelStoreInput,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelPulseEvent {
    pub ts_ms: u64,
    pub kind: String,
    pub method: String,
    pub path: String,
    pub status: u16,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingAddress {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub phone: String,
    #[serde(default)]
    pub address1: String,
    #[serde(default)]
    pub city: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub postal_code: String,
    #[serde(default = "default_country")]
    pub country: String,
}

fn default_country() -> String {
    "US".into()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelOrderLineItem {
    pub id: String,
    pub sku: String,
    pub title: String,
    pub variant: String,
    pub quantity: i64,
    pub unit_retail_cents: i64,
    pub supplier_cost_cents: i64,
    pub supplier_shipping_cents: i64,
    pub supplier: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingOrderRecord {
    pub id: String,
    pub store_id: String,
    pub store_slug: String,
    pub external_payment_id: String,
    /// The gateway's own id for the hosted checkout we created (Stripe session id, Square order
    /// id). Verified webhooks that carry only the gateway's id are matched through this.
    pub gateway_ref: String,
    pub rail: String,
    pub payment_mode: String,
    pub status: String,
    pub settlement_status: String,
    pub shipping: ShippingAddress,
    pub items: Vec<TunnelOrderLineItem>,
    pub subtotal_cents: i64,
    pub shipping_collected_cents: i64,
    pub gross_cents: i64,
    pub supplier_cost_cents: i64,
    pub supplier_shipping_cents: i64,
    pub estimated_platform_fee_cents: i64,
    pub created_at_ms: u64,
    pub confirmed_via: String,
    pub synced: bool,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TunnelTelemetry {
    pub storefront_views: u64,
    pub catalog_requests: u64,
    pub checkouts_started: u64,
    pub webhooks_verified: u64,
    pub webhooks_rejected: u64,
    pub orders_captured: u64,
    pub orders_synced: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelDetectResponse {
    pub cloudflared_available: bool,
    pub cloudflared_path: String,
    pub cloudflared_version: String,
    pub lan_ip: String,
    pub airgapped: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatusResponse {
    pub running: bool,
    pub mode: String,
    pub port: u16,
    pub bind_host: String,
    pub active_slug: String,
    pub active_store_id: String,
    pub active_store_name: String,
    pub local_url: String,
    pub lan_url: String,
    pub public_url: String,
    /// "self_hosted" (merchant's own HTTPS server), "cloudflare_quick", "cloudflare_named" or "".
    pub public_url_source: String,
    pub storefront_url: String,
    pub short_qr_url: String,
    pub api_base_url: String,
    pub webhook_urls: HashMap<String, String>,
    pub cloudflared_running: bool,
    pub tunnel_error: String,
    pub started_at_ms: u64,
    pub telemetry: TunnelTelemetry,
    pub recent_events: Vec<TunnelPulseEvent>,
    pub pending_orders: Vec<IncomingOrderRecord>,
}

struct PublishedStore {
    store_id: String,
    slug: String,
    name: String,
    primary_rail: String,
    html: String,
    products: Vec<TunnelCatalogItem>,
    allow_local_test_checkout: bool,
    webhook_secrets: TunnelWebhookSecrets,
    gateway_creds: TunnelGatewayCredentials,
}

struct RuntimeData {
    running: bool,
    mode: String,
    port: u16,
    bind_host: String,
    active_slug: String,
    lan_ip: String,
    public_url: String,
    tunnel_error: String,
    started_at_ms: u64,
    session_secret: [u8; 32],
    stores: HashMap<String, PublishedStore>,
    telemetry: TunnelTelemetry,
    events: VecDeque<TunnelPulseEvent>,
    orders: Vec<IncomingOrderRecord>,
    seen_webhook_events: VecDeque<String>,
    seen_webhook_set: HashSet<String>,
    /// How this run is reachable from outside: Local (loopback/LAN, optionally behind the
    /// merchant's own HTTPS server) or a Cloudflare relay. Kept when cloudflared exits.
    transport: TunnelMode,
}

impl Default for RuntimeData {
    fn default() -> Self {
        Self {
            running: false,
            mode: "stopped".into(),
            port: 0,
            bind_host: "127.0.0.1".into(),
            active_slug: String::new(),
            lan_ip: String::new(),
            public_url: String::new(),
            tunnel_error: String::new(),
            started_at_ms: 0,
            session_secret: generate_ephemeral_secret(),
            stores: HashMap::new(),
            telemetry: TunnelTelemetry::default(),
            events: VecDeque::with_capacity(MAX_STORED_EVENTS),
            orders: Vec::new(),
            seen_webhook_events: VecDeque::with_capacity(MAX_SEEN_WEBHOOK_EVENTS),
            seen_webhook_set: HashSet::new(),
            transport: TunnelMode::LocalOnly,
        }
    }
}

struct TunnelSupervisor {
    data: Arc<RwLock<RuntimeData>>,
    server_shutdown: Mutex<Option<oneshot::Sender<()>>>,
    cloudflared: Mutex<Option<Child>>,
    lifecycle_lock: tokio::sync::Mutex<()>,
    gateway_semaphore: Arc<Semaphore>,
    order_seq: AtomicU64,
    /// I2: per-client rate limits on checkout creation and sandbox confirm.
    checkout_limiter: Mutex<RateLimiter>,
    confirm_limiter: Mutex<RateLimiter>,
}

fn supervisor() -> &'static TunnelSupervisor {
    static SUP: OnceLock<TunnelSupervisor> = OnceLock::new();
    SUP.get_or_init(|| TunnelSupervisor {
        data: Arc::new(RwLock::new(RuntimeData::default())),
        server_shutdown: Mutex::new(None),
        cloudflared: Mutex::new(None),
        lifecycle_lock: tokio::sync::Mutex::new(()),
        gateway_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_GATEWAY_CALLS)),
        order_seq: AtomicU64::new(1),
        checkout_limiter: Mutex::new(RateLimiter::new(CHECKOUT_RATE_BURST, CHECKOUT_RATE_PER_MINUTE, RATE_LIMIT_MAX_CLIENTS)),
        confirm_limiter: Mutex::new(RateLimiter::new(CONFIRM_RATE_BURST, CONFIRM_RATE_PER_MINUTE, RATE_LIMIT_MAX_CLIENTS)),
    })
}

fn record_seen_webhook_event(data: &mut RuntimeData, dedup_key: String) {
    if dedup_key.is_empty() || data.seen_webhook_set.contains(&dedup_key) {
        return;
    }
    while data.seen_webhook_events.len() >= MAX_SEEN_WEBHOOK_EVENTS {
        if let Some(oldest) = data.seen_webhook_events.pop_front() {
            data.seen_webhook_set.remove(&oldest);
        }
    }
    data.seen_webhook_set.insert(dedup_key.clone());
    data.seen_webhook_events.push_back(dedup_key);
}

fn eviction_candidate(data: &RuntimeData) -> Option<usize> {
    let views: Vec<OrderSlotView<'_>> = data
        .orders
        .iter()
        .map(|o| OrderSlotView {
            synced: o.synced,
            status: o.status.as_str(),
            payment_mode: o.payment_mode.as_str(),
        })
        .collect();
    choose_order_to_evict(&views)
}

/// Is there room for one more order (free slot, or something safe to evict)?
fn order_queue_has_room(data: &RuntimeData) -> bool {
    data.orders.len() < MAX_STORED_ORDERS || eviction_candidate(data).is_some()
}

/// Store a new order, evicting per `choose_order_to_evict` when full. A paid order that has not
/// synced yet is never dropped: when only those remain, the new order is refused (`false`).
fn push_order_bounded(data: &mut RuntimeData, order: IncomingOrderRecord) -> bool {
    while data.orders.len() >= MAX_STORED_ORDERS {
        match eviction_candidate(data) {
            Some(idx) => {
                data.orders.remove(idx);
            }
            None => return false,
        }
    }
    data.orders.push(order);
    true
}

fn pending_sandbox_orders(data: &RuntimeData) -> usize {
    data.orders
        .iter()
        .filter(|o| !o.synced && o.payment_mode == "local_sandbox_test" && o.status == SANDBOX_HOLD_STATUS)
        .count()
}

/// I2: per-client rate check. `Err(retry_after_secs)` when over the limit.
fn rate_check(limiter: &Mutex<RateLimiter>, client_key: &str) -> Result<(), u64> {
    match limiter.lock() {
        Ok(mut rl) => rl.check(client_key, now_ms()),
        Err(poisoned) => poisoned.into_inner().check(client_key, now_ms()),
    }
}

async fn write_rate_limited(stream: &mut TcpStream, retry_after_secs: u64, what: &str) {
    let retry = retry_after_secs.to_string();
    let body = serde_json::json!({
        "error": format!("Too many {what} from this address. Try again in {retry_after_secs} s."),
        "retryAfterSecs": retry_after_secs,
    })
    .to_string();
    write_http_response(stream, 429, "Too Many Requests", "application/json", body.as_bytes(), &[("Retry-After", retry.as_str())]).await;
}

const QUEUE_FULL_BODY: &[u8] = b"{\"error\":\"This store is not taking new checkouts right now: paid orders are waiting to sync to Commerce Studio.\"}";

fn push_event(data: &mut RuntimeData, kind: &str, method: &str, path: &str, status: u16, detail: impl Into<String>) {
    if data.events.len() >= MAX_STORED_EVENTS {
        data.events.pop_front();
    }
    data.events.push_back(TunnelPulseEvent {
        ts_ms: now_ms(),
        kind: kind.to_string(),
        method: method.to_string(),
        path: path.chars().take(120).collect(),
        status,
        detail: detail.into().chars().take(180).collect(),
    });
}

fn detect_lan_ipv4() -> String {
    // Non-sending UDP connect lets the OS routing table report the active LAN interface IPv4.
    // Includes RFC1918 fallbacks so air-gapped LANs with no internet default route still resolve cleanly.
    for target in ["8.8.8.8:80", "10.255.255.1:80", "172.16.0.1:80", "192.168.0.1:80"] {
        let Ok(sock) = UdpSocket::bind("0.0.0.0:0") else {
            continue;
        };
        if sock.connect(target).is_err() {
            continue;
        }
        if let Ok(SocketAddr::V4(v4)) = sock.local_addr() {
            if !v4.ip().is_loopback() && !v4.ip().is_unspecified() {
                return v4.ip().to_string();
            }
        }
    }
    String::new()
}

fn is_inside_cwd(candidate: &PathBuf) -> bool {
    let Ok(cwd) = std::env::current_dir() else {
        return false;
    };
    let cand_norm = std::fs::canonicalize(candidate).unwrap_or_else(|_| candidate.clone());
    let cwd_norm = std::fs::canonicalize(&cwd).unwrap_or(cwd);
    cand_norm.starts_with(&cwd_norm)
}

fn find_cloudflared_binary() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            candidates.push(PathBuf::from(&appdata).join("novaura-sovereign").join("bin").join("cloudflared.exe"));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(PathBuf::from(&local).join("cloudflared").join("cloudflared.exe"));
            candidates.push(PathBuf::from(&local).join("Microsoft").join("WinGet").join("Links").join("cloudflared.exe"));
        }
        candidates.push(PathBuf::from(r"C:\Program Files (x86)\cloudflared\cloudflared.exe"));
        candidates.push(PathBuf::from(r"C:\Program Files\cloudflared\cloudflared.exe"));

        // Check explicit trusted install locations BEFORE PATH lookup (prevents CWD hijacking)
        if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
            return Some(found);
        }

        let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let where_exe = PathBuf::from(&sys_root).join("System32").join("where.exe");
        let where_bin = if where_exe.is_file() {
            where_exe
        } else {
            PathBuf::from("where.exe")
        };
        if let Ok(out) = hidden(Command::new(where_bin).arg("cloudflared.exe")).output() {
            if out.status.success() {
                for line in String::from_utf8_lossy(&out.stdout).lines() {
                    let p = PathBuf::from(line.trim());
                    if p.is_file() && !is_inside_cwd(&p) {
                        return Some(p);
                    }
                }
            }
        }
        None
    }

    #[cfg(not(windows))]
    {
        for p in ["/usr/local/bin/cloudflared", "/usr/bin/cloudflared", "/opt/homebrew/bin/cloudflared"] {
            candidates.push(PathBuf::from(p));
        }
        if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
            return Some(found);
        }
        if let Ok(out) = Command::new("/usr/bin/which").arg("cloudflared").output() {
            if out.status.success() {
                for line in String::from_utf8_lossy(&out.stdout).lines() {
                    let p = PathBuf::from(line.trim());
                    if p.is_file() && !is_inside_cwd(&p) {
                        return Some(p);
                    }
                }
            }
        }
        None
    }
}

fn cloudflared_version(bin: &PathBuf) -> String {
    let Ok(out) = hidden(Command::new(bin).arg("--version")).output() else {
        return String::new();
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .chars()
        .take(80)
        .collect()
}

fn build_status_snapshot() -> TunnelStatusResponse {
    let sup = supervisor();
    let mut cloudflared_exited = false;
    let cloudflared_running = sup
        .cloudflared
        .lock()
        .ok()
        .map(|mut guard| {
            if let Some(child) = guard.as_mut() {
                match child.try_wait() {
                    Ok(None) => true,
                    _ => {
                        *guard = None;
                        cloudflared_exited = true;
                        false
                    }
                }
            } else {
                false
            }
        })
        .unwrap_or(false);

    if cloudflared_exited {
        if let Ok(mut g) = sup.data.write() {
            if g.running && (g.mode == "quick_cloudflare" || g.mode == "named_cloudflare") {
                g.public_url.clear();
                g.mode = if g.bind_host == "0.0.0.0" { "lan".into() } else { "local".into() };
                if g.tunnel_error.is_empty() {
                    g.tunnel_error = "cloudflared tunnel process exited unexpectedly; local server remains active.".into();
                }
                push_event(&mut g, "tunnel_exited", "TUNNEL", "/cloudflared", 503, "cloudflared exited unexpectedly");
            }
        }
    }

    let guard = sup.data.read().unwrap_or_else(|e| e.into_inner());
    let slug = guard.active_slug.clone();
    let active_store = guard.stores.get(&slug);
    let local_url = if guard.running && guard.port > 0 {
        format!("http://127.0.0.1:{}", guard.port)
    } else {
        String::new()
    };
    let lan_url = if guard.running && guard.port > 0 && guard.bind_host == "0.0.0.0" && !guard.lan_ip.is_empty() {
        format!("http://{}:{}", guard.lan_ip, guard.port)
    } else {
        String::new()
    };
    // N3: an own public HTTPS address is honoured in Local mode (no cloudflared); a Cloudflare
    // address only while cloudflared runs.
    let effective_public_url = effective_public_origin(guard.transport, &guard.public_url, cloudflared_running);
    let public_source = public_url_source(guard.transport, &effective_public_url);
    let base_origin = if !effective_public_url.is_empty() {
        effective_public_url.clone()
    } else if !lan_url.is_empty() {
        lan_url.clone()
    } else {
        local_url.clone()
    };

    let storefront_url = if !base_origin.is_empty() && !slug.is_empty() {
        format!("{base_origin}/{slug}/storefront/merchandise")
    } else {
        String::new()
    };
    let short_qr_url = if !base_origin.is_empty() && !slug.is_empty() {
        format!("{base_origin}/s/{slug}")
    } else {
        String::new()
    };
    let api_base_url = if !base_origin.is_empty() && !slug.is_empty() {
        format!("{base_origin}/api/stores/{slug}")
    } else {
        String::new()
    };

    let mut webhook_urls = HashMap::new();
    if !base_origin.is_empty() {
        webhook_urls.insert("stripe".into(), format!("{base_origin}/api/webhooks/stripe"));
        webhook_urls.insert("square".into(), format!("{base_origin}/api/webhooks/square"));
    }

    TunnelStatusResponse {
        running: guard.running,
        mode: guard.mode.clone(),
        port: guard.port,
        bind_host: guard.bind_host.clone(),
        active_slug: slug,
        active_store_id: active_store.map(|s| s.store_id.clone()).unwrap_or_default(),
        active_store_name: active_store.map(|s| s.name.clone()).unwrap_or_default(),
        local_url,
        lan_url,
        public_url: effective_public_url,
        public_url_source: public_source.to_string(),
        storefront_url,
        short_qr_url,
        api_base_url,
        webhook_urls,
        cloudflared_running,
        tunnel_error: guard.tunnel_error.clone(),
        started_at_ms: guard.started_at_ms,
        telemetry: guard.telemetry.clone(),
        recent_events: guard.events.iter().cloned().collect(),
        pending_orders: guard
            .orders
            .iter()
            .filter(|o| !o.synced && o.status != "AWAITING_PAYMENT")
            .cloned()
            .collect(),
    }
}

fn validate_store_input_precheck(input: &TunnelStoreInput) -> Result<String, String> {
    let slug = validate_store_slug(&input.slug)?;
    if input.html.len() > MAX_STORE_HTML_BYTES {
        return Err(format!(
            "Storefront HTML exceeds maximum size ({MAX_STORE_HTML_BYTES} bytes)."
        ));
    }
    let secrets = &input.webhook_secrets;
    let creds = &input.gateway_creds;
    for field in [
        secrets.stripe_webhook_secret.as_str(),
        secrets.square_signature_key.as_str(),
        secrets.square_notification_url.as_str(),
        creds.stripe_secret_key.as_str(),
        creds.stripe_connect_account_id.as_str(),
        creds.square_access_token.as_str(),
        creds.square_location_id.as_str(),
    ] {
        if !is_safe_header_secret(field) {
            return Err("Gateway credentials and webhook secrets cannot contain CR, LF, or NUL bytes.".into());
        }
    }
    Ok(slug)
}

fn pick_secret(incoming: String, existing: &str, clear_secrets: bool) -> String {
    if clear_secrets {
        incoming
    } else if incoming.trim().is_empty() && !existing.trim().is_empty() {
        existing.to_string()
    } else {
        incoming
    }
}

fn validate_and_insert_store(data: &mut RuntimeData, input: TunnelStoreInput) -> Result<String, String> {
    let slug = validate_store_input_precheck(&input)?;
    let clear = input.clear_secrets;

    let (merged_secrets, merged_creds) = if let Some(prev) = data.stores.get(&slug) {
        let ws = TunnelWebhookSecrets {
            stripe_webhook_secret: pick_secret(
                input.webhook_secrets.stripe_webhook_secret,
                &prev.webhook_secrets.stripe_webhook_secret,
                clear,
            ),
            square_signature_key: pick_secret(
                input.webhook_secrets.square_signature_key,
                &prev.webhook_secrets.square_signature_key,
                clear,
            ),
            square_notification_url: pick_secret(
                input.webhook_secrets.square_notification_url,
                &prev.webhook_secrets.square_notification_url,
                clear,
            ),
        };
        let keep_prev_sandbox = !clear
            && input.gateway_creds.square_access_token.trim().is_empty()
            && !prev.gateway_creds.square_access_token.trim().is_empty();
        let gc = TunnelGatewayCredentials {
            stripe_secret_key: pick_secret(
                input.gateway_creds.stripe_secret_key,
                &prev.gateway_creds.stripe_secret_key,
                clear,
            ),
            stripe_connect_account_id: pick_secret(
                input.gateway_creds.stripe_connect_account_id,
                &prev.gateway_creds.stripe_connect_account_id,
                clear,
            ),
            square_access_token: pick_secret(
                input.gateway_creds.square_access_token,
                &prev.gateway_creds.square_access_token,
                clear,
            ),
            square_location_id: pick_secret(
                input.gateway_creds.square_location_id,
                &prev.gateway_creds.square_location_id,
                clear,
            ),
            square_sandbox: if keep_prev_sandbox {
                prev.gateway_creds.square_sandbox
            } else {
                input.gateway_creds.square_sandbox
            },
        };
        (ws, gc)
    } else {
        (input.webhook_secrets, input.gateway_creds)
    };

    let store = PublishedStore {
        store_id: input.store_id,
        slug: slug.clone(),
        name: input.name,
        primary_rail: input.primary_rail,
        html: input.html,
        products: input.products,
        allow_local_test_checkout: input.allow_local_test_checkout,
        webhook_secrets: merged_secrets,
        gateway_creds: merged_creds,
    };
    data.active_slug = slug.clone();
    data.stores.insert(slug.clone(), store);
    Ok(slug)
}

fn stop_cloudflared_child() {
    if let Ok(mut guard) = supervisor().cloudflared.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Immediately kill any active external `cloudflared` tunnel when Air-Gap Lock is switched ON.
pub fn stop_external_tunnel_if_airgapped() {
    if !cloud::is_airgapped() {
        return;
    }
    stop_cloudflared_child();
    if let Ok(mut data) = supervisor().data.write() {
        // Only Cloudflare relays are external tunnels. An own HTTPS address in Local mode is the
        // merchant's own server fronting this one, and stays.
        if data.transport.is_public_relay() {
            data.public_url.clear();
            if data.running {
                data.mode = if data.bind_host == "0.0.0.0" { "lan".into() } else { "local".into() };
            }
            data.tunnel_error = "Air-Gap Lock enabled: external Cloudflare HTTPS tunnel terminated. Local server remains available.".into();
            push_event(
                &mut data,
                "tunnel_airgap_stopped",
                "AIRGAP",
                "/cloudflared",
                403,
                "External tunnel terminated by Air-Gap Lock",
            );
        }
    }
}

/// Gracefully shut down any running Commerce HTTP server and `cloudflared` tunnel child.
pub fn shutdown() {
    stop_cloudflared_child();
    if let Ok(mut guard) = supervisor().server_shutdown.lock() {
        if let Some(tx) = guard.take() {
            let _ = tx.send(());
        }
    }
    if let Ok(mut data) = supervisor().data.write() {
        data.running = false;
        data.mode = "stopped".into();
        data.port = 0;
        data.public_url.clear();
        data.tunnel_error.clear();
        // M4: a later start must not keep serving stores (or holding gateway keys) published
        // before Stop. Orders stay, so paid orders that have not synced yet are never lost.
        data.stores.clear();
        data.active_slug.clear();
    }
}

async fn write_http_response_opts(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
    extra_headers: &[(&str, &str)],
    head_only: bool,
) {
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         X-Content-Type-Options: nosniff\r\n\
         X-Frame-Options: SAMEORIGIN\r\n\
         Referrer-Policy: strict-origin-when-cross-origin\r\n\
         Connection: close\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        if !k.contains(['\r', '\n', '\0']) && !v.contains(['\r', '\n', '\0']) {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes()).await;
    if !head_only {
        let _ = stream.write_all(body).await;
    }
    let _ = stream.flush().await;
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
    extra_headers: &[(&str, &str)],
) {
    write_http_response_opts(stream, status, reason, content_type, body, extra_headers, false).await;
}

const NO_EXTRA_HEADERS: &[(&str, &str)] = &[];

/// Origins this server is reachable at: its public origin (own server / tunnel URL), the
/// loopback names, and the LAN URL when LAN is on. Browser POSTs must come from one of these.
fn own_origins(g: &RuntimeData) -> Vec<String> {
    let mut out = Vec::with_capacity(5);
    if !g.public_url.is_empty() {
        out.push(g.public_url.clone());
    }
    if g.port > 0 {
        out.push(format!("http://127.0.0.1:{}", g.port));
        out.push(format!("http://localhost:{}", g.port));
        out.push(format!("http://[::1]:{}", g.port));
        if g.bind_host == "0.0.0.0" && !g.lan_ip.is_empty() {
            out.push(format!("http://{}:{}", g.lan_ip, g.port));
        }
    }
    out
}

fn order_hmac_token(secret: &[u8; 32], order_id: &str) -> String {
    let mac = hmac_sha256(secret, format!("novaura:order:{order_id}").as_bytes());
    hex_encode(&mac[..16])
}

fn resolved_curl_binary() -> PathBuf {
    #[cfg(windows)]
    {
        let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let anchored = PathBuf::from(&sys_root).join("System32").join("curl.exe");
        if anchored.is_file() {
            return anchored;
        }
        PathBuf::from("curl.exe")
    }
    #[cfg(not(windows))]
    {
        let anchored = PathBuf::from("/usr/bin/curl");
        if anchored.is_file() {
            return anchored;
        }
        PathBuf::from("curl")
    }
}

fn curl_payment_post(url: &str, headers: &[(&str, String)], body: &str) -> Result<(u16, String), String> {
    if cloud::is_airgapped() {
        return Err("Air-Gap Lock is enabled: outbound payment gateway API calls are blocked.".into());
    }
    if !allowed_payment_gateway_url(url) {
        return Err("Payment gateway URL refused by strict HTTPS host allowlist.".into());
    }
    if !is_safe_header_secret(body) {
        return Err("Payment gateway request body contains illegal control characters.".into());
    }
    let mut config = format!("url = {}\nrequest = \"POST\"\n", cloud::config_quote(url));
    for (k, v) in headers {
        if cloud::is_forbidden_header(k) || !is_safe_header_secret(k) || !is_safe_header_secret(v) {
            return Err(format!("Refused unsafe or forbidden gateway header '{k}'."));
        }
        config.push_str(&format!("header = {}\n", cloud::config_quote(&format!("{k}: {v}"))));
    }
    config.push_str(&format!("data-raw = {}\n", cloud::config_quote(body)));

    let curl_bin = resolved_curl_binary();
    let mut child = hidden(
        Command::new(curl_bin)
            .args([
                "-sS",
                "--max-time",
                "20",
                "--proto",
                "=https",
                "--max-redirs",
                "0",
                "--max-filesize",
                "4194304",
                "-w",
                "\n__STATUS__:%{http_code}",
                "--config",
                "-",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    )
    .spawn()
    .map_err(|e| format!("Failed to invoke curl for payment gateway: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(config.as_bytes());
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("Payment gateway request failed: {e}"))?;
    if output.stdout.len() > MAX_GATEWAY_REPLY_BYTES {
        return Err("Payment gateway response exceeded 4 MiB safety cap.".into());
    }
    let raw = String::from_utf8_lossy(&output.stdout).to_string();
    let (resp_body, code_str) = raw
        .rsplit_once("\n__STATUS__:")
        .unwrap_or((raw.as_str(), "0"));
    let status = code_str.trim().parse::<u16>().unwrap_or(0);
    Ok((status, resp_body.to_string()))
}

/// A hosted checkout created at the payment gateway.
struct GatewaySession {
    url: String,
    /// The gateway's id for this checkout (Stripe session id, Square order id).
    gateway_ref: String,
}

fn try_live_gateway_checkout(
    store_slug: &str,
    gateway_creds: &TunnelGatewayCredentials,
    order: &IncomingOrderRecord,
    origin: &str,
    order_token: &str,
) -> Result<Option<GatewaySession>, String> {
    // M3: the return pages carry the order's HMAC token so they can show its real status.
    let success_url = format!("{origin}/checkout/success?order={}&token={order_token}", order.id);
    let cancel_url = format!("{origin}/checkout/cancel?order={}&token={order_token}", order.id);

    if order.rail == "stripe" && !gateway_creds.stripe_secret_key.trim().is_empty() {
        let mut form_parts = vec![
            "mode=payment".to_string(),
            format!("success_url={}", url_encode_form(&success_url)),
            format!("cancel_url={}", url_encode_form(&cancel_url)),
            format!("client_reference_id={}", url_encode_form(&order.id)),
            format!("metadata[orderId]={}", url_encode_form(&order.id)),
            format!("metadata[storeSlug]={}", url_encode_form(store_slug)),
            "metadata[platformFeePct]=5".to_string(),
        ];
        for (i, item) in order.items.iter().enumerate() {
            form_parts.push(format!("line_items[{i}][quantity]={}", item.quantity));
            form_parts.push(format!("line_items[{i}][price_data][currency]=usd"));
            form_parts.push(format!("line_items[{i}][price_data][unit_amount]={}", item.unit_retail_cents));
            form_parts.push(format!(
                "line_items[{i}][price_data][product_data][name]={}",
                url_encode_form(&item.title)
            ));
        }
        if order.shipping_collected_cents > 0 {
            let ship_idx = order.items.len();
            form_parts.push(format!("line_items[{ship_idx}][quantity]=1"));
            form_parts.push(format!("line_items[{ship_idx}][price_data][currency]=usd"));
            form_parts.push(format!(
                "line_items[{ship_idx}][price_data][unit_amount]={}",
                order.shipping_collected_cents
            ));
            form_parts.push(format!(
                "line_items[{ship_idx}][price_data][product_data][name]={}",
                url_encode_form("Shipping & Handling")
            ));
        }
        if !gateway_creds.stripe_connect_account_id.trim().is_empty()
            && order.estimated_platform_fee_cents > 0
        {
            form_parts.push(format!(
                "payment_intent_data[application_fee_amount]={}",
                order.estimated_platform_fee_cents
            ));
            form_parts.push(format!(
                "payment_intent_data[transfer_data][destination]={}",
                url_encode_form(gateway_creds.stripe_connect_account_id.trim())
            ));
        }
        let body = form_parts.join("&");
        let (status, resp) = curl_payment_post(
            "https://api.stripe.com/v1/checkout/sessions",
            &[
                ("Authorization", format!("Bearer {}", gateway_creds.stripe_secret_key.trim())),
                ("Content-Type", "application/x-www-form-urlencoded".into()),
            ],
            &body,
        )?;
        let parsed: serde_json::Value = serde_json::from_str(&resp).unwrap_or_default();
        if (200..300).contains(&status) {
            if let Some(url) = parsed.get("url").and_then(|v| v.as_str()) {
                let session_id = parsed.get("id").and_then(|v| v.as_str()).unwrap_or("");
                return Ok(Some(GatewaySession {
                    url: url.to_string(),
                    gateway_ref: session_id.trim().to_string(),
                }));
            }
        }
        let msg = parsed
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .unwrap_or("Stripe checkout session creation failed.");
        return Err(msg.to_string());
    }

    if order.rail == "square"
        && !gateway_creds.square_access_token.trim().is_empty()
        && !gateway_creds.square_location_id.trim().is_empty()
    {
        let host = if gateway_creds.square_sandbox {
            "https://connect.squareupsandbox.com"
        } else {
            "https://connect.squareup.com"
        };
        let mut line_items: Vec<serde_json::Value> = order
            .items
            .iter()
            .map(|it| {
                serde_json::json!({
                    "name": it.title,
                    "quantity": it.quantity.to_string(),
                    "base_price_money": { "amount": it.unit_retail_cents, "currency": "USD" }
                })
            })
            .collect();
        if order.shipping_collected_cents > 0 {
            line_items.push(serde_json::json!({
                "name": "Shipping & Handling",
                "quantity": "1",
                "base_price_money": { "amount": order.shipping_collected_cents, "currency": "USD" }
            }));
        }
        let payload = serde_json::json!({
            "idempotency_key": order.id,
            "order": {
                "location_id": gateway_creds.square_location_id.trim(),
                "reference_id": order.id,
                "line_items": line_items,
            },
            "checkout_options": {
                "redirect_url": success_url,
                "accepted_payment_methods": {
                    "apple_pay": true,
                    "google_pay": true,
                    "cash_app_pay": true
                }
            }
        });
        let (status, resp) = curl_payment_post(
            &format!("{host}/v2/online-checkout/payment-links"),
            &[
                ("Authorization", format!("Bearer {}", gateway_creds.square_access_token.trim())),
                ("Content-Type", "application/json".into()),
                ("Square-Version", "2025-01-23".into()),
            ],
            &payload.to_string(),
        )?;
        let parsed: serde_json::Value = serde_json::from_str(&resp).unwrap_or_default();
        if (200..300).contains(&status) {
            let url = parsed.pointer("/payment_link/url").and_then(|u| u.as_str()).unwrap_or("");
            // Square's payment webhooks carry Square's order id, not our reference_id, so keep it.
            // Without it a paid order could never be matched: refuse the checkout before any charge.
            let square_order_id = parsed
                .pointer("/payment_link/order_id")
                .or_else(|| parsed.pointer("/related_resources/orders/0/id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if !url.is_empty() && !square_order_id.is_empty() {
                return Ok(Some(GatewaySession {
                    url: url.to_string(),
                    gateway_ref: square_order_id.to_string(),
                }));
            }
        }
        return Err("Square payment link creation failed.".into());
    }

    Ok(None)
}

fn url_encode_form(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn render_checkout_review_page(
    store_name: &str,
    order: &IncomingOrderRecord,
    token: &str,
    allow_local_confirm: bool,
) -> String {
    let fmt_usd = |c: i64| format!("${:.2}", (c as f64) / 100.0);
    let mut items_html = String::new();
    for it in &order.items {
        items_html.push_str(&format!(
            "<div class=\"row\"><div><strong>{}</strong><div class=\"muted\">{} &times; {}</div></div><div class=\"mono\">{}</div></div>",
            escape_html_text(&it.title),
            escape_html_text(&it.variant),
            it.quantity,
            fmt_usd(it.unit_retail_cents * it.quantity),
        ));
    }
    let confirm_block = if allow_local_confirm {
        format!(
            r#"<button id="confirm-btn" class="btn" type="button">Confirm Sandbox Test Order (No Card Charged)</button>
<div id="msg" class="note">Sandbox test checkout: no card is charged and no payment is taken. The store receives this as a test order, separate from real orders; it is never shipped.</div>
<script>
document.getElementById('confirm-btn').onclick = async () => {{
  const btn = document.getElementById('confirm-btn');
  const msg = document.getElementById('msg');
  btn.disabled = true; btn.textContent = 'Submitting verified sandbox order...';
  try {{
    const res = await fetch('/api/stores/{}/confirm-local', {{
      method: 'POST',
      headers: {{ 'Content-Type': 'application/json' }},
      body: JSON.stringify({{ orderId: '{}', token: '{}' }})
    }});
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Confirmation failed');
    window.location.href = '/checkout/success?order=' + encodeURIComponent('{}') + '&token=' + encodeURIComponent('{}');
  }} catch (e) {{
    btn.disabled = false; btn.textContent = 'Confirm Sandbox Test Order (No Card Charged)';
    msg.textContent = e.message || 'Could not confirm order.';
  }}
}};
</script>"#,
            escape_html_text(&order.store_slug),
            escape_html_text(&order.id),
            escape_html_text(token),
            escape_html_text(&order.id),
            escape_html_text(token),
        )
    } else {
        "<div class=\"note\">Live payment gateway keys (Stripe / Square) are not yet configured for this store. Add your merchant rail credentials in Sovereign Commerce Studio &rarr; Payments &amp; Orders to accept live charges.</div>".to_string()
    };

    format!(
        r#"<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Checkout Review — {store}</title>
<style>
body{{font-family:system-ui,sans-serif;background:#020617;color:#f8fafc;margin:0;padding:24px;display:flex;justify-content:center}}
.card{{max-width:480px;width:100%;background:#0f172a;border:1px solid #1e293b;border-radius:18px;padding:24px;display:flex;flex-direction:column;gap:14px}}
.badge{{display:inline-block;font-size:11px;font-family:monospace;padding:4px 10px;border-radius:999px;background:rgba(6,182,212,.15);color:#22d3ee;border:1px solid rgba(6,182,212,.35)}}
.row{{display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid #1e293b;font-size:14px}}
.muted{{color:#94a3b8;font-size:12px}}.mono{{font-family:monospace;font-weight:700}}
.btn{{width:100%;padding:13px;border-radius:12px;border:none;background:#06b6d4;color:#020617;font-weight:800;font-size:14px;cursor:pointer}}
.note{{font-size:12px;line-height:1.5;color:#fcd34d;background:rgba(245,158,11,.1);border:1px solid rgba(245,158,11,.35);border-radius:10px;padding:10px 12px}}
</style></head><body>
<div class="card">
  <div><span class="badge">SOVEREIGN LIVE CHECKOUT REVIEW</span></div>
  <h1 style="margin:0;font-size:20px">{store}</h1>
  <div class="muted mono">Order {oid} &bull; Rail: {rail}</div>
  <div>{items}</div>
  <div class="row"><span>Shipping</span><span class="mono">{ship}</span></div>
  <div class="row" style="font-size:16px;font-weight:800"><span>Total</span><span class="mono" style="color:#22d3ee">{total}</span></div>
  <div class="muted">Ship to: {buyer}, {addr}, {city} {state} {zip} ({country})</div>
  {confirm}
</div></body></html>"#,
        store = escape_html_text(store_name),
        oid = escape_html_text(&order.id),
        rail = escape_html_text(&order.rail.to_uppercase()),
        items = items_html,
        ship = fmt_usd(order.shipping_collected_cents),
        total = fmt_usd(order.gross_cents),
        buyer = escape_html_text(&order.shipping.name),
        addr = escape_html_text(&order.shipping.address1),
        city = escape_html_text(&order.shipping.city),
        state = escape_html_text(&order.shipping.state),
        zip = escape_html_text(&order.shipping.postal_code),
        country = escape_html_text(&order.shipping.country),
        confirm = confirm_block,
    )
}

fn render_checkout_return_page(view: ReturnView, order_id: &str) -> String {
    // M3: only a real order whose token checked out gets a status; anything else is neutral and
    // echoes no id.
    let (heading, subtitle, accent) = match view {
        ReturnView::PaymentConfirmed => (
            "Payment confirmed — order received",
            "Thank you. The store has your paid order and will email shipping updates.",
            "#10b981",
        ),
        ReturnView::PaymentProcessing => (
            "Payment processing",
            "The payment provider has not confirmed this payment yet. You will get an email from the store once it does. Nothing more to do here.",
            "#f59e0b",
        ),
        ReturnView::SandboxRecorded => (
            "Sandbox test order recorded",
            "This was a test checkout: no card was charged, no payment was taken and nothing will ship.",
            "#94a3b8",
        ),
        ReturnView::Cancelled => (
            "Checkout cancelled",
            "You left checkout before paying. You can return to the store whenever you are ready.",
            "#f59e0b",
        ),
        ReturnView::Unverified => (
            "Checkout status unavailable",
            "We could not confirm an order from this link. If you paid, the store will email your confirmation.",
            "#94a3b8",
        ),
    };
    let show_id = matches!(view, ReturnView::PaymentConfirmed | ReturnView::PaymentProcessing | ReturnView::SandboxRecorded);
    let order_id = if show_id { order_id } else { "" };
    format!(
        r#"<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>{heading}</title>
<style>
body{{font-family:system-ui,sans-serif;background:#020617;color:#f8fafc;margin:0;padding:32px;display:flex;justify-content:center;align-items:center;min-height:100vh;box-sizing:border-box}}
.box{{max-width:440px;width:100%;background:#0f172a;border:1px solid #1e293b;border-radius:18px;padding:28px;text-align:center}}
.pill{{display:inline-block;padding:4px 12px;border-radius:999px;font-family:monospace;font-size:12px;border:1px solid {accent};color:{accent};margin-bottom:12px}}
p{{color:#94a3b8;font-size:14px;line-height:1.6}}
</style></head><body>
<div class="box">
  <div class="pill">{oid}</div>
  <h1 style="margin:6px 0 12px;font-size:22px">{heading}</h1>
  <p>{subtitle}</p>
</div></body></html>"#,
        heading = heading,
        subtitle = subtitle,
        accent = accent,
        oid = if order_id.is_empty() {
            "SOVEREIGN COMMERCE".to_string()
        } else {
            escape_html_text(order_id)
        },
    )
}

/// Per-client connection accounting for LAN peers (N2).
#[derive(Default)]
struct IpSlots {
    map: Mutex<HashMap<std::net::IpAddr, (usize, Arc<Semaphore>)>>,
}

struct IpSlotGuard {
    slots: Arc<IpSlots>,
    ip: std::net::IpAddr,
}

impl Drop for IpSlotGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.slots.map.lock() {
            if let Some(entry) = map.get_mut(&self.ip) {
                entry.0 = entry.0.saturating_sub(1);
                if entry.0 == 0 {
                    map.remove(&self.ip);
                }
            }
        }
    }
}

/// Seconds a LAN client's extra connection may wait for one of its served slots.
const PER_IP_QUEUE_WAIT_SECS: u64 = 10;

async fn serve_admitted_connection(
    mut stream: TcpStream,
    peer: SocketAddr,
    data: Arc<RwLock<RuntimeData>>,
    gateway_sem: Arc<Semaphore>,
    proc_sem: Arc<Semaphore>,
    slots: Arc<IpSlots>,
) {
    let ip = peer.ip();
    let is_loopback = ip.is_loopback();
    let mut _ip_permit = None;
    let mut _ip_guard = None;
    if !is_loopback {
        let sem = {
            let Ok(mut map) = slots.map.lock() else {
                return;
            };
            let entry = map
                .entry(ip)
                .or_insert_with(|| (0, Arc::new(Semaphore::new(MAX_CONNS_PER_IP))));
            if conn_admission(entry.0, false) == ConnAdmission::Reject {
                None
            } else {
                entry.0 += 1;
                Some(entry.1.clone())
            }
        };
        let Some(sem) = sem else {
            write_http_response(&mut stream, 503, "Service Unavailable", "application/json", b"{\"error\":\"Too many connections from this address.\"}", NO_EXTRA_HEADERS).await;
            return;
        };
        _ip_guard = Some(IpSlotGuard { slots: slots.clone(), ip });
        match tokio::time::timeout(Duration::from_secs(PER_IP_QUEUE_WAIT_SECS), sem.acquire_owned()).await {
            Ok(Ok(permit)) => _ip_permit = Some(permit),
            _ => {
                write_http_response(&mut stream, 503, "Service Unavailable", "application/json", b"{\"error\":\"Too many connections from this address.\"}", NO_EXTRA_HEADERS).await;
                return;
            }
        }
    }
    handle_client_connection(stream, peer, data, gateway_sem, proc_sem).await;
}

async fn handle_client_connection(
    mut stream: TcpStream,
    peer: SocketAddr,
    data: Arc<RwLock<RuntimeData>>,
    gateway_sem: Arc<Semaphore>,
    proc_sem: Arc<Semaphore>,
) {
    let started = tokio::time::Instant::now();
    let deadline = started + Duration::from_secs(REQUEST_TOTAL_TIMEOUT_SECS);
    let header_deadline = started + Duration::from_secs(HEADER_READ_TIMEOUT_SECS);
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];

    // 1. Read HTTP header block up to MAX_HTTP_HEADER_BYTES within the short header deadline (N2)
    let head = loop {
        if buf.len() > MAX_HTTP_HEADER_BYTES + 1024 {
            write_http_response(&mut stream, 431, "Request Header Fields Too Large", "text/plain", b"Headers too large", &[]).await;
            return;
        }
        match tokio::time::timeout_at(header_deadline, stream.read(&mut tmp)).await {
            Ok(Ok(0)) => return,
            Ok(Ok(n)) => {
                buf.extend_from_slice(&tmp[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match parse_http_head(&buf) {
                        Ok(parsed) => break parsed,
                        Err(e) => {
                            let status = if e.contains("exceeds maximum") {
                                (413, "Payload Too Large")
                            } else {
                                (400, "Bad Request")
                            };
                            let msg = serde_json::json!({ "error": e }).to_string();
                            write_http_response(&mut stream, status.0, status.1, "application/json", msg.as_bytes(), &[]).await;
                            return;
                        }
                    }
                }
            }
            Ok(Err(_)) => return,
            Err(_) => {
                write_http_response(&mut stream, 408, "Request Timeout", "application/json", b"{\"error\":\"Request header timeout.\"}", &[]).await;
                return;
            }
        }
    };

    // Only complete request heads compete for a processing slot; they queue (FIFO) until the
    // request deadline instead of being turned away.
    let _proc_permit = match tokio::time::timeout_at(deadline, proc_sem.acquire_owned()).await {
        Ok(Ok(permit)) => permit,
        _ => {
            write_http_response(&mut stream, 503, "Service Unavailable", "application/json", b"{\"error\":\"Server busy, retry shortly.\"}", NO_EXTRA_HEADERS).await;
            return;
        }
    };
    let client_key = rate_limit_client_key(peer.ip(), &head.headers);

    // 2. Read request body strictly (supporting both bounded Chunked TE and exact Content-Length)
    let body_bytes: Vec<u8> = if head.chunked {
        loop {
            match decode_chunked_body(&buf[head.body_start..], MAX_HTTP_BODY_BYTES) {
                Ok(ChunkDecodeState::Complete { body, .. }) => break body,
                Ok(ChunkDecodeState::Incomplete) => {
                    if buf.len() > head.body_start + MAX_HTTP_BODY_BYTES + 65_536 {
                        write_http_response(&mut stream, 413, "Payload Too Large", "application/json", b"{\"error\":\"Chunked payload too large.\"}", &[]).await;
                        return;
                    }
                    match tokio::time::timeout_at(deadline, stream.read(&mut tmp)).await {
                        Ok(Ok(0)) => {
                            write_http_response(&mut stream, 400, "Bad Request", "application/json", b"{\"error\":\"Truncated chunked request body.\"}", &[]).await;
                            return;
                        }
                        Ok(Ok(n)) => buf.extend_from_slice(&tmp[..n]),
                        Ok(Err(_)) => return,
                        Err(_) => {
                            write_http_response(&mut stream, 408, "Request Timeout", "application/json", b"{\"error\":\"Chunked request body timeout.\"}", &[]).await;
                            return;
                        }
                    }
                }
                Err(e) => {
                    let (code, reason) = if e.contains("exceeds maximum") {
                        (413, "Payload Too Large")
                    } else {
                        (400, "Bad Request")
                    };
                    let msg = serde_json::json!({ "error": e }).to_string();
                    write_http_response(&mut stream, code, reason, "application/json", msg.as_bytes(), &[]).await;
                    return;
                }
            }
        }
    } else {
        let Some(needed_total) = head.body_start.checked_add(head.content_length) else {
            write_http_response(&mut stream, 413, "Payload Too Large", "application/json", b"{\"error\":\"Payload too large\"}", &[]).await;
            return;
        };
        while buf.len() < needed_total {
            match tokio::time::timeout_at(deadline, stream.read(&mut tmp)).await {
                Ok(Ok(0)) => {
                    write_http_response(&mut stream, 400, "Bad Request", "application/json", b"{\"error\":\"Truncated request body: received fewer bytes than Content-Length.\"}", &[]).await;
                    return;
                }
                Ok(Ok(n)) => {
                    buf.extend_from_slice(&tmp[..n]);
                    if buf.len() > head.body_start + MAX_HTTP_BODY_BYTES + 4096 {
                        write_http_response(&mut stream, 413, "Payload Too Large", "application/json", b"{\"error\":\"Payload too large\"}", &[]).await;
                        return;
                    }
                }
                Ok(Err(_)) => return,
                Err(_) => {
                    write_http_response(&mut stream, 408, "Request Timeout", "application/json", b"{\"error\":\"Request body timeout.\"}", &[]).await;
                    return;
                }
            }
        }
        buf[head.body_start..needed_total].to_vec()
    };

    let is_head = head.method == "HEAD";
    let default_slug = {
        let g = data.read().unwrap_or_else(|e| e.into_inner());
        if g.active_slug.is_empty() { None } else { Some(g.active_slug.clone()) }
    };
    let route = classify_tunnel_route(&head.method, &head.path, &head.query, default_slug.as_deref());

    // No CORS grants anywhere (I4). The storefront and review page call relative /api/... on
    // their own origin and webhooks are server-to-server, so nothing needs Access-Control-Allow-*.
    // Browser POSTs must also be JSON (forces a preflight cross-site, which allows nothing) and
    // come from one of this server's own origins.
    if matches!(route, TunnelRoute::CheckoutCreate { .. } | TunnelRoute::CheckoutConfirmLocal { .. }) {
        if !is_json_content_type(head.headers.get("content-type").map(String::as_str)) {
            write_http_response(&mut stream, 415, "Unsupported Media Type", "application/json", b"{\"error\":\"Send the request body as application/json.\"}", NO_EXTRA_HEADERS).await;
            return;
        }
        let origin_ok = {
            let g = data.read().unwrap_or_else(|e| e.into_inner());
            is_allowed_request_origin(
                head.headers.get("origin").map(String::as_str),
                head.headers.get("host").map(String::as_str),
                &own_origins(&g),
            )
        };
        if !origin_ok {
            {
                let mut g = data.write().unwrap_or_else(|e| e.into_inner());
                push_event(&mut g, "cross_origin_refused", &head.method, &head.path, 403, "Cross-site request refused");
            }
            write_http_response(&mut stream, 403, "Forbidden", "application/json", b"{\"error\":\"Cross-site requests are not accepted.\"}", NO_EXTRA_HEADERS).await;
            return;
        }
    }

    match route {
        TunnelRoute::OptionsPreflight => {
            // Answer preflights without allowing any origin, method or header.
            write_http_response(&mut stream, 204, "No Content", "text/plain", b"", NO_EXTRA_HEADERS).await;
        }
        TunnelRoute::Health => {
            let payload = {
                let g = data.read().unwrap_or_else(|e| e.into_inner());
                serde_json::json!({
                    "ok": true,
                    "service": "NovAura Sovereign Commerce Tunnel Server",
                    "activeSlug": g.active_slug,
                    "mode": g.mode,
                    "views": g.telemetry.storefront_views,
                    "orders": g.telemetry.orders_captured,
                })
                .to_string()
            };
            write_http_response_opts(&mut stream, 200, "OK", "application/json; charset=utf-8", payload.as_bytes(), NO_EXTRA_HEADERS, is_head).await;
        }
        TunnelRoute::StorefrontHtml { slug } => {
            let html_opt = {
                let mut g = data.write().unwrap_or_else(|e| e.into_inner());
                if let Some(store) = g.stores.get(&slug) {
                    let h = store.html.clone();
                    if !is_head {
                        g.telemetry.storefront_views += 1;
                        push_event(&mut g, "view", &head.method, &head.path, 200, format!("Storefront served ({slug})"));
                    }
                    Some(h)
                } else {
                    None
                }
            };
            if let Some(html) = html_opt {
                let extra = [("Content-Security-Policy", COMMERCE_STOREFRONT_CSP)];
                write_http_response_opts(&mut stream, 200, "OK", "text/html; charset=utf-8", html.as_bytes(), &extra, is_head).await;
            } else {
                write_http_response_opts(&mut stream, 404, "Not Found", "text/plain", b"Storefront not found", &[], is_head).await;
            }
        }
        TunnelRoute::CatalogJson { slug } => {
            let resp_opt = {
                let mut g = data.write().unwrap_or_else(|e| e.into_inner());
                if let Some(store) = g.stores.get(&slug) {
                    // Public projection only — never expose supplier wholesale cost or secrets!
                    let items: Vec<serde_json::Value> = store
                        .products
                        .iter()
                        .map(|p| {
                            serde_json::json!({
                                "id": p.id,
                                "sku": p.sku,
                                "title": p.title,
                                "category": p.category,
                                "description": p.description,
                                "retailCents": p.retail_cents,
                                "shippingCents": p.shipping_cents,
                                "variants": p.variants,
                                "image": p.image,
                            })
                        })
                        .collect();
                    let json_body = serde_json::json!({
                        "slug": store.slug,
                        "name": store.name,
                        "primaryRail": store.primary_rail,
                        "products": items,
                    })
                    .to_string();
                    g.telemetry.catalog_requests += 1;
                    push_event(&mut g, "catalog", &head.method, &head.path, 200, format!("Catalog JSON ({slug})"));
                    Some(json_body)
                } else {
                    None
                }
            };
            if let Some(json_body) = resp_opt {
                write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", json_body.as_bytes(), NO_EXTRA_HEADERS).await;
            } else {
                write_http_response(&mut stream, 404, "Not Found", "application/json", b"{\"error\":\"Store not found\"}", NO_EXTRA_HEADERS).await;
            }
        }
        TunnelRoute::CheckoutCreate { slug } => {
            if let Err(retry) = rate_check(&supervisor().checkout_limiter, &client_key) {
                {
                    let mut g = data.write().unwrap_or_else(|e| e.into_inner());
                    push_event(&mut g, "rate_limited", "POST", &head.path, 429, format!("Checkout rate limit ({client_key})"));
                }
                write_rate_limited(&mut stream, retry, "checkouts").await;
                return;
            }
            let parsed: serde_json::Value = match serde_json::from_slice(&body_bytes) {
                Ok(v) => v,
                Err(_) => {
                    write_http_response(&mut stream, 400, "Bad Request", "application/json", b"{\"error\":\"Invalid checkout JSON payload.\"}", NO_EXTRA_HEADERS).await;
                    return;
                }
            };
            let rail = parsed
                .get("rail")
                .and_then(|v| v.as_str())
                .unwrap_or("square")
                .to_ascii_lowercase();
            // M1: PayPal is not a live rail until it is really implemented.
            if !is_live_checkout_rail(rail.as_str()) {
                write_http_response(&mut stream, 400, "Bad Request", "application/json", b"{\"error\":\"Unsupported payment rail. Choose Square or Stripe.\"}", NO_EXTRA_HEADERS).await;
                return;
            }
            let mut shipping: ShippingAddress = parsed
                .get("shipping")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_else(|| ShippingAddress {
                    name: String::new(),
                    email: String::new(),
                    phone: String::new(),
                    address1: String::new(),
                    city: String::new(),
                    state: String::new(),
                    postal_code: String::new(),
                    country: "US".into(),
                });
            shipping.name = shipping.name.trim().chars().take(120).collect();
            shipping.email = shipping.email.trim().chars().take(160).collect();
            shipping.phone = shipping.phone.trim().chars().take(40).collect();
            shipping.address1 = shipping.address1.trim().chars().take(200).collect();
            shipping.city = shipping.city.trim().chars().take(100).collect();
            shipping.state = shipping.state.trim().chars().take(80).collect();
            shipping.postal_code = shipping.postal_code.trim().chars().take(32).collect();
            shipping.country = shipping.country.trim().to_ascii_uppercase();

            if shipping.name.is_empty()
                || shipping.address1.is_empty()
                || shipping.city.is_empty()
                || shipping.postal_code.is_empty()
            {
                write_http_response(&mut stream, 400, "Bad Request", "application/json", b"{\"error\":\"Complete shipping address (name, street, city, postal code) is required.\"}", NO_EXTRA_HEADERS).await;
                return;
            }
            if shipping.country.len() != 2 || !shipping.country.chars().all(|c| c.is_ascii_uppercase()) {
                write_http_response(&mut stream, 400, "Bad Request", "application/json", b"{\"error\":\"Shipping country must be a valid 2-letter ISO code (e.g. US).\"}", NO_EXTRA_HEADERS).await;
                return;
            }
            let req_items = parsed
                .get("items")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if req_items.is_empty() || req_items.len() > 50 {
                write_http_response(&mut stream, 400, "Bad Request", "application/json", b"{\"error\":\"Checkout requires 1..50 cart items.\"}", NO_EXTRA_HEADERS).await;
                return;
            }

            // Build authoritative server-side priced order strictly inside a short write-lock scope
            let build_res: Result<_, (u16, &'static str, &'static [u8])> = (|| {
                let mut g = data.write().unwrap_or_else(|e| e.into_inner());
                if !order_queue_has_room(&g) {
                    return Err((503, "Service Unavailable", QUEUE_FULL_BODY));
                }
                let Some(store) = g.stores.get(&slug) else {
                    return Err((404, "Not Found", b"{\"error\":\"Store not found\"}" as &[u8]));
                };

                let mut priced_items = Vec::new();
                let mut subtotal_cents: i64 = 0;
                let mut shipping_collected_cents: i64 = 0;
                let mut supplier_cost_cents: i64 = 0;
                let mut supplier_shipping_cents: i64 = 0;

                for raw_it in &req_items {
                    let req_id = raw_it.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let req_sku = raw_it.get("sku").and_then(|v| v.as_str()).unwrap_or("");
                    // Strict integer quantity validation: reject non-integers, <= 0, or > 99
                    let qty = match raw_it.get("quantity") {
                        None => 1i64,
                        Some(v) => {
                            let Some(n) = v.as_i64() else {
                                return Err((400, "Bad Request", b"{\"error\":\"Item quantity must be an integer between 1 and 99.\"}" as &[u8]));
                            };
                            if !(1..=99).contains(&n) {
                                return Err((400, "Bad Request", b"{\"error\":\"Item quantity must be between 1 and 99.\"}" as &[u8]));
                            }
                            n
                        }
                    };
                    let variant = raw_it
                        .get("variant")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Standard")
                        .chars()
                        .take(64)
                        .collect::<String>();

                    let Some(cat) = store.products.iter().find(|p| p.id == req_id || (!req_sku.is_empty() && p.sku == req_sku)) else {
                        return Err((400, "Bad Request", b"{\"error\":\"Cart contains an unrecognized product ID.\"}" as &[u8]));
                    };
                    let unit_retail = cat.retail_cents.max(100);
                    let unit_ship = cat.shipping_cents.max(0);
                    let unit_sup_cost = cat.supplier_cost_cents.max(0);
                    let unit_sup_ship = cat.supplier_shipping_cents.max(0);

                    let line_retail = unit_retail
                        .checked_mul(qty)
                        .ok_or((400u16, "Bad Request", b"{\"error\":\"Order total overflow.\"}" as &[u8]))?;
                    let line_ship = unit_ship
                        .checked_mul(qty)
                        .ok_or((400u16, "Bad Request", b"{\"error\":\"Order shipping overflow.\"}" as &[u8]))?;
                    let line_sup_cost = unit_sup_cost
                        .checked_mul(qty)
                        .ok_or((400u16, "Bad Request", b"{\"error\":\"Order cost overflow.\"}" as &[u8]))?;
                    let line_sup_ship = unit_sup_ship
                        .checked_mul(qty)
                        .ok_or((400u16, "Bad Request", b"{\"error\":\"Order shipping cost overflow.\"}" as &[u8]))?;

                    subtotal_cents = subtotal_cents
                        .checked_add(line_retail)
                        .ok_or((400u16, "Bad Request", b"{\"error\":\"Order subtotal overflow.\"}" as &[u8]))?;
                    shipping_collected_cents = shipping_collected_cents
                        .checked_add(line_ship)
                        .ok_or((400u16, "Bad Request", b"{\"error\":\"Order shipping overflow.\"}" as &[u8]))?;
                    supplier_cost_cents = supplier_cost_cents
                        .checked_add(line_sup_cost)
                        .ok_or((400u16, "Bad Request", b"{\"error\":\"Supplier cost overflow.\"}" as &[u8]))?;
                    supplier_shipping_cents = supplier_shipping_cents
                        .checked_add(line_sup_ship)
                        .ok_or((400u16, "Bad Request", b"{\"error\":\"Supplier shipping overflow.\"}" as &[u8]))?;

                    priced_items.push(TunnelOrderLineItem {
                        id: cat.id.clone(),
                        sku: cat.sku.clone(),
                        title: cat.title.clone(),
                        variant,
                        quantity: qty,
                        unit_retail_cents: unit_retail,
                        supplier_cost_cents: unit_sup_cost,
                        supplier_shipping_cents: unit_sup_ship,
                        supplier: cat.supplier.clone(),
                    });
                }

                let gross_cents = subtotal_cents
                    .checked_add(shipping_collected_cents)
                    .ok_or((400u16, "Bad Request", b"{\"error\":\"Order total overflow.\"}" as &[u8]))?;
                let est_gateway_fee = ((gross_cents as f64) * 0.029).round() as i64 + 30;
                let pre_split_net = gross_cents - est_gateway_fee - supplier_cost_cents - supplier_shipping_cents;
                let platform_fee_5pct = if pre_split_net > 0 {
                    ((pre_split_net as f64) * 0.05).round() as i64
                } else {
                    0
                };

                let seq = supervisor().order_seq.fetch_add(1, Ordering::Relaxed);
                let order_id = format!("ord_live_{}_{seq}", now_ms());
                let token = order_hmac_token(&g.session_secret, &order_id);

                let order = IncomingOrderRecord {
                    id: order_id.clone(),
                    store_id: store.store_id.clone(),
                    store_slug: store.slug.clone(),
                    external_payment_id: String::new(),
                    gateway_ref: String::new(),
                    rail: rail.clone(),
                    payment_mode: "hosted_review".into(),
                    status: "AWAITING_PAYMENT".into(),
                    settlement_status: "pending".into(),
                    shipping,
                    items: priced_items,
                    subtotal_cents,
                    shipping_collected_cents,
                    gross_cents,
                    supplier_cost_cents,
                    supplier_shipping_cents,
                    estimated_platform_fee_cents: platform_fee_5pct,
                    created_at_ms: now_ms(),
                    confirmed_via: "checkout_initiated".into(),
                    synced: false,
                };

                let safe_host = head
                    .headers
                    .get("host")
                    .and_then(|h| validate_host_header(h));
                let origin = if !g.public_url.is_empty() {
                    g.public_url.clone()
                } else if let Some(valid_host) = safe_host {
                    format!("http://{valid_host}")
                } else {
                    format!("http://127.0.0.1:{}", g.port)
                };
                let store_slug = store.slug.clone();
                let gateway_creds = store.gateway_creds.clone();

                g.telemetry.checkouts_started += 1;
                push_event(&mut g, "checkout", "POST", &head.path, 200, format!("Checkout {order_id} ({rail}, ${:.2})", (gross_cents as f64) / 100.0));
                Ok((order, token, store_slug, gateway_creds, origin))
            })();

            let (mut order, token, store_slug, gateway_creds, origin) = match build_res {
                Ok(v) => v,
                Err((code, reason, body)) => {
                    write_http_response(&mut stream, code, reason, "application/json", body, NO_EXTRA_HEADERS).await;
                    return;
                }
            };

            let has_gateway_creds = (order.rail == "stripe" && !gateway_creds.stripe_secret_key.trim().is_empty())
                || (order.rail == "square"
                    && !gateway_creds.square_access_token.trim().is_empty()
                    && !gateway_creds.square_location_id.trim().is_empty());

            let gateway_attempt = if has_gateway_creds {
                let Ok(_gw_permit) = gateway_sem.try_acquire_owned() else {
                    write_http_response(&mut stream, 503, "Service Unavailable", "application/json", b"{\"error\":\"Payment gateway concurrency limit reached. Retry shortly.\"}", NO_EXTRA_HEADERS).await;
                    return;
                };
                let order_for_gw = order.clone();
                let token_for_gw = token.clone();
                tokio::task::spawn_blocking(move || {
                    try_live_gateway_checkout(&store_slug, &gateway_creds, &order_for_gw, &origin, &token_for_gw)
                })
                .await
                .unwrap_or_else(|e| Err(format!("Payment gateway task failed: {e}")))
            } else {
                Ok(None)
            };

            match gateway_attempt {
                Ok(Some(session)) => {
                    order.payment_mode = "live_gateway".into();
                    order.gateway_ref = session.gateway_ref;
                    let live_url = session.url;
                    let oid = order.id.clone();
                    let stored = {
                        let mut g = data.write().unwrap_or_else(|e| e.into_inner());
                        push_order_bounded(&mut g, order)
                    };
                    if !stored {
                        write_http_response(&mut stream, 503, "Service Unavailable", "application/json", QUEUE_FULL_BODY, NO_EXTRA_HEADERS).await;
                        return;
                    }
                    let resp = serde_json::json!({
                        "ok": true,
                        "mode": "live_gateway",
                        "orderId": oid,
                        "checkoutUrl": live_url,
                    })
                    .to_string();
                    write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", resp.as_bytes(), NO_EXTRA_HEADERS).await;
                }
                Ok(None) => {
                    let oid = order.id.clone();
                    let review_url = format!("/checkout/review?order={oid}&token={token}");
                    let stored = {
                        let mut g = data.write().unwrap_or_else(|e| e.into_inner());
                        push_order_bounded(&mut g, order)
                    };
                    if !stored {
                        write_http_response(&mut stream, 503, "Service Unavailable", "application/json", QUEUE_FULL_BODY, NO_EXTRA_HEADERS).await;
                        return;
                    }
                    let resp = serde_json::json!({
                        "ok": true,
                        "mode": "hosted_review",
                        "orderId": oid,
                        "checkoutUrl": review_url,
                    })
                    .to_string();
                    write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", resp.as_bytes(), NO_EXTRA_HEADERS).await;
                }
                Err(msg) => {
                    let resp = serde_json::json!({ "error": msg }).to_string();
                    write_http_response(&mut stream, 502, "Bad Gateway", "application/json; charset=utf-8", resp.as_bytes(), NO_EXTRA_HEADERS).await;
                }
            }
        }
        TunnelRoute::CheckoutReview { order_id, token } => {
            let page_opt = {
                let g = data.read().unwrap_or_else(|e| e.into_inner());
                let expected = order_hmac_token(&g.session_secret, &order_id);
                if constant_time_eq(expected.as_bytes(), token.as_bytes()) {
                    g.orders.iter().find(|o| o.id == order_id).and_then(|ord| {
                        g.stores.get(&ord.store_slug).map(|st| {
                            let sandbox_ok = sandbox_checkout_permitted(g.transport, &g.public_url, st.allow_local_test_checkout);
                            render_checkout_review_page(&st.name, ord, &token, sandbox_ok)
                        })
                    })
                } else {
                    None
                }
            };
            if let Some(html) = page_opt {
                let extra = [("Content-Security-Policy", COMMERCE_STOREFRONT_CSP)];
                write_http_response(&mut stream, 200, "OK", "text/html; charset=utf-8", html.as_bytes(), &extra).await;
            } else {
                write_http_response(&mut stream, 403, "Forbidden", "text/plain", b"Invalid or expired checkout review link.", &[]).await;
            }
        }
        TunnelRoute::CheckoutConfirmLocal { slug } => {
            if let Err(retry) = rate_check(&supervisor().confirm_limiter, &client_key) {
                write_rate_limited(&mut stream, retry, "sandbox confirmations").await;
                return;
            }
            let parsed: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap_or_default();
            let order_id = parsed.get("orderId").and_then(|v| v.as_str()).unwrap_or("");
            let token = parsed.get("token").and_then(|v| v.as_str()).unwrap_or("");
            let result = {
                let mut g = data.write().unwrap_or_else(|e| e.into_inner());
                let allowed = g
                    .stores
                    .get(&slug)
                    .map(|s| sandbox_checkout_permitted(g.transport, &g.public_url, s.allow_local_test_checkout))
                    .unwrap_or(false);
                let expected = order_hmac_token(&g.session_secret, order_id);
                if !allowed {
                    Err((403u16, "Forbidden", "Local sandbox test confirmation is disabled for this store."))
                } else if !constant_time_eq(expected.as_bytes(), token.as_bytes()) {
                    Err((401u16, "Unauthorized", "Invalid single-use checkout confirmation token."))
                } else if let Some(ord_idx) = g.orders.iter().position(|o| o.id == order_id && o.store_slug == slug) {
                    // Single-use monotonic transition: ONLY allowed from AWAITING_PAYMENT
                    if g.orders[ord_idx].status != "AWAITING_PAYMENT" {
                        Err((409u16, "Conflict", "Order has already been confirmed or paid; confirmation token is single-use."))
                    } else if pending_sandbox_orders(&g) >= MAX_PENDING_SANDBOX_ORDERS {
                        // I2: a small separate bound — test orders carry no money and must not pile up.
                        Err((429u16, "Too Many Requests", "Too many sandbox test orders are waiting to sync. Open Commerce Studio to sync them first."))
                    } else {
                        {
                            let ord = &mut g.orders[ord_idx];
                            ord.payment_mode = "local_sandbox_test".into();
                            ord.status = SANDBOX_HOLD_STATUS.into();
                            ord.settlement_status = "pending".into();
                            ord.confirmed_via = "local_sandbox_hmac".into();
                            ord.external_payment_id = format!("sandbox_{order_id}");
                            ord.synced = false;
                        }
                        g.telemetry.orders_captured += 1;
                        push_event(&mut g, "order_sandbox", "POST", &head.path, 200, format!("Sandbox test order {order_id} held for review"));
                        Ok(order_id.to_string())
                    }
                } else {
                    Err((404u16, "Not Found", "Order not found."))
                }
            };
            match result {
                Ok(oid) => {
                    let resp = serde_json::json!({ "ok": true, "orderId": oid, "status": SANDBOX_HOLD_STATUS }).to_string();
                    write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", resp.as_bytes(), NO_EXTRA_HEADERS).await;
                }
                Err((code, reason, msg)) => {
                    let resp = serde_json::json!({ "error": msg }).to_string();
                    write_http_response(&mut stream, code, reason, "application/json; charset=utf-8", resp.as_bytes(), NO_EXTRA_HEADERS).await;
                }
            }
        }
        TunnelRoute::CheckoutReturn { paid, order_id, token } => {
            let (view, shown_id) = {
                let g = data.read().unwrap_or_else(|e| e.into_inner());
                let verified = if order_id.is_empty() || token.is_empty() {
                    None
                } else {
                    let expected = order_hmac_token(&g.session_secret, &order_id);
                    if constant_time_eq(expected.as_bytes(), token.as_bytes()) {
                        g.orders.iter().find(|o| o.id == order_id)
                    } else {
                        None
                    }
                };
                (
                    checkout_return_view(paid, verified.map(|o| (o.status.as_str(), o.payment_mode.as_str()))),
                    verified.map(|o| o.id.clone()).unwrap_or_default(),
                )
            };
            let html = render_checkout_return_page(view, &shown_id);
            let extra = [("Content-Security-Policy", COMMERCE_STOREFRONT_CSP)];
            write_http_response(&mut stream, 200, "OK", "text/html; charset=utf-8", html.as_bytes(), &extra).await;
        }
        TunnelRoute::Webhook { rail } => {
            let webhook_outcome: Result<serde_json::Value, (u16, &'static str, String)> = (|| {
                let mut g = data.write().unwrap_or_else(|e| e.into_inner());
                let now_secs = now_unix_secs();

                // Gather candidate stores (active store first) so multi-store switching never causes spurious 401s
                let mut candidate_secrets: Vec<TunnelWebhookSecrets> = Vec::new();
                if let Some(active) = g.stores.get(&g.active_slug) {
                    candidate_secrets.push(active.webhook_secrets.clone());
                }
                for (s_slug, st) in &g.stores {
                    if *s_slug != g.active_slug {
                        candidate_secrets.push(st.webhook_secrets.clone());
                    }
                }

                let mut verified_ok = false;
                let mut last_err = format!("{rail} webhook secret is not configured.");
                for secrets in &candidate_secrets {
                    let res = match rail.as_str() {
                        "stripe" => {
                            let sig = head.headers.get("stripe-signature").map(String::as_str).unwrap_or("");
                            verify_stripe_signature_bytes(&secrets.stripe_webhook_secret, &body_bytes, sig, now_secs)
                        }
                        "square" => {
                            let sig = head.headers.get("x-square-hmacsha256-signature").map(String::as_str).unwrap_or("");
                            let url = if !secrets.square_notification_url.trim().is_empty() {
                                secrets.square_notification_url.clone()
                            } else if !g.public_url.is_empty() {
                                format!("{}/api/webhooks/square", g.public_url)
                            } else {
                                format!("http://127.0.0.1:{}/api/webhooks/square", g.port)
                            };
                            verify_square_signature_bytes(&secrets.square_signature_key, &url, &body_bytes, sig)
                        }
                        _ => Err("Unknown webhook rail.".into()),
                    };
                    match res {
                        Ok(()) => {
                            verified_ok = true;
                            break;
                        }
                        Err(e) => {
                            last_err = e;
                        }
                    }
                }

                if !verified_ok {
                    g.telemetry.webhooks_rejected += 1;
                    push_event(&mut g, "webhook_rejected", "POST", &head.path, 401, format!("{rail}: {last_err}"));
                    return Err((401, "Unauthorized", last_err));
                }

                let evt: serde_json::Value = serde_json::from_slice(&body_bytes)
                    .map_err(|_| (400u16, "Bad Request", "Malformed webhook JSON payload.".to_string()))?;

                let action = match classify_webhook_event(&rail, &evt) {
                    Ok(a) => a,
                    Err(reason) => {
                        g.telemetry.webhooks_rejected += 1;
                        push_event(&mut g, "webhook_rejected", "POST", &head.path, 401, format!("{rail}: {reason}"));
                        return Err((401, "Unauthorized", reason));
                    }
                };

                match action {
                    WebhookEventAction::Ignore { event_id, reason } => {
                        push_event(&mut g, "webhook_ignored", "POST", &head.path, 200, format!("{rail}: {reason}"));
                        Ok(serde_json::json!({
                            "ok": true,
                            "verified": true,
                            "ignored": true,
                            "rail": rail,
                            "eventId": event_id,
                            "reason": reason,
                        }))
                    }
                    WebhookEventAction::MarkPaid {
                        event_id,
                        matched_order_id,
                        gateway_ref,
                        amount_cents,
                    } => {
                        let effective_event_id = if event_id.is_empty() {
                            let digest = hmac_sha256(&g.session_secret, &body_bytes);
                            format!("evt_{}", hex_encode(&digest[..12]))
                        } else {
                            event_id
                        };
                        let dedup_key = format!("{rail}:{effective_event_id}");
                        if g.seen_webhook_set.contains(&dedup_key) {
                            return Ok(serde_json::json!({
                                "ok": true,
                                "verified": true,
                                "duplicate": true,
                                "rail": rail,
                                "eventId": effective_event_id,
                            }));
                        }
                        record_seen_webhook_event(&mut g, dedup_key);

                        let matched_idx = {
                            let refs: Vec<WebhookOrderRef<'_>> = g
                                .orders
                                .iter()
                                .map(|o| WebhookOrderRef {
                                    id: o.id.as_str(),
                                    rail: o.rail.as_str(),
                                    gateway_ref: o.gateway_ref.as_str(),
                                })
                                .collect();
                            find_webhook_order(&refs, &rail, &matched_order_id, &gateway_ref)
                        };
                        if let Some(ord_idx) = matched_idx {
                            // Monotonic: an order that is already paid never changes (replays,
                            // replays after dedup eviction, second events for the same payment).
                            match decide_mark_paid(&g.orders[ord_idx].status, g.orders[ord_idx].gross_cents, amount_cents) {
                                MarkPaidDecision::AlreadyPaid => {
                                    return Ok(serde_json::json!({
                                        "ok": true,
                                        "verified": true,
                                        "duplicate": true,
                                        "rail": rail,
                                        "eventId": effective_event_id,
                                    }));
                                }
                                MarkPaidDecision::Underpaid { reason } => {
                                    push_event(&mut g, "webhook_amount_mismatch", "POST", &head.path, 200, format!("{rail}: {reason}"));
                                    return Ok(serde_json::json!({
                                        "ok": true,
                                        "verified": true,
                                        "ignored": true,
                                        "rail": rail,
                                        "eventId": effective_event_id,
                                        "reason": reason,
                                    }));
                                }
                                MarkPaidDecision::Apply => {}
                            }
                            {
                                let ord = &mut g.orders[ord_idx];
                                ord.external_payment_id = effective_event_id.clone();
                                ord.payment_mode = "live_gateway".into();
                                ord.status = PAID_ORDER_STATUS.into();
                                ord.settlement_status = "settled".into();
                                ord.confirmed_via = format!("{rail}_hmac_verified");
                                ord.synced = false;
                            }
                            g.telemetry.webhooks_verified += 1;
                            g.telemetry.orders_captured += 1;
                            push_event(&mut g, "webhook_verified", "POST", &head.path, 200, format!("{rail} verified ({effective_event_id})"));
                            Ok(serde_json::json!({
                                "ok": true,
                                "verified": true,
                                "matched": true,
                                "rail": rail,
                                "eventId": effective_event_id,
                            }))
                        } else {
                            // Unmatched order: do NOT increment orders_captured
                            g.telemetry.webhooks_verified += 1;
                            push_event(&mut g, "webhook_verified", "POST", &head.path, 200, format!("{rail} verified (no matching order: {effective_event_id})"));
                            Ok(serde_json::json!({
                                "ok": true,
                                "verified": true,
                                "matched": false,
                                "rail": rail,
                                "eventId": effective_event_id,
                            }))
                        }
                    }
                }
            })();

            match webhook_outcome {
                Ok(resp_val) => {
                    let resp = resp_val.to_string();
                    write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", resp.as_bytes(), NO_EXTRA_HEADERS).await;
                }
                Err((code, reason_str, reason)) => {
                    let resp = serde_json::json!({ "error": reason }).to_string();
                    write_http_response(&mut stream, code, reason_str, "application/json; charset=utf-8", resp.as_bytes(), NO_EXTRA_HEADERS).await;
                }
            }
        }
        TunnelRoute::NotFound => {
            write_http_response(&mut stream, 404, "Not Found", "application/json", b"{\"error\":\"Not found\"}", &[]).await;
        }
    }
}

fn spawn_cloudflared_tunnel(
    bin: &PathBuf,
    mode: TunnelMode,
    local_port: u16,
    named_token: Option<String>,
) -> Result<String, String> {
    stop_cloudflared_child();

    let mut cmd = Command::new(bin);
    hidden(&mut cmd);
    cmd.stdout(Stdio::null()).stderr(Stdio::piped());

    match mode {
        TunnelMode::QuickCloudflare => {
            cmd.args([
                "tunnel",
                "--no-autoupdate",
                "--url",
                &format!("http://127.0.0.1:{local_port}"),
            ]);
        }
        TunnelMode::NamedCloudflare => {
            let tok = named_token.ok_or_else(|| "Named tunnel token missing.".to_string())?;
            cmd.args(["tunnel", "--no-autoupdate", "run"]);
            // Pass token via environment variable ONLY — never on argv where other processes can inspect it.
            cmd.env("TUNNEL_TOKEN", tok);
        }
        TunnelMode::LocalOnly => return Ok(String::new()),
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start cloudflared: {e}"))?;

    if mode == TunnelMode::NamedCloudflare {
        let last_err_line = Arc::new(Mutex::new(String::new()));
        let err_clone = last_err_line.clone();
        let data_arc = supervisor().data.clone();
        if let Some(stderr) = child.stderr.take() {
            std::thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        if let Ok(mut slot) = err_clone.lock() {
                            *slot = trimmed.chars().take(180).collect();
                        }
                    }
                }
                // Named tunnel process exited — clear public_url if still unexpectedly live
                if let Ok(mut g) = data_arc.write() {
                    if g.running && g.mode == "named_cloudflare" {
                        g.public_url.clear();
                        g.mode = if g.bind_host == "0.0.0.0" { "lan".into() } else { "local".into() };
                        g.tunnel_error = "Cloudflare Named Tunnel process exited unexpectedly; local server remains active.".into();
                        push_event(&mut g, "tunnel_exited", "TUNNEL", "/cloudflared", 503, "Named tunnel exited unexpectedly");
                    }
                }
            });
        }
        // Wait briefly and inspect try_wait() to catch immediate bad-token / auth startup crashes
        std::thread::sleep(Duration::from_millis(600));
        match child.try_wait() {
            Ok(Some(exit_status)) => {
                let detail = last_err_line
                    .lock()
                    .ok()
                    .map(|s| s.clone())
                    .unwrap_or_default();
                let suffix = if detail.is_empty() {
                    String::new()
                } else {
                    format!(": {detail}")
                };
                return Err(format!(
                    "cloudflared Named Tunnel exited immediately ({exit_status}){suffix}"
                ));
            }
            Ok(None) => {}
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Failed checking cloudflared Named Tunnel status: {e}"));
            }
        }
        if let Ok(mut guard) = supervisor().cloudflared.lock() {
            *guard = Some(child);
        }
        return Ok(String::new());
    }

    // Quick Tunnel: read stderr until `https://<random>.trycloudflare.com` is printed (25s timeout)
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Could not capture cloudflared stderr stream.".to_string())?;
    let (url_tx, url_rx) = std::sync::mpsc::channel::<Result<String, String>>();
    let data_arc = supervisor().data.clone();

    std::thread::spawn(move || {
        let reader = BufReader::new(stderr);
        let mut sent = false;
        for line in reader.lines().map_while(Result::ok) {
            if !sent {
                if let Some(url) = extract_quick_tunnel_url(&line) {
                    if let Ok(mut g) = data_arc.write() {
                        g.public_url = url.clone();
                        push_event(&mut g, "tunnel_online", "TUNNEL", &url, 200, "Cloudflare Quick HTTPS Tunnel live");
                    }
                    let _ = url_tx.send(Ok(url));
                    sent = true;
                }
            }
        }
        if !sent {
            let _ = url_tx.send(Err("cloudflared exited before publishing a trycloudflare.com URL.".into()));
        } else if let Ok(mut g) = data_arc.write() {
            // Unexpected crash after coming online: clear stale public URL so badge & QR stay honest
            if g.running && g.mode == "quick_cloudflare" {
                g.public_url.clear();
                g.mode = if g.bind_host == "0.0.0.0" { "lan".into() } else { "local".into() };
                g.tunnel_error = "cloudflared Quick Tunnel exited unexpectedly; local server remains active.".into();
                push_event(&mut g, "tunnel_exited", "TUNNEL", "/cloudflared", 503, "Quick tunnel exited unexpectedly");
            }
        }
    });

    if let Ok(mut guard) = supervisor().cloudflared.lock() {
        *guard = Some(child);
    }

    match url_rx.recv_timeout(Duration::from_secs(25)) {
        Ok(Ok(url)) => Ok(url),
        Ok(Err(e)) => {
            stop_cloudflared_child();
            Err(e)
        }
        Err(_) => {
            stop_cloudflared_child();
            Err("Timed out waiting 25s for cloudflared Quick Tunnel URL. Check internet access or firewall.".into())
        }
    }
}

#[tauri::command]
pub fn commerce_tunnel_detect() -> TunnelDetectResponse {
    let bin = find_cloudflared_binary();
    let (available, path_str, version) = match bin {
        Some(p) => {
            let ver = cloudflared_version(&p);
            (true, p.to_string_lossy().to_string(), ver)
        }
        None => (false, String::new(), String::new()),
    };
    TunnelDetectResponse {
        cloudflared_available: available,
        cloudflared_path: path_str,
        cloudflared_version: version,
        lan_ip: detect_lan_ipv4(),
        airgapped: cloud::is_airgapped(),
    }
}

#[tauri::command]
pub async fn commerce_tunnel_start(req: TunnelStartRequest) -> Result<TunnelStatusResponse, String> {
    let sup = supervisor();
    let _lifecycle_guard = sup.lifecycle_lock.lock().await;

    // Validate ALL inputs BEFORE calling shutdown() so invalid requests never tear down a live storefront!
    let mode = validate_tunnel_launch(&req.mode, cloud::is_airgapped(), req.named_token.as_deref())?;
    let port = validate_port(req.port)?;
    let validated_public_url = validate_public_origin_for_mode(mode, req.custom_public_url.as_deref().unwrap_or(""))?;
    validate_sandbox_checkout(mode, &validated_public_url, req.store.allow_local_test_checkout)?;
    validate_store_input_precheck(&req.store)?;

    // Stop any previous server/tunnel cleanly before binding
    shutdown();

    let bind_host = if req.allow_lan { "0.0.0.0" } else { "127.0.0.1" };
    let listener = TcpListener::bind(format!("{bind_host}:{port}"))
        .await
        .map_err(|e| format!("Failed to bind Commerce HTTP server on {bind_host}:{port}: {e}"))?;
    let actual_port = listener
        .local_addr()
        .map_err(|e| format!("Failed to inspect bound port: {e}"))?
        .port();

    let lan_ip = detect_lan_ipv4();

    let slug = {
        let mut g = sup.data.write().unwrap_or_else(|e| e.into_inner());
        g.session_secret = generate_ephemeral_secret();
        let slug = validate_and_insert_store(&mut g, req.store)?;
        g.running = true;
        g.mode = match mode {
            TunnelMode::LocalOnly => if req.allow_lan { "lan" } else { "local" },
            TunnelMode::QuickCloudflare => "quick_cloudflare",
            TunnelMode::NamedCloudflare => "named_cloudflare",
        }
        .to_string();
        g.port = actual_port;
        g.transport = mode;
        g.bind_host = bind_host.to_string();
        g.lan_ip = lan_ip;
        g.public_url = validated_public_url;
        g.tunnel_error.clear();
        g.started_at_ms = now_ms();
        push_event(
            &mut g,
            "server_started",
            "LISTEN",
            &format!("http://{bind_host}:{actual_port}"),
            200,
            format!("Embedded Commerce Server online for /{slug}"),
        );
        slug
    };

    // Accept loop (N2). Connections are admitted in two stages so one client cannot lock buyers out:
    // - every open socket holds a slot of a large server-wide bound (MAX_OPEN_HTTP_CONNS);
    // - a LAN client gets at most MAX_CONNS_PER_IP served connections, more wait in a short
    //   per-client queue, beyond that it is refused (loopback = cloudflared / own proxy, uncapped);
    // - headers must arrive within HEADER_READ_TIMEOUT_SECS, and only a request whose headers are
    //   complete waits (FIFO) for one of MAX_CONCURRENT_HTTP_CONNS processing slots.
    // Idle half-open sockets therefore never stop a complete buyer request from being served.
    let (tx, mut rx) = oneshot::channel::<()>();
    if let Ok(mut guard) = sup.server_shutdown.lock() {
        *guard = Some(tx);
    }
    let data_arc = sup.data.clone();
    let gw_sem = sup.gateway_semaphore.clone();
    let open_sem = Arc::new(Semaphore::new(MAX_OPEN_HTTP_CONNS));
    let proc_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_HTTP_CONNS));
    let ip_slots = Arc::new(IpSlots::default());
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut rx => break,
                accepted = listener.accept() => {
                    match accepted {
                        Ok((stream, addr)) => {
                            // Server-wide socket bound: past it, close at once (never block the loop).
                            let Ok(open_permit) = open_sem.clone().try_acquire_owned() else {
                                drop(stream);
                                continue;
                            };
                            let d = data_arc.clone();
                            let gw = gw_sem.clone();
                            let proc = proc_sem.clone();
                            let slots = ip_slots.clone();
                            tokio::spawn(async move {
                                let _open_permit = open_permit;
                                serve_admitted_connection(stream, addr, d, gw, proc, slots).await;
                            });
                        }
                        Err(_) => break,
                    }
                }
            }
        }
    });

    // Optionally spawn cloudflared tunnel if Quick or Named mode requested
    if mode != TunnelMode::LocalOnly {
        let bin = match find_cloudflared_binary() {
            Some(b) => b,
            None => {
                let msg = "cloudflared binary not found. Local server is live — install cloudflared (`winget install Cloudflare.cloudflared`) for public HTTPS.".to_string();
                if let Ok(mut g) = sup.data.write() {
                    g.public_url.clear();
                    g.tunnel_error = msg.clone();
                    g.mode = if req.allow_lan { "lan".into() } else { "local".into() };
                }
                return Ok(build_status_snapshot());
            }
        };

        let token = req.named_token.clone();
        let spawn_res = tokio::task::spawn_blocking(move || {
            spawn_cloudflared_tunnel(&bin, mode, actual_port, token)
        })
        .await
        .map_err(|e| format!("Tunnel task join error: {e}"))?;

        match spawn_res {
            Ok(url) => {
                if !url.is_empty() {
                    if let Ok(mut g) = sup.data.write() {
                        g.public_url = url;
                    }
                }
            }
            Err(err) => {
                if let Ok(mut g) = sup.data.write() {
                    g.public_url.clear();
                    g.tunnel_error = err;
                    g.mode = if req.allow_lan { "lan".into() } else { "local".into() };
                    push_event(&mut g, "tunnel_fallback", "TUNNEL", &format!("/s/{slug}"), 503, "Fell back to local server");
                }
            }
        }
    }

    Ok(build_status_snapshot())
}

#[tauri::command]
pub fn commerce_tunnel_sync_store(store: TunnelStoreInput) -> Result<TunnelStatusResponse, String> {
    let sup = supervisor();
    {
        let mut g = sup.data.write().unwrap_or_else(|e| e.into_inner());
        if g.running {
            validate_sandbox_checkout(g.transport, &g.public_url, store.allow_local_test_checkout)?;
        }
        let slug = validate_and_insert_store(&mut g, store)?;
        push_event(&mut g, "store_synced", "SYNC", &format!("/s/{slug}"), 200, "Hot-reloaded storefront HTML & catalog");
    }
    Ok(build_status_snapshot())
}

#[tauri::command]
pub fn commerce_tunnel_status() -> TunnelStatusResponse {
    build_status_snapshot()
}

#[tauri::command]
pub fn commerce_tunnel_ack_orders(order_ids: Vec<String>) -> TunnelStatusResponse {
    let sup = supervisor();
    {
        let mut g = sup.data.write().unwrap_or_else(|e| e.into_inner());
        let mut count = 0u64;
        for ord in g.orders.iter_mut() {
            if !ord.synced && order_ids.iter().any(|id| id == &ord.id) {
                ord.synced = true;
                count += 1;
            }
        }
        g.telemetry.orders_synced += count;
    }
    build_status_snapshot()
}

#[tauri::command]
pub async fn commerce_tunnel_stop() -> TunnelStatusResponse {
    let sup = supervisor();
    let _lifecycle_guard = sup.lifecycle_lock.lock().await;
    shutdown();
    build_status_snapshot()
}
