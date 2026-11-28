//! Pure Tauri-free security, routing, HTTP framing, and webhook HMAC verification rules
//! for Sovereign Commerce Live HTTPS Tunnel & Embedded Checkout Server.
//! Compiled into both the main Tauri crate and `pure-tests` so `cargo test` verifies every invariant.

use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;
pub const MAX_HTTP_BODY_BYTES: usize = 256 * 1024;
pub const MAX_STORE_HTML_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_STORED_EVENTS: usize = 200;
pub const STRIPE_TIMESTAMP_TOLERANCE_SECS: i64 = 300;

/// Strict Content-Security-Policy for embedded Commerce Storefront HTML.
/// Never allows `http://ipc.localhost` or arbitrary wildcard `http:` connect/form origins.
pub const COMMERCE_STOREFRONT_CSP: &str = "default-src 'self'; \
script-src 'self' 'unsafe-inline'; \
style-src 'self' 'unsafe-inline'; \
img-src 'self' data: blob: https:; \
font-src 'self' data: https:; \
connect-src 'self' https:; \
form-action 'self' https:; \
frame-ancestors 'self'; \
object-src 'none'; \
base-uri 'self'";

/// Official payment gateway hosts allowed for outbound live checkout session creation.
const ALLOWED_PAYMENT_HOSTS: &[&str] = &[
    "api.stripe.com",
    "connect.squareup.com",
    "connect.squareupsandbox.com",
    "api-m.paypal.com",
    "api-m.sandbox.paypal.com",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TunnelMode {
    LocalOnly,
    QuickCloudflare,
    NamedCloudflare,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TunnelRoute {
    Health,
    StorefrontHtml { slug: String },
    CatalogJson { slug: String },
    CheckoutCreate { slug: String },
    CheckoutReview { order_id: String, token: String },
    CheckoutConfirmLocal { slug: String },
    CheckoutReturn { paid: bool, order_id: String },
    Webhook { rail: String },
    OptionsPreflight,
    NotFound,
}

#[derive(Debug, Clone)]
pub struct ParsedHttpHead {
    pub method: String,
    pub path: String,
    pub query: String,
    pub headers: HashMap<String, String>,
    pub content_length: usize,
    pub chunked: bool,
    pub body_start: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChunkDecodeState {
    Complete { body: Vec<u8>, consumed: usize },
    Incomplete,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebhookEventAction {
    MarkPaid {
        event_id: String,
        /// Our own order id, when the gateway echoes it back.
        matched_order_id: String,
        /// The gateway's own checkout id (Stripe session id, Square order id).
        gateway_ref: String,
        amount_cents: Option<i64>,
    },
    Ignore {
        event_id: String,
        reason: String,
    },
}

/// Validate a store slug: 1..=63 chars, lowercase ASCII `[a-z0-9-]`, no leading/trailing hyphen.
pub fn validate_store_slug(slug: &str) -> Result<String, String> {
    let s = slug.trim();
    if s.is_empty() || s.len() > 63 {
        return Err("Store slug must be 1..=63 characters.".into());
    }
    if s.starts_with('-') || s.ends_with('-') {
        return Err("Store slug cannot start or end with a hyphen.".into());
    }
    if !s
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err("Store slug may only contain lowercase letters, digits, and hyphens.".into());
    }
    Ok(s.to_string())
}

/// Validate bind port: `0` (OS-assigned ephemeral port) or unprivileged user port `1024..=65535`.
pub fn validate_port(port: u16) -> Result<u16, String> {
    if port == 0 || port >= 1024 {
        Ok(port)
    } else {
        Err(format!(
            "Privileged port {port} is refused; choose 0 (auto) or 1024..=65535."
        ))
    }
}

/// Validate a Cloudflare Named Tunnel token (strict base64/URL-safe chars, never starts with `-`).
pub fn validate_named_tunnel_token(token: &str) -> Result<String, String> {
    let trimmed = token.trim();
    if trimmed.len() < 32 || trimmed.len() > 2048 {
        return Err("Cloudflare Named Tunnel token must be 32..=2048 characters.".into());
    }
    if trimmed.starts_with('-') {
        return Err("Tunnel token cannot start with '-'.".into());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '=' | '+' | '/'))
    {
        return Err("Tunnel token contains disallowed characters.".into());
    }
    Ok(trimmed.to_string())
}

/// Validate tunnel launch mode against Sovereign Air-Gap Lock and token requirements.
pub fn validate_tunnel_launch(
    mode: &str,
    airgapped: bool,
    named_token: Option<&str>,
) -> Result<TunnelMode, String> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "local" | "local_only" | "lan" => Ok(TunnelMode::LocalOnly),
        "quick" | "quick_cloudflare" | "cloudflare_quick" => {
            if airgapped {
                return Err(
                    "Air-Gap Lock is enabled: external Cloudflare HTTPS tunnel is blocked. Switch to Local / LAN mode or disable Air-Gap Lock."
                        .into(),
                );
            }
            Ok(TunnelMode::QuickCloudflare)
        }
        "named" | "named_cloudflare" | "cloudflare_named" => {
            if airgapped {
                return Err(
                    "Air-Gap Lock is enabled: external Cloudflare Named Tunnel is blocked."
                        .into(),
                );
            }
            let tok = named_token.unwrap_or("");
            validate_named_tunnel_token(tok)?;
            Ok(TunnelMode::NamedCloudflare)
        }
        other => Err(format!(
            "Unsupported tunnel mode '{}'. Expected 'quick', 'named', or 'local'.",
            other
        )),
    }
}

impl TunnelMode {
    /// Cloudflare Quick / Named: third-party relays that make the storefront public.
    pub fn is_public_relay(self) -> bool {
        !matches!(self, TunnelMode::LocalOnly)
    }
}

/// Validate the operator's own public HTTPS address against the launch mode (N3):
/// - Local: optional; when set (the merchant's own HTTPS server / VPS reverse proxy) it is the
///   public origin advertised for the storefront, QR codes and webhooks, with no cloudflared.
/// - Named: required — it is the hostname routed to the named tunnel.
/// - Quick: refused — a quick tunnel makes its own random address, and silently ignoring an own
///   address would advertise the wrong one.
pub fn validate_public_origin_for_mode(mode: TunnelMode, raw_custom_url: &str) -> Result<String, String> {
    let url = validate_custom_public_url(raw_custom_url)?;
    match mode {
        TunnelMode::QuickCloudflare if !url.is_empty() => Err(
            "Cloudflare Quick Tunnel makes its own random address. Clear \"Your own public HTTPS address\", or use Local mode (your own server) or Named mode."
                .into(),
        ),
        TunnelMode::NamedCloudflare if url.is_empty() => Err(
            "A Cloudflare Named Tunnel needs its public HTTPS address (the hostname you routed to the tunnel).".into(),
        ),
        _ => Ok(url),
    }
}

/// Sandbox test checkout (no charge) is for local testing only (I1): refused outright whenever the
/// storefront is public — a Cloudflare relay, or an own public HTTPS address in Local mode.
pub fn validate_sandbox_checkout(mode: TunnelMode, public_url: &str, allow_sandbox: bool) -> Result<(), String> {
    if allow_sandbox && (mode.is_public_relay() || !public_url.trim().is_empty()) {
        return Err(
            "Sandbox test checkout is only available in Local mode without a public address. Turn it off before going public."
                .into(),
        );
    }
    Ok(())
}

/// Runtime gate for `confirm-local`: the store must allow it AND the server must not be public.
pub fn sandbox_checkout_permitted(mode: TunnelMode, public_url: &str, store_allows: bool) -> bool {
    store_allows && validate_sandbox_checkout(mode, public_url, true).is_ok()
}

/// The public origin to advertise (N3). In Local mode an own HTTPS address is always live (the
/// merchant's server fronts this one); a Cloudflare address only while cloudflared runs.
pub fn effective_public_origin(mode: TunnelMode, stored_public_url: &str, cloudflared_running: bool) -> String {
    if stored_public_url.is_empty() {
        return String::new();
    }
    match mode {
        TunnelMode::LocalOnly => stored_public_url.to_string(),
        _ if cloudflared_running => stored_public_url.to_string(),
        _ => String::new(),
    }
}

/// Who carries public traffic, for the UI's labels: the merchant's own server, or Cloudflare.
pub fn public_url_source(mode: TunnelMode, effective_public_url: &str) -> &'static str {
    if effective_public_url.is_empty() {
        return "";
    }
    match mode {
        TunnelMode::LocalOnly => "self_hosted",
        TunnelMode::QuickCloudflare => "cloudflare_quick",
        TunnelMode::NamedCloudflare => "cloudflare_named",
    }
}

/// Strictly extract a `https://<label>.trycloudflare.com` quick-tunnel origin from cloudflared output.
/// Rejects arbitrary URLs, spoofed suffixes (`.trycloudflare.com.evil.com`), quotes, or paths.
pub fn extract_quick_tunnel_url(line: &str) -> Option<String> {
    let needle = "https://";
    let mut rest = line;
    while let Some(idx) = rest.find(needle) {
        let after = &rest[idx + needle.len()..];
        let host_len = after
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '.'))
            .unwrap_or(after.len());
        let host = &after[..host_len];
        let next_char = after[host_len..].chars().next();
        // Reject if followed by ':' (port) or '@' (userinfo)
        let boundary_ok = !matches!(next_char, Some(':') | Some('@'));
        if boundary_ok && host.len() <= 100 {
            if let Some(sub) = host.strip_suffix(".trycloudflare.com") {
                if !sub.is_empty()
                    && !sub.contains('.')
                    && !sub.starts_with('-')
                    && !sub.ends_with('-')
                    && sub
                        .chars()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
                {
                    return Some(format!("https://{host}"));
                }
            }
        }
        rest = &after[host_len..];
    }
    None
}

/// Check that an outbound payment gateway URL targets an official allowlisted HTTPS payment host.
pub fn allowed_payment_gateway_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    if url.chars().any(|c| c.is_whitespace() || c == '"' || c == '\\' || c == '\0') {
        return false;
    }
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.contains('@') || host.contains(':') {
        return false;
    }
    ALLOWED_PAYMENT_HOSTS.contains(&host)
}

/// Strictly validate an operator-supplied `customPublicUrl` as an `https://` origin only.
/// Blocks `javascript:`, `http://`, embedded paths/queries/credentials, and whitespace.
pub fn validate_custom_public_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.len() > 256 {
        return Err("Custom public URL is too long (max 256 chars).".into());
    }
    let Some(rest) = trimmed.strip_prefix("https://") else {
        return Err("Custom public URL must start with https:// (e.g. https://shop.yourdomain.com).".into());
    };
    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
        || rest.contains('\\')
        || rest.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '<' | '>'))
    {
        return Err("Custom public URL must be a clean https:// origin with no path, query, or unsafe characters.".into());
    }

    let (host, port_opt) = match rest.rsplit_once(':') {
        Some((h, p)) => {
            let port = p
                .parse::<u16>()
                .ok()
                .filter(|&n| n >= 1)
                .ok_or_else(|| "Custom public URL contains an invalid port.".to_string())?;
            (h, Some(port))
        }
        None => (rest, None),
    };

    if host.is_empty()
        || host.len() > 253
        || !host.contains('.')
        || host.starts_with('.')
        || host.ends_with('.')
        || host.starts_with('-')
        || host.ends_with('-')
        || host.contains("..")
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
    {
        return Err("Custom public URL host must be a valid domain name.".into());
    }

    let lower_host = host.to_ascii_lowercase();
    match port_opt {
        Some(port) if port != 443 => Ok(format!("https://{lower_host}:{port}")),
        _ => Ok(format!("https://{lower_host}")),
    }
}

/// Strictly validate an incoming HTTP `Host` header before using it in any fallback origin.
pub fn validate_host_header(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 255 {
        return None;
    }
    if trimmed
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '@' | '?' | '#' | '"' | '\'' | '<' | '>'))
    {
        return None;
    }
    if let Some(after_open) = trimmed.strip_prefix('[') {
        let (ip, rest) = after_open.split_once(']')?;
        if ip.is_empty() || !ip.chars().all(|c| c.is_ascii_hexdigit() || c == ':') {
            return None;
        }
        if rest.is_empty() {
            return Some(format!("[{ip}]"));
        }
        let port_str = rest.strip_prefix(':')?;
        let port = port_str.parse::<u16>().ok().filter(|&p| p >= 1)?;
        return Some(format!("[{ip}]:{port}"));
    }

    let (host, port_opt) = match trimmed.rsplit_once(':') {
        Some((h, p)) => {
            if h.contains(':') {
                return None;
            }
            let port = p.parse::<u16>().ok().filter(|&n| n >= 1)?;
            (h, Some(port))
        }
        None => (trimmed, None),
    };

    if host.is_empty()
        || host.starts_with('.')
        || host.ends_with('.')
        || host.starts_with('-')
        || host.ends_with('-')
        || host.contains("..")
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
    {
        return None;
    }
    let lower = host.to_ascii_lowercase();
    match port_opt {
        Some(p) => Some(format!("{lower}:{p}")),
        None => Some(lower),
    }
}

/// Browser-facing POST routes (checkout, sandbox confirm) accept only JSON bodies. JSON is not a
/// CORS-safelisted content type, so a cross-site page cannot send it without a preflight, and the
/// server answers preflights without allowing anything (no `Access-Control-Allow-*` headers).
/// This also refuses the no-preflight "simple" requests (`text/plain`, form posts).
pub fn is_json_content_type(raw: Option<&str>) -> bool {
    let Some(value) = raw else {
        return false;
    };
    value.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json")
}

/// `scheme://authority` of a browser Origin (or one of our own origins), as a lowercase authority
/// with default ports dropped. `None` for anything that is not a bare http(s) origin.
fn origin_authority(raw: &str) -> Option<String> {
    let lower = raw.to_ascii_lowercase();
    let (rest, default_port) = if let Some(r) = lower.strip_prefix("https://") {
        (r, 443u16)
    } else if let Some(r) = lower.strip_prefix("http://") {
        (r, 80u16)
    } else {
        return None;
    };
    if rest.is_empty() || rest.contains(['/', '@', ' ', '\t']) {
        return None;
    }
    let authority = validate_host_header(rest)?;
    let default_suffix = format!(":{default_port}");
    Some(match authority.strip_suffix(&default_suffix) {
        Some(bare) if !bare.ends_with(':') => bare.to_string(),
        _ => authority,
    })
}

fn authority_is_ip_literal(authority: &str) -> bool {
    if authority.starts_with('[') {
        return true;
    }
    let host = authority.rsplit_once(':').map(|(h, _)| h).unwrap_or(authority);
    host.parse::<std::net::Ipv4Addr>().is_ok()
}

/// Same-origin gate for browser POSTs (checkout, sandbox confirm).
/// - No `Origin` header (curl, server-to-server): allowed — browsers always send Origin on POST.
/// - An Origin equal to one of this server's own origins (public origin, loopback names, LAN URL),
///   whatever Host a reverse proxy forwards: allowed.
/// - Otherwise allowed only when the Origin equals the request's Host AND that Host is an IP
///   literal (a second LAN interface). A hostname Host equal to the Origin is NOT enough: that is
///   exactly what a DNS-rebinding page produces.
pub fn is_allowed_request_origin(origin: Option<&str>, host: Option<&str>, own_origins: &[String]) -> bool {
    let Some(raw) = origin else {
        return true;
    };
    let Some(origin_auth) = origin_authority(raw) else {
        return false;
    };
    if own_origins
        .iter()
        .filter_map(|o| origin_authority(o))
        .any(|own| own == origin_auth)
    {
        return true;
    }
    match host.and_then(validate_host_header) {
        Some(host_auth) => host_auth == origin_auth && authority_is_ip_literal(&host_auth),
        None => false,
    }
}

/// Reject CRLF / NUL control characters in outbound gateway headers and stored secrets.
pub fn is_safe_header_secret(val: &str) -> bool {
    !val.chars().any(|c| matches!(c, '\r' | '\n' | '\0'))
}

/// Percent-decode a single query parameter value safely.
pub fn percent_decode_component(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                    continue;
                }
                out.push(b'%');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn parse_query_params(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let key = percent_decode_component(k);
        if !key.is_empty() && key.len() <= 64 {
            let val = percent_decode_component(v);
            if val.len() <= 256 {
                map.insert(key, val);
            }
        }
    }
    map
}

/// Strict deny-by-default route classifier for the embedded Commerce HTTP server.
pub fn classify_tunnel_route(
    method: &str,
    raw_path: &str,
    query: &str,
    default_slug: Option<&str>,
) -> TunnelRoute {
    // Hard-block null bytes, backslashes, or traversal attempts (raw or encoded)
    let lower_raw = raw_path.to_ascii_lowercase();
    if raw_path.contains('\0')
        || raw_path.contains('\\')
        || raw_path.contains("..")
        || lower_raw.contains("%2e")
        || lower_raw.contains("%2f")
        || lower_raw.contains("%5c")
    {
        return TunnelRoute::NotFound;
    }

    let trimmed = raw_path.trim_end_matches('/');
    let path = if trimmed.is_empty() { "/" } else { trimmed };
    let segs: Vec<&str> = path.trim_start_matches('/').split('/').filter(|s| !s.is_empty()).collect();

    if method == "OPTIONS" && segs.first() == Some(&"api") {
        return TunnelRoute::OptionsPreflight;
    }

    match (method, segs.as_slice()) {
        ("GET" | "HEAD", []) => {
            if let Some(slug) = default_slug.and_then(|s| validate_store_slug(s).ok()) {
                TunnelRoute::StorefrontHtml { slug }
            } else {
                TunnelRoute::Health
            }
        }
        ("GET" | "HEAD", ["health"]) | ("GET" | "HEAD", ["api", "health"]) => TunnelRoute::Health,
        ("GET" | "HEAD", ["s", slug])
        | ("GET" | "HEAD", [slug, "storefront", "merchandise"])
        | ("GET" | "HEAD", [slug, "storefront"]) => match validate_store_slug(slug) {
            Ok(clean) => TunnelRoute::StorefrontHtml { slug: clean },
            Err(_) => TunnelRoute::NotFound,
        },
        ("GET", ["api", "stores", slug, "catalog"]) => match validate_store_slug(slug) {
            Ok(clean) => TunnelRoute::CatalogJson { slug: clean },
            Err(_) => TunnelRoute::NotFound,
        },
        ("POST", ["api", "stores", slug, "checkout"]) => match validate_store_slug(slug) {
            Ok(clean) => TunnelRoute::CheckoutCreate { slug: clean },
            Err(_) => TunnelRoute::NotFound,
        },
        ("POST", ["api", "stores", slug, "confirm-local"]) => match validate_store_slug(slug) {
            Ok(clean) => TunnelRoute::CheckoutConfirmLocal { slug: clean },
            Err(_) => TunnelRoute::NotFound,
        },
        ("GET", ["checkout", "review"]) => {
            let params = parse_query_params(query);
            let order_id = params.get("order").cloned().unwrap_or_default();
            let token = params.get("token").cloned().unwrap_or_default();
            if is_safe_id(&order_id) && token.len() >= 16 && token.len() <= 128 {
                TunnelRoute::CheckoutReview { order_id, token }
            } else {
                TunnelRoute::NotFound
            }
        }
        ("GET", ["checkout", "success"]) => {
            let params = parse_query_params(query);
            let order_id = params.get("order").cloned().unwrap_or_default();
            TunnelRoute::CheckoutReturn {
                paid: true,
                order_id: if is_safe_id(&order_id) { order_id } else { String::new() },
            }
        }
        ("GET", ["checkout", "cancel"]) => {
            let params = parse_query_params(query);
            let order_id = params.get("order").cloned().unwrap_or_default();
            TunnelRoute::CheckoutReturn {
                paid: false,
                order_id: if is_safe_id(&order_id) { order_id } else { String::new() },
            }
        }
        ("POST", ["api", "webhooks", rail])
            if matches!(*rail, "stripe" | "square" | "paypal") =>
        {
            TunnelRoute::Webhook {
                rail: (*rail).to_string(),
            }
        }
        ("GET" | "HEAD", [slug])
            if !matches!(*slug, "api" | "checkout" | "health" | "favicon.ico" | "robots.txt") =>
        {
            match validate_store_slug(slug) {
                Ok(clean) => TunnelRoute::StorefrontHtml { slug: clean },
                Err(_) => TunnelRoute::NotFound,
            }
        }
        _ => TunnelRoute::NotFound,
    }
}

pub fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
}

/// Parse HTTP/1.1 request head with strict header size, Content-Length, Chunked TE,
/// and RFC 9112 CL+TE smuggling validation.
pub fn parse_http_head(raw: &[u8]) -> Result<ParsedHttpHead, String> {
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "Incomplete HTTP header block.".to_string())?;
    if header_end > MAX_HTTP_HEADER_BYTES {
        return Err("HTTP header block exceeds maximum allowed size.".into());
    }
    let head_str = std::str::from_utf8(&raw[..header_end])
        .map_err(|_| "HTTP headers must be valid UTF-8.".to_string())?;
    if head_str.contains('\0') {
        return Err("Null byte rejected in HTTP header.".into());
    }

    let mut lines = head_str.split("\r\n");
    let req_line = lines
        .next()
        .ok_or_else(|| "Missing HTTP request line.".to_string())?;
    let mut parts = req_line.split(' ');
    let method = parts
        .next()
        .ok_or_else(|| "Missing HTTP method.".to_string())?
        .to_string();
    let target = parts
        .next()
        .ok_or_else(|| "Missing HTTP target.".to_string())?;
    let version = parts
        .next()
        .ok_or_else(|| "Missing HTTP version.".to_string())?;
    if parts.next().is_some() || (!version.starts_with("HTTP/1.")) {
        return Err("Malformed HTTP/1.x request line.".into());
    }
    if !matches!(method.as_str(), "GET" | "POST" | "OPTIONS" | "HEAD") {
        return Err(format!("Unsupported HTTP method '{}'.", method));
    }

    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let mut headers = HashMap::new();
    let mut content_length: Option<usize> = None;
    let mut transfer_encoding_seen = false;
    let mut chunked = false;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let (k, v) = line
            .split_once(':')
            .ok_or_else(|| "Malformed HTTP header line.".to_string())?;
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim().to_string();
        if key == "content-length" {
            if val.is_empty() || !val.bytes().all(|b| b.is_ascii_digit()) {
                return Err("Invalid Content-Length header.".into());
            }
            let parsed = val
                .parse::<usize>()
                .map_err(|_| "Invalid Content-Length header.".to_string())?;
            if parsed > MAX_HTTP_BODY_BYTES {
                return Err(format!(
                    "Request body exceeds maximum size ({MAX_HTTP_BODY_BYTES} bytes)."
                ));
            }
            if let Some(prev) = content_length {
                if prev != parsed {
                    return Err("Conflicting duplicate Content-Length headers rejected.".into());
                }
            }
            content_length = Some(parsed);
        } else if key == "transfer-encoding" {
            if transfer_encoding_seen {
                return Err("Duplicate Transfer-Encoding headers rejected.".into());
            }
            transfer_encoding_seen = true;
            let codings: Vec<String> = val
                .split(',')
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect();
            if codings.len() == 1 && codings[0] == "chunked" {
                chunked = true;
            } else {
                return Err("Unsupported Transfer-Encoding value; only 'chunked' is accepted.".into());
            }
        }
        headers.insert(key, val);
    }

    if transfer_encoding_seen && content_length.is_some() {
        return Err("Conflicting Transfer-Encoding and Content-Length headers rejected.".into());
    }

    Ok(ParsedHttpHead {
        method,
        path: path.to_string(),
        query: query.to_string(),
        headers,
        content_length: content_length.unwrap_or(0),
        chunked,
        body_start: header_end + 4,
    })
}

/// Strictly decode RFC 9112 `Transfer-Encoding: chunked` body with bounded output size.
/// Returns `Ok(Incomplete)` if more wire bytes are needed, `Ok(Complete)` when finished,
/// or `Err` on malformed framing or size overflow.
pub fn decode_chunked_body(raw: &[u8], max_bytes: usize) -> Result<ChunkDecodeState, String> {
    const MAX_CHUNK_LINE_BYTES: usize = 128;
    const MAX_TRAILER_BYTES: usize = 4096;

    let mut out = Vec::new();
    let mut cursor = 0usize;

    loop {
        let rest = &raw[cursor..];
        let Some(line_end_rel) = rest.windows(2).position(|w| w == b"\r\n") else {
            if rest.len() > MAX_CHUNK_LINE_BYTES {
                return Err("Malformed chunked framing: chunk size line too long.".into());
            }
            return Ok(ChunkDecodeState::Incomplete);
        };
        if line_end_rel > MAX_CHUNK_LINE_BYTES {
            return Err("Malformed chunked framing: chunk size line too long.".into());
        }

        let size_line = std::str::from_utf8(&rest[..line_end_rel])
            .map_err(|_| "Malformed chunked framing: non-UTF8 chunk size line.".to_string())?;
        // Strip optional RFC 9112 chunk extensions (`;ext=val`)
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        if hex_part.is_empty()
            || hex_part.len() > 8
            || !hex_part.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err("Malformed chunked framing: invalid hex chunk size.".into());
        }
        let chunk_size = usize::from_str_radix(hex_part, 16)
            .map_err(|_| "Malformed chunked framing: chunk size overflow.".to_string())?;

        let data_start = cursor + line_end_rel + 2;

        if chunk_size == 0 {
            let after_zero = &raw[data_start..];
            if after_zero.len() < 2 {
                return Ok(ChunkDecodeState::Incomplete);
            }
            if after_zero.starts_with(b"\r\n") {
                return Ok(ChunkDecodeState::Complete {
                    body: out,
                    consumed: data_start + 2,
                });
            }
            // Trailer section terminated by empty line `\r\n\r\n`
            if let Some(end_rel) = after_zero.windows(4).position(|w| w == b"\r\n\r\n") {
                if end_rel > MAX_TRAILER_BYTES {
                    return Err("Chunked trailer section exceeds maximum size.".into());
                }
                return Ok(ChunkDecodeState::Complete {
                    body: out,
                    consumed: data_start + end_rel + 4,
                });
            }
            if after_zero.len() > MAX_TRAILER_BYTES {
                return Err("Chunked trailer section exceeds maximum size.".into());
            }
            return Ok(ChunkDecodeState::Incomplete);
        }

        let new_total = out
            .len()
            .checked_add(chunk_size)
            .ok_or_else(|| "Chunked request body exceeds maximum allowed size.".to_string())?;
        if new_total > max_bytes {
            return Err(format!(
                "Chunked request body exceeds maximum allowed size ({max_bytes} bytes)."
            ));
        }

        let Some(data_end) = data_start.checked_add(chunk_size) else {
            return Err("Chunked framing offset overflow.".into());
        };
        let Some(next_cursor) = data_end.checked_add(2) else {
            return Err("Chunked framing offset overflow.".into());
        };

        if raw.len() < next_cursor {
            return Ok(ChunkDecodeState::Incomplete);
        }
        if &raw[data_end..next_cursor] != b"\r\n" {
            return Err("Malformed chunked framing: missing CRLF after chunk payload.".into());
        }

        out.extend_from_slice(&raw[data_start..data_end]);
        cursor = next_cursor;
    }
}

/// Pure RFC 2104 HMAC-SHA256 using `sha2::Sha256`.
pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let digest = Sha256::digest(key);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut o_key_pad = [0x5cu8; BLOCK_SIZE];
    let mut i_key_pad = [0x36u8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        o_key_pad[i] ^= key_block[i];
        i_key_pad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(i_key_pad);
    inner.update(msg);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(o_key_pad);
    outer.update(inner_hash);
    let outer_hash = outer.finalize();

    let mut out = [0u8; 32];
    out.copy_from_slice(&outer_hash);
    out
}

/// Constant-time byte slice comparison (prevents timing side-channels on HMAC signatures).
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

pub fn hex_decode(hex: &str) -> Option<Vec<u8>> {
    let clean = hex.trim();
    if clean.is_empty() || clean.len() % 2 != 0 {
        return None;
    }
    let bytes = clean.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for chunk in bytes.chunks_exact(2) {
        let hi = hex_nibble(chunk[0])?;
        let lo = hex_nibble(chunk[1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

/// Verify Stripe `Stripe-Signature` header (`t=<ts>,v1=<hex>`) over raw bytes with 5-minute replay tolerance.
pub fn verify_stripe_signature_bytes(
    secret: &str,
    raw_body: &[u8],
    sig_header: &str,
    now_unix_secs: i64,
) -> Result<(), String> {
    if secret.trim().is_empty() {
        return Err("Stripe webhook secret is not configured.".into());
    }
    let mut timestamp: Option<i64> = None;
    let mut v1_sigs: Vec<Vec<u8>> = Vec::new();
    for part in sig_header.split(',') {
        let Some((k, v)) = part.trim().split_once('=') else {
            continue;
        };
        match k.trim() {
            "t" => {
                timestamp = v.trim().parse::<i64>().ok();
            }
            "v1" => {
                if let Some(decoded) = hex_decode(v) {
                    v1_sigs.push(decoded);
                }
            }
            _ => {}
        }
    }
    let ts = timestamp.ok_or_else(|| "Missing Stripe signature timestamp.".to_string())?;
    if v1_sigs.is_empty() {
        return Err("Missing Stripe v1 signature.".into());
    }
    if (now_unix_secs - ts).abs() > STRIPE_TIMESTAMP_TOLERANCE_SECS {
        return Err("Stripe webhook timestamp outside replay tolerance window.".into());
    }
    let prefix = format!("{ts}.");
    let mut signed_payload = Vec::with_capacity(prefix.len() + raw_body.len());
    signed_payload.extend_from_slice(prefix.as_bytes());
    signed_payload.extend_from_slice(raw_body);
    let expected = hmac_sha256(secret.as_bytes(), &signed_payload);
    if v1_sigs.iter().any(|sig| constant_time_eq(sig, &expected)) {
        Ok(())
    } else {
        Err("Stripe webhook HMAC-SHA256 verification failed.".into())
    }
}

/// Verify Stripe `Stripe-Signature` header (`t=<ts>,v1=<hex>`) with 5-minute replay tolerance.
pub fn verify_stripe_signature(
    secret: &str,
    raw_body: &str,
    sig_header: &str,
    now_unix_secs: i64,
) -> Result<(), String> {
    verify_stripe_signature_bytes(secret, raw_body.as_bytes(), sig_header, now_unix_secs)
}

/// Verify Square `x-square-hmacsha256-signature` header (`Base64(HMAC-SHA256(key, url + body))`) over raw bytes.
pub fn verify_square_signature_bytes(
    signature_key: &str,
    notification_url: &str,
    raw_body: &[u8],
    sig_header_b64: &str,
) -> Result<(), String> {
    if signature_key.trim().is_empty() {
        return Err("Square webhook signature key is not configured.".into());
    }
    let provided = BASE64_STD
        .decode(sig_header_b64.trim())
        .map_err(|_| "Malformed Base64 Square signature header.".to_string())?;
    let mut payload = Vec::with_capacity(notification_url.len() + raw_body.len());
    payload.extend_from_slice(notification_url.as_bytes());
    payload.extend_from_slice(raw_body);
    let expected = hmac_sha256(signature_key.as_bytes(), &payload);
    if constant_time_eq(&provided, &expected) {
        Ok(())
    } else {
        Err("Square webhook HMAC-SHA256 verification failed.".into())
    }
}

/// Verify Square `x-square-hmacsha256-signature` header (`Base64(HMAC-SHA256(key, url + body))`).
pub fn verify_square_signature(
    signature_key: &str,
    notification_url: &str,
    raw_body: &str,
    sig_header_b64: &str,
) -> Result<(), String> {
    verify_square_signature_bytes(signature_key, notification_url, raw_body.as_bytes(), sig_header_b64)
}

fn parse_usd_decimal_to_cents(raw: &str) -> Option<i64> {
    let clean = raw.trim();
    if clean.is_empty() || clean.starts_with('-') {
        return None;
    }
    let val = clean.parse::<f64>().ok()?;
    if !val.is_finite() || val < 0.0 || val > 10_000_000.0 {
        return None;
    }
    Some((val * 100.0).round() as i64)
}

/// Enforce the strict paid-event allowlist across Stripe and Square webhooks.
/// Non-paid events (`expired`, `payment_failed`, `refunded`, `dispute`, unpaid sessions, pending Square payments)
/// return `Ok(WebhookEventAction::Ignore)` and must NEVER mark an order paid.
///
/// There is deliberately no event-age window. Stripe re-signs every delivery attempt (its
/// signature timestamp is checked in `verify_stripe_signature_bytes`), but Square keeps the
/// original `created_at` and redelivers failed webhooks for up to 72 h, so an age window would
/// reject the retry that delivers a real payment after the PC or tunnel was down. Replays are
/// stopped by the signature plus the bounded event-id dedup, and a replay after dedup eviction is
/// harmless: `decide_mark_paid` never changes an order that is already paid.
pub fn classify_webhook_event(rail: &str, evt: &serde_json::Value) -> Result<WebhookEventAction, String> {
    match rail {
        "stripe" => {
            let event_id = evt
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let evt_type = evt.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let payment_status = evt
                .pointer("/data/object/payment_status")
                .and_then(|v| v.as_str())
                .unwrap_or("");

            let is_paid_event = (evt_type == "checkout.session.completed" && payment_status == "paid")
                || evt_type == "checkout.session.async_payment_succeeded";

            if !is_paid_event {
                return Ok(WebhookEventAction::Ignore {
                    event_id,
                    reason: format!(
                        "Ignored non-paid Stripe event (type='{evt_type}', payment_status='{payment_status}')."
                    ),
                });
            }

            let matched_order_id = evt
                .pointer("/data/object/client_reference_id")
                .or_else(|| evt.pointer("/data/object/metadata/orderId"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let amount_cents = evt
                .pointer("/data/object/amount_total")
                .and_then(|v| v.as_i64());
            let gateway_ref = json_str(evt, "/data/object/id");

            Ok(WebhookEventAction::MarkPaid {
                event_id,
                matched_order_id,
                gateway_ref,
                amount_cents,
            })
        }
        "square" => {
            let event_id = evt
                .get("event_id")
                .or_else(|| evt.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let evt_type = evt.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let pay_status = evt
                .pointer("/data/object/payment/status")
                .and_then(|v| v.as_str())
                .unwrap_or("");

            let is_paid_event = matches!(evt_type, "payment.updated" | "payment.created")
                && pay_status == "COMPLETED";

            if !is_paid_event {
                return Ok(WebhookEventAction::Ignore {
                    event_id,
                    reason: format!(
                        "Ignored non-completed Square event (type='{evt_type}', status='{pay_status}')."
                    ),
                });
            }

            // Our own order id only arrives as `reference_id` when Square echoes it on the payment.
            // `payment.order_id` is SQUARE's order id (from the payment link we created), never ours:
            // it is matched against the `gateway_ref` we stored at checkout, not against our ids.
            let matched_order_id = json_str(evt, "/data/object/payment/reference_id");
            let gateway_ref = json_str(evt, "/data/object/payment/order_id");
            let amount_cents = evt
                .pointer("/data/object/payment/amount_money/amount")
                .and_then(|v| v.as_i64());

            Ok(WebhookEventAction::MarkPaid {
                event_id,
                matched_order_id,
                gateway_ref,
                amount_cents,
            })
        }
        "paypal" => {
            let event_id = evt
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let evt_type = evt.get("event_type").and_then(|v| v.as_str()).unwrap_or("");

            if evt_type != "PAYMENT.CAPTURE.COMPLETED" {
                return Ok(WebhookEventAction::Ignore {
                    event_id,
                    reason: format!("Ignored non-capture PayPal event (event_type='{evt_type}')."),
                });
            }

            let matched_order_id = evt
                .pointer("/resource/custom_id")
                .or_else(|| evt.pointer("/resource/invoice_id"))
                .or_else(|| evt.pointer("/data/object/client_reference_id"))
                .or_else(|| evt.get("orderId"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let amount_cents = evt
                .pointer("/resource/amount/value")
                .and_then(|v| v.as_str())
                .and_then(parse_usd_decimal_to_cents);

            Ok(WebhookEventAction::MarkPaid {
                event_id,
                matched_order_id,
                gateway_ref: String::new(),
                amount_cents,
            })
        }
        other => Err(format!("Unsupported webhook rail '{other}'.")),
    }
}

fn json_str(evt: &serde_json::Value, pointer: &str) -> String {
    evt.pointer(pointer)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string()
}

/// The fields of a stored order that a verified webhook may be matched against.
#[derive(Debug, Clone, Copy)]
pub struct WebhookOrderRef<'a> {
    pub id: &'a str,
    pub rail: &'a str,
    /// The gateway's own id for this checkout (Stripe session id, Square order id), stored when
    /// the hosted checkout was created. Empty when no gateway session exists.
    pub gateway_ref: &'a str,
}

/// Find the stored order a verified paid webhook belongs to.
/// 1. Our own order id (Stripe `client_reference_id`, Square `reference_id`) wins.
/// 2. Otherwise the gateway's id is matched against the `gateway_ref` we stored, on the same rail.
///    A gateway id is never compared with our order ids.
pub fn find_webhook_order(orders: &[WebhookOrderRef<'_>], rail: &str, our_order_id: &str, gateway_ref: &str) -> Option<usize> {
    let our = our_order_id.trim();
    if !our.is_empty() {
        if let Some(idx) = orders.iter().position(|o| o.id == our) {
            return Some(idx);
        }
    }
    let gw = gateway_ref.trim();
    if gw.is_empty() {
        return None;
    }
    orders
        .iter()
        .position(|o| o.rail == rail && !o.gateway_ref.is_empty() && o.gateway_ref == gw)
}

/// What a verified paid webhook may do to the order it matched.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarkPaidDecision {
    /// The order is already paid: nothing changes (replays, second events for the same payment).
    AlreadyPaid,
    /// The reported amount is below the authoritative order total: the order is left unpaid.
    Underpaid { reason: String },
    /// Mark the order paid.
    Apply,
}

pub const PAID_ORDER_STATUS: &str = "PAID_WEBHOOK_VERIFIED";

pub fn decide_mark_paid(current_status: &str, expected_gross_cents: i64, paid_amount_cents: Option<i64>) -> MarkPaidDecision {
    if current_status == PAID_ORDER_STATUS {
        return MarkPaidDecision::AlreadyPaid;
    }
    if let Some(paid) = paid_amount_cents {
        if paid < expected_gross_cents {
            return MarkPaidDecision::Underpaid {
                reason: format!("Paid amount ({paid}) is below authoritative order total ({expected_gross_cents})."),
            };
        }
    }
    MarkPaidDecision::Apply
}

// ── I2 / N2: abuse limits (rate limit, order-queue eviction, connection admission) ──────────

/// Checkout creation: a burst of 10, then 10 per minute, per client.
pub const CHECKOUT_RATE_BURST: u32 = 10;
pub const CHECKOUT_RATE_PER_MINUTE: u32 = 10;
/// Sandbox confirm: a burst of 5, then 5 per minute, per client.
pub const CONFIRM_RATE_BURST: u32 = 5;
pub const CONFIRM_RATE_PER_MINUTE: u32 = 5;
/// Distinct clients tracked per limiter (memory bound).
pub const RATE_LIMIT_MAX_CLIENTS: usize = 4096;
/// Sandbox test orders waiting to sync. They carry no money, so the bound is small and separate.
pub const MAX_PENDING_SANDBOX_ORDERS: usize = 25;
/// Concurrent connections one LAN client may hold, plus how many more may wait for a slot.
pub const MAX_CONNS_PER_IP: usize = 8;
pub const MAX_QUEUED_CONNS_PER_IP: usize = 24;
/// Request headers must arrive within this many seconds of a connection being served.
pub const HEADER_READ_TIMEOUT_SECS: u64 = 5;

/// Per-client token bucket. `check` returns `Err(retry_after_secs)` when the client is over its
/// rate. The table never holds more than `max_keys` clients: refilled (idle) buckets are dropped
/// first, then the least recently seen one.
#[derive(Debug)]
pub struct RateLimiter {
    capacity: f64,
    refill_per_ms: f64,
    max_keys: usize,
    buckets: HashMap<String, (f64, u64)>,
}

impl RateLimiter {
    pub fn new(burst: u32, per_minute: u32, max_keys: usize) -> Self {
        Self {
            capacity: f64::from(burst.max(1)),
            refill_per_ms: f64::from(per_minute.max(1)) / 60_000.0,
            max_keys: max_keys.max(1),
            buckets: HashMap::new(),
        }
    }

    pub fn tracked_keys(&self) -> usize {
        self.buckets.len()
    }

    fn refilled(&self, tokens: f64, last_ms: u64, now_ms: u64) -> f64 {
        let elapsed = now_ms.saturating_sub(last_ms) as f64;
        (tokens + elapsed * self.refill_per_ms).min(self.capacity)
    }

    pub fn check(&mut self, key: &str, now_ms: u64) -> Result<(), u64> {
        if !self.buckets.contains_key(key) && self.buckets.len() >= self.max_keys {
            let cap = self.capacity;
            let full: Vec<String> = self
                .buckets
                .iter()
                .filter(|(_, (t, last))| self.refilled(*t, *last, now_ms) >= cap)
                .map(|(k, _)| k.clone())
                .collect();
            for k in full {
                self.buckets.remove(&k);
            }
            while self.buckets.len() >= self.max_keys {
                let oldest = self
                    .buckets
                    .iter()
                    .min_by_key(|(_, (_, last))| *last)
                    .map(|(k, _)| k.clone());
                match oldest {
                    Some(k) => {
                        self.buckets.remove(&k);
                    }
                    None => break,
                }
            }
        }
        let (tokens, last) = self.buckets.get(key).copied().unwrap_or((self.capacity, now_ms));
        let available = self.refilled(tokens, last, now_ms);
        if available >= 1.0 {
            self.buckets.insert(key.to_string(), (available - 1.0, now_ms));
            Ok(())
        } else {
            self.buckets.insert(key.to_string(), (available, now_ms));
            let wait_ms = ((1.0 - available) / self.refill_per_ms).ceil() as u64;
            Err(wait_ms.div_ceil(1000).max(1))
        }
    }
}

/// The key a request is rate-limited under. Forwarded-client headers are trusted ONLY from a
/// loopback peer — cloudflared or the merchant's own reverse proxy, which carry every public buyer
/// over loopback. `CF-Connecting-IP` (set by Cloudflare's edge) wins; otherwise the LAST
/// `X-Forwarded-For` hop (the one the local proxy appended). A LAN peer is keyed by its own address.
pub fn rate_limit_client_key(peer: std::net::IpAddr, headers: &HashMap<String, String>) -> String {
    if peer.is_loopback() {
        let parsed = |v: &str| v.trim().parse::<std::net::IpAddr>().ok();
        if let Some(ip) = headers.get("cf-connecting-ip").and_then(|v| parsed(v)) {
            return ip.to_string();
        }
        if let Some(ip) = headers
            .get("x-forwarded-for")
            .and_then(|v| v.rsplit(',').next())
            .and_then(parsed)
        {
            return ip.to_string();
        }
    }
    peer.to_string()
}

/// What the order-queue eviction looks at.
#[derive(Debug, Clone, Copy)]
pub struct OrderSlotView<'a> {
    pub synced: bool,
    pub status: &'a str,
    pub payment_mode: &'a str,
}

/// Pick the order to drop when the in-memory queue is full, oldest first within each class:
/// 1. already synced into Commerce Studio;
/// 2. unpaid review-page orders (no gateway session, so they can never be paid);
/// 3. unsynced sandbox test orders (no payment taken);
/// 4. unpaid gateway sessions.
/// A paid order that has not synced yet is NEVER chosen: `None` means refuse new checkouts.
pub fn choose_order_to_evict(orders: &[OrderSlotView<'_>]) -> Option<usize> {
    let classes: [&dyn Fn(&OrderSlotView<'_>) -> bool; 4] = [
        &|o| o.synced,
        &|o| o.status == "AWAITING_PAYMENT" && o.payment_mode != "live_gateway",
        &|o| o.payment_mode == "local_sandbox_test" && o.status != PAID_ORDER_STATUS,
        &|o| o.status == "AWAITING_PAYMENT",
    ];
    classes.iter().find_map(|class| orders.iter().position(|o| class(o)))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnAdmission {
    Admit,
    Reject,
}

/// `in_flight_for_ip` counts this client's served AND waiting connections. Loopback peers are
/// cloudflared or the merchant's own reverse proxy (all public buyers share that address, and both
/// buffer request headers), so they are bounded only by the server-wide caps.
pub fn conn_admission(in_flight_for_ip: usize, is_loopback: bool) -> ConnAdmission {
    if is_loopback || in_flight_for_ip < MAX_CONNS_PER_IP + MAX_QUEUED_CONNS_PER_IP {
        ConnAdmission::Admit
    } else {
        ConnAdmission::Reject
    }
}

/// Escape untrusted text safely for HTML responses (receipts / review pages).
pub fn escape_html_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for c in input.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn store_slug_validation_enforces_strict_dns_label_shape() {
        assert_eq!(validate_store_slug("neon-aether-9").unwrap(), "neon-aether-9");
        assert!(validate_store_slug("").is_err());
        assert!(validate_store_slug("-bad").is_err());
        assert!(validate_store_slug("bad-").is_err());
        assert!(validate_store_slug("BadUpper").is_err());
        assert!(validate_store_slug("../etc").is_err());
        assert!(validate_store_slug("a/b").is_err());
    }

    #[test]
    fn airgap_blocks_external_cloudflare_tunnels_but_allows_local_mode() {
        assert_eq!(
            validate_tunnel_launch("local", true, None).unwrap(),
            TunnelMode::LocalOnly
        );
        assert!(validate_tunnel_launch("quick", true, None).is_err());
        assert!(validate_tunnel_launch("named", true, Some("a".repeat(48).as_str())).is_err());
        assert_eq!(
            validate_tunnel_launch("quick", false, None).unwrap(),
            TunnelMode::QuickCloudflare
        );
        assert_eq!(
            validate_tunnel_launch("named", false, Some("eyJhIjoiMSIsInQiOiIyIiwicyI6IjMifQ==")).unwrap(),
            TunnelMode::NamedCloudflare
        );
        assert!(validate_tunnel_launch("named", false, Some("--inject-flag")).is_err());
    }

    #[test]
    fn quick_tunnel_url_extractor_accepts_only_authentic_trycloudflare_hosts() {
        let log = "2026-11-24T08:00:00Z INF |  https://crimson-nebula-alpha-9.trycloudflare.com  |";
        assert_eq!(
            extract_quick_tunnel_url(log).as_deref(),
            Some("https://crimson-nebula-alpha-9.trycloudflare.com")
        );
        assert_eq!(
            extract_quick_tunnel_url("https://evil.trycloudflare.com.attacker.io"),
            None
        );
        assert_eq!(
            extract_quick_tunnel_url("http://insecure.trycloudflare.com"),
            None
        );
        assert_eq!(
            extract_quick_tunnel_url("https://sub.nested.trycloudflare.com"),
            None
        );
    }

    #[test]
    fn route_classifier_blocks_traversal_and_maps_commerce_endpoints() {
        assert_eq!(
            classify_tunnel_route("GET", "/s/neon-drop", "", None),
            TunnelRoute::StorefrontHtml { slug: "neon-drop".into() }
        );
        assert_eq!(
            classify_tunnel_route("GET", "/neon-drop/storefront/merchandise", "", None),
            TunnelRoute::StorefrontHtml { slug: "neon-drop".into() }
        );
        assert_eq!(
            classify_tunnel_route("POST", "/api/stores/neon-drop/checkout", "", None),
            TunnelRoute::CheckoutCreate { slug: "neon-drop".into() }
        );
        assert_eq!(
            classify_tunnel_route("POST", "/api/webhooks/stripe", "", None),
            TunnelRoute::Webhook { rail: "stripe".into() }
        );
        assert_eq!(
            classify_tunnel_route("GET", "/../etc/passwd", "", Some("neon-drop")),
            TunnelRoute::NotFound
        );
        assert_eq!(
            classify_tunnel_route("GET", "/%2e%2e/.env", "", Some("neon-drop")),
            TunnelRoute::NotFound
        );
        assert_eq!(
            classify_tunnel_route("POST", "/api/webhooks/unknown", "", None),
            TunnelRoute::NotFound
        );
    }

    #[test]
    fn http_head_parser_enforces_limits_and_blocks_smuggling() {
        let ok = b"POST /api/stores/demo/checkout HTTP/1.1\r\nHost: localhost\r\nContent-Length: 12\r\n\r\n{\"items\":[]}";
        let parsed = parse_http_head(ok).unwrap();
        assert_eq!(parsed.method, "POST");
        assert_eq!(parsed.path, "/api/stores/demo/checkout");
        assert_eq!(parsed.content_length, 12);

        let huge = b"POST /api/stores/demo/checkout HTTP/1.1\r\nContent-Length: 99999999\r\n\r\n";
        assert!(parse_http_head(huge).is_err());

        let smuggled = b"POST /api/stores/demo/checkout HTTP/1.1\r\nContent-Length: 4\r\nContent-Length: 10\r\n\r\n";
        assert!(parse_http_head(smuggled).is_err());
    }

    #[test]
    fn stripe_and_square_hmac_sha256_verifiers_enforce_cryptographic_authenticity() {
        let now = 1_795_500_000i64;
        let secret = "whsec_test_sovereign_secret_99";
        let body = r#"{"id":"evt_1","type":"checkout.session.completed"}"#;
        let mac = hmac_sha256(secret.as_bytes(), format!("{now}.{body}").as_bytes());
        let header = format!("t={now},v1={}", hex_encode(&mac));

        assert!(verify_stripe_signature(secret, body, &header, now + 5).is_ok());
        // Replay outside 300s tolerance must fail
        assert!(verify_stripe_signature(secret, body, &header, now + 600).is_err());
        // Tampered body must fail
        assert!(verify_stripe_signature(secret, "{\"tampered\":true}", &header, now + 5).is_err());

        // Square signature test
        let sq_key = "sq_sig_key_abc";
        let url = "https://shop.trycloudflare.com/api/webhooks/square";
        let sq_mac = hmac_sha256(sq_key.as_bytes(), format!("{url}{body}").as_bytes());
        let sq_header = BASE64_STD.encode(sq_mac);
        assert!(verify_square_signature(sq_key, url, body, &sq_header).is_ok());
        assert!(verify_square_signature(sq_key, url, body, "AAAA").is_err());
    }

    #[test]
    fn payment_gateway_allowlist_blocks_ssrf_and_non_https() {
        assert!(allowed_payment_gateway_url("https://api.stripe.com/v1/checkout/sessions"));
        assert!(allowed_payment_gateway_url("https://connect.squareup.com/v2/online-checkout/payment-links"));
        assert!(!allowed_payment_gateway_url("http://api.stripe.com/v1/checkout/sessions"));
        assert!(!allowed_payment_gateway_url("https://169.254.169.254/latest/meta-data"));
        assert!(!allowed_payment_gateway_url("https://api.stripe.com@evil.com/steal"));
    }
}
