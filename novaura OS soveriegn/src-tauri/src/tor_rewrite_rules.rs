//! Rewrites the HTML and CSS a Tor tab loads so every URL stays inside the tab's torweb space.
//! Tauri-free, so `pure-tests` can run it.
//!
//! This is a security boundary: a URL left unmapped in a resource hint or link is a direct
//! connection from the user's real IP. So the rewrite (lol_html) is followed by a check of the
//! output bytes that does not trust any parser's idea of context: every `<` + letter is read as a
//! start tag, and anything unsafe fails the whole page closed.

use crate::tor_url_rules::{to_torweb, FrameRole, TORWEB_ORIGIN};
use encoding_rs::Encoding;
use lol_html::html_content::{ContentType, Element, TextChunk, TextType};
use lol_html::{doc_comments, doc_text, element, end, text, AsciiCompatibleEncoding, HandlerResult, HtmlRewriter, Settings};
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashMap;

/// The most characters of visible text kept for a page.
pub const TEXT_LIMIT: usize = 200_000;

/// A rewritten document: bytes in the page's own encoding, plus its title and visible text.
#[derive(Debug, Clone, PartialEq)]
pub struct RewrittenDoc {
    pub html: Vec<u8>,
    pub title: Option<String>,
    pub text: String,
    /// The WHATWG name of the encoding the page was read and written in ("UTF-8", "windows-1252").
    /// Serve the page with this charset so the frame decodes it the same way.
    pub encoding: &'static str,
}

const DNS_PREFETCH_OFF: &str = r#"<meta http-equiv="x-dns-prefetch-control" content="off">"#;
const HTML_NS: &str = "http://www.w3.org/1999/xhtml";
const URL_ATTRS: [&str; 8] = ["href", "src", "action", "formaction", "poster", "background", "data", "xlink:href"];
const SRCSET_ATTRS: [&str; 2] = ["srcset", "imagesrcset"];
const FORBIDDEN_RELS: [&str; 7] = ["preconnect", "dns-prefetch", "prefetch", "prerender", "preload", "modulepreload", "manifest"];
const REMOVED_ELEMENTS: [&str; 4] = ["script", "object", "embed", "applet"];
/// `<noscript>` inside `<noscript>` text is rewritten this many levels deep, then dropped.
const MAX_NOSCRIPT_DEPTH: u8 = 4;

const E_ENCODING: &str = "This page uses a text encoding Sovereign can't check safely, so nothing was loaded.";
const E_MARKUP: &str = "This page has markup Sovereign couldn't check safely, so nothing was loaded.";
const E_PARSE: &str = "This page couldn't be read safely, so nothing was loaded.";

fn is_ws(b: u8) -> bool {
    matches!(b, b'\t' | b'\n' | 0x0C | b'\r' | b' ')
}

fn trim_ws(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_ascii() && is_ws(c as u8))
}

fn is_data_url(v: &str) -> bool {
    v.len() >= 5 && v.as_bytes()[..5].eq_ignore_ascii_case(b"data:")
}

// ---------------------------------------------------------------------------------------------
// URLs

/// Resolves `raw` against `base` and maps it into the tab's torweb space; `None` when it can't be
/// mapped. A fragment is kept, so in-page anchors on other pages still work.
pub fn map_url(raw: &str, base: &url::Url, token: &str, role: FrameRole) -> Option<String> {
    map_url_in(raw, base, token, role, encoding_rs::UTF_8)
}

/// [`map_url`], with the query encoded in the page's encoding, as a browser does.
fn map_url_in(raw: &str, base: &url::Url, token: &str, role: FrameRole, enc: &'static Encoding) -> Option<String> {
    let url = if enc == encoding_rs::UTF_8 {
        base.join(raw).ok()?
    } else {
        let encode = query_encoder(enc);
        url::Url::options().base_url(Some(base)).encoding_override(Some(&encode)).parse(raw).ok()?
    };
    let mut out = to_torweb(token, role, &url)?;
    if let Some(f) = url.fragment() {
        out.push('#');
        out.push_str(f);
    }
    Some(out)
}

fn query_encoder(enc: &'static Encoding) -> impl for<'s> Fn(&'s str) -> Cow<'s, [u8]> {
    move |s| enc.encode(s).0
}

/// The candidates of a `srcset` value as (url, descriptors), per the HTML parsing rules: a URL is
/// a run of non-whitespace (commas inside it stay), trailing commas end it.
fn parse_srcset(v: &str) -> Vec<(&str, &str)> {
    let b = v.as_bytes();
    let (n, mut i, mut out) = (b.len(), 0, Vec::new());
    loop {
        while i < n && (is_ws(b[i]) || b[i] == b',') {
            i += 1;
        }
        if i >= n {
            return out;
        }
        let start = i;
        while i < n && !is_ws(b[i]) {
            i += 1;
        }
        let mut end = i;
        let mut desc = "";
        if b[end - 1] == b',' {
            while end > start && b[end - 1] == b',' {
                end -= 1;
            }
        } else {
            while i < n && is_ws(b[i]) {
                i += 1;
            }
            // One level of parentheses, as browsers parse it: the first `)` ends it.
            let (ds, mut in_parens) = (i, false);
            while i < n {
                match b[i] {
                    b'(' => in_parens = true,
                    b')' => in_parens = false,
                    b',' if !in_parens => break,
                    _ => {}
                }
                i += 1;
            }
            desc = trim_ws(&v[ds..i]);
            i = (i + 1).min(n);
        }
        if end > start {
            out.push((&v[start..end], desc));
        }
    }
}

/// The `<meta http-equiv=refresh>` content split per the HTML "shared declarative refresh steps":
/// (delay digits, URL if any). `None` when the browser would ignore it.
fn parse_refresh(s: &str) -> Option<(String, Option<String>)> {
    let b = s.as_bytes();
    let n = b.len();
    let mut i = 0;
    let skip = |i: &mut usize| {
        while *i < n && is_ws(b[*i]) {
            *i += 1;
        }
    };
    skip(&mut i);
    let ds = i;
    while i < n && b[i].is_ascii_digit() {
        i += 1;
    }
    if i == ds && !(i < n && b[i] == b'.') {
        return None;
    }
    let delay = if i == ds { "0".to_string() } else { s[ds..i].to_string() };
    while i < n && (b[i].is_ascii_digit() || b[i] == b'.') {
        i += 1;
    }
    if i >= n {
        return Some((delay, None));
    }
    if !(b[i] == b';' || b[i] == b',' || is_ws(b[i])) {
        return None;
    }
    skip(&mut i);
    if i < n && (b[i] == b';' || b[i] == b',') {
        i += 1;
    }
    skip(&mut i);
    if i >= n {
        return Some((delay, None));
    }
    let remainder = i;
    let mut quote_at = None;
    if b[i].eq_ignore_ascii_case(&b'u') {
        let mut j = i + 1;
        if j < n && b[j].eq_ignore_ascii_case(&b'r') {
            j += 1;
            if j < n && b[j].eq_ignore_ascii_case(&b'l') {
                j += 1;
                skip(&mut j);
                if j < n && b[j] == b'=' {
                    j += 1;
                    skip(&mut j);
                    quote_at = Some(j);
                }
            }
        }
    } else {
        quote_at = Some(i);
    }
    let url = match quote_at {
        None => &s[remainder..],
        Some(mut k) => {
            let quote = (k < n && (b[k] == b'"' || b[k] == b'\'')).then(|| b[k] as char);
            if quote.is_some() {
                k += 1;
            }
            let rest = &s[k..];
            match quote.and_then(|q| rest.find(q)) {
                Some(e) => &rest[..e],
                None => rest,
            }
        }
    };
    Some((delay, Some(url.to_string())))
}

// ---------------------------------------------------------------------------------------------
// Character references and escaping

/// Decodes HTML character references the way the tokenizer does (`in_attr` applies the
/// attribute-value rule for legacy names without `;`).
fn decode_entities(s: &str, in_attr: bool) -> Cow<'_, str> {
    if !s.contains('&') {
        return Cow::Borrowed(s);
    }
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let (mut i, mut copied) = (0, 0);
    while let Some(off) = s[i..].find('&') {
        let amp = i + off;
        out.push_str(&s[copied..amp]);
        match char_ref(s, b, amp, in_attr) {
            Some((text, end)) => {
                out.push_str(&text);
                i = end;
            }
            None => {
                out.push('&');
                i = amp + 1;
            }
        }
        copied = i;
    }
    out.push_str(&s[copied..]);
    Cow::Owned(out)
}

fn char_ref(s: &str, b: &[u8], amp: usize, in_attr: bool) -> Option<(String, usize)> {
    let n = b.len();
    let mut j = amp + 1;
    if j < n && b[j] == b'#' {
        j += 1;
        let hex = j < n && (b[j] | 0x20) == b'x';
        if hex {
            j += 1;
        }
        let (start, mut v) = (j, 0u32);
        while j < n {
            let d = match (b[j] as char).to_digit(if hex { 16 } else { 10 }) {
                Some(d) => d,
                None => break,
            };
            v = (v * if hex { 16 } else { 10 } + d).min(0x11_0000);
            j += 1;
        }
        if j == start {
            return None;
        }
        if j < n && b[j] == b';' {
            j += 1;
        }
        let c = match v {
            0 | 0xD800..=0xDFFF | 0x11_0000.. => '\u{FFFD}',
            0x80..=0x9F => web_atoms::C1_REPLACEMENTS[(v - 0x80) as usize].unwrap_or(char::from_u32(v)?),
            _ => char::from_u32(v)?,
        };
        return Some((c.to_string(), j));
    }
    let mut best = None;
    let mut e = amp + 1;
    while e < n && e - amp <= 40 && b[e].is_ascii_alphanumeric() {
        e += 1;
        match web_atoms::NAMED_ENTITIES.get(&s[amp + 1..e]) {
            None => break,
            Some(&(0, _)) => {}
            Some(&v) => best = Some((e, v)),
        }
        if e < n && b[e] == b';' {
            if let Some(&v) = web_atoms::NAMED_ENTITIES.get(&s[amp + 1..=e]) {
                if v.0 != 0 {
                    best = Some((e + 1, v));
                }
            }
        }
    }
    let (end, (c1, c2)) = best?;
    if b[end - 1] != b';' && in_attr && end < n && (b[end] == b'=' || b[end].is_ascii_alphanumeric()) {
        return None;
    }
    let mut text = String::new();
    text.push(char::from_u32(c1)?);
    if c2 != 0 {
        text.push(char::from_u32(c2)?);
    }
    Some((text, end))
}

/// For a value lol_html writes into an attribute: it escapes `"` itself.
fn escape_attr(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;")
}

fn escape_text(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn collapse_ascii_ws(s: &str) -> String {
    s.split(|c: char| c.is_ascii() && is_ws(c as u8)).filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" ")
}

// ---------------------------------------------------------------------------------------------
// Encoding

struct Picked {
    enc: &'static Encoding,
    bom: usize,
}

/// The encoding the frame will decode the page with: BOM, then the HTTP label, then the
/// `<meta>` prescan, then UTF-8. Encodings the check below can't follow fail closed.
fn pick_encoding(body: &[u8], charset: Option<&str>) -> Result<Picked, String> {
    if let Some((enc, bom)) = Encoding::for_bom(body) {
        return if enc == encoding_rs::UTF_8 { Ok(Picked { enc, bom }) } else { Err(E_ENCODING.into()) };
    }
    if let Some(enc) = charset.and_then(|l| Encoding::for_label(l.trim().trim_matches(['"', '\'']).trim().as_bytes())) {
        return if enc.is_ascii_compatible() { Ok(Picked { enc, bom: 0 }) } else { Err(E_ENCODING.into()) };
    }
    // Not pinned by the transport: the browser may also honor a later <meta> or guess. Only
    // ISO-2022-JP (needs ESC) and UTF-16 (needs NUL) could then hide markup from the check.
    if body.iter().any(|&b| b == 0x1B || b == 0) {
        return Err(E_ENCODING.into());
    }
    let enc = match prescan(&body[..body.len().min(1024)]) {
        Some(e) if e == encoding_rs::X_USER_DEFINED => encoding_rs::WINDOWS_1252,
        Some(e) if e.is_ascii_compatible() => e,
        _ => encoding_rs::UTF_8,
    };
    Ok(Picked { enc, bom: 0 })
}

/// The WHATWG "prescan a byte stream to determine its encoding" algorithm.
fn prescan(b: &[u8]) -> Option<&'static Encoding> {
    let n = b.len();
    let mut i = 0;
    while i < n {
        if b[i..].starts_with(b"<!--") {
            i = find(b, i + 2, b"-->")? + 3;
            continue;
        }
        if i + 6 <= n && b[i] == b'<' && b[i + 1..i + 5].eq_ignore_ascii_case(b"meta") && (is_ws(b[i + 5]) || b[i + 5] == b'/') {
            i += 5;
            let mut seen: Vec<Vec<u8>> = Vec::new();
            let (mut got_pragma, mut need_pragma, mut charset) = (false, None, None::<Option<&'static Encoding>>);
            while let Some((name, value)) = prescan_attr(b, &mut i) {
                if seen.contains(&name) {
                    continue;
                }
                seen.push(name.clone());
                match name.as_slice() {
                    b"http-equiv" => got_pragma |= value == b"content-type",
                    b"content" if charset.is_none() => {
                        if let Some(e) = charset_from_content(&value) {
                            charset = Some(Some(e));
                            need_pragma = Some(true);
                        }
                    }
                    b"charset" => {
                        charset = Some(Encoding::for_label(&value));
                        need_pragma = Some(false);
                    }
                    _ => {}
                }
            }
            if let (Some(need), Some(Some(e))) = (need_pragma, charset) {
                if !need || got_pragma {
                    return Some(if e == encoding_rs::UTF_16BE || e == encoding_rs::UTF_16LE { encoding_rs::UTF_8 } else { e });
                }
            }
            i += 1;
            continue;
        }
        if b[i] == b'<' && i + 1 < n && (b[i + 1].is_ascii_alphabetic() || (b[i + 1] == b'/' && i + 2 < n && b[i + 2].is_ascii_alphabetic())) {
            while i < n && !is_ws(b[i]) && b[i] != b'>' {
                i += 1;
            }
            while prescan_attr(b, &mut i).is_some() {}
            i += 1;
            continue;
        }
        if b[i..].starts_with(b"<!") || b[i..].starts_with(b"</") || b[i..].starts_with(b"<?") {
            i = i + 1 + b[i + 1..].iter().position(|&c| c == b'>')? + 1;
            continue;
        }
        i += 1;
    }
    None
}

fn find(b: &[u8], from: usize, pat: &[u8]) -> Option<usize> {
    b.get(from..)?.windows(pat.len()).position(|w| w == pat).map(|k| from + k)
}

/// The prescan's "get an attribute": `None` at `>` or the end; values are ASCII-lowercased.
fn prescan_attr(b: &[u8], i: &mut usize) -> Option<(Vec<u8>, Vec<u8>)> {
    let n = b.len();
    while *i < n && (is_ws(b[*i]) || b[*i] == b'/') {
        *i += 1;
    }
    if *i >= n || b[*i] == b'>' {
        return None;
    }
    let (mut name, mut value) = (Vec::new(), Vec::new());
    loop {
        let c = *b.get(*i)?;
        if c == b'=' && !name.is_empty() {
            *i += 1;
            break;
        }
        if is_ws(c) {
            while *i < n && is_ws(b[*i]) {
                *i += 1;
            }
            if *b.get(*i)? != b'=' {
                return Some((name, value));
            }
            *i += 1;
            break;
        }
        if c == b'/' || c == b'>' {
            return Some((name, value));
        }
        name.push(c.to_ascii_lowercase());
        *i += 1;
    }
    while *i < n && is_ws(b[*i]) {
        *i += 1;
    }
    let c = *b.get(*i)?;
    if c == b'"' || c == b'\'' {
        *i += 1;
        loop {
            let d = *b.get(*i)?;
            *i += 1;
            if d == c {
                return Some((name, value));
            }
            value.push(d.to_ascii_lowercase());
        }
    }
    if c == b'>' {
        return Some((name, value));
    }
    loop {
        let d = *b.get(*i)?;
        if is_ws(d) || d == b'>' {
            return Some((name, value));
        }
        value.push(d.to_ascii_lowercase());
        *i += 1;
    }
}

/// "Extracting a character encoding from a meta element" (`content="text/html; charset=x"`).
fn charset_from_content(v: &[u8]) -> Option<&'static Encoding> {
    let n = v.len();
    let mut i = 0;
    loop {
        i = find(v, i, b"charset")? + 7;
        while i < n && is_ws(v[i]) {
            i += 1;
        }
        if i >= n || v[i] != b'=' {
            continue;
        }
        i += 1;
        while i < n && is_ws(v[i]) {
            i += 1;
        }
        let q = *v.get(i)?;
        if q == b'"' || q == b'\'' {
            let end = i + 1 + v[i + 1..].iter().position(|&c| c == q)?;
            return Encoding::for_label(&v[i + 1..end]);
        }
        let end = i + v[i..].iter().position(|&c| is_ws(c) || c == b';').unwrap_or(n - i);
        return Encoding::for_label(&v[i..end]);
    }
}

// ---------------------------------------------------------------------------------------------
// HTML

#[derive(Clone)]
struct Ctx<'a> {
    token: &'a str,
    role: FrameRole,
    enc: &'static Encoding,
    doc_url: url::Url,
    inject: bool,
    depth: u8,
}

#[derive(Default)]
struct TextOut {
    buf: String,
    chars: usize,
    space: bool,
    full: bool,
}

impl TextOut {
    fn put(&mut self, c: char) {
        if self.chars >= TEXT_LIMIT {
            self.full = true;
        } else {
            self.buf.push(c);
            self.chars += 1;
        }
    }
    fn push(&mut self, s: &str) {
        for c in s.chars() {
            if self.full {
                return;
            }
            if c.is_whitespace() {
                self.space = true;
            } else {
                if self.space && self.chars > 0 {
                    self.put(' ');
                }
                self.space = false;
                self.put(c);
            }
        }
    }
    fn end_node(&mut self) {
        self.space = true;
    }
}

struct State {
    base: url::Url,
    base_set: bool,
    injected: bool,
    title: Option<String>,
    title_buf: String,
    title_done: bool,
    text: TextOut,
    node: String,
    style: String,
    noscript: String,
}

/// Rewrites a document so every URL it can load stays inside the tab's torweb space. `charset` is
/// the HTTP Content-Type label, if any. Output keeps the page's own encoding.
pub fn rewrite_html(body: &[u8], charset: Option<&str>, token: &str, role: FrameRole, doc_url: &url::Url) -> Result<RewrittenDoc, String> {
    let picked = pick_encoding(body, charset)?;
    let ctx = Ctx { token, role, enc: picked.enc, doc_url: doc_url.clone(), inject: true, depth: 0 };
    let (mut html, title, text) = rewrite_pass(&body[picked.bom..], &ctx, doc_url.clone(), false)?;
    check_output(&html, picked.enc, token)?;
    if picked.bom > 0 {
        html.splice(0..0, body[..picked.bom].iter().copied());
    }
    Ok(RewrittenDoc { html, title, text, encoding: picked.enc.name() })
}

fn rewrite_pass(input: &[u8], ctx: &Ctx, base: url::Url, base_set: bool) -> Result<(Vec<u8>, Option<String>, String), String> {
    let state = RefCell::new(State {
        base,
        base_set,
        injected: false,
        title: None,
        title_buf: String::new(),
        title_done: false,
        text: TextOut::default(),
        node: String::new(),
        style: String::new(),
        noscript: String::new(),
    });
    let mut out = Vec::with_capacity(input.len() + 128);
    {
        let st = &state;
        let settings = Settings {
            element_content_handlers: vec![
                element!("*", |el| on_element(el, ctx, st)),
                text!("title", |c| {
                    on_title_text(c, st);
                    Ok(())
                }),
                text!("textarea", |c| {
                    if c.text_type() == TextType::RCData {
                        escape_lt(c);
                    }
                    Ok(())
                }),
                text!("style", |c| on_style_text(c, ctx, st)),
                text!("noscript", |c| on_noscript_text(c, ctx, st)),
                // Fallback text Chromium never shows; dropped so no markup hides in it.
                text!("iframe", drop_raw_text),
                text!("noembed", drop_raw_text),
                text!("noframes", drop_raw_text),
                text!("xmp", escape_raw_text),
                text!("plaintext", escape_raw_text),
            ],
            document_content_handlers: vec![
                doc_comments!(|c| {
                    c.remove();
                    Ok(())
                }),
                doc_text!(|c| {
                    on_doc_text(c, st);
                    Ok(())
                }),
                end!(|e| {
                    if ctx.inject && !st.borrow().injected {
                        e.append(DNS_PREFETCH_OFF, ContentType::Html);
                    }
                    Ok(())
                }),
            ],
            encoding: AsciiCompatibleEncoding::new(ctx.enc).ok_or(E_ENCODING)?,
            strict: false,
            ..Settings::new()
        };
        let mut rw = HtmlRewriter::new(settings, |c: &[u8]| out.extend_from_slice(c));
        rw.write(input).map_err(|_| E_PARSE.to_string())?;
        rw.end().map_err(|_| E_PARSE.to_string())?;
    }
    let st = state.into_inner();
    Ok((out, st.title, st.text.buf))
}

fn drop_raw_text(c: &mut TextChunk) -> HandlerResult {
    if c.text_type() == TextType::RawText {
        c.remove();
    }
    Ok(())
}

/// `<xmp>`/`<plaintext>` become `<pre>`, so their text is escaped to show the same.
fn escape_raw_text(c: &mut TextChunk) -> HandlerResult {
    if matches!(c.text_type(), TextType::RawText | TextType::PlainText) {
        let e = escape_text(c.as_str());
        if e != c.as_str() {
            c.set_str(e);
        }
    }
    Ok(())
}

/// RCDATA decodes references, so a raw `<` can become `&lt;` without changing the text.
fn escape_lt(c: &mut TextChunk) {
    if c.as_str().contains('<') {
        let s = c.as_str().replace('<', "&lt;");
        c.set_str(s);
    }
}

fn on_title_text(c: &mut TextChunk, st: &RefCell<State>) {
    if c.text_type() != TextType::RCData {
        return;
    }
    {
        let mut s = st.borrow_mut();
        if !s.title_done {
            s.title_buf.push_str(c.as_str());
            if c.last_in_text_node() {
                s.title_done = true;
                let t = collapse_ascii_ws(&decode_entities(&s.title_buf, false));
                s.title = (!t.is_empty()).then_some(t);
            }
        }
    }
    escape_lt(c);
}

fn on_doc_text(c: &mut TextChunk, st: &RefCell<State>) {
    match c.text_type() {
        TextType::Data => {
            let mut s = st.borrow_mut();
            if !s.text.full && s.node.len() < TEXT_LIMIT * 8 {
                s.node.push_str(c.as_str());
            }
            if c.last_in_text_node() {
                let node = std::mem::take(&mut s.node);
                let decoded = decode_entities(&node, false).into_owned();
                s.text.push(&decoded);
                s.text.end_node();
            }
        }
        // CDATA only exists in SVG/MathML; markup inside it is never kept.
        TextType::CDataSection if c.as_str().contains('<') => c.remove(),
        _ => {}
    }
}

fn on_style_text(c: &mut TextChunk, ctx: &Ctx, st: &RefCell<State>) -> HandlerResult {
    let tt = c.text_type();
    if !matches!(tt, TextType::RawText | TextType::Data) {
        return Ok(());
    }
    let mut s = st.borrow_mut();
    s.style.push_str(c.as_str());
    if !c.last_in_text_node() {
        c.remove();
        return Ok(());
    }
    let raw = std::mem::take(&mut s.style);
    let base = s.base.clone();
    drop(s);
    let new = if tt == TextType::RawText {
        neutralize_css_for_html(&css_rewrite(&raw, &base, ctx.token, ctx.role)).into_owned()
    } else {
        // An SVG <style>: ordinary text, so references are decoded first and escaped after.
        let decoded = decode_entities(&raw, false);
        let css = css_rewrite(&decoded, &base, ctx.token, ctx.role);
        if css == decoded { raw } else { escape_text(&css) }
    };
    c.replace(&new, ContentType::Html);
    Ok(())
}

/// The frame has no scripts, so `<noscript>` content is shown: lol_html hands it over as raw
/// text, which is rewritten with a nested pass and put back as markup.
fn on_noscript_text(c: &mut TextChunk, ctx: &Ctx, st: &RefCell<State>) -> HandlerResult {
    if c.text_type() != TextType::RawText {
        return Ok(());
    }
    let mut s = st.borrow_mut();
    s.noscript.push_str(c.as_str());
    if !c.last_in_text_node() {
        c.remove();
        return Ok(());
    }
    let raw = std::mem::take(&mut s.noscript);
    let (base, base_set) = (s.base.clone(), s.base_set);
    drop(s);
    if ctx.depth >= MAX_NOSCRIPT_DEPTH {
        c.remove();
        return Ok(());
    }
    let inner = Ctx { inject: false, depth: ctx.depth + 1, ..ctx.clone() };
    let bytes = ctx.enc.encode(&raw).0;
    let (html, _, text) = rewrite_pass(&bytes, &inner, base, base_set)?;
    let html = ctx.enc.decode_without_bom_handling(&html).0.into_owned();
    {
        let mut s = st.borrow_mut();
        s.text.push(&text);
        s.text.end_node();
    }
    c.replace(&html, ContentType::Html);
    Ok(())
}

fn on_element(el: &mut Element, ctx: &Ctx, st: &RefCell<State>) -> HandlerResult {
    let tag = el.tag_name();
    let html_ns = el.namespace_uri() == HTML_NS;
    {
        let mut s = st.borrow_mut();
        if ctx.inject && !s.injected && tag != "html" {
            s.injected = true;
            if tag == "head" {
                el.prepend(DNS_PREFETCH_OFF, ContentType::Html);
            } else {
                el.before(DNS_PREFETCH_OFF, ContentType::Html);
            }
        }
    }
    if REMOVED_ELEMENTS.contains(&tag.as_str()) {
        el.remove();
        return Ok(());
    }
    match tag.as_str() {
        "base" => {
            let mut s = st.borrow_mut();
            if html_ns && !s.base_set {
                if let Some(href) = el.get_attribute("href") {
                    // Only the first <base href> counts; an unusable one falls back to the page URL.
                    s.base_set = true;
                    if let Ok(u) = ctx.doc_url.join(trim_ws(&decode_entities(&href, true))) {
                        if matches!(u.scheme(), "http" | "https") {
                            s.base = u;
                        }
                    }
                }
            }
            el.remove();
            return Ok(());
        }
        "link" => {
            if let Some(rel) = el.get_attribute("rel") {
                if rel_is_forbidden(&decode_entities(&rel, true)) {
                    el.remove();
                    return Ok(());
                }
            }
        }
        "noscript" if html_ns => {
            el.remove_and_keep_content();
            return Ok(());
        }
        "xmp" | "plaintext" if html_ns => el.set_tag_name("pre")?,
        _ => {}
    }
    rewrite_attributes(el, &tag, ctx, st)
}

fn rel_is_forbidden(rel: &str) -> bool {
    rel.split(|c: char| c.is_ascii() && is_ws(c as u8)).any(|t| FORBIDDEN_RELS.iter().any(|f| t.eq_ignore_ascii_case(f)))
}

/// An element's attributes, edited in memory and written back once as a new start tag, so the
/// work per element stays linear however many attributes it has. Duplicates are dropped on read
/// (the browser keeps only the first).
struct Attrs {
    /// (name as written, lowercase name, raw value); `None` once removed.
    list: Vec<Option<(String, String, String)>>,
    index: HashMap<String, usize>,
    changed: bool,
}

impl Attrs {
    fn read(el: &Element) -> Self {
        let mut a = Attrs { list: Vec::new(), index: HashMap::new(), changed: false };
        for attr in el.attributes() {
            let lower = attr.name();
            if a.index.contains_key(&lower) {
                a.changed = true;
                continue;
            }
            a.index.insert(lower.clone(), a.list.len());
            a.list.push(Some((attr.name_preserve_case(), lower, attr.value())));
        }
        a
    }

    fn get(&self, name: &str) -> Option<&str> {
        let i = *self.index.get(name)?;
        self.list[i].as_ref().map(|(_, _, v)| v.as_str())
    }

    fn set(&mut self, name: &str, value: String) {
        match self.index.get(name).copied() {
            Some(i) if self.list[i].is_some() => {
                let slot = self.list[i].as_mut().unwrap();
                if slot.2 != value {
                    slot.2 = value;
                    self.changed = true;
                }
            }
            _ => {
                self.index.insert(name.to_string(), self.list.len());
                self.list.push(Some((name.to_string(), name.to_string(), value)));
                self.changed = true;
            }
        }
    }

    fn remove(&mut self, name: &str) {
        if let Some(i) = self.index.remove(name) {
            if self.list[i].take().is_some() {
                self.changed = true;
            }
        }
    }

    /// Replaces the start tag when anything changed; otherwise the original bytes stay.
    fn write(self, el: &mut Element) {
        if !self.changed {
            return;
        }
        let mut tag = format!("<{}", el.tag_name_preserve_case());
        for (name, _, value) in self.list.into_iter().flatten() {
            tag.push(' ');
            tag.push_str(&name);
            tag.push_str("=\"");
            tag.push_str(&value.replace('"', "&quot;"));
            tag.push('"');
        }
        tag.push_str(if el.is_self_closing() { " />" } else { ">" });
        el.start_tag().replace(&tag, ContentType::Html);
    }
}

/// `None` when the element must be removed; otherwise the new `content`, if the refresh has a URL.
fn meta_refresh_content(attrs: &Attrs, ctx: &Ctx, base: &url::Url) -> Option<Option<String>> {
    let content = decode_entities(attrs.get("content").unwrap_or(""), true).into_owned();
    let Some((delay, Some(target))) = parse_refresh(&content) else { return Some(None) };
    let m = map_url_in(trim_ws(&target), base, ctx.token, ctx.role, ctx.enc)?;
    Some(Some(escape_attr(&format!("{delay};url={m}"))))
}

fn keeps_data_url(attrs: &Attrs, tag: &str, attr: &str) -> bool {
    match (tag, attr) {
        ("img" | "source", "src") | ("video", "poster") | ("image" | "feimage", "href" | "xlink:href") => true,
        ("input", "src") => attrs.get("type").is_some_and(|t| trim_ws(&decode_entities(t, true)).eq_ignore_ascii_case("image")),
        _ => false,
    }
}

/// Rewrites the attributes (a meta CSP, or a refresh that can't be mapped, removes the element).
fn rewrite_attributes(el: &mut Element, tag: &str, ctx: &Ctx, st: &RefCell<State>) -> HandlerResult {
    let base = st.borrow().base.clone();
    let mut a = Attrs::read(el);
    if tag == "meta" {
        let equiv = a.get("http-equiv").map(|v| trim_ws(&decode_entities(v, true)).to_ascii_lowercase());
        match equiv.as_deref() {
            Some("content-security-policy") => {
                el.remove();
                return Ok(());
            }
            Some("refresh") => match meta_refresh_content(&a, ctx, &base) {
                None => {
                    el.remove();
                    return Ok(());
                }
                Some(Some(content)) => a.set("content", content),
                Some(None) => {}
            },
            _ => {}
        }
    }
    let removed: Vec<String> = a
        .index
        .keys()
        .filter(|n| n.starts_with("on") || matches!(n.as_str(), "ping" | "srcdoc" | "attributionsrc") || n.contains('<'))
        .cloned()
        .collect();
    for name in removed {
        a.remove(&name);
    }
    for attr in URL_ATTRS {
        let Some(raw) = a.get(attr).map(str::to_string) else { continue };
        let value = decode_entities(&raw, true);
        let v = trim_ws(&value);
        // Empty and in-page (`#`) references resolve against the frame's own torweb URL.
        if v.is_empty() || v.starts_with('#') {
            continue;
        }
        let role = if attr == "src" && matches!(tag, "iframe" | "frame") { FrameRole::Nested } else { ctx.role };
        match map_url_in(v, &base, ctx.token, role, ctx.enc) {
            Some(m) => a.set(attr, escape_attr(&m)),
            None if is_data_url(v) && keeps_data_url(&a, tag, attr) => {}
            None => a.remove(attr),
        }
    }
    for attr in SRCSET_ATTRS {
        let Some(raw) = a.get(attr).map(str::to_string) else { continue };
        let value = decode_entities(&raw, true);
        let keep_data = matches!(tag, "img" | "source");
        let parts: Vec<String> = parse_srcset(&value)
            .into_iter()
            .filter_map(|(u, d)| {
                let m = if keep_data && is_data_url(u) { u.to_string() } else { map_url_in(u, &base, ctx.token, ctx.role, ctx.enc)? };
                Some(if d.is_empty() { m } else { format!("{m} {d}") })
            })
            .collect();
        if parts.is_empty() {
            a.remove(attr);
        } else {
            a.set(attr, escape_attr(&parts.join(", ")));
        }
    }
    if let Some(raw) = a.get("style").map(str::to_string) {
        let value = decode_entities(&raw, true);
        let css = css_rewrite(&value, &base, ctx.token, ctx.role);
        if css != value {
            a.set("style", escape_attr(&css));
        }
    }
    let target = match tag {
        "a" | "area" | "form" => Some("target"),
        "button" | "input" => Some("formtarget"),
        _ => None,
    };
    if let Some(t) = target.filter(|t| a.get(t).is_some()) {
        a.set(t, "_self".to_string());
    }
    if matches!(tag, "video" | "audio") {
        a.set("preload", "none".to_string());
    }
    // No raw `<` left in any value, so no markup can hide in one. One pass over the list.
    for slot in a.list.iter_mut().flatten() {
        if slot.2.contains('<') {
            slot.2 = slot.2.replace('<', "&lt;");
            a.changed = true;
        }
    }
    a.write(el);
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The output check

struct ScannedTag {
    name: Vec<u8>,
    attrs: Vec<(Vec<u8>, Vec<u8>)>,
}

/// Reads every `<` + ASCII letter in the output as the start of a tag, whatever context a parser
/// would put it in, and fails if any such tag could load something outside torweb or run code.
/// The page's encoding is ASCII-compatible and never swallows `<`, quotes or delimiters, so every
/// element a browser could build from these bytes is one of the tags read here.
fn check_output(out: &[u8], enc: &'static Encoding, token: &str) -> Result<(), String> {
    let mut budget = out.len().saturating_mul(8).saturating_add(1 << 20);
    let mut i = 0;
    while let Some(off) = out[i..].iter().position(|&b| b == b'<') {
        let p = i + off;
        if p + 1 < out.len() && out[p + 1].is_ascii_alphabetic() {
            let (tag, used) = scan_start_tag(out, p + 1);
            budget = budget.checked_sub(used).ok_or(E_MARKUP)?;
            if let Some(tag) = tag {
                check_tag(&tag, enc, token)?;
            }
        }
        i = p + 1;
    }
    Ok(())
}

/// The HTML tokenizer's start-tag states from the tag name on. `None` when the input ends inside
/// the tag (the browser drops it). Also returns the bytes read.
fn scan_start_tag(b: &[u8], start: usize) -> (Option<ScannedTag>, usize) {
    #[derive(Clone, Copy)]
    enum S {
        Name,
        BeforeAttr,
        AttrName,
        AfterAttrName,
        BeforeValue,
        Quoted(u8),
        Unquoted,
        AfterQuoted,
        SelfClosing,
    }
    let mut tag = ScannedTag { name: Vec::new(), attrs: Vec::new() };
    let mut s = S::Name;
    let mut i = start;
    while i < b.len() {
        let c = b[i];
        let done = || i + 1 - start;
        match s {
            S::Name => match c {
                _ if is_ws(c) => s = S::BeforeAttr,
                b'/' => s = S::SelfClosing,
                b'>' => return (Some(tag), done()),
                _ => tag.name.push(c.to_ascii_lowercase()),
            },
            S::BeforeAttr => match c {
                _ if is_ws(c) => {}
                b'/' | b'>' => {
                    s = S::AfterAttrName;
                    continue;
                }
                b'=' => {
                    tag.attrs.push((vec![b'='], Vec::new()));
                    s = S::AttrName;
                }
                _ => {
                    tag.attrs.push((Vec::new(), Vec::new()));
                    s = S::AttrName;
                    continue;
                }
            },
            S::AttrName => match c {
                _ if is_ws(c) || c == b'/' || c == b'>' => {
                    s = S::AfterAttrName;
                    continue;
                }
                b'=' => s = S::BeforeValue,
                _ => tag.attrs.last_mut().unwrap().0.push(c.to_ascii_lowercase()),
            },
            S::AfterAttrName => match c {
                _ if is_ws(c) => {}
                b'/' => s = S::SelfClosing,
                b'=' => s = S::BeforeValue,
                b'>' => return (Some(tag), done()),
                _ => {
                    tag.attrs.push((Vec::new(), Vec::new()));
                    s = S::AttrName;
                    continue;
                }
            },
            S::BeforeValue => match c {
                _ if is_ws(c) => {}
                b'"' | b'\'' => s = S::Quoted(c),
                b'>' => return (Some(tag), done()),
                _ => {
                    s = S::Unquoted;
                    continue;
                }
            },
            S::Quoted(q) => {
                if c == q {
                    s = S::AfterQuoted;
                } else {
                    tag.attrs.last_mut().unwrap().1.push(c);
                }
            }
            S::Unquoted => match c {
                _ if is_ws(c) => s = S::BeforeAttr,
                b'>' => return (Some(tag), done()),
                _ => tag.attrs.last_mut().unwrap().1.push(c),
            },
            S::AfterQuoted => match c {
                _ if is_ws(c) => s = S::BeforeAttr,
                b'/' => s = S::SelfClosing,
                b'>' => return (Some(tag), done()),
                _ => {
                    s = S::BeforeAttr;
                    continue;
                }
            },
            S::SelfClosing => match c {
                b'>' => return (Some(tag), done()),
                _ => {
                    s = S::BeforeAttr;
                    continue;
                }
            },
        }
        i += 1;
    }
    (None, b.len() - start)
}

fn check_tag(tag: &ScannedTag, enc: &'static Encoding, token: &str) -> Result<(), String> {
    let name = String::from_utf8_lossy(&tag.name);
    if REMOVED_ELEMENTS.contains(&name.as_ref()) || name == "base" {
        return Err(E_MARKUP.into());
    }
    let attrs: Vec<(String, String)> = tag
        .attrs
        .iter()
        .map(|(n, v)| (String::from_utf8_lossy(n).into_owned(), decode_entities(&enc.decode_without_bom_handling(v).0, true).into_owned()))
        .collect();
    for (n, v) in &attrs {
        let ok = match n.as_str() {
            _ if n.starts_with("on") => false,
            "ping" | "srcdoc" | "attributionsrc" => false,
            "srcset" | "imagesrcset" => parse_srcset(v).iter().all(|(u, _)| safe_url(u, &name, n, token)),
            "rel" if name == "link" => !rel_is_forbidden(v),
            "http-equiv" if name == "meta" => !trim_ws(v).eq_ignore_ascii_case("content-security-policy"),
            "content" if name == "meta" => {
                let refresh = attrs.iter().any(|(n, v)| n == "http-equiv" && trim_ws(v).eq_ignore_ascii_case("refresh"));
                !refresh || parse_refresh(v).and_then(|(_, u)| u).is_none_or(|u| safe_url(&u, &name, "content", token))
            }
            _ if URL_ATTRS.contains(&n.as_str()) => safe_url(v, &name, n, token),
            _ => true,
        };
        if !ok {
            return Err(E_MARKUP.into());
        }
    }
    Ok(())
}

/// Whether a URL value can only load from the tab's torweb space (or the page itself, or an
/// inline `data:` image). Tabs and newlines are removed and C0/space trimmed, as the URL parser does.
fn safe_url(v: &str, tag: &str, attr: &str, token: &str) -> bool {
    let cleaned: String = v.chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')).collect();
    let t = cleaned.trim_matches(|c: char| c <= ' ').to_ascii_lowercase();
    if t.is_empty() || t.starts_with('#') {
        return true;
    }
    if t.starts_with(&format!("{TORWEB_ORIGIN}/{token}/")) || t.starts_with(&format!("{TORWEB_ORIGIN}/{token}.n/")) {
        return true;
    }
    is_data_url(&t)
        && match attr {
            "src" => !matches!(tag, "iframe" | "frame"),
            "srcset" | "imagesrcset" | "poster" | "background" => true,
            "href" | "xlink:href" => matches!(tag, "image" | "feimage"),
            _ => false,
        }
}

// ---------------------------------------------------------------------------------------------
// CSS

/// Rewrites a stylesheet's URLs into the tab's torweb space (Top role).
pub fn rewrite_css(css: &str, token: &str, sheet_url: &url::Url) -> String {
    css_rewrite(css, sheet_url, token, FrameRole::Top)
}

fn css_rewrite(css: &str, base: &url::Url, token: &str, role: FrameRole) -> String {
    let stripped = strip_font_face_local(css);
    rewrite_css_urls(&stripped, base, token, role)
}

fn css_comment_end(b: &[u8], i: usize) -> usize {
    find(b, i + 2, b"*/").map_or(b.len(), |k| k + 2)
}

fn is_valid_escape(b: &[u8], i: usize) -> bool {
    i < b.len() && b[i] == b'\\' && !matches!(b.get(i + 1), Some(b'\n' | b'\r' | 0x0C))
}

fn is_name_char(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_' || c == b'-' || c >= 0x80
}

fn ident_start(b: &[u8], i: usize) -> bool {
    match b.get(i) {
        Some(&c) if c.is_ascii_alphabetic() || c == b'_' || c >= 0x80 => true,
        Some(b'\\') => is_valid_escape(b, i),
        Some(b'-') => match b.get(i + 1) {
            Some(&c) if c.is_ascii_alphabetic() || c == b'_' || c == b'-' || c >= 0x80 => true,
            Some(b'\\') => is_valid_escape(b, i + 1),
            _ => false,
        },
        _ => false,
    }
}

/// A CSS escape after the backslash at `i - 1`: the character and the index after it.
fn css_escape(s: &str, i: usize) -> (char, usize) {
    let b = s.as_bytes();
    let mut j = i;
    while j < b.len() && j - i < 6 && b[j].is_ascii_hexdigit() {
        j += 1;
    }
    if j > i {
        let v = u32::from_str_radix(&s[i..j], 16).unwrap_or(0xFFFD);
        if b.get(j) == Some(&b'\r') && b.get(j + 1) == Some(&b'\n') {
            j += 2;
        } else if b.get(j).is_some_and(|&c| is_ws(c)) {
            j += 1;
        }
        let c = match v {
            0 | 0xD800..=0xDFFF | 0x11_0000.. => '\u{FFFD}',
            _ => char::from_u32(v).unwrap_or('\u{FFFD}'),
        };
        return (c, j);
    }
    match s[i..].chars().next() {
        Some(c) => (c, i + c.len_utf8()),
        None => ('\u{FFFD}', i),
    }
}

fn consume_ident(s: &str, mut i: usize) -> (usize, String) {
    let b = s.as_bytes();
    let mut name = String::new();
    while i < b.len() {
        if is_valid_escape(b, i) {
            let (c, j) = css_escape(s, i + 1);
            name.push(c);
            i = j;
        } else if is_name_char(b[i]) {
            let c = s[i..].chars().next().unwrap();
            name.push(c);
            i += c.len_utf8();
        } else {
            break;
        }
    }
    (i, name)
}

/// A string token starting at the quote at `i`: (index after it, value, well-formed).
fn css_string(s: &str, i: usize) -> (usize, String, bool) {
    let b = s.as_bytes();
    let q = b[i];
    let mut j = i + 1;
    let mut value = String::new();
    while j < b.len() {
        match b[j] {
            c if c == q => return (j + 1, value, true),
            b'\n' | b'\r' | 0x0C => return (j, value, false),
            b'\\' => {
                if j + 1 >= b.len() {
                    j += 1;
                } else if matches!(b[j + 1], b'\n' | 0x0C) {
                    j += 2;
                } else if b[j + 1] == b'\r' {
                    j += if b.get(j + 2) == Some(&b'\n') { 3 } else { 2 };
                } else {
                    let (c, k) = css_escape(s, j + 1);
                    value.push(c);
                    j = k;
                }
            }
            _ => {
                let c = s[j..].chars().next().unwrap();
                value.push(c);
                j += c.len_utf8();
            }
        }
    }
    (j, value, true)
}

enum UrlArg {
    /// The whole `url(...)` ends before this index, with this value.
    Whole(usize, String),
    /// `url("..." modifiers)`: the string at this index is handled as a string inside `url(`.
    StringInside(usize),
    /// A bad URL token; skip to this index unchanged.
    Bad(usize),
}

fn css_url_arg(s: &str, mut j: usize) -> UrlArg {
    let b = s.as_bytes();
    let n = b.len();
    while j < n && is_ws(b[j]) {
        j += 1;
    }
    if j < n && (b[j] == b'"' || b[j] == b'\'') {
        let (end, value, ok) = css_string(s, j);
        let mut k = end;
        while k < n && is_ws(b[k]) {
            k += 1;
        }
        return if ok && k < n && b[k] == b')' { UrlArg::Whole(k + 1, value) } else { UrlArg::StringInside(j) };
    }
    let mut value = String::new();
    while j < n {
        match b[j] {
            b')' => return UrlArg::Whole(j + 1, value),
            c if is_ws(c) => {
                while j < n && is_ws(b[j]) {
                    j += 1;
                }
                return if j >= n { UrlArg::Whole(n, value) } else if b[j] == b')' { UrlArg::Whole(j + 1, value) } else { bad_url(s, j) };
            }
            b'"' | b'\'' | b'(' | 0..=0x08 | 0x0B | 0x0E..=0x1F | 0x7F => return bad_url(s, j),
            b'\\' if is_valid_escape(b, j) => {
                let (c, k) = css_escape(s, j + 1);
                value.push(c);
                j = k;
            }
            b'\\' => return bad_url(s, j),
            _ => {
                let c = s[j..].chars().next().unwrap();
                value.push(c);
                j += c.len_utf8();
            }
        }
    }
    UrlArg::Whole(n, value)
}

fn bad_url(s: &str, mut j: usize) -> UrlArg {
    let b = s.as_bytes();
    while j < b.len() {
        if b[j] == b')' {
            return UrlArg::Bad(j + 1);
        }
        j += if is_valid_escape(b, j) { 2 } else { 1 };
    }
    UrlArg::Bad(b.len())
}

/// The replacement string token for a URL value; `None` keeps the original (empty, in-page `#`,
/// or `data:`). An unmappable URL becomes `""`, which loads nothing.
fn css_url_token(value: &str, base: &url::Url, token: &str, role: FrameRole) -> Option<String> {
    let v = trim_ws(value);
    if v.is_empty() || v.starts_with('#') || is_data_url(v) {
        return None;
    }
    let mapped = map_url(v, base, token, role).unwrap_or_default();
    let mut out = String::with_capacity(mapped.len() + 2);
    out.push('"');
    for c in mapped.chars() {
        match c {
            '"' | '\\' => {
                out.push('\\');
                out.push(c);
            }
            c if (c as u32) < 0x20 || c == '\u{7f}' => out.push_str(&format!("\\{:x} ", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    Some(out)
}

fn rewrite_css_urls(s: &str, base: &url::Url, token: &str, role: FrameRole) -> String {
    let b = s.as_bytes();
    let n = b.len();
    let mut out = String::with_capacity(n + n / 8);
    let mut copied = 0;
    let mut i = 0;
    let mut fns: Vec<String> = Vec::new();
    let mut at_rule: Option<String> = None;
    let mut import_next = false;
    let replace = |out: &mut String, from: usize, to: usize, text: &str, copied: &mut usize| {
        out.push_str(&s[*copied..from]);
        out.push_str(text);
        *copied = to;
    };
    while i < n {
        let c = b[i];
        if c == b'/' && b.get(i + 1) == Some(&b'*') {
            i = css_comment_end(b, i);
            continue;
        }
        let in_namespace = at_rule.as_deref() == Some("namespace");
        if c == b'"' || c == b'\'' {
            let (end, value, ok) = css_string(s, i);
            let url_string = matches!(fns.last().map(String::as_str), Some("url" | "src" | "image-set" | "-webkit-image-set")) || (import_next && fns.is_empty());
            if ok && url_string && !in_namespace {
                if let Some(t) = css_url_token(&value, base, token, role) {
                    replace(&mut out, i, end, &t, &mut copied);
                }
            }
            import_next = false;
            i = end;
            continue;
        }
        if c.is_ascii_digit() || (c == b'.' && b.get(i + 1).is_some_and(u8::is_ascii_digit)) {
            while i < n && (b[i].is_ascii_digit() || b[i] == b'.') {
                i += 1;
            }
            if ident_start(b, i) {
                i = consume_ident(s, i).0;
            }
            import_next = false;
            continue;
        }
        if ident_start(b, i) {
            let (end, name) = consume_ident(s, i);
            import_next = false;
            if b.get(end) != Some(&b'(') {
                i = end;
                continue;
            }
            let fname = name.to_ascii_lowercase();
            if fname == "url" {
                match css_url_arg(s, end + 1) {
                    UrlArg::Whole(close, value) => {
                        if !in_namespace {
                            if let Some(t) = css_url_token(&value, base, token, role) {
                                replace(&mut out, i, close, &format!("url({t})"), &mut copied);
                            }
                        }
                        i = close;
                    }
                    UrlArg::StringInside(at) => {
                        fns.push(fname);
                        i = at;
                    }
                    UrlArg::Bad(close) => i = close,
                }
                continue;
            }
            fns.push(fname);
            i = end + 1;
            continue;
        }
        match c {
            b'@' if ident_start(b, i + 1) => {
                let (end, name) = consume_ident(s, i + 1);
                let name = name.to_ascii_lowercase();
                import_next = name == "import";
                at_rule = Some(name);
                i = end;
                continue;
            }
            b'(' => fns.push(String::new()),
            b')' => {
                fns.pop();
            }
            b'{' | b'}' | b';' => {
                at_rule = None;
                fns.clear();
            }
            b'\\' if is_valid_escape(b, i) => {
                i = css_escape(s, i + 1).1;
                continue;
            }
            _ => {}
        }
        if !is_ws(c) {
            import_next = false;
        }
        i += if c >= 0x80 { s[i..].chars().next().map_or(1, char::len_utf8) } else { 1 };
    }
    out.push_str(&s[copied..]);
    out
}

/// Splits at `sep` outside strings, comments and brackets: (piece, followed by `sep`).
fn split_top(s: &str, sep: u8) -> Vec<(&str, bool)> {
    let b = s.as_bytes();
    let (mut out, mut depth, mut start, mut i) = (Vec::new(), 0usize, 0, 0);
    while i < b.len() {
        match b[i] {
            b'/' if b.get(i + 1) == Some(&b'*') => {
                i = css_comment_end(b, i);
                continue;
            }
            b'"' | b'\'' => {
                i = css_string(s, i).0;
                continue;
            }
            b'\\' => {
                i += 2;
                continue;
            }
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => depth = depth.saturating_sub(1),
            c if c == sep && depth == 0 => {
                out.push((&s[start..i], true));
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    out.push((&s[start.min(b.len())..], false));
    out
}

/// Drops `local(...)` from `@font-face` `src` (installed fonts identify a computer), and the whole
/// `src` when nothing else is left.
fn strip_font_face_local(s: &str) -> Cow<'_, str> {
    if !s.to_ascii_lowercase().contains("font-face") {
        return Cow::Borrowed(s);
    }
    let b = s.as_bytes();
    let (mut out, mut copied, mut i) = (String::with_capacity(s.len()), 0, 0);
    while i < b.len() {
        match b[i] {
            b'/' if b.get(i + 1) == Some(&b'*') => i = css_comment_end(b, i),
            b'"' | b'\'' => i = css_string(s, i).0,
            b'\\' => i += 2,
            b'@' if ident_start(b, i + 1) => {
                let (end, name) = consume_ident(s, i + 1);
                i = end;
                if !name.eq_ignore_ascii_case("font-face") {
                    continue;
                }
                let Some(open) = (i..b.len()).find(|&k| b[k] == b'{' || b[k] == b';') else { break };
                if b[open] == b';' {
                    // Resume past the `;`, so repeated keywords can't make this quadratic.
                    i = open + 1;
                    continue;
                }
                let mut depth = 0usize;
                let mut k = open;
                let close = loop {
                    if k >= b.len() {
                        break b.len();
                    }
                    match b[k] {
                        b'/' if b.get(k + 1) == Some(&b'*') => {
                            k = css_comment_end(b, k);
                            continue;
                        }
                        b'"' | b'\'' => {
                            k = css_string(s, k).0;
                            continue;
                        }
                        b'\\' => {
                            k += 2;
                            continue;
                        }
                        b'{' => depth += 1,
                        b'}' => {
                            depth -= 1;
                            if depth == 0 {
                                break k;
                            }
                        }
                        _ => {}
                    }
                    k += 1;
                };
                out.push_str(&s[copied..=open]);
                out.push_str(&clean_font_face_body(&s[open + 1..close.min(b.len())]));
                copied = close.min(b.len());
                i = copied;
            }
            _ => i += 1,
        }
    }
    out.push_str(&s[copied.min(s.len())..]);
    Cow::Owned(out)
}

fn clean_font_face_body(body: &str) -> String {
    let mut out = String::with_capacity(body.len());
    for (decl, sep) in split_top(body, b';') {
        let colon = split_top(decl, b':');
        if colon.len() > 1 && trim_ws(colon[0].0).eq_ignore_ascii_case("src") {
            let name_len = colon[0].0.len() + 1;
            let kept: Vec<&str> = split_top(&decl[name_len..], b',')
                .into_iter()
                .map(|(e, _)| e)
                .filter(|e| !trim_ws(e).to_ascii_lowercase().starts_with("local("))
                .collect();
            if kept.iter().all(|e| trim_ws(e).is_empty()) {
                continue;
            }
            out.push_str(&decl[..name_len]);
            out.push_str(&kept.join(","));
        } else {
            out.push_str(decl);
        }
        if sep {
            out.push(';');
        }
    }
    out
}

/// For CSS inside an HTML `<style>`: drops `<!--` and escapes `<` before a letter, `!`, `/` or `?`
/// (`\3c ` is the same character to CSS), so nothing in the block can read as markup.
fn neutralize_css_for_html(css: &str) -> Cow<'_, str> {
    if !css.contains('<') {
        return Cow::Borrowed(css);
    }
    let b = css.as_bytes();
    let (mut out, mut copied, mut i) = (String::with_capacity(css.len() + 16), 0, 0);
    let (mut in_comment, mut quote) = (false, None::<u8>);
    while i < b.len() {
        let c = b[i];
        if c == b'<' {
            if !in_comment && quote.is_none() && b[i..].starts_with(b"<!--") {
                out.push_str(&css[copied..i]);
                i += 4;
                copied = i;
                continue;
            }
            if b.get(i + 1).is_some_and(|&d| d.is_ascii_alphabetic() || matches!(d, b'!' | b'/' | b'?')) {
                out.push_str(&css[copied..i]);
                out.push_str("\\3c ");
                copied = i + 1;
            }
        } else if in_comment {
            if c == b'*' && b.get(i + 1) == Some(&b'/') {
                in_comment = false;
                i += 1;
            }
        } else if let Some(q) = quote {
            if c == b'\\' {
                i += 1;
            } else if c == q || c == b'\n' {
                quote = None;
            }
        } else if c == b'/' && b.get(i + 1) == Some(&b'*') {
            in_comment = true;
            i += 1;
        } else if c == b'"' || c == b'\'' {
            quote = Some(c);
        }
        i += 1;
    }
    out.push_str(&css[copied..]);
    Cow::Owned(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tor_url_rules::FrameRole;
    use std::cell::RefCell;
    use std::collections::HashSet;

    const TOK: &str = "0123456789abcdef0123456789abcdef";
    const FIXTURE: &str = include_str!("tor_rewrite_fixture.html");
    const META: &str = r#"<meta http-equiv="x-dns-prefetch-control" content="off">"#;

    fn doc() -> url::Url {
        url::Url::parse("https://site.example/a/b.html").unwrap()
    }
    fn t(p: &str) -> String {
        format!("http://torweb.localhost/{TOK}/https/site.example{p}")
    }
    fn rw_role(html: &str, role: FrameRole) -> String {
        String::from_utf8(rewrite_html(html.as_bytes(), None, TOK, role, &doc()).unwrap().html).unwrap()
    }
    fn rw(html: &str) -> String {
        rw_role(html, FrameRole::Top)
    }
    /// Reparses `html` with lol_html and returns (tag, attribute name, raw value) for every attribute.
    fn attrs(html: &str) -> Vec<(String, String, String)> {
        let found = RefCell::new(Vec::new());
        lol_html::rewrite_str(
            html,
            lol_html::RewriteStrSettings {
                element_content_handlers: vec![lol_html::element!("*", |el| {
                    for a in el.attributes() {
                        found.borrow_mut().push((el.tag_name(), a.name(), a.value()));
                    }
                    Ok(())
                })],
                strict: false,
                ..lol_html::RewriteStrSettings::new()
            },
        )
        .unwrap();
        found.into_inner()
    }
    fn attr(html: &str, tag: &str, name: &str) -> Option<String> {
        attrs(html).into_iter().find(|(t, n, _)| t == tag && n == name).map(|(_, _, v)| v)
    }
    fn all(html: &str, name: &str) -> Vec<String> {
        attrs(html).into_iter().filter(|(_, n, _)| n == name).map(|(_, _, v)| v).collect()
    }
    fn has_link_tag(out: &str) -> bool {
        out.to_ascii_lowercase().contains("<link")
    }

    #[test]
    fn rewrites_every_url_attribute() {
        let out = rw(FIXTURE);
        let listed = ["href", "src", "action", "formaction", "poster", "background", "data", "xlink:href", "srcset"];
        let mut seen = HashSet::new();
        for (tag, name, value) in attrs(&out) {
            if !listed.contains(&name.as_str()) {
                continue;
            }
            seen.insert(name.clone());
            let prefix = if name == "src" && (tag == "iframe" || tag == "frame") {
                format!("http://torweb.localhost/{TOK}.n/")
            } else {
                format!("http://torweb.localhost/{TOK}/")
            };
            if name == "srcset" {
                for cand in value.split(", ") {
                    assert!(cand.starts_with(&prefix), "<{tag} {name}> candidate {cand:?}");
                }
            } else {
                assert!(value.starts_with(&prefix), "<{tag} {name}={value:?}>");
            }
        }
        for name in ["href", "src", "action", "formaction", "poster", "background", "xlink:href", "srcset"] {
            assert!(seen.contains(name), "the fixture has no {name} left to check");
        }
        // style="" goes through rewrite_css too.
        assert_eq!(attr(&out, "td", "style"), Some(format!("background-image: url(&quot;{}&quot;)", t("/img/cell.png"))));
        assert_eq!(attr(&out, "iframe", "src"), Some(format!("http://torweb.localhost/{TOK}.n/https/site.example/embed/widget.html")));
    }

    #[test]
    fn root_relative_and_relative_urls_are_resolved() {
        let out = rw(r#"<a href="/about">1</a><a href="c.html">2</a><a href="../../../x">3</a><img src="//cdn.example/y.png">"#);
        assert_eq!(all(&out, "href"), vec![t("/about"), t("/a/c.html"), t("/x")]);
        assert_eq!(attr(&out, "img", "src"), Some(format!("http://torweb.localhost/{TOK}/https/cdn.example/y.png")));
        assert_eq!(map_url("/about", &doc(), TOK, FrameRole::Top), Some(t("/about")));
        assert_eq!(map_url("../../../x", &doc(), TOK, FrameRole::Top), Some(t("/x")));
        assert_eq!(map_url("c.html#part", &doc(), TOK, FrameRole::Top), Some(t("/a/c.html#part")));
        assert_eq!(map_url("javascript:x", &doc(), TOK, FrameRole::Top), None);
    }

    #[test]
    fn base_href_is_applied_then_removed() {
        let out = rw(r#"<head><base href="https://other.example/dir/"></head><a href="p">p</a>"#);
        assert_eq!(attr(&out, "a", "href"), Some(format!("http://torweb.localhost/{TOK}/https/other.example/dir/p")));
        assert!(!out.to_ascii_lowercase().contains("<base"), "{out}");
        // Only the first <base href> counts.
        let out = rw(r#"<base href="https://one.example/"><base href="https://two.example/"><a href="p">p</a>"#);
        assert_eq!(attr(&out, "a", "href"), Some(format!("http://torweb.localhost/{TOK}/https/one.example/p")));
    }

    #[test]
    fn meta_refresh_is_mapped_and_non_http_removed() {
        let out = rw(r#"<meta http-equiv="refresh" content="5;url=/next">"#);
        assert!(out.contains(&format!(r#"content="5;url={}""#, t("/next"))), "{out}");
        let out = rw(r#"<meta http-equiv="refresh" content="0;url=javascript:x">"#);
        assert!(!out.contains("refresh") && !out.contains("javascript"), "{out}");
    }

    #[test]
    fn meta_refresh_variants() {
        for (content, want) in [
            ("0; URL='/x'", format!("0;url={}", t("/x"))),
            ("0;URL=/z", format!("0;url={}", t("/z"))),
            ("3;/y", format!("3;url={}", t("/y"))),
            ("2, url=\"/w\"", format!("2;url={}", t("/w"))),
            ("10", "10".to_string()),
        ] {
            let out = rw(&format!(r#"<meta http-equiv="Refresh" content="{}">"#, content.replace('"', "&quot;")));
            assert_eq!(all(&out, "content").last().map(String::as_str), Some(want.as_str()), "{content}");
        }
        let out = rw(r#"<meta http-equiv="refresh" content="0;url=&quot;http://localhost/x&quot;">"#);
        assert!(!out.contains("refresh"), "{out}");
    }

    #[test]
    fn scripts_handlers_and_js_urls_are_removed() {
        let input = format!(
            "{FIXTURE}{}",
            r#"<script>alert(1)</script><script src="/s.js"></script><a href="javascript:alert(1)" onclick="x()">j</a><a href="mailto:a@b.example">m</a><img src="/i.png" onerror="x()"><object data="/o"><a href="/fallback">f</a></object><embed src="/e"><applet code="A"></applet><svg><script>x()</script></svg>"#
        );
        let out = rw(&input).to_ascii_lowercase();
        for bad in ["<script", "onclick=", "onload=", "onerror=", "javascript:", "mailto:", "<object", "<embed", "<applet"] {
            assert!(!out.contains(bad), "{bad} survived");
        }
    }

    #[test]
    fn targets_become_self() {
        let out = rw(r#"<a href="/x" target="_blank">x</a><form action="/f" target="x"></form><area href="/m" target="_top"><button formtarget="_blank">b</button>"#);
        assert_eq!(all(&out, "target"), vec!["_self", "_self", "_self"]);
        assert_eq!(attr(&out, "button", "formtarget").as_deref(), Some("_self"));
    }

    #[test]
    fn resource_hints_and_page_csp_are_dropped() {
        let out = rw(concat!(
            r#"<link rel="preconnect" href="https://a.example"><link rel="dns-prefetch" href="//b.example">"#,
            r#"<link rel="prefetch" href="/p"><link rel="prerender" href="/r"><link rel="preload" href="/f" as="font">"#,
            r#"<link rel="modulepreload" href="/m.js"><link rel="manifest" href="/app.webmanifest">"#,
            r#"<LINK REL="PreConnect" HREF="//c.example"><link rel="pre&#99;onnect" href="//d.example"><link rel="icon x&#9;dns-prefetch" href="//e.example">"#,
            r#"<meta http-equiv="Content-Security-Policy" content="default-src *"><a href="/x" ping="/p">x</a>"#,
        ));
        assert!(!has_link_tag(&out), "{out}");
        assert!(!out.to_ascii_lowercase().contains("content-security-policy"), "{out}");
        assert!(!out.contains("ping="), "{out}");
        // Other links stay, mapped.
        let out = rw(r#"<link rel="stylesheet" href="/s.css">"#);
        assert_eq!(attr(&out, "link", "href"), Some(t("/s.css")));
    }

    #[test]
    fn dns_prefetch_off_meta_is_injected() {
        let out = rw(FIXTURE);
        assert_eq!(out.matches(META).count(), 1, "{out}");
        assert!(out.find(META).unwrap() < out.find("<link").unwrap());
        assert!(out.find("<head>").unwrap() < out.find(META).unwrap());
        let out = rw("<p>hi</p>");
        assert!(out.starts_with(META), "{out}");
        let out = rw("<!DOCTYPE html><html><body><p>hi</p></body></html>");
        assert_eq!(out, format!("<!DOCTYPE html><html>{META}<body><p>hi</p></body></html>"));
    }

    #[test]
    fn noscript_content_is_kept_and_rewritten() {
        let out = rw(r#"<noscript><img src="/n.png"></noscript>"#);
        assert!(out.contains(&format!(r#"<img src="{}">"#, t("/n.png"))), "{out}");
        assert!(!out.to_ascii_lowercase().contains("<noscript"), "{out}");
        let out = rw(r#"<head><noscript><link rel="preconnect" href="https://x.example"><link rel="stylesheet" href="/ns.css"></noscript></head>"#);
        assert!(!out.contains("preconnect"), "{out}");
        assert_eq!(attr(&out, "link", "href"), Some(t("/ns.css")));
    }

    #[test]
    fn style_attributes_and_style_blocks_are_rewritten() {
        let out = rw(r#"<div style="background:url(/bg.png)"></div>"#);
        assert!(out.contains(&t("/bg.png")), "{out}");
        let out = rw(r#"<style>@import "x.css"; .a{background:url('i.png')}</style>"#);
        assert!(out.contains(&format!("@import \"{}\"", t("/a/x.css"))), "{out}");
        assert!(out.contains(&format!("url(\"{}\")", t("/a/i.png"))), "{out}");
        // Entities in a style attribute are decoded before the CSS is read.
        let out = rw(r#"<div style="background:url(&quot;/q.png&quot;)"></div>"#);
        assert!(out.contains(&t("/q.png")), "{out}");
    }

    #[test]
    fn css_rewrites_urls_imports_and_image_set() {
        let sheet = url::Url::parse("https://site.example/css/s.css").unwrap();
        let c = |p: &str| format!("\"{}\"", t(&format!("/css/{p}")));
        let css = r#"a{b:url(a.png)} b{b:url("a b.png")} c{b:url( 'c.png' )} @import "d.css"; @import url(e.css); x{b:image-set("f.png" 1x, url(g.png) 2x)} y{b:-webkit-image-set("h.png" 1x)} z{b:url(data:image/png;base64,AA==)}"#;
        let out = rewrite_css(css, TOK, &sheet);
        assert!(out.contains(&format!("url({})", c("a.png"))), "{out}");
        assert!(out.contains(&format!("url({})", c("a%20b.png"))), "{out}");
        assert!(out.contains(&format!("url({})", c("c.png"))), "{out}");
        assert!(out.contains(&format!("@import {}", c("d.css"))), "{out}");
        assert!(out.contains(&format!("url({})", c("e.css"))), "{out}");
        assert!(out.contains(&format!("image-set({} 1x, url({}) 2x)", c("f.png"), c("g.png"))), "{out}");
        assert!(out.contains(&format!("-webkit-image-set({} 1x)", c("h.png"))), "{out}");
        assert!(out.contains("url(data:image/png;base64,AA==)"), "{out}");
    }

    #[test]
    fn css_escapes_comments_strings_and_namespaces() {
        let sheet = url::Url::parse("https://site.example/css/s.css").unwrap();
        let css = r#"a{b:\75 rl(a.png)} b{b:u\72l(b.png)} @namespace svg url(http://www.w3.org/2000/svg); /* url(c.png) */ c{content:"url(d.png)"} d{b:url(javascript:x)} e{b:image-set("i.avif" type("image/avif"))} f{fill:url(#g)}"#;
        let out = rewrite_css(css, TOK, &sheet);
        assert!(out.contains(&format!("url(\"{}\")", t("/css/a.png"))), "{out}");
        assert!(out.contains(&format!("url(\"{}\")", t("/css/b.png"))), "{out}");
        assert!(out.contains("@namespace svg url(http://www.w3.org/2000/svg);"), "{out}");
        assert!(out.contains("/* url(c.png) */"), "{out}");
        assert!(out.contains(r#"content:"url(d.png)""#), "{out}");
        assert!(out.contains(r#"d{b:url("")}"#), "{out}");
        assert!(out.contains(r#"type("image/avif")"#), "{out}");
        assert!(out.contains("url(#g)"), "{out}");
        assert!(!out.contains("javascript"), "{out}");
    }

    #[test]
    fn css_strips_font_face_local() {
        let sheet = url::Url::parse("https://site.example/css/s.css").unwrap();
        let out = rewrite_css(r#"@font-face{font-family:A;src:local("Arial"), url(x.woff2) format("woff2")}"#, TOK, &sheet);
        assert!(!out.contains("local("), "{out}");
        assert!(out.contains(&format!("url(\"{}\") format(\"woff2\")", t("/css/x.woff2"))), "{out}");
        let out = rewrite_css("@font-face{font-family:X;src:local(X)}", TOK, &sheet);
        assert!(!out.contains("src:"), "{out}");
        assert!(out.contains("font-family:X"), "{out}");
        // local() outside @font-face is left alone.
        let out = rewrite_css("@media print{@font-face{src:local(Y),url(y.woff)}} p{x:local(z)}", TOK, &sheet);
        assert!(!out.contains("local(Y)") && out.contains("local(z)"), "{out}");
    }

    #[test]
    fn title_and_text_are_extracted() {
        let r = rewrite_html(
            b"<title>Hello &amp; co</title><style>.x{}</style><script>evil()</script><p>Hi   there</p>",
            None, TOK, FrameRole::Top, &doc(),
        )
        .unwrap();
        assert_eq!(r.title.as_deref(), Some("Hello & co"));
        assert_eq!(r.text, "Hi there");
        let big = format!("<p>{}</p>", "x".repeat(300_000));
        let r = rewrite_html(big.as_bytes(), None, TOK, FrameRole::Top, &doc()).unwrap();
        assert_eq!(r.text.chars().count(), TEXT_LIMIT);
        let r = rewrite_html(b"<p>no title</p><svg><title>tip</title></svg>", None, TOK, FrameRole::Top, &doc()).unwrap();
        assert_eq!(r.title, None);
    }

    #[test]
    fn non_utf8_bytes_are_preserved() {
        let r = rewrite_html(b"<p>caf\xE9</p><a href=\"/caf%E9\">x</a>", Some("windows-1252"), TOK, FrameRole::Top, &doc()).unwrap();
        assert!(r.html.windows(11).any(|w| w == b"<p>caf\xE9</p>"), "{:?}", String::from_utf8_lossy(&r.html));
        let out = String::from_utf8_lossy(&r.html).into_owned();
        assert_eq!(attr(&out, "a", "href"), Some(t("/caf%E9")));
        assert_eq!(r.text, "café x");
        // A non-ASCII query is encoded in the page's encoding, as a browser would.
        let r = rewrite_html(b"<a href=\"/s?q=caf\xE9\">x</a>", Some("windows-1252"), TOK, FrameRole::Top, &doc()).unwrap();
        assert_eq!(attr(&String::from_utf8_lossy(&r.html), "a", "href"), Some(t("/s?q=caf%E9")));
    }

    #[test]
    fn unmappable_urls_fail_closed() {
        let out = rw(r#"<img src="http://localhost/x"><a href="http://192.168.1.1/">r</a>"#);
        assert_eq!(attr(&out, "img", "src"), None);
        assert_eq!(attr(&out, "a", "href"), None);
        assert!(!out.contains("localhost/x") && !out.contains("192.168.1.1"), "{out}");
    }

    #[test]
    fn svg_documents_are_rewritten() {
        let svg = concat!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">"#,
            r#"<foreignObject><link rel="preconnect" href="https://x.example"/></foreignObject>"#,
            r##"<image xlink:href="https://x.example/a.png"/><use href="#i"/><feImage href="/f.png"/>"##,
            r#"<style>.a{fill:url(#g)} .b{background:url(/bg.png)}</style></svg>"#
        );
        let pic = url::Url::parse("https://x.example/pic.svg").unwrap();
        let r = rewrite_html(svg.as_bytes(), Some("utf-8"), TOK, FrameRole::Top, &pic).unwrap();
        let out = String::from_utf8(r.html).unwrap();
        let x = |p: &str| format!("http://torweb.localhost/{TOK}/https/x.example{p}");
        assert!(!has_link_tag(&out), "{out}");
        assert_eq!(attr(&out, "image", "xlink:href"), Some(x("/a.png")));
        assert_eq!(attr(&out, "use", "href").as_deref(), Some("#i"));
        assert_eq!(attr(&out, "feimage", "href"), Some(x("/f.png")));
        assert!(out.contains("url(#g)") && out.contains(&format!("url(\"{}\")", x("/bg.png"))), "{out}");
    }

    #[test]
    fn srcset_descriptors_commas_and_imagesrcset() {
        let out = rw(r#"<img srcset="/a,b.png 1x, /c.png  2x , /d.png 100w">"#);
        assert_eq!(attr(&out, "img", "srcset"), Some(format!("{} 1x, {} 2x, {} 100w", t("/a,b.png"), t("/c.png"), t("/d.png"))));
        let out = rw(r#"<img srcset="/ok.png 1x, http://localhost/no.png 2x"><img srcset="javascript:x 1x">"#);
        assert_eq!(all(&out, "srcset"), vec![format!("{} 1x", t("/ok.png"))]);
        let out = rw(r#"<link rel="icon" href="/i.png" imagesrcset="/i1.png 1x, /i2.png 2x" imagesizes="50vw">"#);
        assert_eq!(attr(&out, "link", "imagesrcset"), Some(format!("{} 1x, {} 2x", t("/i1.png"), t("/i2.png"))));
        assert_eq!(attr(&out, "link", "imagesizes").as_deref(), Some("50vw"));
    }

    #[test]
    fn attributes_with_entities_whitespace_and_uppercase() {
        let out = rw(r#"<A HREF="  /p?a=1&amp;b=2  ">p</A><IMG SRC="/u.png"><a href="&#x2F;e">e</a>"#);
        assert_eq!(all(&out, "href"), vec![t("/p?a=1&amp;b=2"), t("/e")]);
        assert_eq!(attr(&out, "img", "src"), Some(t("/u.png")));
        // Duplicates of a rewritten attribute go; the browser would use the first.
        let out = rw(r#"<a href="/one" href="javascript:x">d</a>"#);
        assert_eq!(all(&out, "href"), vec![t("/one")]);
    }

    #[test]
    fn srcdoc_and_attributionsrc_are_removed() {
        let out = rw(r#"<iframe srcdoc="&lt;link rel=preconnect href=//x.example&gt;" src="/f"></iframe><img src="/i" attributionsrc="https://x.example">"#);
        assert_eq!(attr(&out, "iframe", "srcdoc"), None);
        assert_eq!(attr(&out, "img", "attributionsrc"), None);
        assert!(!out.contains("x.example"), "{out}");
    }

    #[test]
    fn template_contents_are_rewritten() {
        let out = rw(r#"<template><a href="/t">t</a><img src="i.png"></template>"#);
        assert_eq!(attr(&out, "a", "href"), Some(t("/t")));
        assert_eq!(attr(&out, "img", "src"), Some(t("/a/i.png")));
    }

    #[test]
    fn data_urls_are_kept_only_where_images_load() {
        let d = "data:image/png;base64,AA==";
        let out = rw(&format!(
            r#"<img src="{d}"><input type="image" src="{d}"><a href="data:text/html,x">a</a><iframe src="data:text/html,x"></iframe><form action="data:text/html,x"></form>"#
        ));
        assert_eq!(attr(&out, "img", "src").as_deref(), Some(d));
        assert_eq!(attr(&out, "input", "src").as_deref(), Some(d));
        assert_eq!(attr(&out, "a", "href"), None);
        assert_eq!(attr(&out, "iframe", "src"), None);
        assert_eq!(attr(&out, "form", "action"), None);
    }

    #[test]
    fn fragment_only_references_stay_in_the_page() {
        let out = rw(r##"<a href="#top">top</a><svg><use href="#icon"/><rect style="fill:url(#g)"/></svg>"##);
        assert_eq!(attr(&out, "a", "href").as_deref(), Some("#top"));
        assert_eq!(attr(&out, "use", "href").as_deref(), Some("#icon"));
        assert!(out.contains("url(#g)"), "{out}");
    }

    #[test]
    fn frames_and_nested_documents_use_the_nested_role() {
        let out = rw(r#"<frameset><frame src="/f.html"></frameset>"#);
        assert_eq!(attr(&out, "frame", "src"), Some(format!("http://torweb.localhost/{TOK}.n/https/site.example/f.html")));
        let n = |p: &str| format!("http://torweb.localhost/{TOK}.n/https/site.example{p}");
        let out = rw_role(r#"<a href="/x">x</a><img src="/i.png"><div style="background:url(/b.png)"></div>"#, FrameRole::Nested);
        assert_eq!(attr(&out, "a", "href"), Some(n("/x")));
        assert_eq!(attr(&out, "img", "src"), Some(n("/i.png")));
        assert!(out.contains(&n("/b.png")), "{out}");
    }

    #[test]
    fn encodings_that_cannot_be_checked_fail_closed() {
        let go = |b: &[u8], cs: Option<&str>| rewrite_html(b, cs, TOK, FrameRole::Top, &doc());
        assert!(go(b"\xFF\xFE<\0p\0>\0", None).is_err());
        assert!(go(b"<p>x</p>", Some("utf-16")).is_err());
        assert!(go(b"<p>x</p>", Some("iso-2022-jp")).is_err());
        assert!(go(b"<p>x</p>", Some("hz-gb-2312")).is_err());
        // Unlabeled, the browser may guess ISO-2022-JP (ESC) or UTF-16 (NUL).
        assert!(go(b"<p>\x1b$B$3\x1b(B</p>", None).is_err());
        assert!(go(b"<p>a\0b</p>", None).is_err());
        assert!(go(b"<meta charset=\"iso-2022-jp\"><p>\x1b$B$3\x1b(B</p>", None).is_err());
        // With a transport label the browser can't guess, so those bytes are fine.
        assert!(go(b"<p>\x1b$B$3\x1b(B</p>", Some("windows-1252")).is_ok());
        assert!(go(b"<p>x</p>", Some("\"UTF-8\"")).is_ok());
    }

    #[test]
    fn meta_prescan_and_bom_pick_the_encoding() {
        let r = rewrite_html(b"<meta charset=\"windows-1252\"><title>caf\xE9</title>", None, TOK, FrameRole::Top, &doc()).unwrap();
        assert_eq!(r.title.as_deref(), Some("café"));
        assert!(r.html.windows(4).any(|w| w == b"caf\xE9"));
        let r = rewrite_html(b"<meta http-equiv=\"Content-Type\" content=\"text/html; charset=windows-1252\"><title>\xE9</title>", None, TOK, FrameRole::Top, &doc()).unwrap();
        assert_eq!(r.title.as_deref(), Some("é"));
        // A UTF-8 BOM wins over the label, and is kept.
        let r = rewrite_html(b"\xEF\xBB\xBF<title>caf\xC3\xA9</title>", Some("windows-1252"), TOK, FrameRole::Top, &doc()).unwrap();
        assert_eq!(r.title.as_deref(), Some("café"));
        assert!(r.html.starts_with(b"\xEF\xBB\xBF"));
    }

    #[test]
    fn parser_divergences_cannot_hide_markup() {
        for evil in [
            r#"<div><svg></div><![CDATA[><link rel=preconnect href=https://evil.example>]]>"#,
            r#"<svg/><style><a title="</style><link rel=preconnect href=https://evil.example>"></a></style>"#,
            r#"<svg><meta http-equiv="Content-Security-Policy" content="x"><![CDATA[><!--]]><p><link rel=preconnect href=https://evil.example>-->"#,
            r#"<noscript><p title="</noscript><link rel=preconnect href=https://evil.example>"></noscript>"#,
            r#"<!-- <link rel=preconnect href=https://evil.example> -->"#,
            r#"<textarea><link rel=preconnect href=https://evil.example></textarea>"#,
            r#"<title><link rel=preconnect href=https://evil.example></title>"#,
            r#"<xmp><link rel=preconnect href=https://evil.example></xmp>"#,
            r#"<iframe src="/f"><link rel=preconnect href=https://evil.example></iframe>"#,
            r#"<style>/* <link rel=preconnect href=https://evil.example> */</style>"#,
            r#"<p data-x="<a href='https://evil.example'>x</a>">p</p>"#,
        ] {
            match rewrite_html(evil.as_bytes(), None, TOK, FrameRole::Top, &doc()) {
                Err(_) => {}
                Ok(r) => {
                    let out = String::from_utf8(r.html).unwrap();
                    assert!(!has_link_tag(&out) && !out.contains("<a href='https://evil"), "{evil}\n=> {out}");
                }
            }
        }
        let out = rw(r#"<xmp><b>&</b></xmp>"#);
        assert_eq!(out, format!("{META}<pre>&lt;b&gt;&amp;&lt;/b&gt;</pre>"));
    }

    #[test]
    fn safety_check_rejects_markup_left_anywhere() {
        let ok = format!(r#"<a href="{}">x</a><img src="data:image/png;base64,AA=="><p title="a &lt; b">"#, t("/x"));
        assert!(check_output(ok.as_bytes(), encoding_rs::UTF_8, TOK).is_ok());
        for bad in [
            r#"<p title="<link rel=preconnect href=https://e.example>">"#,
            r#"<x-y a='<a href="https://e.example">'>"#,
            r#"<link rel="stylesheet" href="https://e.example/s.css">"#,
            r#"<meta http-equiv="refresh" content="0;url=https://e.example">"#,
            r#"<a href="data:text/html,x">"#,
            r#"<a href="	http://e.example">"#,
            r#"<img src="/x" onerror="y">"#,
            r#"<base href="https://e.example/">"#,
            r#"<iframe srcdoc="x">"#,
        ] {
            assert!(check_output(bad.as_bytes(), encoding_rs::UTF_8, TOK).is_err(), "{bad}");
        }
        // Adversarial overlap can't make the check quadratic.
        let dos = format!("<x y=\"{}", "<a ".repeat(200_000));
        assert!(check_output(dos.as_bytes(), encoding_rs::UTF_8, TOK).is_err());
        // rewrite_html runs the check: markup lol_html leaves untouched (inside an end tag) still
        // fails the page closed.
        let r = rewrite_html(br#"<p>x</p <a href="https://evil.example/">"#, None, TOK, FrameRole::Top, &doc());
        assert!(r.is_err());
    }

    #[test]
    fn pages_with_markup_inside_text_still_load() {
        // Ordinary pages put tag-like text in comments, textareas, attributes, CSS and fallback
        // content; that must not trip the output check.
        for page in [
            r#"<!-- <script src="https://old.example/a.js"></script> --><p>x</p>"#,
            r#"<textarea><a href="https://x.example">code</a></textarea>"#,
            r#"<title>A <b>bold</b> title</title>"#,
            r#"<p data-tip="<a href='https://x.example'>tip</a>">p</p>"#,
            r#"<style>/* <a href=https://x.example> */ p::after{content:"<script>"}</style>"#,
            r#"<iframe src="/f"><a href="https://x.example">fallback</a></iframe>"#,
            r#"<frameset><frame src="/f"><noframes><a href="https://x.example">no frames</a></noframes></frameset>"#,
            r#"<xmp><a href="https://x.example">sample</a></xmp>"#,
            r#"<svg><style><![CDATA[ .a{fill:red} ]]></style><text><![CDATA[ <a href="https://x.example"> ]]></text></svg>"#,
            r#"<img src="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'><image href='https://x.example/i.png'/></svg>">"#,
        ] {
            assert!(rewrite_html(page.as_bytes(), None, TOK, FrameRole::Top, &doc()).is_ok(), "{page}");
        }
    }

    #[test]
    fn the_encoding_used_is_reported() {
        let enc = |b: &[u8], cs: Option<&str>| rewrite_html(b, cs, TOK, FrameRole::Top, &doc()).unwrap().encoding;
        assert_eq!(enc(b"<p>x</p>", Some("windows-1252")), "windows-1252");
        assert_eq!(enc(b"<p>x</p>", Some("latin1")), "windows-1252");
        assert_eq!(enc(b"<meta charset=shift_jis><p>x</p>", None), "Shift_JIS");
        assert_eq!(enc(b"<p>x</p>", None), "UTF-8");
        assert_eq!(enc(b"<p>x</p>", Some("no-such-label")), "UTF-8");
        assert_eq!(enc(b"\xEF\xBB\xBF<p>x</p>", Some("windows-1252")), "UTF-8");
    }

    #[test]
    fn untouched_markup_is_byte_identical() {
        let input = "<!DOCTYPE html>\n<html><head><title>X</title></head><body><p class=a id=\"b\">Hi <b>there</b> &copy; 2026</p></body></html>";
        assert_eq!(rw(input), input.replace("<head>", &format!("<head>{META}")));
    }

    #[test]
    fn srcset_nested_parens_cannot_hide_a_candidate() {
        // Browsers track one level of parentheses: the first `)` ends it, the next `,` ends the
        // candidate, so `https://evil.example/y.png 2x` is a real second candidate.
        for page in [
            r#"<img srcset="/a.png 1x((), https://evil.example/y.png 2x">"#,
            r#"<picture><source srcset="/a.png 1x((), https://evil.example/y.png 2x"></picture>"#,
        ] {
            if let Ok(r) = rewrite_html(page.as_bytes(), None, TOK, FrameRole::Top, &doc()) {
                let out = String::from_utf8(r.html).unwrap();
                assert!(!out.contains("https://evil.example"), "{out}");
                assert!(out.contains(&format!("http://torweb.localhost/{TOK}/https/evil.example/y.png 2x")), "{out}");
            }
        }
        assert_eq!(parse_srcset("/a.png 1x((), /b.png 2x"), vec![("/a.png", "1x(()"), ("/b.png", "2x")]);
    }

    #[test]
    fn many_attributes_rewrite_in_linear_time() {
        for attr in [r#" d{}="<""#, " on{}=x", r#" href="/{}""#] {
            let mut page = String::from("<a");
            for i in 0..50_000 {
                page.push_str(&attr.replace("{}", &i.to_string()));
            }
            page.push_str(">x</a>");
            let start = std::time::Instant::now();
            let _ = rewrite_html(page.as_bytes(), None, TOK, FrameRole::Top, &doc());
            assert!(start.elapsed() < std::time::Duration::from_secs(5), "{attr}: {:?}", start.elapsed());
        }
        // Duplicates and case still follow the browser: the first wins, SVG names keep their case.
        let out = rw(r#"<svg viewBox="0 0 1 1"><a href="/one" HREF="/two" onclick="x" title="a<b">x</a></svg>"#);
        assert_eq!(all(&out, "href"), vec![t("/one")]);
        assert!(out.contains(r#"viewBox="0 0 1 1""#), "{out}");
        assert_eq!(attr(&out, "a", "title").as_deref(), Some("a&lt;b"));
    }

    #[test]
    fn font_face_scan_is_linear() {
        let sheet = url::Url::parse("https://site.example/css/s.css").unwrap();
        let css = format!("{};", "@font-face ".repeat(100_000));
        let start = std::time::Instant::now();
        let _ = rewrite_css(&css, TOK, &sheet);
        assert!(start.elapsed() < std::time::Duration::from_secs(5), "{:?}", start.elapsed());
    }
}
