//! Tauri-free security rules for Sovereign Agency native channel relay and
//! sandboxed executable test-driving. Compiled both by the main app crate and
//! by `novaura-pure-tests`.

use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

pub const ALLOWED_CHANNEL_HOSTS: &[&str] = &[
    "api.x.com",
    "api.twitter.com",
    "discord.com",
    "hooks.slack.com",
    "slack.com",
    "api.telegram.org",
    "api.resend.com",
    "api.sendgrid.com",
    "api.github.com",
    "graph.facebook.com",
    "oauth.reddit.com",
    "api.linkedin.com",
    "api.stripe.com",
];

const FORBIDDEN_CHANNEL_HEADERS: &[&str] = &[
    "host",
    "cookie",
    "set-cookie",
    "transfer-encoding",
    "content-length",
    "proxy-authorization",
    "proxy-connection",
    "connection",
    "upgrade",
    "te",
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "expect",
];

pub const MAX_AGENCY_HEADERS: usize = 64;
pub const MAX_AGENCY_BODY_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_TEST_DRIVE_EXE_BYTES: u64 = 128 * 1024 * 1024;
pub const MAX_TEST_DRIVE_ARGS: usize = 16;
pub const MAX_TEST_DRIVE_ARG_LEN: usize = 256;

fn is_numeric_or_obfuscated_ip(host: &str) -> bool {
    if host.contains('[') || host.contains(']') || host.contains(':') {
        return true;
    }
    if host.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    // Single-label decimal (e.g. 2130706433) or hex (e.g. 0x7f000001) or octal (017700000001)
    if !host.contains('.') {
        if host.bytes().all(|b| b.is_ascii_digit()) {
            return true;
        }
        if let Some(hex) = host.strip_prefix("0x") {
            if !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return true;
            }
        }
    }
    // Dotted IPv4 variants including octal/hex/decimal octets (e.g. 0177.0.0.1, 0x7f.0.0.1, 127.1)
    let labels: Vec<&str> = host.split('.').collect();
    if !labels.is_empty()
        && labels.iter().all(|lbl| {
            !lbl.is_empty()
                && (lbl.bytes().all(|b| b.is_ascii_digit())
                    || lbl
                        .strip_prefix("0x")
                        .is_some_and(|h| !h.is_empty() && h.bytes().all(|b| b.is_ascii_hexdigit())))
        })
    {
        return true;
    }
    false
}

fn is_forbidden_internal_host(host: &str) -> bool {
    host == "localhost"
        || host.ends_with(".localhost")
        || host == "localdomain"
        || host.ends_with(".localdomain")
        || host == "local"
        || host.ends_with(".local")
        || host == "internal"
        || host.ends_with(".internal")
        || host == "arpa"
        || host.ends_with(".arpa")
}

fn is_non_public_ipv4(v4: std::net::Ipv4Addr) -> bool {
    let o = v4.octets();
    v4.is_unspecified()
        || o[0] == 0
        || v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || (o[0] == 100 && (o[1] & 0b1100_0000) == 64)
        || v4.is_broadcast()
        || v4.is_multicast()
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
        || o[0] >= 240
}

fn is_non_public_ipv6(v6: std::net::Ipv6Addr) -> bool {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return is_non_public_ipv4(mapped);
    }
    let segs = v6.segments();
    if segs[0] == 0
        && segs[1] == 0
        && segs[2] == 0
        && segs[3] == 0
        && segs[4] == 0
        && segs[5] == 0
        && !v6.is_unspecified()
        && !v6.is_loopback()
    {
        if let Some(compat) = v6.to_ipv4() {
            return is_non_public_ipv4(compat);
        }
    }
    v6.is_unspecified()
        || v6.is_loopback()
        || v6.is_multicast()
        || (segs[0] & 0xfe00) == 0xfc00
        || (segs[0] & 0xffc0) == 0xfe80
}

/// Returns true for any unspecified, loopback, private, link-local, CGNAT,
/// broadcast, multicast, benchmark, reserved, ULA, or non-public IPv4-mapped IPv6 address.
pub fn is_non_public_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => is_non_public_ipv4(v4),
        std::net::IpAddr::V6(v6) => is_non_public_ipv6(v6),
    }
}

/// Redacts `/bot<token>` segments (e.g. Telegram Bot API tokens) and `?query`
/// parameters from error strings before returning them across IPC/UI.
pub fn redact_url_secrets(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    let bytes = s.as_bytes();
    while i < bytes.len() {
        if s[i..].starts_with("/bot") {
            let after = i + 4;
            let mut end = after;
            while end < bytes.len() {
                let b = bytes[end];
                if b.is_ascii_whitespace()
                    || matches!(b, b'/' | b'?' | b'#' | b'"' | b'\'' | b')' | b']' | b'>')
                {
                    break;
                }
                end += 1;
            }
            if end > after {
                out.push_str("/bot[REDACTED]");
                i = end;
                continue;
            }
        }
        if bytes[i] == b'?' {
            let after = i + 1;
            let mut end = after;
            while end < bytes.len() {
                let b = bytes[end];
                if b.is_ascii_whitespace()
                    || matches!(b, b'#' | b'"' | b'\'' | b')' | b']' | b'>')
                {
                    break;
                }
                end += 1;
            }
            if end > after {
                out.push_str("?[REDACTED]");
                i = end;
                continue;
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_valid_public_fqdn(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 || !host.is_ascii() {
        return false;
    }
    if host.starts_with('.') || host.ends_with('.') || host.contains("..") {
        return false;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    for label in &labels {
        if label.is_empty() || label.len() > 63 {
            return false;
        }
        let bytes = label.as_bytes();
        if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
            return false;
        }
        if !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
        {
            return false;
        }
    }
    let tld = labels[labels.len() - 1];
    tld.len() >= 2 && tld.bytes().all(|b| b.is_ascii_alphabetic())
}

/// Validates an outbound agency channel URL against SSRF, scheme/authority
/// smuggling, and the channel host allowlist (or strict public FQDN rules when
/// `allow_custom_webhook` is true). Returns the normalized lowercase host.
pub fn validate_channel_url(url: &str, allow_custom_webhook: bool) -> Result<String, String> {
    let Some(rest) = url.strip_prefix("https://") else {
        return Err("Channel URL must start with lowercase https://.".into());
    };
    if url
        .chars()
        .any(|c| c.is_whitespace() || c == '"' || c == '\'' || c == '\\' || c.is_ascii_control())
    {
        return Err("Channel URL contains disallowed whitespace, quotes, backslashes, or control characters.".into());
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("Channel URL is missing a host.".into());
    }
    if authority.contains('@') {
        return Err("Channel URL authority must not contain userinfo (@).".into());
    }
    if authority.contains(':') {
        return Err("Channel URL authority must not specify an explicit port (:).".into());
    }
    if authority.contains('[') || authority.contains(']') {
        return Err("Channel URL must not use bracketed IPv6 literals.".into());
    }
    if !authority.is_ascii() {
        return Err("Channel URL host must be ASCII.".into());
    }

    let host = authority.to_ascii_lowercase();
    if host.starts_with('.') || host.ends_with('.') || host.contains("..") {
        return Err("Channel URL host is malformed.".into());
    }
    if is_forbidden_internal_host(&host) {
        return Err(format!("Blocked internal/reserved host: {host}"));
    }
    if is_numeric_or_obfuscated_ip(&host) {
        return Err(format!("Blocked IP literal or obfuscated numeric host: {host}"));
    }

    if ALLOWED_CHANNEL_HOSTS.contains(&host.as_str()) {
        return Ok(host);
    }
    if allow_custom_webhook {
        if is_valid_public_fqdn(&host) {
            return Ok(host);
        }
        return Err(format!("Custom webhook host is not a valid public FQDN: {host}"));
    }
    Err(format!("Channel host is not in the allowlist: {host}"))
}

pub fn is_forbidden_channel_header(name: &str) -> bool {
    FORBIDDEN_CHANNEL_HEADERS.contains(&name.to_ascii_lowercase().as_str())
}

fn valid_header_name(name: &str) -> bool {
    (1..=64).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn valid_header_value(value: &str) -> bool {
    value.len() <= 8192
        && !value
            .chars()
            .any(|c| c == '\r' || c == '\n' || c == '\0' || (c.is_ascii_control() && c != '\t'))
}

/// Quote a value for a curl `--config` stdin stream ("..." with backslash escapes).
pub fn config_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Validates request headers and optional body, returning a quoted curl `--config`
/// stdin payload so secrets and JSON bodies never appear in process arguments.
pub fn build_agency_curl_config(
    headers: &[(String, String)],
    body: Option<&str>,
) -> Result<String, String> {
    if headers.len() > MAX_AGENCY_HEADERS {
        return Err(format!("Too many request headers (max {MAX_AGENCY_HEADERS})."));
    }
    let mut config = String::new();
    for (name, value) in headers {
        if is_forbidden_channel_header(name) {
            return Err(format!("Forbidden header: {name}"));
        }
        if !valid_header_name(name) || !valid_header_value(value) {
            return Err(format!("Invalid header: {name}"));
        }
        config.push_str(&format!(
            "header = {}\n",
            config_quote(&format!("{name}: {value}"))
        ));
    }
    if let Some(body) = body {
        if body.starts_with('@') {
            return Err("Request body cannot start with '@'.".into());
        }
        if body.contains('\0') {
            return Err("Request body cannot contain NUL bytes.".into());
        }
        if body.len() > MAX_AGENCY_BODY_BYTES {
            return Err(format!(
                "Request body exceeds maximum size of {} bytes.",
                MAX_AGENCY_BODY_BYTES
            ));
        }
        config.push_str(&format!("data-binary = {}\n", config_quote(body)));
    }
    Ok(config)
}

pub fn compute_sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// Constant-time comparison of two 64-character lowercase hex SHA-256 strings.
pub fn constant_time_hex_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != 64 || bb.len() != 64 {
        return false;
    }
    let mut diff: u8 = 0;
    for i in 0..64 {
        let x = ab[i];
        let y = bb[i];
        let valid_x = u8::from(matches!(x, b'0'..=b'9' | b'a'..=b'f'));
        let valid_y = u8::from(matches!(y, b'0'..=b'9' | b'a'..=b'f'));
        let valid = valid_x & valid_y;
        diff |= (x ^ y) | (valid ^ 1);
    }
    diff == 0
}

pub fn sanitize_agency_slug(slug: &str) -> Result<String, String> {
    if slug.is_empty() || slug.len() > 64 {
        return Err("Project slug must be 1..=64 characters.".into());
    }
    if slug.starts_with('.') || slug.starts_with('-') {
        return Err("Project slug cannot start with '.' or '-'.".into());
    }
    if slug.contains("..") || slug.contains('/') || slug.contains('\\') {
        return Err("Project slug contains forbidden path separators or '..'.".into());
    }
    if !slug
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("Project slug may only contain [a-zA-Z0-9_-].".into());
    }
    Ok(slug.to_string())
}

fn compute_file_sha256_hex_bounded(path: &Path, max_bytes: u64) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|e| format!("Failed reading executable metadata: {e}"))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file.".into());
    }
    if meta.len() > max_bytes {
        return Err(format!(
            "Executable size ({} bytes) exceeds maximum {} bytes.",
            meta.len(),
            max_bytes
        ));
    }
    let mut file = fs::File::open(path).map_err(|e| format!("Failed opening executable: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut total: u64 = 0;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Failed reading executable bytes: {e}"))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > max_bytes {
            return Err("Executable grew beyond maximum allowed size while hashing.".into());
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

/// Validates that `exe_path` resides inside `<temp_dir>/novaura-cybeni-native/<clean_slug>`,
/// is a regular `.exe` file (on Windows), is within the size budget, and matches
/// `expected_sha256` in constant time.
pub fn validate_test_drive_exe_path(
    exe_path: &str,
    slug: &str,
    expected_sha256: &str,
) -> Result<PathBuf, String> {
    let clean_slug = sanitize_agency_slug(slug)?;
    if exe_path.is_empty() || exe_path.contains('\0') {
        return Err("Executable path is empty or contains NUL bytes.".into());
    }
    let expected_trim = expected_sha256.trim();
    if expected_trim.len() != 64 || !expected_trim.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("expected_sha256 must be exactly 64 hex characters.".into());
    }
    let expected_lower = expected_trim.to_ascii_lowercase();

    let base_root = std::env::temp_dir()
        .join("novaura-cybeni-native")
        .join(&clean_slug);
    if !base_root.is_dir() {
        return Err(format!(
            "Sandbox build directory does not exist for slug '{clean_slug}'."
        ));
    }
    let canon_root = fs::canonicalize(&base_root)
        .map_err(|e| format!("Failed canonicalizing build directory: {e}"))?;
    let canon_exe = fs::canonicalize(Path::new(exe_path))
        .map_err(|e| format!("Failed canonicalizing executable path: {e}"))?;

    if !canon_exe.starts_with(&canon_root) {
        return Err("Executable path escapes the sandboxed Cybeni build directory.".into());
    }
    if !canon_exe.is_file() {
        return Err("Executable path does not refer to a regular file.".into());
    }

    #[cfg(windows)]
    {
        let has_exe_ext = canon_exe
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("exe"));
        if !has_exe_ext {
            return Err("Test-drive target on Windows must have a .exe extension.".into());
        }
    }

    let actual_sha256 = compute_file_sha256_hex_bounded(&canon_exe, MAX_TEST_DRIVE_EXE_BYTES)?;
    if !constant_time_hex_eq(&actual_sha256, &expected_lower) {
        return Err("Executable SHA-256 verification failed: binary does not match expected build hash.".into());
    }
    Ok(canon_exe)
}

pub fn sanitize_test_drive_args(args: &[String]) -> Result<Vec<String>, String> {
    if args.len() > MAX_TEST_DRIVE_ARGS {
        return Err(format!(
            "Too many test-drive arguments (max {MAX_TEST_DRIVE_ARGS})."
        ));
    }
    let mut out = Vec::with_capacity(args.len());
    for arg in args {
        if arg.contains('\0') {
            return Err("Test-drive argument contains NUL byte.".into());
        }
        if arg.chars().count() > MAX_TEST_DRIVE_ARG_LEN || arg.len() > MAX_TEST_DRIVE_ARG_LEN * 4 {
            return Err(format!(
                "Test-drive argument exceeds maximum length of {MAX_TEST_DRIVE_ARG_LEN} characters."
            ));
        }
        out.push(arg.clone());
    }
    Ok(out)
}

pub fn clamp_test_drive_timeout_ms(ms: Option<u64>) -> u64 {
    ms.unwrap_or(8_000).clamp(500, 30_000)
}
