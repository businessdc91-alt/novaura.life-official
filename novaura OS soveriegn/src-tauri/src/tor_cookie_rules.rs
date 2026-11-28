//! The cookie jar behind Tor tabs: RFC 6265bis storage and retrieval rules, in memory only.
//! One jar per (tab, first-party site); nothing here is ever written to disk.
//! `Set-Cookie` lines are parsed by hand per RFC 6265bis §5.6, the way browsers do (the
//! `cookie` crate keeps an earlier `SameSite` over a later unknown one, turns `Max-Age=`
//! into the longest lifetime, and reads only four date formats).
//! Tauri-free, so `pure-tests` can run it.

use crate::tor_url_rules::is_onion;
use std::net::Ipv4Addr;
use std::time::{Duration, SystemTime};

pub const MAX_COOKIES_PER_JAR: usize = 300;
/// RFC 6265bis limits, the same in every browser: a longer name plus value ignores the
/// whole line; a longer attribute value ignores that attribute. A default path over the
/// attribute limit refuses the cookie, so long request paths can't grow the jar.
const MAX_NAME_VALUE_BYTES: usize = 4096;
const MAX_ATTRIBUTE_VALUE_BYTES: usize = 1024;
/// RFC 6265bis: no cookie lives longer than 400 days.
const MAX_LIFETIME_SECS: u64 = 400 * 86_400;

/// How the request a cookie rides on relates to the tab's top-level site.
#[derive(Debug, Clone, Copy)]
pub struct RequestContext {
    pub same_site: bool,
    pub top_level_navigation: bool,
    pub safe_method: bool,
}

/// `Default` (no or an unknown `SameSite`) behaves as `Lax`, so it is stored as `Lax`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SameSite {
    Strict,
    Lax,
    None,
}

struct Cookie {
    name: String,
    value: String,
    /// The request host when `host_only`, else the `Domain` attribute. Lowercase.
    domain: String,
    host_only: bool,
    path: String,
    secure: bool,
    same_site: SameSite,
    /// `None` lives as long as the jar.
    expiry: Option<SystemTime>,
    /// Creation order; a replacement keeps the old cookie's.
    created: u64,
}

impl Cookie {
    fn expired(&self, now: SystemTime) -> bool {
        self.expiry.is_some_and(|e| e <= now)
    }
}

#[derive(Default)]
pub struct CookieJar {
    cookies: Vec<Cookie>,
    created: u64,
}

impl CookieJar {
    /// Applies one `Set-Cookie` line received for `request_url`. `true` when the line was
    /// valid and applied: the cookie is stored or replaced, or (already expired) its old
    /// copy is removed. `false` when the line is ignored entirely.
    pub fn store(&mut self, set_cookie: &str, request_url: &url::Url, ctx: &RequestContext, now: SystemTime) -> bool {
        let Some(host) = request_url.host_str().map(str::to_ascii_lowercase) else { return false };
        let Some(sc) = parse_set_cookie(set_cookie) else { return false };
        let secure_origin = is_secure_origin(request_url);
        let (domain, host_only) = match sc.domain.as_deref().filter(|d| !d.is_empty()) {
            None => (host.clone(), true),
            Some(d) => {
                if !d.is_ascii() || d.starts_with('.') || d.ends_with('.') || d.contains("..") {
                    return false;
                }
                if psl::suffix_str(d) == Some(d) {
                    // A public suffix is allowed only as the host itself, and then host-only.
                    if d != host {
                        return false;
                    }
                    (host.clone(), true)
                } else if domain_match(&host, d) {
                    (d.to_string(), false)
                } else {
                    return false;
                }
            }
        };
        let path = match sc.path {
            Some(p) if p.starts_with('/') => p.to_string(),
            _ => default_path(request_url.path()),
        };
        if path.len() > MAX_ATTRIBUTE_VALUE_BYTES {
            return false;
        }
        if sc.secure && !secure_origin {
            return false;
        }
        let lower_name = sc.name.to_ascii_lowercase();
        if lower_name.starts_with("__secure-") && !sc.secure {
            return false;
        }
        if lower_name.starts_with("__host-") && !(sc.secure && host_only && sc.path.is_some() && path == "/") {
            return false;
        }
        // A nameless cookie serializes as its value alone, so it can't pose as a prefixed name.
        let lower_value = sc.value.to_ascii_lowercase();
        if sc.name.is_empty() && (lower_value.starts_with("__secure-") || lower_value.starts_with("__host-")) {
            return false;
        }
        if sc.same_site == SameSite::None && !sc.secure {
            return false;
        }
        // A cross-site subresource can set only SameSite=None cookies.
        if sc.same_site != SameSite::None && !ctx.same_site && !ctx.top_level_navigation {
            return false;
        }
        self.cookies.retain(|c| !c.expired(now));
        // Leave Secure cookies alone: an insecure response can't replace, delete or shadow one.
        if !sc.secure
            && !secure_origin
            && self.cookies.iter().any(|c| {
                c.secure
                    && effective_name(&c.name, &c.value) == effective_name(sc.name, sc.value)
                    && (domain_match(&c.domain, &domain) || domain_match(&domain, &c.domain))
                    && path_match(&path, &c.path)
            })
        {
            return false;
        }
        let expiry = expiry_of(&sc, now);
        let old = self
            .cookies
            .iter()
            .position(|c| c.name == sc.name && c.domain == domain && c.host_only == host_only && c.path == path);
        let created = match old {
            Some(i) => self.cookies.remove(i).created,
            None => {
                self.created += 1;
                self.created
            }
        };
        if expiry.is_some_and(|e| e <= now) {
            return true;
        }
        self.cookies.push(Cookie {
            name: sc.name.to_string(),
            value: sc.value.to_string(),
            domain,
            host_only,
            path,
            secure: sc.secure,
            same_site: sc.same_site,
            expiry,
            created,
        });
        // Past the bound the oldest goes, non-Secure first, so a flood of plain-http
        // cookies can't push out a site's Secure ones.
        while self.cookies.len() > MAX_COOKIES_PER_JAR {
            let oldest = |secure_too: bool| {
                self.cookies
                    .iter()
                    .enumerate()
                    .filter(|(_, c)| secure_too || !c.secure)
                    .min_by_key(|(_, c)| c.created)
                    .map(|(i, _)| i)
            };
            let Some(i) = oldest(false).or_else(|| oldest(true)) else { break };
            self.cookies.remove(i);
        }
        true
    }

    /// The `Cookie` header for a request to `url`, or `None` when no cookie goes with it.
    /// Longer paths come first, then earlier creation.
    pub fn header_for(&self, url: &url::Url, ctx: &RequestContext, now: SystemTime) -> Option<String> {
        let host = url.host_str()?.to_ascii_lowercase();
        let secure_origin = is_secure_origin(url);
        let mut list: Vec<&Cookie> = self
            .cookies
            .iter()
            .filter(|c| {
                let host_ok = if c.host_only { c.domain == host } else { domain_match(&host, &c.domain) };
                let same_site_ok = ctx.same_site
                    || match c.same_site {
                        SameSite::None => true,
                        SameSite::Lax => ctx.top_level_navigation && ctx.safe_method,
                        SameSite::Strict => false,
                    };
                !c.expired(now) && host_ok && path_match(url.path(), &c.path) && (secure_origin || !c.secure) && same_site_ok
            })
            .collect();
        if list.is_empty() {
            return None;
        }
        list.sort_by(|a, b| b.path.len().cmp(&a.path.len()).then(a.created.cmp(&b.created)));
        let pairs: Vec<String> = list
            .iter()
            .map(|c| if c.name.is_empty() { c.value.clone() } else { format!("{}={}", c.name, c.value) })
            .collect();
        Some(pairs.join("; "))
    }

    /// Cookies held, counting any that expired since the last `store`.
    pub fn len(&self) -> usize {
        self.cookies.len()
    }
}

/// https, or any `.onion` (onion services are end-to-end encrypted, even over http).
fn is_secure_origin(url: &url::Url) -> bool {
    url.scheme() == "https" || url.host_str().is_some_and(is_onion)
}

/// RFC 6265bis §5.1.3: identical, or `domain` is a dot-separated suffix of a host name.
fn domain_match(host: &str, domain: &str) -> bool {
    let is_ip = host.parse::<Ipv4Addr>().is_ok() || host.starts_with('[');
    host == domain
        || (!is_ip
            && !domain.is_empty()
            && host.len() > domain.len()
            && host.ends_with(domain)
            && host.as_bytes()[host.len() - domain.len() - 1] == b'.')
}

/// RFC 6265bis §5.1.4: the request path up to (not including) its last `/`, or `/`.
fn default_path(path: &str) -> String {
    match path.rfind('/') {
        Some(i) if i > 0 && path.starts_with('/') => path[..i].to_string(),
        _ => "/".to_string(),
    }
}

/// RFC 6265bis §5.1.4: identical, or `cookie_path` is a prefix ending at a `/` boundary.
fn path_match(request_path: &str, cookie_path: &str) -> bool {
    request_path == cookie_path
        || (request_path.starts_with(cookie_path)
            && (cookie_path.ends_with('/') || request_path.as_bytes().get(cookie_path.len()) == Some(&b'/')))
}

/// One `Set-Cookie` line, parsed. For each attribute the last valid occurrence wins.
struct SetCookie<'a> {
    name: &'a str,
    value: &'a str,
    /// Lowercase, one leading `.` dropped; empty means host-only.
    domain: Option<String>,
    /// As sent; one not starting with `/` means the default path.
    path: Option<&'a str>,
    secure: bool,
    same_site: SameSite,
    max_age: Option<i64>,
    /// Seconds since the Unix epoch.
    expires: Option<i64>,
}

fn trim_wsp(s: &str) -> &str {
    s.trim_matches([' ', '\t'])
}

/// The name a server reads. A nameless cookie is sent as its value alone, so its name is
/// the value up to its first `=`, or all of it when there is none.
fn effective_name<'a>(name: &'a str, value: &'a str) -> &'a str {
    if !name.is_empty() {
        return name;
    }
    trim_wsp(value.split_once('=').map_or(value, |(n, _)| n))
}

/// RFC 6265bis §5.6. `None` when the line is ignored entirely: a control character (tab
/// aside), no name and no value, a name plus value over 4096 octets, or (stricter than
/// the RFC) a nameless value containing `=`, which a server would read as another
/// cookie's name and value.
fn parse_set_cookie(line: &str) -> Option<SetCookie<'_>> {
    if line.bytes().any(|b| (b < 0x20 && b != b'\t') || b == 0x7f) {
        return None;
    }
    let mut parts = line.split(';');
    let pair = parts.next().unwrap_or("");
    let (name, value) = pair.split_once('=').unwrap_or(("", pair));
    let (name, value) = (trim_wsp(name), trim_wsp(value));
    if (name.is_empty() && value.is_empty()) || name.len() + value.len() > MAX_NAME_VALUE_BYTES {
        return None;
    }
    if name.is_empty() && value.contains('=') {
        return None;
    }
    let mut c = SetCookie {
        name,
        value,
        domain: None,
        path: None,
        secure: false,
        same_site: SameSite::Lax,
        max_age: None,
        expires: None,
    };
    for av in parts {
        let (key, v) = av.split_once('=').unwrap_or((av, ""));
        let (key, v) = (trim_wsp(key), trim_wsp(v));
        if v.len() > MAX_ATTRIBUTE_VALUE_BYTES {
            continue;
        }
        match key.to_ascii_lowercase().as_str() {
            "expires" => {
                if let Some(t) = parse_cookie_date(v) {
                    c.expires = Some(t);
                }
            }
            "max-age" => {
                if let Some(s) = parse_max_age(v) {
                    c.max_age = Some(s);
                }
            }
            // As in Chrome and Firefox, an empty last `Domain` means host-only.
            "domain" => c.domain = Some(v.strip_prefix('.').unwrap_or(v).to_ascii_lowercase()),
            "path" => c.path = Some(v),
            "secure" => c.secure = true,
            "samesite" => {
                c.same_site = match v.to_ascii_lowercase().as_str() {
                    "strict" => SameSite::Strict,
                    "none" => SameSite::None,
                    _ => SameSite::Lax,
                }
            }
            _ => {}
        }
    }
    Some(c)
}

/// An optional `-` then one or more digits; anything else is ignored. Huge values saturate.
fn parse_max_age(v: &str) -> Option<i64> {
    let (negative, digits) = match v.strip_prefix('-') {
        Some(d) => (true, d),
        None => (false, v),
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n = digits.parse::<i64>().unwrap_or(i64::MAX);
    Some(if negative { -n } else { n })
}

/// `Max-Age` wins over `Expires`; both are capped at 400 days. A time at or before `now`
/// means already expired.
fn expiry_of(sc: &SetCookie, now: SystemTime) -> Option<SystemTime> {
    let secs = match (sc.max_age, sc.expires) {
        (Some(age), _) => age,
        (None, Some(at)) => at.saturating_sub(unix_seconds(now)),
        (None, None) => return None,
    };
    if secs <= 0 {
        return Some(now);
    }
    Some(now.checked_add(Duration::from_secs((secs as u64).min(MAX_LIFETIME_SECS))).unwrap_or(now))
}

fn unix_seconds(t: SystemTime) -> i64 {
    match t.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_secs()).unwrap_or(i64::MAX),
        Err(e) => -i64::try_from(e.duration().as_secs()).unwrap_or(i64::MAX),
    }
}

/// RFC 6265bis §5.1.1, the lenient cookie-date algorithm browsers use: the first token
/// that reads as a time, a day of month, a month, then a year, in UTC. Seconds since the
/// Unix epoch, or `None` when a part is missing or the date doesn't exist.
fn parse_cookie_date(s: &str) -> Option<i64> {
    let delimiter = |b: &u8| matches!(*b, 0x09 | 0x20..=0x2f | 0x3b..=0x40 | 0x5b..=0x60 | 0x7b..=0x7e);
    let (mut time, mut day, mut month, mut year) = (None, None, None, None);
    for token in s.as_bytes().split(delimiter).filter(|t| !t.is_empty()) {
        if time.is_none() && let Some(t) = hms_time(token) {
            time = Some(t);
        } else if day.is_none() && let Some(d) = leading_number(token, 1, 2) {
            day = Some(d);
        } else if month.is_none() && let Some(m) = month_of(token) {
            month = Some(m);
        } else if year.is_none() && let Some(y) = leading_number(token, 2, 4) {
            year = Some(y);
        }
    }
    let ((hour, minute, second), day, month, mut year) = (time?, day?, month?, year?);
    if (70..=99).contains(&year) {
        year += 1900;
    } else if year <= 69 {
        year += 2000;
    }
    if !(1..=31).contains(&day) || year < 1601 || hour > 23 || minute > 59 || second > 59 || day > days_in_month(year, month) {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second)
}

/// `min..=max` digits, then the end or a non-digit (and anything after it).
fn leading_number(token: &[u8], min: usize, max: usize) -> Option<i64> {
    let n = token.iter().take_while(|b| b.is_ascii_digit()).count();
    (min..=max).contains(&n).then(|| token[..n].iter().fold(0, |acc, b| acc * 10 + i64::from(b - b'0')))
}

/// `h:m:s`, each 1-2 digits, then the end or a non-digit.
fn hms_time(token: &[u8]) -> Option<(i64, i64, i64)> {
    let mut fields = [0i64; 3];
    let mut rest = token;
    for (i, field) in fields.iter_mut().enumerate() {
        let n = rest.iter().take_while(|b| b.is_ascii_digit()).count();
        *field = leading_number(rest, 1, 2)?;
        rest = &rest[n..];
        if i < 2 {
            rest = rest.strip_prefix(b":")?;
        }
    }
    Some((fields[0], fields[1], fields[2]))
}

fn month_of(token: &[u8]) -> Option<i64> {
    const MONTHS: [&[u8; 3]; 12] = [b"jan", b"feb", b"mar", b"apr", b"may", b"jun", b"jul", b"aug", b"sep", b"oct", b"nov", b"dec"];
    let prefix = token.get(..3)?.to_ascii_lowercase();
    MONTHS.iter().position(|m| m[..] == prefix[..]).map(|i| i as i64 + 1)
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's algorithm),
/// for years from 1601 on.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    const DDG: &str = "duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion";
    const SAME: RequestContext = RequestContext { same_site: true, top_level_navigation: true, safe_method: true };
    const CROSS_IMAGE: RequestContext = RequestContext { same_site: false, top_level_navigation: false, safe_method: true };
    const CROSS_NAV_GET: RequestContext = RequestContext { same_site: false, top_level_navigation: true, safe_method: true };
    const CROSS_NAV_POST: RequestContext = RequestContext { same_site: false, top_level_navigation: true, safe_method: false };
    const DAY: u64 = 86_400;

    fn u(s: &str) -> url::Url { url::Url::parse(s).unwrap() }
    fn t0() -> SystemTime { SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000) }
    fn set(j: &mut CookieJar, line: &str, from: &str) -> bool { j.store(line, &u(from), &SAME, t0()) }
    fn get(j: &CookieJar, to: &str) -> Option<String> { j.header_for(&u(to), &SAME, t0()) }
    fn at(j: &CookieJar, to: &str, secs: u64) -> Option<String> { j.header_for(&u(to), &SAME, t0() + Duration::from_secs(secs)) }

    #[test] fn host_only_cookie_stays_on_its_host() {
        let mut j = CookieJar::default();
        assert!(set(&mut j, "sid=1", "https://www.example.com/"));
        assert_eq!(get(&j, "https://www.example.com/").as_deref(), Some("sid=1"));
        assert_eq!(get(&j, "https://a.example.com/"), None);
        assert_eq!(get(&j, "https://example.com/"), None);
        assert_eq!(get(&j, "https://sub.www.example.com/"), None);
    }
    #[test] fn domain_cookie_reaches_subdomains_but_not_public_suffix() {
        let mut j = CookieJar::default();
        assert!(set(&mut j, "d=1; Domain=example.com", "https://www.example.com/"));
        assert_eq!(get(&j, "https://a.example.com/").as_deref(), Some("d=1"));
        assert_eq!(get(&j, "https://example.com/").as_deref(), Some("d=1"));
        assert_eq!(get(&j, "https://notexample.com/"), None);
        assert!(!set(&mut j, "p=1; Domain=co.uk", "https://www.bbc.co.uk/"));
        assert!(!set(&mut j, "o=1; Domain=other.com", "https://example.com/"));
        assert!(!set(&mut j, "g=1; Domain=github.io", "https://user.github.io/"));
        assert_eq!(j.len(), 1);
        // A public-suffix Domain equal to the host itself makes a host-only cookie.
        assert!(set(&mut j, "h=1; Domain=co.uk", "https://co.uk/"));
        assert_eq!(get(&j, "https://co.uk/").as_deref(), Some("h=1"));
        assert_eq!(get(&j, "https://bbc.co.uk/"), None);
    }
    #[test] fn path_matching_follows_rfc6265() {
        let mut j = CookieJar::default();
        assert!(set(&mut j, "dp=1", "https://example.com/a/b/c"));
        assert_eq!(get(&j, "https://example.com/a/b").as_deref(), Some("dp=1"));
        assert_eq!(get(&j, "https://example.com/a/b/z").as_deref(), Some("dp=1"));
        assert_eq!(get(&j, "https://example.com/a/bc"), None);
        assert_eq!(get(&j, "https://example.com/a"), None);
        let mut j = CookieJar::default();
        assert!(set(&mut j, "docs=1; Path=/docs", "https://example.com/"));
        assert_eq!(get(&j, "https://example.com/docs").as_deref(), Some("docs=1"));
        assert_eq!(get(&j, "https://example.com/docs/x").as_deref(), Some("docs=1"));
        assert_eq!(get(&j, "https://example.com/docsx"), None);
        assert_eq!(get(&j, "https://example.com/"), None);
        let mut j = CookieJar::default();
        assert!(set(&mut j, "slash=1; Path=/docs/", "https://example.com/"));
        assert!(set(&mut j, "root=1", "https://example.com/one"));
        assert_eq!(get(&j, "https://example.com/docs/x").as_deref(), Some("slash=1; root=1"));
        assert_eq!(get(&j, "https://example.com/docs").as_deref(), Some("root=1"));
    }
    #[test] fn secure_cookies_need_a_secure_origin_and_onion_counts() {
        let mut j = CookieJar::default();
        assert!(!set(&mut j, "s=1; Secure", "http://news.example/"));
        assert_eq!(j.len(), 0);
        let onion = format!("http://{DDG}/");
        assert!(set(&mut j, "s=1; Secure", &onion));
        assert_eq!(get(&j, &onion).as_deref(), Some("s=1"));
        assert!(set(&mut j, "t=1; Secure", "https://news.example/"));
        assert_eq!(get(&j, "https://news.example/").as_deref(), Some("t=1"));
        assert_eq!(get(&j, "http://news.example/"), None);
    }
    #[test] fn max_age_zero_deletes_and_expiry_drops() {
        let site = "https://example.com/";
        let mut j = CookieJar::default();
        assert!(set(&mut j, "k=1", site));
        assert!(set(&mut j, "k=1; Max-Age=0", site));
        assert_eq!((j.len(), get(&j, site)), (0, None));
        assert!(set(&mut j, "m=1; Max-Age=60", site));
        assert_eq!(at(&j, site, 59).as_deref(), Some("m=1"));
        assert_eq!(at(&j, site, 61), None);
        set(&mut j, "e=1; Expires=Thu, 01 Jan 1970 00:00:01 GMT", site);
        assert_eq!(get(&j, site).as_deref(), Some("m=1"));
        // Max-Age wins over Expires, whichever comes first.
        assert!(set(&mut j, "w=1; Expires=Thu, 01 Jan 1970 00:00:01 GMT; Max-Age=60", site));
        assert!(set(&mut j, "x=1; Max-Age=0; Expires=Fri, 01 Jan 2100 00:00:00 GMT", site));
        assert_eq!(get(&j, site).as_deref(), Some("m=1; w=1"));
        assert_eq!(j.len(), 2);
    }
    #[test] fn samesite_lax_default_strict_and_none() {
        let site = "https://shop.example/";
        for line in ["lax=1", "lax=1; SameSite=Lax"] {
            let mut j = CookieJar::default();
            assert!(set(&mut j, line, site));
            assert_eq!(j.header_for(&u(site), &CROSS_IMAGE, t0()), None, "{line}");
            assert_eq!(j.header_for(&u(site), &CROSS_NAV_GET, t0()).as_deref(), Some("lax=1"), "{line}");
            assert_eq!(j.header_for(&u(site), &CROSS_NAV_POST, t0()), None, "{line}");
        }
        let mut j = CookieJar::default();
        assert!(set(&mut j, "st=1; SameSite=Strict", site));
        assert_eq!(get(&j, site).as_deref(), Some("st=1"));
        for ctx in [CROSS_IMAGE, CROSS_NAV_GET, CROSS_NAV_POST] { assert_eq!(j.header_for(&u(site), &ctx, t0()), None, "{ctx:?}"); }
        let mut j = CookieJar::default();
        assert!(!set(&mut j, "n=1; SameSite=None", site));
        assert!(set(&mut j, "n=1; SameSite=None; Secure", site));
        for ctx in [CROSS_IMAGE, CROSS_NAV_GET, CROSS_NAV_POST] { assert_eq!(j.header_for(&u(site), &ctx, t0()).as_deref(), Some("n=1"), "{ctx:?}"); }
    }
    #[test] fn prefixes_are_enforced() {
        let site = "https://example.com/";
        let mut j = CookieJar::default();
        assert!(!set(&mut j, "__Secure-a=1", site));
        assert!(set(&mut j, "__Secure-a=1; Secure", site));
        assert!(!set(&mut j, "__Host-a=1; Secure; Path=/; Domain=example.com", site));
        assert!(set(&mut j, "__Host-a=1; Secure; Path=/", site));
        for bad in ["__Host-b=1; Secure", "__Host-b=1; Secure; Path=/x", "__Host-b=1; Path=/", "__host-b=1; Path=/",
                    "__SECURE-b=1", "__Host-b", "=__secure-b=1"] {
            assert!(!set(&mut j, bad, site), "{bad}");
        }
        assert!(!set(&mut j, "__Secure-c=1; Secure", "http://example.com/"));
        assert_eq!(get(&j, site).as_deref(), Some("__Secure-a=1; __Host-a=1"));
    }
    #[test] fn header_orders_longer_paths_first() {
        let site = "https://example.com/";
        let mut j = CookieJar::default();
        assert!(set(&mut j, "b=2", site));
        assert!(set(&mut j, "a=1; Path=/x", site));
        assert_eq!(get(&j, "https://example.com/x/y").as_deref(), Some("a=1; b=2"));
        // Equal paths: earlier creation first.
        assert!(set(&mut j, "aa=0", site));
        assert_eq!(get(&j, "https://example.com/x/y").as_deref(), Some("a=1; b=2; aa=0"));
    }
    #[test] fn jar_is_bounded() {
        let mut j = CookieJar::default();
        for i in 0..400 { assert!(set(&mut j, &format!("c{i}=v"), "https://example.com/")); }
        assert_eq!(j.len(), MAX_COOKIES_PER_JAR);
        let h = get(&j, "https://example.com/").unwrap();
        let names: Vec<&str> = h.split("; ").collect();
        assert_eq!(names.len(), MAX_COOKIES_PER_JAR);
        assert!(!names.contains(&"c0=v"));
        assert!(names.contains(&"c399=v"));
        assert_eq!(names[0], "c100=v");
    }

    // RFC 6265bis rules beyond the brief's nine, each a way a cookie could otherwise reach
    // a site that must not see it, or outlive what the site asked for.
    #[test] fn control_characters_ignore_the_whole_line() {
        let site = "https://example.com/";
        let mut j = CookieJar::default();
        for bad in ["a=1\u{0}", "a=1; Path=/\n", "a=1\r\nX-Evil: 1", "a=\u{7f}", "a=1; Domain=example.com\u{1}", "a=\u{8}1", "a=1;\u{1f}Secure"] {
            assert!(!set(&mut j, bad, site), "{bad:?}");
        }
        assert_eq!(j.len(), 0);
        assert!(set(&mut j, "a=1;\tSecure", site));
        assert!(!set(&mut j, "a=2", "http://example.com/"), "the tab-separated Secure was applied");
    }
    #[test] fn domain_and_path_attributes_parse_like_browsers() {
        let from = "https://www.example.com/";
        let mut j = CookieJar::default();
        assert!(set(&mut j, "dot=1; domain=.Example.COM", from));
        assert!(set(&mut j, "empty=1; Domain=", from));
        assert!(set(&mut j, "last=1; Domain=example.com; Domain=", from));
        assert_eq!(get(&j, "https://a.example.com/").as_deref(), Some("dot=1"));
        assert_eq!(get(&j, from).as_deref(), Some("dot=1; empty=1; last=1"));
        for bad in ["x=1; Domain=..example.com", "x=1; Domain=example.com.", "x=1; Domain=ex\u{e4}mple.com", "x=1; Domain=com",
                    "x=1; Domain=www.example.com.evil", "x=1; Domain=ample.com"] {
            assert!(!set(&mut j, bad, from), "{bad}");
        }
        // The PSL lookup drops a trailing dot, so a Domain with an empty label is refused outright.
        assert!(!set(&mut j, "x=1; Domain=com.", "https://www.example.com./"));
        assert!(!set(&mut j, "x=1; Domain=..com", "https://www.example..com/"));
        let mut j = CookieJar::default();
        assert!(set(&mut j, "ip=1; Domain=93.184.216.34", "https://93.184.216.34/"));
        assert!(!set(&mut j, "ip=1; Domain=184.216.34", "https://93.184.216.34/"));
        assert_eq!(get(&j, "https://93.184.216.34/").as_deref(), Some("ip=1"));
        let mut j = CookieJar::default();
        let deep = "https://example.com/d/e";
        assert!(set(&mut j, "p=1; Path=/a; Path=/b", deep));
        assert!(set(&mut j, "q=1; Path=/a; Path=x", deep));
        assert!(set(&mut j, "r=1; Path=/a; Path", deep));
        assert_eq!(get(&j, "https://example.com/b").as_deref(), Some("p=1"));
        assert_eq!(get(&j, "https://example.com/d/").as_deref(), Some("q=1; r=1"));
        assert_eq!(get(&j, "https://example.com/a"), None);
    }
    #[test] fn max_age_and_samesite_parse_like_browsers() {
        let site = "https://example.com/";
        let mut j = CookieJar::default();
        // A Max-Age that isn't an integer is ignored: these are session cookies.
        for line in ["a=1; Max-Age=abc", "b=1; Max-Age=", "c=1; Max-Age=-", "d=1; Max-Age=+5", "e=1; Max-Age=1.5", "f=1; Max-Age"] {
            assert!(set(&mut j, line, site), "{line}");
        }
        assert_eq!(at(&j, site, 2 * 365 * DAY).as_deref(), Some("a=1; b=1; c=1; d=1; e=1; f=1"));
        // An ignored Max-Age leaves the earlier one, or the Expires, in force; negative deletes.
        for line in ["g=1; Max-Age=0; Max-Age=1.5", "h=1; Expires=Thu, 01 Jan 1970 00:00:01 GMT; Max-Age=x", "i=1; Max-Age=-1", "k=1; Max-Age=-0"] {
            assert!(set(&mut j, line, site), "{line}");
        }
        assert_eq!(j.len(), 6);
        assert!(set(&mut j, "l=1; max-age = 30 ", site));
        assert!(set(&mut j, "m=1; Max-Age=99999999999999999999", site));
        assert!(at(&j, site, 29).unwrap().contains("l=1"));
        assert!(!at(&j, site, 31).unwrap().contains("l=1"));
        // Lifetimes are capped at 400 days.
        assert!(at(&j, site, 399 * DAY).unwrap().contains("m=1"));
        assert!(!at(&j, site, 401 * DAY).unwrap().contains("m=1"));
        // SameSite: the last one wins, and an unknown value means the Lax default.
        let mut j = CookieJar::default();
        assert!(set(&mut j, "s1=1; SameSite=None; Secure; SameSite=bogus", site));
        assert!(set(&mut j, "s2=1; SameSite=Strict; SameSite=lax", site));
        assert!(set(&mut j, "s3=1; SameSite=Lax; SAMESITE=none; secure", site));
        assert_eq!(j.header_for(&u(site), &CROSS_IMAGE, t0()).as_deref(), Some("s3=1"));
        assert_eq!(j.header_for(&u(site), &CROSS_NAV_GET, t0()).as_deref(), Some("s1=1; s2=1; s3=1"));
    }
    #[test] fn cookie_dates_parse_per_rfc6265bis() {
        for (s, want) in [
            ("Wed, 21 Oct 2015 07:28:00 GMT", 1_445_412_480),
            ("Sunday, 06-Nov-94 08:49:37 GMT", 784_111_777),
            ("Sun Nov  6 08:49:37 1994", 784_111_777),
            ("6 nov 1994 8:49:37", 784_111_777),
            ("Thu, 01-Jan-70 00:00:01 GMT", 1),
            ("Tue, 29 Feb 2000 00:00:00 GMT", 951_782_400),
            ("Mon, 01 Jan 1601 00:00:00 GMT", -11_644_473_600),
        ] {
            assert_eq!(parse_cookie_date(s), Some(want), "{s}");
        }
        for bad in ["", "not a date", "Wed, 31 Feb 2015 07:28:00 GMT", "Thu, 29 Feb 2001 00:00:00 GMT", "Mon, 29 Feb 2100 00:00:00 GMT", "Wed, 21 Oct 1600 07:28:00 GMT",
                    "Wed, 21 Oct 2015 24:00:00 GMT", "Wed, 21 Oct 2015 07:60:00 GMT", "Wed, 32 Oct 2015 07:28:00 GMT",
                    "Wed, 21 Oct 2015", "Wed, 21 Oct 12345 07:28:00 GMT", "Wed, 21 Oct 2015 123:28:00 GMT"] {
            assert_eq!(parse_cookie_date(bad), None, "{bad}");
        }
        let site = "https://example.com/";
        let mut j = CookieJar::default();
        // 2024-01-01 is 4_067_200 s after t0; an unparsable Expires is ignored (a session cookie).
        assert!(set(&mut j, "f=1; Expires=Mon, 01 Jan 2024 00:00:00 GMT", site));
        assert!(set(&mut j, "s=1; Expires=someday", site));
        assert_eq!(at(&j, site, 4_067_199).as_deref(), Some("f=1; s=1"));
        assert_eq!(at(&j, site, 4_067_200).as_deref(), Some("s=1"));
    }
    #[test] fn names_values_and_sizes_follow_rfc6265bis() {
        let site = "https://example.com/";
        let mut j = CookieJar::default();
        assert!(set(&mut j, " \tn = v \t;  Path = / ", site));
        assert!(set(&mut j, "q=\"x y\"", site));
        assert!(set(&mut j, "e=", site));
        assert!(set(&mut j, "nameless", site));
        assert!(!set(&mut j, "=", site));
        assert!(!set(&mut j, "  ;Secure", site));
        assert_eq!(get(&j, site).as_deref(), Some("n=v; q=\"x y\"; e=; nameless"));
        // Name plus value may be 4096 octets; past that the line is ignored.
        let big = "v".repeat(4095);
        assert!(set(&mut j, &format!("k={big}"), site));
        assert!(!set(&mut j, &format!("k={big}v"), site));
        // An attribute value over 1024 octets is ignored, so the earlier Path stays.
        let long = format!("/{}", "p".repeat(1024));
        assert!(set(&mut j, &format!("l=1; Path=/x; Path={long}"), site));
        assert!(get(&j, "https://example.com/x").unwrap().starts_with("l=1; "));
        assert!(!get(&j, site).unwrap().contains("l=1"));
        // A default path is bounded like a Path attribute, so long request paths can't grow the jar.
        let dir = |n: usize| format!("https://example.com/{}/x", "a".repeat(n));
        assert!(set(&mut j, "dp=1", &dir(1023)));
        assert!(!set(&mut j, "dp=2", &dir(1024)));
        assert!(!set(&mut j, "big=1", &dir(2048)));
        assert!(set(&mut j, "big=1; Path=/", &dir(2048)));
        // A nameless value with `=` would reach the server as another cookie's name and value.
        assert!(!set(&mut j, "=a=b", site));
        assert!(!set(&mut j, " \t= x=1", site));
    }
    #[test] fn cross_site_subresources_cannot_set_samesite_cookies() {
        let site = "https://tracker.example/";
        let mut j = CookieJar::default();
        for line in ["a=1", "a=1; SameSite=Lax", "a=1; SameSite=Strict; Secure"] {
            assert!(!j.store(line, &u(site), &CROSS_IMAGE, t0()), "{line}");
        }
        assert!(j.store("n=1; SameSite=None; Secure", &u(site), &CROSS_IMAGE, t0()));
        // A top-level navigation, even a cross-site POST, may set any SameSite value.
        assert!(j.store("s=1; SameSite=Strict", &u(site), &CROSS_NAV_POST, t0()));
        assert_eq!(j.len(), 2);
    }
    #[test] fn http_cannot_overwrite_or_shadow_secure_cookies() {
        let mut j = CookieJar::default();
        assert!(set(&mut j, "sid=good; Secure; Domain=example.com", "https://www.example.com/"));
        // A plain-http response (which an exit relay can write into) can't replace, delete or shadow it.
        for (line, from) in [
            ("sid=evil", "http://www.example.com/"),
            ("sid=evil; Domain=example.com", "http://a.example.com/"),
            ("sid=evil; Max-Age=0; Domain=example.com", "http://www.example.com/"),
            ("sid=evil; Path=/deeper", "http://www.example.com/"),
            ("=sid=evil; Path=/deeper", "http://www.example.com/"),
            ("sid; Path=/deeper", "http://www.example.com/"),
        ] {
            assert!(!set(&mut j, line, from), "{line} from {from}");
        }
        assert_eq!(get(&j, "https://www.example.com/deeper").as_deref(), Some("sid=good"));
        // The check compares the name a server reads, whatever the parser lets through.
        assert_eq!(effective_name("", "sid=evil"), "sid");
        assert_eq!(effective_name("", " sid \t=x"), "sid");
        assert_eq!(effective_name("", "token"), "token");
        assert_eq!(effective_name("sid", "a=b"), "sid");
        assert!(set(&mut j, "other=1", "http://www.example.com/"));
        assert!(set(&mut j, "sid=new; Secure; Domain=example.com", "https://www.example.com/"));
        assert_eq!(get(&j, "https://www.example.com/").as_deref(), Some("sid=new; other=1"));
    }
    #[test] fn replacing_a_cookie_keeps_its_place() {
        let site = "https://example.com/";
        let mut j = CookieJar::default();
        for line in ["b=1", "c=2", "b=9"] { assert!(set(&mut j, line, site)); }
        assert_eq!((j.len(), get(&j, site).as_deref()), (2, Some("b=9; c=2")));
        // The identity is name, domain, host-only flag and path.
        assert!(set(&mut j, "b=d; Domain=example.com", site));
        assert!(set(&mut j, "b=p; Path=/p", site));
        assert_eq!(j.len(), 4);
        assert_eq!(get(&j, "https://example.com/p").as_deref(), Some("b=p; b=9; c=2; b=d"));
    }
    #[test] fn eviction_spares_secure_cookies() {
        let mut j = CookieJar::default();
        assert!(set(&mut j, "sid=1; Secure", "https://example.com/"));
        for i in 0..MAX_COOKIES_PER_JAR { assert!(set(&mut j, &format!("f{i}=x"), "http://example.com/")); }
        assert_eq!(j.len(), MAX_COOKIES_PER_JAR);
        let h = get(&j, "https://example.com/").unwrap();
        let names: Vec<&str> = h.split("; ").collect();
        assert_eq!(names[0], "sid=1");
        assert!(!names.contains(&"f0=x"));
        assert!(names.contains(&"f299=x"));
    }
}
