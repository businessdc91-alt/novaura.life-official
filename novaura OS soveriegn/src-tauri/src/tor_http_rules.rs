//! The pure HTTP logic behind Tor tabs: every outgoing request's headers are rebuilt from
//! scratch (nothing from WebView2 is forwarded), responses keep only an allowlist of
//! headers, every frame response carries the Tor CSP, redirects are resolved and checked,
//! bodies are decoded within a bound, and in-tab notices are built from escaped text.
//! Tauri-free, so `pure-tests` can run it.

use crate::tor_url_rules::{first_party_site, is_refused_host};
use std::io::Read;

/// Every Sovereign user sends the same identity, with nothing about the machine.
pub const TOR_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; rv:140.0) Gecko/20100101 Firefox/140.0";
pub const TOR_ACCEPT_LANGUAGE: &str = "en-US,en;q=0.5";
const TOR_ACCEPT_ENCODING: &str = "gzip, deflate, br";

/// The CSP on every torweb response. Explicit hosts, because the frame's origin is opaque
/// and `'self'` would not match.
pub const TORWEB_CSP: &str = "default-src 'none'; script-src 'none'; connect-src 'none'; img-src http://torweb.localhost data:; style-src http://torweb.localhost 'unsafe-inline'; font-src http://torweb.localhost data:; media-src http://torweb.localhost; frame-src http://torweb.localhost; form-action http://torweb.localhost; base-uri 'none'; object-src 'none'; sandbox allow-forms";

/// Body bounds, compressed or decoded.
pub const DOCUMENT_LIMIT: usize = 32 << 20;
pub const SUBRESOURCE_LIMIT: usize = 64 << 20;
pub const RESEARCH_LIMIT: usize = 16 << 20;

/// At most this many content codings are undone (curl's limit too, CVE-2022-32206):
/// every layer may inflate up to the bound, so an unlimited chain is unlimited work.
const MAX_ENCODINGS: usize = 5;

/// What the frame asked for, which picks the `Accept` value and how the body is handled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dest {
    Document,
    Style,
    Image,
    Font,
    Media,
    Other,
}

/// `Sec-Fetch-Dest` decides when WebView2 sends it; otherwise the first `Accept` type does.
pub fn dest_of(sec_fetch_dest: Option<&str>, accept: Option<&str>) -> Dest {
    if let Some(d) = sec_fetch_dest.map(str::trim).filter(|d| !d.is_empty()) {
        return match d.to_ascii_lowercase().as_str() {
            "document" | "iframe" | "frame" => Dest::Document,
            "style" => Dest::Style,
            "image" => Dest::Image,
            "font" => Dest::Font,
            "audio" | "video" | "track" => Dest::Media,
            _ => Dest::Other,
        };
    }
    let first = accept.and_then(|a| a.split([',', ';']).next()).unwrap_or("").trim().to_ascii_lowercase();
    match first.as_str() {
        "text/html" | "application/xhtml+xml" => Dest::Document,
        "text/css" => Dest::Style,
        t if t.starts_with("image/") => Dest::Image,
        _ => Dest::Other,
    }
}

fn accept_for(dest: Dest) -> &'static str {
    match dest {
        Dest::Document => "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        Dest::Image => "image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5",
        Dest::Style => "text/css,*/*;q=0.1",
        Dest::Font | Dest::Media | Dest::Other => "*/*",
    }
}

/// A header value with no control characters (tab allowed), so it can't split or smuggle headers.
fn clean(v: &str) -> bool {
    !v.bytes().any(|b| (b < 0x20 && b != b'\t') || b == 0x7f)
}

fn same_site(a: &url::Url, b: &url::Url) -> bool {
    match (a.host_str(), b.host_str()) {
        (Some(x), Some(y)) => first_party_site(x) == first_party_site(y),
        _ => false,
    }
}

/// The complete header set for a request to `target`, in Firefox's order. Nothing comes
/// from WebView2: `referer` is the mapped-back page URL, `cookie` comes from the tab's jar,
/// and `content_type` is the form's (POST only). `Referer` is sent only within the same
/// site and never from https to plain http; POST sends `Origin` (same-site, else `null`).
pub fn build_request_headers(
    target: &url::Url,
    dest: Dest,
    method: &str,
    referer: Option<&url::Url>,
    cookie: Option<&str>,
    content_type: Option<&str>,
) -> Vec<(String, String)> {
    let mut h: Vec<(String, String)> = Vec::with_capacity(11);
    let mut add = |k: &str, v: &str| h.push((k.to_string(), v.to_string()));
    let host = target.host_str().unwrap_or("");
    match target.port() {
        Some(p) => add("Host", &format!("{host}:{p}")),
        None => add("Host", host),
    }
    add("User-Agent", TOR_USER_AGENT);
    add("Accept", accept_for(dest));
    add("Accept-Language", TOR_ACCEPT_LANGUAGE);
    add("Accept-Encoding", TOR_ACCEPT_ENCODING);
    let same_site_referer = referer.filter(|r| same_site(r, target));
    if method.eq_ignore_ascii_case("POST") {
        if let Some(ct) = content_type.filter(|c| !c.is_empty() && clean(c)) {
            add("Content-Type", ct);
        }
        let origin = same_site_referer.map_or_else(|| "null".to_string(), |r| r.origin().ascii_serialization());
        add("Origin", &origin);
    }
    add("Connection", "keep-alive");
    // An https page's path and query would cross the exit in the clear on plain http.
    if let Some(r) = same_site_referer.filter(|r| !(r.scheme() == "https" && target.scheme() == "http")) {
        let mut r = r.clone();
        r.set_fragment(None);
        let _ = r.set_username("");
        let _ = r.set_password(None);
        add("Referer", r.as_str());
    }
    if let Some(c) = cookie.filter(|c| !c.is_empty() && clean(c)) {
        add("Cookie", c);
    }
    if dest == Dest::Document {
        add("Upgrade-Insecure-Requests", "1");
    }
    h
}

/// How a response body is handled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Rewritten as a Tor page and served as `text/html` (SVG documents included).
    Html,
    /// Rewritten as a stylesheet.
    Css,
    /// Served as it is (with the frame headers).
    Passthrough,
    /// Not shown in the tab: a download notice instead.
    File,
}

/// RFC 9110 `token`: one or more tchars.
fn is_token(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// The MIME essence (`type/subtype`, lowercase), or `""` when missing or unknown. A comma
/// means several types, and WebView2 would render the last valid one (Fetch's "extract a
/// MIME type"). Before the `;`, only exactly `token "/" token` counts: Chromium ends the
/// type at whitespace or `(`, so `image/svg+xml (x)` would render as SVG.
fn mime_essence(content_type: Option<&str>) -> String {
    let Some(c) = content_type.filter(|c| !c.contains(',')) else { return String::new() };
    let essence = c.split(';').next().unwrap_or("").trim_matches([' ', '\t']).to_ascii_lowercase();
    match essence.split_once('/') {
        Some((t, s)) if is_token(t) && is_token(s) => essence,
        _ => String::new(),
    }
}

/// A Document with no or an unknown type is rewritten, never passed through raw: the
/// rewriter is what removes what CSP doesn't cover (`<link rel=preconnect>` and the like).
/// Other dests can't become documents, so an unknown type there is passed through.
pub fn classify(dest: Dest, content_type: Option<&str>, content_disposition: Option<&str>) -> Kind {
    let mime = mime_essence(content_type);
    let attachment = content_disposition
        .and_then(|d| d.split(';').next())
        .is_some_and(|t| t.trim().eq_ignore_ascii_case("attachment"));
    if dest == Dest::Document && attachment {
        return Kind::File;
    }
    if mime == "text/css" {
        return Kind::Css;
    }
    if dest != Dest::Document {
        return Kind::Passthrough;
    }
    match mime.as_str() {
        // An SVG document is live markup that can hold XHTML elements, so it is rewritten too.
        "" | "text/html" | "application/xhtml+xml" | "image/svg+xml" => Kind::Html,
        "text/plain" => Kind::Passthrough,
        m if m.starts_with("image/") => Kind::Passthrough,
        _ => Kind::File,
    }
}

/// A response's headers after filtering. `headers` is all that may reach the frame;
/// the rest is for the session logic.
#[derive(Debug, Clone, PartialEq)]
pub struct FilteredResponse {
    pub set_cookies: Vec<String>,
    /// The site set a Strict-Transport-Security policy (over https, with a positive max-age).
    pub hsts: bool,
    pub location: Option<String>,
    pub content_type: Option<String>,
    pub headers: Vec<(String, String)>,
}

/// RFC 6797: the header needs a `max-age`, and `max-age=0` removes the policy.
fn hsts_sets_policy(value: &str) -> bool {
    value.split(';').any(|d| {
        let (name, v) = d.split_once('=').unwrap_or((d, ""));
        let v = v.trim().trim_matches('"');
        name.trim().eq_ignore_ascii_case("max-age")
            && !v.is_empty()
            && v.bytes().all(|b| b.is_ascii_digit())
            && v.bytes().any(|b| b != b'0')
    })
}

/// Only `Content-Type` and `Content-Language` pass through (the first of each, canonical
/// names, control-character-free; a Content-Type that lists several types or isn't
/// `type/subtype` is dropped). The site's CSP, X-Frame-Options, Alt-Svc, Link, HSTS, CORS and everything else
/// are dropped. HSTS counts only over https, and only the first such header is read
/// (RFC 6797 §8.1).
pub fn filter_response_headers(raw: &[(String, String)], is_https: bool) -> FilteredResponse {
    let first = |name: &str| raw.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.trim());
    let passed = |name: &str| first(name).filter(|v| !v.is_empty() && clean(v)).map(str::to_string);
    let content_type = passed("content-type").filter(|v| !mime_essence(Some(v)).is_empty());
    let mut headers = Vec::new();
    if let Some(ct) = &content_type {
        headers.push(("Content-Type".to_string(), ct.clone()));
    }
    if let Some(cl) = passed("content-language") {
        headers.push(("Content-Language".to_string(), cl));
    }
    FilteredResponse {
        set_cookies: raw
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case("set-cookie"))
            .map(|(_, v)| v.trim().to_string())
            .collect(),
        hsts: is_https && first("strict-transport-security").is_some_and(hsts_sets_policy),
        location: first("location").map(str::to_string),
        content_type,
        headers,
    }
}

/// Exactly the headers of every torweb frame response.
pub fn frame_headers(content_type: &str) -> Vec<(String, String)> {
    [
        ("Content-Type", content_type),
        ("Content-Security-Policy", TORWEB_CSP),
        ("Cache-Control", "no-store"),
        ("X-Content-Type-Options", "nosniff"),
        ("Referrer-Policy", "unsafe-url"),
        ("X-DNS-Prefetch-Control", "off"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect()
}

#[derive(Debug, Clone, PartialEq)]
pub enum RedirectOutcome {
    Follow(url::Url),
    /// https → plain http on the same site: the tab asks before following.
    DowngradeToHttp(url::Url),
    /// Unparseable, not http(s), userinfo, no host, or a host a Tor tab may not reach.
    Invalid,
}

pub fn resolve_redirect(from: &url::Url, location: &str) -> RedirectOutcome {
    let Ok(to) = from.join(location.trim()) else { return RedirectOutcome::Invalid };
    if !matches!(to.scheme(), "http" | "https") || !to.username().is_empty() || to.password().is_some() {
        return RedirectOutcome::Invalid;
    }
    let Some(host) = to.host_str() else { return RedirectOutcome::Invalid };
    if is_refused_host(host).is_some() {
        return RedirectOutcome::Invalid;
    }
    if from.scheme() == "https" && to.scheme() == "http" && same_site(from, &to) {
        RedirectOutcome::DowngradeToHttp(to)
    } else {
        RedirectOutcome::Follow(to)
    }
}

#[derive(Debug, PartialEq)]
pub enum BodyError {
    TooLarge,
    Corrupt(String),
}

fn corrupt(e: std::io::Error) -> BodyError {
    BodyError::Corrupt(e.to_string())
}

/// Reads `r` to the end, or `TooLarge` past `limit`. The reader is wrapped in
/// `take(limit + 1)`, so a decoder is never driven past the bound, and the buffer's
/// capacity never exceeds `limit`.
fn read_bounded(r: impl Read, limit: usize) -> Result<Vec<u8>, BodyError> {
    let mut r = r.take((limit as u64).saturating_add(1));
    let mut out: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 16 << 10];
    loop {
        let n = match r.read(&mut chunk) {
            Ok(0) => return Ok(out),
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(corrupt(e)),
        };
        if n > limit - out.len() {
            return Err(BodyError::TooLarge);
        }
        if out.capacity() - out.len() < n {
            let want = out.capacity().saturating_mul(2).max(out.len() + n).min(limit);
            out.reserve_exact(want - out.len());
        }
        out.extend_from_slice(&chunk[..n]);
    }
}

/// zlib framing (RFC 1950): deflate method, a window ≤ 32 KiB, and a valid header check.
fn is_zlib(d: &[u8]) -> bool {
    d.len() >= 2 && d[0] & 0x0f == 8 && d[0] >> 4 <= 7 && (u16::from(d[0]) << 8 | u16::from(d[1])) % 31 == 0
}

fn decode_one(encoding: &str, data: &[u8], limit: usize) -> Result<Vec<u8>, BodyError> {
    match encoding {
        "gzip" | "x-gzip" => read_bounded(flate2::read::GzDecoder::new(data), limit),
        // "deflate" means zlib-wrapped, but many servers send raw deflate.
        "deflate" if is_zlib(data) => read_bounded(flate2::read::ZlibDecoder::new(data), limit),
        "deflate" => read_bounded(flate2::read::DeflateDecoder::new(data), limit),
        "br" => {
            // WBITS 0x11 marks large-window brotli, which RFC 7932 decoders reject and
            // brotli-decompressor accepts: its window (up to 1 GiB) could outgrow the bound.
            if data.first().is_some_and(|b| b & 0x7f == 0x11) {
                return Err(BodyError::Corrupt("large-window brotli is not HTTP brotli".to_string()));
            }
            read_bounded(brotli::Decompressor::new(data, 4096), limit)
        }
        other => Err(BodyError::Corrupt(format!("unsupported content encoding: {other}"))),
    }
}

/// Undoes `Content-Encoding` (layered codings right to left). Every layer's output, and an
/// unencoded body, is bounded by `limit`; past it the result is `TooLarge`.
pub fn decode_body(content_encoding: Option<&str>, body: Vec<u8>, limit: usize) -> Result<Vec<u8>, BodyError> {
    let encodings: Vec<String> = content_encoding
        .unwrap_or("")
        .split(',')
        .map(|e| e.trim().to_ascii_lowercase())
        .filter(|e| !e.is_empty() && e != "identity")
        .collect();
    if encodings.len() > MAX_ENCODINGS {
        return Err(BodyError::Corrupt(format!("more than {MAX_ENCODINGS} content encodings")));
    }
    // An empty body (204, or a server that labels nothing as gzip) decodes to nothing.
    if encodings.is_empty() || body.is_empty() {
        return if body.len() > limit { Err(BodyError::TooLarge) } else { Ok(body) };
    }
    let mut data = body;
    for encoding in encodings.iter().rev() {
        data = decode_one(encoding, &data, limit)?;
    }
    Ok(data)
}

fn escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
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

const INFO_STYLE: &str = "body{margin:0;background:#fff;color:#1f2328;font:16px/1.5 system-ui,sans-serif}main{max-width:40rem;margin:12vh auto 0;padding:0 16px}h1{font-size:1.4rem;line-height:1.3;margin:0 0 .5rem}p{margin:0;color:#4b5563}";

/// An in-tab notice or error page. Both texts are escaped (they may hold server-controlled
/// text, like a certificate's names); the page has an inline style only and loads nothing.
pub fn info_page(heading: &str, body: &str) -> String {
    let heading = escape(heading);
    let body = if body.is_empty() { String::new() } else { format!("<p>{}</p>", escape(body)) };
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>{heading}</title><style>{INFO_STYLE}</style></head><body><main><h1>{heading}</h1>{body}</main></body></html>"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn u(s: &str) -> url::Url { url::Url::parse(s).unwrap() }
    fn sorted<K: Into<String>, V: Into<String>>(h: impl IntoIterator<Item = (K, V)>) -> Vec<(String, String)> {
        let mut v: Vec<(String, String)> = h.into_iter().map(|(k, v)| (k.into(), v.into())).collect();
        v.sort();
        v
    }
    /// The one header named `k` (any case); panics if it appears more than once.
    fn get<'a>(h: &'a [(String, String)], k: &str) -> Option<&'a str> {
        let mut m = h.iter().filter(|(n, _)| n.eq_ignore_ascii_case(k));
        let first = m.next().map(|(_, v)| v.as_str());
        assert!(m.next().is_none(), "{k} appears more than once");
        first
    }
    fn hdrs(h: &[(&str, &str)]) -> Vec<(String, String)> { h.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect() }
    fn gzip(data: &[u8]) -> Vec<u8> {
        let mut w = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        w.write_all(data).unwrap();
        w.finish().unwrap()
    }
    fn zlib(data: &[u8]) -> Vec<u8> {
        let mut w = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        w.write_all(data).unwrap();
        w.finish().unwrap()
    }
    fn raw_deflate(data: &[u8]) -> Vec<u8> {
        let mut w = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        w.write_all(data).unwrap();
        w.finish().unwrap()
    }
    fn br(data: &[u8]) -> Vec<u8> {
        let mut w = brotli::CompressorWriter::new(Vec::new(), 4096, 5, 22);
        w.write_all(data).unwrap();
        w.into_inner()
    }

    #[test] fn request_headers_are_rebuilt_from_scratch() {
        let h = build_request_headers(&u("https://news.example/a"), Dest::Document, "GET", None, None, None);
        let want = [("Host","news.example"),("User-Agent",TOR_USER_AGENT),("Accept","text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
                    ("Accept-Language","en-US,en;q=0.5"),("Accept-Encoding","gzip, deflate, br"),("Upgrade-Insecure-Requests","1"),("Connection","keep-alive")];
        assert_eq!(sorted(h), sorted(want));
    }
    #[test] fn referer_only_within_same_site() {
        let r = u("https://www.news.example/page#frag");
        assert_eq!(get(&build_request_headers(&u("https://cdn.news.example/i.png"), Dest::Image, "GET", Some(&r), None, None), "Referer"), Some("https://www.news.example/page"));
        assert_eq!(get(&build_request_headers(&u("https://tracker.other/"), Dest::Image, "GET", Some(&r), None, None), "Referer"), None);
    }
    #[test] fn post_sends_origin_from_same_site_referer() {
        let h = build_request_headers(&u("https://login.example/session"), Dest::Document, "POST", Some(&u("https://login.example/form")), Some("sid=1"), Some("application/x-www-form-urlencoded"));
        assert_eq!(get(&h, "Origin"), Some("https://login.example")); assert_eq!(get(&h, "Cookie"), Some("sid=1"));
        assert_eq!(get(&h, "Content-Type"), Some("application/x-www-form-urlencoded"));
        let x = build_request_headers(&u("https://login.example/session"), Dest::Document, "POST", Some(&u("https://evil.other/")), None, None);
        assert_eq!(get(&x, "Origin"), Some("null"));
    }
    #[test] fn host_header_includes_non_default_port() { assert_eq!(get(&build_request_headers(&u("https://a.example:8443/"), Dest::Other, "GET", None, None, None), "Host"), Some("a.example:8443")); }
    #[test] fn dest_falls_back_to_accept() {
        assert_eq!(dest_of(None, Some("text/html,application/xhtml+xml")), Dest::Document);
        assert_eq!(dest_of(None, Some("text/css,*/*;q=0.1")), Dest::Style);
        assert_eq!(dest_of(None, Some("image/avif,image/webp")), Dest::Image);
        assert_eq!(dest_of(Some("iframe"), None), Dest::Document); assert_eq!(dest_of(Some("font"), None), Dest::Font);
        assert_eq!(dest_of(Some("video"), None), Dest::Media); assert_eq!(dest_of(None, None), Dest::Other);
    }
    #[test] fn classify_documents_and_files() {
        assert_eq!(classify(Dest::Document, Some("text/html; charset=utf-8"), None), Kind::Html);
        assert_eq!(classify(Dest::Document, None, None), Kind::Html);
        assert_eq!(classify(Dest::Document, Some("application/pdf"), None), Kind::File);
        assert_eq!(classify(Dest::Document, Some("text/html"), Some("attachment; filename=x.html")), Kind::File);
        assert_eq!(classify(Dest::Document, Some("image/png"), None), Kind::Passthrough);
        assert_eq!(classify(Dest::Style, Some("text/css"), None), Kind::Css);
        assert_eq!(classify(Dest::Image, Some("text/html"), None), Kind::Passthrough);
    }
    #[test] fn site_security_headers_are_dropped() {
        let raw = hdrs(&[("Content-Type","text/html"),("Content-Language","en"),("Content-Security-Policy","x"),("X-Frame-Options","DENY"),("Alt-Svc","h3"),
            ("Link","<https://cdn/x>; rel=preload"),("Set-Cookie","a=1"),("Set-Cookie","b=2"),("Strict-Transport-Security","max-age=1"),("Server","nginx"),
            ("Content-Length","5"),("Transfer-Encoding","chunked"),("Content-Encoding","gzip"),("Location","/next"),("Access-Control-Allow-Origin","*")]);
        let f = filter_response_headers(&raw, true);
        assert_eq!(sorted(f.headers.clone()), sorted([("Content-Type","text/html"),("Content-Language","en")]));
        assert_eq!(f.set_cookies, vec!["a=1".to_string(), "b=2".to_string()]); assert!(f.hsts); assert_eq!(f.location.as_deref(), Some("/next"));
        assert!(!filter_response_headers(&raw, false).hsts);
    }
    #[test] fn frame_headers_carry_the_tor_csp() {
        assert_eq!(TORWEB_CSP, "default-src 'none'; script-src 'none'; connect-src 'none'; img-src http://torweb.localhost data:; style-src http://torweb.localhost 'unsafe-inline'; font-src http://torweb.localhost data:; media-src http://torweb.localhost; frame-src http://torweb.localhost; form-action http://torweb.localhost; base-uri 'none'; object-src 'none'; sandbox allow-forms");
        let h = frame_headers("text/html; charset=utf-8");
        assert_eq!(get(&h, "Content-Security-Policy"), Some(TORWEB_CSP)); assert_eq!(get(&h, "Referrer-Policy"), Some("unsafe-url"));
        assert_eq!(get(&h, "Cache-Control"), Some("no-store")); assert_eq!(get(&h, "X-DNS-Prefetch-Control"), Some("off"));
        assert!(h.iter().all(|(k, v)| !k.eq_ignore_ascii_case("access-control-allow-origin") && !v.contains("ipc.localhost")));
    }
    #[test] fn redirects_resolve_relative_and_detect_downgrade() {
        let from = u("https://a.example/x");
        assert_eq!(resolve_redirect(&from, "/y"), RedirectOutcome::Follow(u("https://a.example/y")));
        assert_eq!(resolve_redirect(&from, "http://a.example/y"), RedirectOutcome::DowngradeToHttp(u("http://a.example/y")));
        assert_eq!(resolve_redirect(&from, "http://www.a.example/"), RedirectOutcome::DowngradeToHttp(u("http://www.a.example/")));
        assert_eq!(resolve_redirect(&from, "http://b.other/"), RedirectOutcome::Follow(u("http://b.other/")));
        assert_eq!(resolve_redirect(&from, "javascript:alert(1)"), RedirectOutcome::Invalid);
    }
    #[test] fn decode_body_handles_common_encodings() {
        // The brief's `encode(enc, ..)` only sees the header name, so it can't make one "deflate"
        // body zlib-wrapped and the other raw; each case carries its own body instead.
        const M: &[u8] = b"hello tor";
        for (enc, body) in [("gzip", gzip(M)), ("x-gzip", gzip(M)), ("deflate", zlib(M)), ("deflate", raw_deflate(M)), ("br", br(M)),
                            ("identity", M.to_vec()), ("gzip, br", br(&gzip(M)))] {
            assert_eq!(decode_body(Some(enc), body, 1 << 20), Ok(b"hello tor".to_vec()), "{enc}");
        }
        assert_eq!(decode_body(None, b"plain".to_vec(), 1 << 20), Ok(b"plain".to_vec()));
    }
    #[test] fn decode_body_stops_at_limit() {
        let bomb = gzip(&vec![0u8; 64 << 20]);            // ~64 KB compressed
        assert!(bomb.len() < 1 << 20);
        assert_eq!(decode_body(Some("gzip"), bomb, 1 << 20), Err(BodyError::TooLarge));
        assert_eq!(decode_body(None, vec![0; (1 << 20) + 1], 1 << 20), Err(BodyError::TooLarge));
    }
    #[test] fn info_page_escapes_and_loads_nothing() {
        let p = info_page("Not <safe>", "a & \"b\"");
        assert!(p.contains("Not &lt;safe&gt;") && p.contains("a &amp; &quot;b&quot;"));
        assert!(!p.contains("http://") && !p.contains("https://") && !p.contains("<script"));
    }

    // Beyond the brief: each pins a protection the implementation adds.
    #[test] fn no_referer_from_https_to_plain_http() {
        let r = u("https://news.example/account?token=1");
        assert_eq!(get(&build_request_headers(&u("http://news.example/b"), Dest::Document, "GET", Some(&r), None, None), "Referer"), None);
        assert_eq!(get(&build_request_headers(&u("https://news.example/b"), Dest::Document, "GET", Some(&r), None, None), "Referer"), Some("https://news.example/account?token=1"));
        let plain = u("http://news.example/a");
        assert_eq!(get(&build_request_headers(&u("http://news.example/b"), Dest::Document, "GET", Some(&plain), None, None), "Referer"), Some("http://news.example/a"));
    }
    #[test] fn request_header_values_with_line_breaks_are_dropped() {
        let h = build_request_headers(&u("https://a.example/"), Dest::Document, "POST", None, Some("a=1\r\nX-Evil: 1"), Some("text/plain\nX-Evil: 2"));
        assert_eq!(get(&h, "Cookie"), None); assert_eq!(get(&h, "Content-Type"), None);
        assert!(h.iter().all(|(k, v)| !k.eq_ignore_ascii_case("x-evil") && !v.contains(['\r', '\n'])));
    }
    #[test] fn redirects_to_unmappable_targets_are_invalid() {
        let from = u("https://a.example/x");
        for loc in ["https://user:pw@a.example/", "http://127.0.0.1/", "http://localhost:8080/", "http://[::1]/", "http://192.168.1.1/",
                    "ftp://a.example/", "data:text/html,x", "http://expyuzz4wqqyqhjn.onion/", "http://[::1"] {
            assert_eq!(resolve_redirect(&from, loc), RedirectOutcome::Invalid, "{loc}");
        }
        assert_eq!(resolve_redirect(&from, "//b.other/z"), RedirectOutcome::Follow(u("https://b.other/z")));
        assert_eq!(resolve_redirect(&u("http://a.example/x"), "http://a.example/y"), RedirectOutcome::Follow(u("http://a.example/y")));
    }
    #[test] fn hsts_needs_a_positive_max_age() {
        let sts = |v: &str| filter_response_headers(&hdrs(&[("Strict-Transport-Security", v)]), true).hsts;
        assert!(sts("max-age=31536000; includeSubDomains")); assert!(sts("includeSubDomains; MAX-AGE=\"600\""));
        assert!(!sts("max-age=0")); assert!(!sts("includeSubDomains")); assert!(!sts("max-age=soon"));
    }
    #[test] fn passed_response_headers_are_canonical_single_and_clean() {
        let f = filter_response_headers(&hdrs(&[("content-type","text/html"),("CONTENT-TYPE","image/png"),("content-language","de"),
            ("set-cookie","c=3"),("location","/a"),("Location","/b")]), true);
        assert_eq!(sorted(f.headers.clone()), sorted([("Content-Type","text/html"),("Content-Language","de")]));
        assert_eq!(f.content_type.as_deref(), Some("text/html")); assert_eq!(f.set_cookies, vec!["c=3".to_string()]); assert_eq!(f.location.as_deref(), Some("/a"));
        let bad = filter_response_headers(&hdrs(&[("Content-Type","text/html\u{1}"),("Content-Language","de\r\nX-Evil: 1")]), true);
        assert!(bad.headers.is_empty() && bad.content_type.is_none());
    }
    #[test] fn decode_bound_holds_for_every_encoding() {
        let zeros = vec![0u8; 4 << 20];
        for (enc, bomb) in [("br", br(&zeros)), ("deflate", zlib(&zeros)), ("deflate", raw_deflate(&zeros)), ("gzip, br", br(&gzip(&zeros)))] {
            assert!(bomb.len() < 1 << 20, "{enc}");
            assert_eq!(decode_body(Some(enc), bomb, 1 << 20), Err(BodyError::TooLarge), "{enc}");
        }
        let exact = vec![7u8; 1 << 20];
        let got = decode_body(Some("gzip"), gzip(&exact), 1 << 20).unwrap();
        assert_eq!(got, exact); assert!(got.capacity() <= 1 << 20, "buffer grew past the bound: {}", got.capacity());
        assert_eq!(decode_body(Some("identity"), exact.clone(), 1 << 20), Ok(exact));
    }
    #[test] fn decode_body_rejects_unknown_and_corrupt_encodings() {
        assert!(matches!(decode_body(Some("zstd"), b"x".to_vec(), 1 << 20), Err(BodyError::Corrupt(_))));
        assert!(matches!(decode_body(Some("gzip"), b"not gzip at all".to_vec(), 1 << 20), Err(BodyError::Corrupt(_))));
        assert!(matches!(decode_body(Some("br"), vec![0xff; 64], 1 << 20), Err(BodyError::Corrupt(_))));
        assert_eq!(decode_body(Some("gzip"), Vec::new(), 1 << 20), Ok(Vec::new()));
        let nest = |n: usize| (0..n).fold(b"hello tor".to_vec(), |b, _| gzip(&b));
        assert_eq!(decode_body(Some("gzip, gzip, gzip, gzip, gzip"), nest(5), 1 << 20), Ok(b"hello tor".to_vec()));
        assert!(matches!(decode_body(Some("gzip, gzip, gzip, gzip, gzip, gzip"), nest(6), 1 << 20), Err(BodyError::Corrupt(_))));
    }
    // Fix round 1: WebView2 splits Content-Type on commas and keeps the last valid type, so a
    // comma type is unknown to us; an unknown Document is rewritten, never passed through raw.
    #[test] fn comma_content_types_are_unknown() {
        assert_ne!(classify(Dest::Document, Some("image/png, text/html"), None), Kind::Passthrough);
        assert_eq!(classify(Dest::Document, Some("image/png, text/html"), None), Kind::Html);
        assert_eq!(classify(Dest::Document, Some(" Text/Plain ,text/html"), None), Kind::Html);
        assert_eq!(classify(Dest::Document, Some("application/pdf, text/html"), None), Kind::Html);
        assert_eq!(classify(Dest::Image, Some("image/png, text/html"), None), Kind::Passthrough);
        assert_eq!(classify(Dest::Style, Some("text/css, text/html"), None), Kind::Passthrough);
        let f = filter_response_headers(&hdrs(&[("Content-Type","image/png, text/html"),("Content-Language","en")]), true);
        assert_eq!(f.content_type, None); assert_eq!(get(&f.headers, "Content-Type"), None); assert_eq!(get(&f.headers, "Content-Language"), Some("en"));
    }
    // A Document served as SVG is a live document that can hold XHTML (<link rel=preconnect>),
    // so it goes through the rewriter; SVG as an image loads nothing and stays as it is.
    #[test] fn svg_documents_are_rewritten() {
        assert_eq!(classify(Dest::Document, Some("image/svg+xml"), None), Kind::Html);
        assert_eq!(classify(Dest::Document, Some("IMAGE/SVG+XML; charset=x"), None), Kind::Html);
        assert_eq!(classify(Dest::Document, Some("image/png"), None), Kind::Passthrough);
        assert_eq!(classify(Dest::Image, Some("image/svg+xml"), None), Kind::Passthrough);
    }
    // Fix round 2: Chromium ends the type at whitespace or `(`, so anything that isn't exactly
    // token "/" token before the `;` is unknown to us (a Document is then rewritten).
    #[test] fn malformed_mime_types_are_unknown() {
        for ct in ["image/svg+xml (x)", "image/svg+xml x", "image/svg+xml\tx", "text/html x", "image/png (comment)"] {
            assert_eq!(classify(Dest::Document, Some(ct), None), Kind::Html, "{ct:?}");
        }
        assert_eq!(classify(Dest::Document, Some("image/png; charset=x"), None), Kind::Passthrough);
        assert_eq!(classify(Dest::Document, Some("text/html ; charset=utf-8"), None), Kind::Html);
        let f = filter_response_headers(&hdrs(&[("Content-Type","image/svg+xml (x)"),("Content-Language","en")]), true);
        assert_eq!(f.content_type, None); assert_eq!(get(&f.headers, "Content-Type"), None); assert_eq!(get(&f.headers, "Content-Language"), Some("en"));
    }
    #[test] fn classify_covers_every_document_arm() {
        assert_eq!(classify(Dest::Document, Some("text/plain"), None), Kind::Passthrough);
        assert_eq!(classify(Dest::Document, Some("application/xhtml+xml"), None), Kind::Html);
        assert_eq!(classify(Dest::Document, Some("TEXT/HTML"), None), Kind::Html);
        assert_eq!(classify(Dest::Document, Some("  text/html ; charset=utf-8"), None), Kind::Html);
        assert_eq!(classify(Dest::Document, Some(""), None), Kind::Html);
        assert_eq!(classify(Dest::Document, Some("text/html"), Some("attachment")), Kind::File);
        assert_eq!(classify(Dest::Document, Some("image/png"), Some(" ATTACHMENT ;filename=x.png")), Kind::File);
        assert_eq!(classify(Dest::Document, Some("text/html"), Some("inline; filename=x.html")), Kind::Html);
        assert_eq!(classify(Dest::Image, Some("text/css"), None), Kind::Css);
    }
    #[test] fn large_window_brotli_is_refused() {
        // Not RFC 7932 brotli: its window (up to 1 GiB) could outgrow the bound.
        let params = brotli::enc::BrotliEncoderParams { large_window: true, lgwin: 26, quality: 5, ..Default::default() };
        let mut lw = Vec::new();
        brotli::BrotliCompress(&mut &b"hello tor"[..], &mut lw, &params).unwrap();
        let mut plain = Vec::new();
        std::io::Read::read_to_end(&mut brotli::Decompressor::new(&lw[..], 4096), &mut plain).unwrap();
        assert_eq!(plain, b"hello tor", "brotli-decompressor alone accepts it; the refusal is ours");
        assert!(matches!(decode_body(Some("br"), lw, 1 << 20), Err(BodyError::Corrupt(_))));
    }
}
