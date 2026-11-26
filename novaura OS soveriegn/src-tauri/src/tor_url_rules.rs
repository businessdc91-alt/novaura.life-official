//! The pure URL logic behind Tor tabs. A Tor tab's iframe loads
//! `http://torweb.localhost/<token>/<scheme>/<host[:port]>/<path>?<query>`; this maps
//! that back to the real URL, refuses targets that would reach this PC or its network,
//! checks v3 onion checksums, and groups hosts into first-party sites.
//! Tauri-free, so `pure-tests` can run it.

use sha3::{Digest, Sha3_256};
use std::net::{Ipv4Addr, Ipv6Addr};

/// The origin every Tor tab frame is served from.
pub const TORWEB_ORIGIN: &str = "http://torweb.localhost";

/// Whether a frame is the tab's top document or a nested one (`<token>.n`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameRole {
    Top,
    Nested,
}

/// A torweb path mapped back to the real URL it stands for.
#[derive(Debug, Clone, PartialEq)]
pub struct TorwebTarget {
    pub token: String,
    pub role: FrameRole,
    pub url: url::Url,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TorwebParseError {
    /// The first path segment is not a tab token.
    BadToken,
    /// A valid token, but the rest is not a mappable http(s) target.
    NotATarget,
    /// The target is a local, private or invalid-onion address. The text is internal.
    Refused(String),
}

/// A tab token: exactly 32 lowercase hex characters.
pub fn valid_token(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_onion(host: &str) -> bool {
    host.to_ascii_lowercase().trim_end_matches('.').ends_with(".onion")
}

/// RFC 4648 base32, lowercase, no padding.
fn base32_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 5 / 8);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in s.bytes() {
        let v = match c {
            b'a'..=b'z' => c - b'a',
            b'2'..=b'7' => c - b'2' + 26,
            _ => return None,
        } as u32;
        acc = (acc << 5) | v;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// A v3 onion host (any subdomains allowed): the last two labels are
/// `<56 base32 chars>.onion`, decoding to pubkey(32) | checksum(2) | version(1) = 3,
/// with checksum = SHA3-256(".onion checksum" || pubkey || 0x03)[..2].
pub fn is_valid_v3_onion_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let mut labels = host.trim_end_matches('.').rsplit('.');
    if labels.next() != Some("onion") {
        return false;
    }
    let Some(addr) = labels.next() else { return false };
    if addr.len() != 56 {
        return false;
    }
    let Some(bytes) = base32_decode(addr) else { return false };
    if bytes.len() != 35 || bytes[34] != 3 {
        return false;
    }
    let mut h = Sha3_256::new();
    h.update(b".onion checksum");
    h.update(&bytes[..32]);
    h.update([3u8]);
    h.finalize()[..2] == bytes[32..34]
}

fn refused_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 0
        || o[0] == 10
        || o[0] == 127
        || (o[0] == 169 && o[1] == 254)
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 100 && (64..=127).contains(&o[1]))
}

fn refused_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return refused_v4(v4);
    }
    let s = ip.segments();
    ip.is_unspecified() || ip.is_loopback() || (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80
}

/// `Some(reason)` when a Tor tab must not reach this host: local names, private or
/// loopback addresses, or an onion whose checksum fails.
pub fn is_refused_host(host: &str) -> Option<String> {
    let h = host.to_ascii_lowercase();
    let h = h.trim_end_matches('.');
    let bare = h.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<Ipv4Addr>() {
        return refused_v4(ip).then(|| "local or private IPv4 address".to_string());
    }
    if let Ok(ip) = bare.parse::<Ipv6Addr>() {
        return refused_v6(ip).then(|| "local or private IPv6 address".to_string());
    }
    if h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") {
        return Some("local host name".to_string());
    }
    if is_onion(h) && !is_valid_v3_onion_host(h) {
        return Some("invalid onion address (bad checksum or not a v3 address)".to_string());
    }
    None
}

/// What both directions require of a target: http(s), no userinfo, a host, and not a
/// refused host. Shared so `from_torweb` never yields what `to_torweb` would refuse.
fn check_target(url: &url::Url) -> Result<(), TorwebParseError> {
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
        return Err(TorwebParseError::NotATarget);
    }
    let host = url.host_str().ok_or(TorwebParseError::NotATarget)?;
    match is_refused_host(host) {
        Some(reason) => Err(TorwebParseError::Refused(reason)),
        None => Ok(()),
    }
}

/// The torweb URL for `target`, or `None` when it can't be mapped: not http(s), has
/// userinfo, no host, or a refused host. Path and query are copied as they are; the
/// fragment is dropped and default ports are omitted.
pub fn to_torweb(token: &str, role: FrameRole, target: &url::Url) -> Option<String> {
    if !valid_token(token) || check_target(target).is_err() {
        return None;
    }
    let host = target.host_str()?;
    let suffix = if role == FrameRole::Nested { ".n" } else { "" };
    let mut out = format!("{TORWEB_ORIGIN}/{token}{suffix}/{}/{host}", target.scheme());
    if let Some(p) = target.port() {
        out.push_str(&format!(":{p}"));
    }
    out.push_str(target.path());
    if let Some(q) = target.query() {
        out.push('?');
        out.push_str(q);
    }
    Some(out)
}

/// Maps the path-and-query after the torweb origin (it starts with `/`) back to the real URL.
pub fn from_torweb(path_and_query: &str) -> Result<TorwebTarget, TorwebParseError> {
    // Url::parse silently strips tab/LF/CR, which can turn a harmless-looking authority
    // into one with userinfo, so no control characters or spaces are accepted at all.
    if path_and_query.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err(TorwebParseError::NotATarget);
    }
    let (path, query) = match path_and_query.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path_and_query, None),
    };
    let rest = path.strip_prefix('/').ok_or(TorwebParseError::BadToken)?;
    let mut parts = rest.splitn(3, '/');
    let seg = parts.next().unwrap_or("");
    let (token, role) = match seg.strip_suffix(".n") {
        Some(t) => (t, FrameRole::Nested),
        None => (seg, FrameRole::Top),
    };
    if !valid_token(token) {
        return Err(TorwebParseError::BadToken);
    }
    let scheme = parts.next().unwrap_or("");
    if !matches!(scheme, "http" | "https") {
        return Err(TorwebParseError::NotATarget);
    }
    let after = parts.next().unwrap_or("");
    let (authority, tail) = match after.find('/') {
        Some(i) => after.split_at(i),
        None => (after, "/"),
    };
    if authority.is_empty() || authority.contains(['@', '\\', '#', '?']) {
        return Err(TorwebParseError::NotATarget);
    }
    let mut full = format!("{scheme}://{authority}{tail}");
    if let Some(q) = query {
        full.push('?');
        full.push_str(q);
    }
    let url = url::Url::parse(&full).map_err(|_| TorwebParseError::NotATarget)?;
    check_target(&url)?;
    Ok(TorwebTarget { token: token.to_string(), role, url })
}

/// The site a host belongs to for first-party isolation: its registrable domain (public
/// suffix list), the host itself for an IP literal, or `<56 chars>.onion` for an onion.
pub fn first_party_site(host: &str) -> String {
    let h = host.to_ascii_lowercase();
    let h = h.trim_end_matches('.');
    let bare = h.trim_start_matches('[').trim_end_matches(']');
    if bare.parse::<Ipv4Addr>().is_ok() || bare.parse::<Ipv6Addr>().is_ok() {
        return h.to_string();
    }
    if is_onion(h) {
        let labels: Vec<&str> = h.split('.').collect();
        return labels[labels.len().saturating_sub(2)..].join(".");
    }
    psl::domain_str(h).unwrap_or(h).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    const TOK: &str = "0123456789abcdef0123456789abcdef";
    const TOR_NEW: &str = "2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion";
    const TOR_CORRUPT: &str = "2gzyxa5ihm7nsggfxnu52r2n5264tzriikrq5sm7a5slro6ip66ddlid.onion";
    const DDG: &str = "duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion";
    const AHMIA: &str = "juhanurmihxlp77nkq76byazcldy2hlmovfu2epvl5ankdibsot4csyd.onion";
    #[test] fn onion_checksum_accepts_official_addresses() { for h in [TOR_NEW, DDG, AHMIA, &format!("www.{TOR_NEW}")] { assert!(is_valid_v3_onion_host(h), "{h}"); } }
    #[test] fn onion_checksum_rejects_corrupted_directory_entry() {
        assert!(!is_valid_v3_onion_host(TOR_CORRUPT)); assert!(!is_valid_v3_onion_host("expyuzz4wqqyqhjn.onion"));
        assert!(is_refused_host(TOR_CORRUPT).is_some());
    }
    #[test] fn torweb_round_trip() {
        for (target, mapped) in [
            ("https://example.com", "http://torweb.localhost/0123456789abcdef0123456789abcdef/https/example.com/"),
            ("https://example.com:8443/a/b?x=1&y=%20#frag", "http://torweb.localhost/0123456789abcdef0123456789abcdef/https/example.com:8443/a/b?x=1&y=%20"),
            ("http://[2001:db8::1]:8080/p", "http://torweb.localhost/0123456789abcdef0123456789abcdef/http/[2001:db8::1]:8080/p"),
            ("https://example.com:443/", "http://torweb.localhost/0123456789abcdef0123456789abcdef/https/example.com/"),
        ] {
            let u = url::Url::parse(target).unwrap();
            assert_eq!(to_torweb(TOK, FrameRole::Top, &u).as_deref(), Some(mapped));
            let back = from_torweb(&mapped["http://torweb.localhost".len()..]).unwrap();
            assert_eq!((back.token.as_str(), back.role), (TOK, FrameRole::Top));
            let mut want = u.clone(); want.set_fragment(None);
            assert_eq!(back.url, want);
        }
    }
    #[test] fn nested_role_uses_n_suffix() {
        let s = to_torweb(TOK, FrameRole::Nested, &url::Url::parse("https://a.example/x").unwrap()).unwrap();
        assert!(s.contains(&format!("/{TOK}.n/https/a.example/x")));
        assert_eq!(from_torweb(&s["http://torweb.localhost".len()..]).unwrap().role, FrameRole::Nested);
    }
    #[test] fn refuses_local_and_private_targets() {
        for t in ["http://localhost/", "http://torweb.localhost/x", "http://127.0.0.1/", "http://10.0.0.5/", "http://172.16.0.1/",
                  "http://192.168.1.1/", "http://[::1]/", "http://169.254.1.1/", "http://0.0.0.0/", "http://[fc00::1]/", "http://printer.local/"] {
            let u = url::Url::parse(t).unwrap();
            assert_eq!(to_torweb(TOK, FrameRole::Top, &u), None, "{t}");
            let path = format!("/{TOK}/http/{}{}", u.host_str().unwrap(), u.path());
            assert!(matches!(from_torweb(&path), Err(TorwebParseError::Refused(_))), "{t}");
        }
    }
    #[test] fn rejects_bad_tokens_and_non_targets() {
        assert_eq!(from_torweb("/nottoken/https/a.com/"), Err(TorwebParseError::BadToken));
        assert_eq!(from_torweb("/about?x=1"), Err(TorwebParseError::BadToken));
        for p in [format!("/{TOK}/about"), format!("/{TOK}/ftp/a.com/"), format!("/{TOK}/https/")] {
            assert_eq!(from_torweb(&p), Err(TorwebParseError::NotATarget), "{p}");
        }
    }
    #[test] fn control_chars_and_userinfo_are_not_targets() {
        for p in [
            format!("/{TOK}/https/\t/user:pw@example.com/"),
            format!("/{TOK}/https/\n/paypal.com@example.com/x"),
            format!("/{TOK}/https/\r\n/paypal.com@example.com/x"),
            format!("/{TOK}/https/example.com/a b"),
            format!("/{TOK}/https/example.com/a\u{7f}b"),
        ] {
            assert_eq!(from_torweb(&p), Err(TorwebParseError::NotATarget), "{p:?}");
        }
    }
    #[test] fn non_http_schemes_are_not_mapped() {
        for t in ["javascript:alert(1)", "data:text/html,x", "mailto:a@b.c", "ipc://localhost/x", "file:///C:/x", "https://user:pw@a.example/"] {
            assert_eq!(to_torweb(TOK, FrameRole::Top, &url::Url::parse(t).unwrap()), None, "{t}");
        }
    }
    #[test] fn first_party_site_groups_subdomains() {
        assert_eq!(first_party_site("www.bbc.co.uk"), "bbc.co.uk");
        assert_eq!(first_party_site("a.b.example.com"), "example.com");
        assert_eq!(first_party_site(&format!("x.{TOR_NEW}")), TOR_NEW);
        assert_eq!(first_party_site("93.184.216.34"), "93.184.216.34");
    }
}
