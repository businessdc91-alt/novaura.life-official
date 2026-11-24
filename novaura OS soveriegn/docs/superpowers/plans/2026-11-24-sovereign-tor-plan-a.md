# Sovereign Tor — Plan A: Built-in Arti, Tor Tabs, and the Research Move — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tor works inside Sovereign with nothing to install:
- `.onion` and `https://` sites open in Tor tabs as real pages, with scripts off and every byte
  through an in-process Arti client;
- the Browser's onion search and research features use that client and stop writing to disk.

**Architecture:**
- One `arti_client::TorClient` lives in the Tauri process.
- Tor tabs are iframes on a custom `torweb` scheme. The Rust handler:
  - rebuilds each request;
  - fetches it through Arti, with per-(tab, first-party site) isolation and rustls with Mozilla
    roots;
  - rewrites HTML and CSS so every URL stays inside the tab's torweb space;
  - attaches a no-script CSP.
- The Browser chrome learns what the frame loaded from `novaura://tor-tab-navigated` events. It
  keeps a per-tab history and makes every security choice itself.
- Pure logic sits in `tor_*_rules.rs` files and in `tor_wire.rs`, tested through `pure-tests`.

**Tech Stack:**
- Rust (Tauri 2):
  - `arti-client` 0.48 (`rustls` feature);
  - `rustls` 0.23 with `ring`, `tokio-rustls` 0.26, `webpki-roots` 1;
  - `hyper` 1, `hyper-util`, `http-body-util`;
  - `lol_html` 2, `url` 2, `psl` 2, `sha3` 0.10, `cookie` 0.18, `flate2`, `brotli`, `getrandom` 0.3.
- JS: React and `@noble/hashes` (already installed).

**Spec:** `novaura OS soveriegn/docs/superpowers/specs/2026-11-24-sovereign-tor-design.md`
(approved 2026-11-24; planning refinements are recorded in its decisions log).

**Scope:** this is Plan A of the spec's split.
- **Plan B** (written after A lands, against A's real interfaces) covers:
  - downloads through Tor (Goal 7);
  - media click-to-play with Range requests (Goal 8);
  - Settings → Tor (Goal 11).
- **Plan C** covers bridges.
- **Interim behavior until B:** a file link shows an in-tab notice and saves nothing. Media plays
  only when it fits the subresource bound.
- **Recommendation:** no release build ships between A and B.

## Global Constraints

**Where and how to build**
- Sovereign only (`novaura OS soveriegn/`). Never edit `NovAura-WebOS/`.
- Work in a git worktree off `master`
  (`Z:\novaura-sovereign-worktrees\tor-plan-a`, branch `tor-plan-a`).
  - Gemini is building Pillar 3 in the main tree at the same time. Its uncommitted work touches
    `src-tauri/src/lib.rs`, `src-tauri/src/repair_rules.rs`, and
    `src-tauri/pure-tests/{Cargo.toml,Cargo.lock,src/lib.rs}`.
  - Keep edits to those files additive and small (new `mod` lines, new list entries, new handler
    entries), so the merge stays mechanical.
- The app crate builds only through `scripts/tauri-gnu.ps1`.
  - From the worktree, pass `-DriveLetter T:`, because `N:` is the main tree's `subst`:
    - `npm run tauri:check -- -DriveLetter T:`
    - `npm run tauri:test -- -DriveLetter T: -TestFilter <name>`
  - Debug exe:
    `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tauri-gnu.ps1 -Mode build -Bundles none -DebugBuild -KeepVersion -DriveLetter T:`
    builds `%USERPROFILE%\.cargo\targets\novaura-sovereign\debug\app.exe`.
- `pure-tests` runs `--offline`. When a task adds crates to `src-tauri/pure-tests/Cargo.toml`, run
  `cargo fetch --manifest-path src-tauri/pure-tests/Cargo.toml` (online) first.
- `src-tauri/Cargo.toml`: `rust-version = "1.92"`.
- Arti dependency, exactly:
  `arti-client = { version = "0.48", default-features = false, features = ["tokio", "rustls", "compression", "onion-service-client", "vanguards", "static-sqlite"] }`.
- If a build fails with `os error 1455`, `STATUS_DLL_INIT_FAILED`, or "paging file too small",
  Windows has run out of memory. That is the environment, not the code.
  - Stop and ask the owner to free memory.
  - Never unload or kill his LM Studio / Ollama models or llama-server processes.
  - Never kill the vite server on port 5199.

**Security invariants**
- TLS is rustls with the `ring` provider and `webpki_roots::TLS_SERVER_ROOTS` only.
  - Never `native-tls`, SChannel, or `rustls-platform-verifier` on any Tor path.
  - Install the ring provider once in `run()` before anything else (`let _ = ...install_default();`).
  - Build every Tor `ClientConfig` with an explicit provider.
- torweb frame CSP, exactly (single spaces, one line):
  `default-src 'none'; script-src 'none'; connect-src 'none'; img-src http://torweb.localhost data:; style-src http://torweb.localhost 'unsafe-inline'; font-src http://torweb.localhost data:; media-src http://torweb.localhost; frame-src http://torweb.localhost; form-action http://torweb.localhost; base-uri 'none'; object-src 'none'; sandbox allow-forms`
- torweb responses never contain `ipc.localhost` or `Access-Control-Allow-Origin`.
- App CSP (`src-tauri/tauri.conf.json`): `frame-src` gains exactly `http://torweb.localhost torweb:`.
  Nothing else in the app CSP changes.
- Tor iframe: `sandbox="allow-forms"`, `referrerPolicy="no-referrer"`, `style={{ colorScheme: 'light' }}`.
- Fail closed: if Arti isn't ready, or a URL can't be mapped, nothing loads. Never a direct
  connection or a gateway.
- Nothing about Tor browsing is written to disk: no cookies, pages, history, or queries. Only
  Arti's own state and cache live under `%APPDATA%\novaura-sovereign\tor\{state,cache}`.

**Fixed values**
- Request identity:
  - User-Agent: `Mozilla/5.0 (Windows NT 10.0; rv:140.0) Gecko/20100101 Firefox/140.0`.
  - `Accept-Language: en-US,en;q=0.5`.
  - `Accept-Encoding: gzip, deflate, br`.
- Size bounds (no KB-scale caps, owner rule):
  - `DOCUMENT_LIMIT` 32 MiB, `SUBRESOURCE_LIMIT` 64 MiB, `RESEARCH_LIMIT` 16 MiB.
  - Decoded size is bounded by the same numbers.
- Timeouts:
  - connect 60 s, TLS 30 s, response headers 60 s, body 120 s;
  - waiting for bootstrap 180 s.
- Event names: `novaura://tor-status`, `novaura://tor-tab-navigated`.
- Default Tor search:
  `https://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion/html/?q=<encoded>`.

**Tests**
- Pure Rust tests live in each rules file's `#[cfg(test)] mod tests`, run through `pure-tests`
  (`npm run tauri:test`). Dev-only crates go in `[dev-dependencies]` of both `src-tauri/Cargo.toml`
  and `pure-tests/Cargo.toml`.
- JS tests: `npm test` (= `node --experimental-test-module-mocks --test "tests/**/*.test.mjs"`).

**Copy, commits and docs**
- Copy is plain language. The exact strings in this plan are copy, not placeholders.
- Commits:
  - stage named files only (never `git add -A`);
  - scan the staged diff for keys before each commit;
  - end each message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Finishing updates `MASTER_AUDIT_TODO.md` and `novaura_complete_overview_master.json` (Task 13).

## Review Focus

1. **A page full of root-relative links** (`/about`, `<base href>`-relative, `../../..` past the
   root). Every link must stay in the tab's torweb space, and a leftover root-relative request with
   a same-tab `Referer` must recover. Pinned by Task 6 `root_relative_and_relative_urls_are_resolved`
   and Task 7 `root_relative_leftovers_recover_from_referer`.
2. **A non-UTF-8 page** (windows-1252 forum, Shift_JIS). Its text bytes must survive rewriting and
   its URLs must still be mapped. Pinned by Task 6 `non_utf8_bytes_are_preserved`.
3. **A decompression bomb** (a small gzip that inflates to gigabytes). It must stop at the bound
   with an error page while memory stays bounded. Pinned by Task 4 `decode_body_stops_at_limit`.
4. **A site that answers HTTPS with a redirect back to HTTP.** It must become the "no secure
   connection" choice, not an endless upgrade/downgrade loop. Pinned by Task 4
   `redirects_resolve_relative_and_detect_downgrade` and Task 7
   `https_to_http_redirect_on_a_document_becomes_a_warning`.
5. **A tab closed while its page is still loading.** Late requests get 404, nothing resurrects the
   tab's state, and its isolation keys are retired. Pinned by Task 7
   `unknown_and_closed_tokens_are_not_found`.

---

### Task 1: Build gate and the Tor client lifecycle

The plan's gate. Steps 5–7 must pass before any other task starts.
- **First fallback**, if Arti's crates fail on GNU for a code reason: the `aws-lc-rs` provider
  (swap `ring` for `aws-lc-rs` in `rustls`/`tokio-rustls`, keep everything else).
- If that fails too: STOP and report. SChannel is not a fallback.

**Files:**
- Modify: `src-tauri/Cargo.toml` (rust-version, deps: arti-client, rustls, futures, getrandom)
- Create: `src-tauri/src/tor_status_rules.rs`
- Create: `src-tauri/src/tor.rs`
- Modify: `src-tauri/src/lib.rs`:
  - `pub mod tor; pub mod tor_status_rules;`;
  - make `get_app_data_dir` `pub(crate)`;
  - install the provider at the top of `run()`;
  - `tor::init(app.handle().clone())` in `.setup`;
  - `tor::shutdown()` first in `stop_local_engines`;
  - add the handler entries `tor::tor_status` and `tor::tor_connect`.
- Modify: `src-tauri/pure-tests/src/lib.rs` (add `#[path = "../../src/tor_status_rules.rs"] pub mod tor_status_rules;`)
- Create: `scripts/live/tor-live.mjs` (CDP driver; Task 13 extends it)

**Interfaces:**
- Produces, in `tor_status_rules`:
  ```rust
  #[derive(Clone, Debug, PartialEq, serde::Serialize)]
  #[serde(tag = "state", rename_all = "lowercase")]
  pub enum TorStatus { Off, Connecting { percent: u8, message: String }, Ready, Failed { reason: String } }
  impl TorStatus {
      pub fn on_progress(&self, fraction: f32, message: &str) -> TorStatus;
      pub fn on_ready(&self) -> TorStatus;
      pub fn on_error(&self, reason: &str) -> TorStatus;
      pub fn may_start(&self) -> bool;
  }
  ```
- Produces, in `tor`:
  ```rust
  pub fn init(app: tauri::AppHandle);
  pub fn shutdown();
  pub(crate) async fn ensure_ready() -> Result<Arc<arti_client::TorClient<PreferredRuntime>>, String>; // waits ≤ 180 s
  pub(crate) fn emit<S: serde::Serialize + Clone>(event: &str, payload: S);
  #[tauri::command] pub fn tor_status() -> TorStatus;
  #[tauri::command] pub async fn tor_connect() -> TorStatus; // starts bootstrap when may_start(), returns immediately
  ```
  `PreferredRuntime` is `tor_rtcompat::PreferredRuntime`:
  - Import it through `arti_client`'s re-export if there is one.
  - If not, add `tor-rtcompat = { version = "0.48", default-features = false, features = ["tokio", "rustls"] }`,
    the same version and features Arti uses, and record a ledger ruling.

- [ ] **Step 1: Write the failing status tests** in `tor_status_rules.rs`:
  ```rust
  #[test] fn status_progress_rounds_and_caps_below_100() {
      assert_eq!(TorStatus::Off.on_progress(0.425, "Fetching consensus"),
                 TorStatus::Connecting { percent: 43, message: "Fetching consensus".into() });
      assert!(matches!(TorStatus::Off.on_progress(1.0, "x"), TorStatus::Connecting { percent: 99, .. }));
  }
  #[test] fn ready_is_not_downgraded_by_late_progress() {
      assert_eq!(TorStatus::Ready.on_progress(0.5, "late"), TorStatus::Ready);
  }
  #[test] fn failure_allows_retry() {
      let c = TorStatus::Off.on_progress(0.1, "x");
      assert!(!c.may_start()); assert!(!TorStatus::Ready.may_start());
      assert!(TorStatus::Off.may_start()); assert!(c.on_error("no network").may_start());
  }
  #[test] fn status_serializes_for_the_ui() {
      assert_eq!(serde_json::to_value(TorStatus::Connecting { percent: 42, message: "x".into() }).unwrap(),
                 serde_json::json!({"state":"connecting","percent":42,"message":"x"}));
      assert_eq!(serde_json::to_value(TorStatus::Off).unwrap(), serde_json::json!({"state":"off"}));
      assert_eq!(serde_json::to_value(TorStatus::Failed { reason: "r".into() }).unwrap(),
                 serde_json::json!({"state":"failed","reason":"r"}));
  }
  ```
- [ ] **Step 2: Run** `npm run tauri:test -- -DriveLetter T: -TestFilter tor_status`.
  Expected: FAIL to compile (`TorStatus` not found).
- [ ] **Step 3: Implement `TorStatus`.** Percent is `round(fraction * 100)`, clamped to 0..=99.
  `Ready` only comes from `on_ready`.
- [ ] **Step 4: Run Step 2's command.** Expected: 4 passed.
- [ ] **Step 5: Implement `tor.rs`.**
  - A global `OnceLock<TorManager>` holds the `AppHandle`, a `Mutex<TorStatus>`, and a
    `Mutex<Option<Arc<TorClient<_>>>>`.
  - **Starting:** create the client with
    `TorClient::builder().config(TorClientConfigBuilder::from_directories(<app data>/tor/state, <app data>/tor/cache).build()?).create_unbootstrapped()`
    inside `tauri::async_runtime::spawn`. Then run `bootstrap()`.
  - **Progress:** forward `bootstrap_events()` (`BootstrapStatus::as_frac()` plus its `Display`
    text) through `on_progress`, and emit `novaura://tor-status` on every change.
  - **Outcome:** an error goes through `on_error`; success through `on_ready`.
  - **Exit:** `shutdown()` takes and drops the client.
  - Add the deps and the `run()` provider install now. `npm run tauri:check -- -DriveLetter T:`
    → Expected: `Finished`, no errors.
- [ ] **Step 6: The build gate.**
  - Run the debug exe build command from Global Constraints.
    Expected: build succeeds and `app.exe` exists.
  - Record `app.exe`'s size, and a size from a build of `master` if one is cached, in the ledger.
    The spec asks for the size cost.
- [ ] **Step 7: Prove no Tor crate reaches Windows TLS.**
  - `cargo tree --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-gnu -i native-tls`
    Expected: `did not match any packages`, or a tree with no `arti-`/`tor-` crate.
  - `cargo tree --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-gnu -i schannel`
    Expected: reached only through `rustls-platform-verifier`/`reqwest` (the updater). No `tor-` crate.
- [ ] **Step 8: Live bootstrap (needs the network; ask the owner to close Sovereign first).**
  - Write `scripts/live/tor-live.mjs`. It:
    - launches the debug `app.exe` with
      `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333`;
    - attaches over CDP (`http://127.0.0.1:9333/json/list`);
    - runs `window.__TAURI_INTERNALS__.invoke('tor_connect')`;
    - polls `tor_status` every 2 s for up to 180 s.
  - It takes check names as arguments (`bootstrap` now; Task 13 adds the rest), and closes the app
    with `taskkill /PID <pid>` (no `/F`).
  - Run `node scripts/live/tor-live.mjs bootstrap`.
    Expected: `ok bootstrap: ready in <N> s` (first run about 55 s; a second run under 5 s, from cache).
- [ ] **Step 9: Commit**
  ```bash
  git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/tor.rs src-tauri/src/tor_status_rules.rs src-tauri/src/lib.rs src-tauri/pure-tests/src/lib.rs scripts/live/tor-live.mjs
  git commit -m "feat(tor): built-in Arti client with bootstrap status (rustls/ring build gate)"
  ```

### Task 2: torweb URLs, onion checksum, first-party site

**Files:**
- Create: `src-tauri/src/tor_url_rules.rs`
- Modify: `src-tauri/src/lib.rs` (`pub mod tor_url_rules;`)
- Modify: `src-tauri/Cargo.toml` and `src-tauri/pure-tests/Cargo.toml` (`url = "2"`, `psl = "2"`, `sha3 = "0.10"`)
- Modify: `src-tauri/pure-tests/src/lib.rs`

**Interfaces:**
- Produces:
  ```rust
  pub const TORWEB_ORIGIN: &str = "http://torweb.localhost";
  #[derive(Debug, Clone, Copy, PartialEq, Eq)] pub enum FrameRole { Top, Nested }
  #[derive(Debug, Clone, PartialEq)] pub struct TorwebTarget { pub token: String, pub role: FrameRole, pub url: url::Url }
  #[derive(Debug, Clone, PartialEq)] pub enum TorwebParseError { BadToken, NotATarget, Refused(String) }
  pub fn valid_token(s: &str) -> bool;                       // exactly 32 lowercase hex
  pub fn is_onion(host: &str) -> bool;                       // ends with ".onion"
  pub fn is_valid_v3_onion_host(host: &str) -> bool;         // last two labels; base32 56 → pubkey(32)|checksum(2)|version(1)=3
  pub fn is_refused_host(host: &str) -> Option<String>;      // Some(reason) for local/private/invalid-onion
  pub fn to_torweb(token: &str, role: FrameRole, target: &url::Url) -> Option<String>;
  pub fn from_torweb(path_and_query: &str) -> Result<TorwebTarget, TorwebParseError>;
  pub fn first_party_site(host: &str) -> String;
  ```
- **Checksum:** `SHA3-256(".onion checksum" || pubkey || 0x03)[..2]`.
- **Nested role:** the path segment is `<token>.n`.
- **Mapping:** the target path and query are copied byte for byte, and the fragment is dropped.
  Default ports are omitted. The path is at least `/`.

- [ ] **Step 1: Write the failing tests:**
  ```rust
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
  ```
- [ ] **Step 2: Run** `cargo fetch --manifest-path src-tauri/pure-tests/Cargo.toml`, then
  `npm run tauri:test -- -DriveLetter T: -TestFilter tor_url`.
  Expected: FAIL to compile (functions missing).
- [ ] **Step 3: Implement** the functions listed in Interfaces.
  - Base32 decoding is hand-written: RFC 4648, lowercase, no padding.
  - Hosts are lowercased first.
  - URLs with userinfo are refused.
  - Refused hosts are:
    - `localhost`, `*.localhost`, `*.local`;
    - IPv4 in 0/8, 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, 100.64/10;
    - IPv6 `::`, `::1`, fc00::/7, fe80::/10;
    - any `.onion` whose checksum fails.
- [ ] **Step 4: Run Step 2's test command.** Expected: 8 passed.
- [ ] **Step 5: Commit**
  ```bash
  git add src-tauri/src/tor_url_rules.rs src-tauri/src/lib.rs src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/pure-tests/Cargo.toml src-tauri/pure-tests/Cargo.lock src-tauri/pure-tests/src/lib.rs
  git commit -m "feat(tor): torweb URL mapping, v3 onion checksum, first-party site"
  ```

### Task 3: TLS policy

**Files:**
- Create: `src-tauri/src/tor_tls_rules.rs`
- Modify: `src-tauri/src/lib.rs` and `src-tauri/pure-tests/src/lib.rs` (module lines)
- Modify: both `Cargo.toml`s:
  - deps: `rustls = { version = "0.23", default-features = false, features = ["ring", "std", "tls12", "logging"] }`,
    `tokio-rustls = { version = "0.26", default-features = false, features = ["ring", "tls12", "logging"] }`,
    `webpki-roots = "1"`;
  - pure-tests also gets `tokio`, with features `rt`, `macros` and `io-util`;
  - dev-deps: `rcgen = "0.14"`.

**Interfaces:**
- Produces:
  ```rust
  pub fn mozilla_roots() -> rustls::RootCertStore;                       // from webpki_roots::TLS_SERVER_ROOTS
  pub fn clearnet_config_with_roots(roots: rustls::RootCertStore) -> std::sync::Arc<rustls::ClientConfig>;
  pub fn clearnet_config() -> std::sync::Arc<rustls::ClientConfig>;      // mozilla_roots()
  pub fn onion_config() -> std::sync::Arc<rustls::ClientConfig>;         // any certificate accepted; handshake signatures still verified
  pub fn config_for(host: &str) -> std::sync::Arc<rustls::ClientConfig>; // is_onion → onion_config
  #[derive(Debug, Clone, PartialEq, serde::Serialize)] pub struct TlsFailure { pub kind: &'static str, pub message: String } // kind: "untrusted" | "expired" | "wrong-name" | "other"
  pub fn describe_tls_error(err: &std::io::Error) -> TlsFailure;
  ```
- Every config:
  - built with `ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))`;
  - ALPN `[b"http/1.1"]`;
  - no CRL or OCSP fetching.
- The onion verifier's `verify_server_cert` returns Ok. Its `verify_tls12_signature` and
  `verify_tls13_signature` delegate to the provider's `signature_verification_algorithms`.

- [ ] **Step 1: Write the failing tests.**
  - They use `rcgen` certificates and a `tokio::io::duplex` handshake. There is no socket, so
    nothing can fetch.
  - The server side is a `tokio_rustls::TlsAcceptor`.
  - A helper `handshake(cfg, server_chain, key, name) -> Result<(), std::io::Error>` runs both ends.
  ```rust
  #[tokio::test] async fn clearnet_rejects_incomplete_chain_without_fetching() {
      // CA → intermediate → leaf("shop.example"); server sends the leaf only; client trusts the CA.
      let err = handshake(clearnet_config_with_roots(roots_with(&ca)), vec![leaf.der()], key, "shop.example").await.unwrap_err();
      assert_eq!(describe_tls_error(&err).kind, "untrusted");
  }
  #[tokio::test] async fn clearnet_accepts_full_chain() { /* leaf + intermediate → Ok(()) */ }
  #[tokio::test] async fn clearnet_rejects_self_signed() { /* self-signed "shop.example" with mozilla roots → kind "untrusted" */ }
  #[tokio::test] async fn clearnet_reports_wrong_name() { /* leaf for "other.example", trusted CA, name "shop.example" → kind "wrong-name" */ }
  #[tokio::test] async fn onion_accepts_self_signed() { /* onion_config(), self-signed for the DDG onion host → Ok(()) */ }
  #[test] fn clearnet_trusts_mozilla_roots_only() { assert_eq!(mozilla_roots().len(), webpki_roots::TLS_SERVER_ROOTS.len()); assert!(mozilla_roots().len() > 100); }
  #[test] fn alpn_is_http1_only() { assert_eq!(clearnet_config().alpn_protocols, vec![b"http/1.1".to_vec()]); assert_eq!(onion_config().alpn_protocols, vec![b"http/1.1".to_vec()]); }
  #[test] fn config_for_picks_by_host() {
      assert!(std::sync::Arc::ptr_eq(&config_for(DDG), &onion_config()));
      assert!(std::sync::Arc::ptr_eq(&config_for("shop.example"), &clearnet_config()));
  }
  ```
  `onion_config()` and `clearnet_config()` each return one `Arc` cached in a `OnceLock`, so
  `config_for` hands back the same pointer.
- [ ] **Step 2: Run** `cargo fetch …pure-tests…`, then
  `npm run tauri:test -- -DriveLetter T: -TestFilter tor_tls`. Expected: FAIL to compile.
- [ ] **Step 3: Implement** the configs and `describe_tls_error`.
  - `describe_tls_error` maps `rustls::Error::InvalidCertificate`:
    - `UnknownIssuer` → "untrusted";
    - `Expired` / `NotValidYet` → "expired";
    - `NotValidForName` → "wrong-name";
    - anything else → "other".
  - The message is the rustls text.
- [ ] **Step 4: Run Step 2's command.** Expected: 8 passed.
- [ ] **Step 5: Commit**
  ```bash
  git add src-tauri/src/tor_tls_rules.rs src-tauri/src/lib.rs src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/pure-tests/Cargo.toml src-tauri/pure-tests/Cargo.lock src-tauri/pure-tests/src/lib.rs
  git commit -m "feat(tor): TLS policy — Mozilla roots for websites, any certificate for onions"
  ```

### Task 4: Request headers, response filtering, CSP, redirects, decoding

**Files:**
- Create: `src-tauri/src/tor_http_rules.rs`
- Module lines in `lib.rs` and `pure-tests/src/lib.rs`
- Deps (both `Cargo.toml`s): `flate2 = "1"`, `brotli = "8"`

**Interfaces:**
- Consumes `tor_url_rules::first_party_site`.
- Produces:
  ```rust
  pub const TOR_USER_AGENT: &str; pub const TOR_ACCEPT_LANGUAGE: &str; pub const TORWEB_CSP: &str;
  pub const DOCUMENT_LIMIT: usize = 32 << 20; pub const SUBRESOURCE_LIMIT: usize = 64 << 20; pub const RESEARCH_LIMIT: usize = 16 << 20;
  #[derive(Debug, Clone, Copy, PartialEq, Eq)] pub enum Dest { Document, Style, Image, Font, Media, Other }
  pub fn dest_of(sec_fetch_dest: Option<&str>, accept: Option<&str>) -> Dest;
  pub fn build_request_headers(target: &url::Url, dest: Dest, method: &str, referer: Option<&url::Url>, cookie: Option<&str>, content_type: Option<&str>) -> Vec<(String, String)>;
  #[derive(Debug, Clone, Copy, PartialEq, Eq)] pub enum Kind { Html, Css, Passthrough, File }
  pub fn classify(dest: Dest, content_type: Option<&str>, content_disposition: Option<&str>) -> Kind;
  pub struct FilteredResponse { pub set_cookies: Vec<String>, pub hsts: bool, pub location: Option<String>, pub content_type: Option<String>, pub headers: Vec<(String, String)> }
  pub fn filter_response_headers(raw: &[(String, String)], is_https: bool) -> FilteredResponse;
  pub fn frame_headers(content_type: &str) -> Vec<(String, String)>;
  #[derive(Debug, Clone, PartialEq)] pub enum RedirectOutcome { Follow(url::Url), DowngradeToHttp(url::Url), Invalid }
  pub fn resolve_redirect(from: &url::Url, location: &str) -> RedirectOutcome;
  #[derive(Debug, PartialEq)] pub enum BodyError { TooLarge, Corrupt(String) }
  pub fn decode_body(content_encoding: Option<&str>, body: Vec<u8>, limit: usize) -> Result<Vec<u8>, BodyError>;
  pub fn info_page(heading: &str, body: &str) -> String; // escaped, inline style only, no URLs
  ```
- `Accept` per dest:
  - Document: `text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8`
  - Image: `image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5`
  - Style: `text/css,*/*;q=0.1`
  - anything else: `*/*`
- A Document request adds `Upgrade-Insecure-Requests: 1`. Every request adds `Connection: keep-alive`.
- `Referer`: only when the referer's `first_party_site` equals the target's, sent as the full URL
  without its fragment.
- POST adds `Origin`: the referer's origin when same-site, else `null`. It also passes `Content-Type`.
- `frame_headers` returns exactly:
  - `Content-Type`;
  - `Content-Security-Policy` (`TORWEB_CSP`);
  - `Cache-Control: no-store`;
  - `X-Content-Type-Options: nosniff`;
  - `Referrer-Policy: unsafe-url`;
  - `X-DNS-Prefetch-Control: off`.
- `classify`:
  - Document + html/xhtml (or no `Content-Type`) → Html;
  - Document + `text/plain` or `image/*` → Passthrough;
  - Document + `Content-Disposition: attachment`, or any other type → File;
  - any dest + `text/css` → Css;
  - other non-document dests → Passthrough.

- [ ] **Step 1: Write the failing tests:**
  ```rust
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
      for enc in ["gzip", "x-gzip", "deflate" /* zlib */, "deflate" /* raw */, "br", "identity", "gzip, br"] {
          assert_eq!(decode_body(Some(enc), encode(enc, b"hello tor"), 1 << 20), Ok(b"hello tor".to_vec()), "{enc}");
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
  ```
- [ ] **Step 2: Run** `cargo fetch …pure-tests…`, then
  `npm run tauri:test -- -DriveLetter T: -TestFilter tor_http`. Expected: FAIL to compile.
- [ ] **Step 3: Implement** everything listed in Interfaces.
  - `decode_body` reads through `std::io::Read::take(limit + 1)`, so a bomb never allocates past
    the bound. Layered encodings are undone right to left.
  - `resolve_redirect` treats https → http on the same first-party site as `DowngradeToHttp`.
- [ ] **Step 4: Run Step 2's command.** Expected: 12 passed.
- [ ] **Step 5: Commit**
  ```bash
  git add src-tauri/src/tor_http_rules.rs src-tauri/src/lib.rs src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/pure-tests/Cargo.toml src-tauri/pure-tests/Cargo.lock src-tauri/pure-tests/src/lib.rs
  git commit -m "feat(tor): rebuilt request headers, filtered responses, frame CSP, bounded decoding"
  ```

### Task 5: Cookie jar

**Files:**
- Create: `src-tauri/src/tor_cookie_rules.rs`
- Module lines in `lib.rs` and `pure-tests/src/lib.rs`
- Deps (both): `cookie = "0.18"`

**Interfaces:**
- Consumes `tor_url_rules::{first_party_site, is_onion}` and `psl` (a public-suffix `Domain` is
  rejected).
- Produces:
  ```rust
  pub const MAX_COOKIES_PER_JAR: usize = 300;
  #[derive(Debug, Clone, Copy)] pub struct RequestContext { pub same_site: bool, pub top_level_navigation: bool, pub safe_method: bool }
  #[derive(Default)] pub struct CookieJar { /* private */ }
  impl CookieJar {
      pub fn store(&mut self, set_cookie: &str, request_url: &url::Url, ctx: &RequestContext, now: std::time::SystemTime) -> bool;
      pub fn header_for(&self, url: &url::Url, ctx: &RequestContext, now: std::time::SystemTime) -> Option<String>;
      pub fn len(&self) -> usize;
  }
  ```
- Rules follow RFC 6265bis:
  - host-only cookies when `Domain` is missing;
  - domain-match and path-match;
  - default path;
  - `Secure` requires a secure origin, which is https or any `.onion`;
  - `Max-Age` wins over `Expires`, and `<= 0` deletes;
  - SameSite defaults to Lax:
    - Lax sends when same-site, or on a top-level navigation with a safe method;
    - Strict sends only same-site;
    - None needs `Secure`;
  - `__Secure-` and `__Host-` prefixes are enforced;
  - the header puts longer paths first, then earlier creation;
  - past the bound, the oldest cookie is evicted.

- [ ] **Step 1: Write the failing tests.** The first eight are `host_only_cookie_stays_on_its_host`
  through `header_orders_longer_paths_first`, each asserting the matching rule above.
  1. `host_only_cookie_stays_on_its_host`: set on `https://www.example.com/`; sent there; not sent
     to `https://a.example.com/`.
  2. `domain_cookie_reaches_subdomains_but_not_public_suffix`:
     - `Domain=example.com` set from `www.example.com` is sent to `a.example.com`;
     - `Domain=co.uk` from `www.bbc.co.uk` is rejected (`store` → false);
     - `Domain=other.com` from `example.com` is rejected.
  3. `path_matching_follows_rfc6265`: no `Path` from `/a/b/c` → default `/a/b`;
     `Path=/docs` is sent for `/docs` and `/docs/x`, not `/docsx`.
  4. `secure_cookies_need_a_secure_origin_and_onion_counts`:
     - `Secure` set over `http://news.example` is rejected;
     - `Secure` over `http://<DDG onion>/` is accepted, and sent back over http onion.
  5. `max_age_zero_deletes_and_expiry_drops`:
     - `Max-Age=0` removes an existing cookie;
     - `Max-Age=60` is gone at `now + 61 s`;
     - an `Expires` in the past is not stored.
  6. `samesite_lax_default_strict_and_none`:
     - default: a cross-site image is not sent; a cross-site top-level GET is sent; a cross-site
       top-level POST is not sent;
     - `Strict`: sent only same-site;
     - `SameSite=None` without `Secure` is rejected; `None; Secure` is sent cross-site.
  7. `prefixes_are_enforced`:
     - `__Secure-a=1` without `Secure` is rejected;
     - `__Host-a=1; Secure; Path=/; Domain=example.com` is rejected;
     - `__Host-a=1; Secure; Path=/` is accepted.
  8. `header_orders_longer_paths_first`: `"b=2"` (path `/`) and `"a=1"` (path `/x`) → for `/x/y`,
     the header is `"a=1; b=2"`.
  9. `jar_is_bounded`: 400 distinct cookies → `len() == 300`; the first stored name is gone and the
     last is present.
- [ ] **Step 2: Run** `cargo fetch …`, then
  `npm run tauri:test -- -DriveLetter T: -TestFilter tor_cookie`. Expected: FAIL to compile.
- [ ] **Step 3: Implement** the jar. Parse with `cookie::Cookie::parse`. The matching rules are
  this module's own code.
- [ ] **Step 4: Run Step 2's command.** Expected: 9 passed.
- [ ] **Step 5: Commit**
  ```bash
  git add src-tauri/src/tor_cookie_rules.rs src-tauri/src/lib.rs src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/pure-tests/Cargo.toml src-tauri/pure-tests/Cargo.lock src-tauri/pure-tests/src/lib.rs
  git commit -m "feat(tor): in-memory cookie jar with RFC 6265bis rules"
  ```

### Task 6: HTML and CSS rewriting

**Files:**
- Create: `src-tauri/src/tor_rewrite_rules.rs`
- Module lines in `lib.rs` and `pure-tests/src/lib.rs`
- Deps (both): `lol_html = "2"`, `encoding_rs = "0.8"`
- Test fixture: `src-tauri/src/tor_rewrite_fixture.html`. A realistic page using every URL form
  below, with no URLs in its text nodes. Loaded with `include_str!` in the tests.

**Interfaces:**
- Consumes `tor_url_rules::{to_torweb, FrameRole}`.
- Produces:
  ```rust
  pub const TEXT_LIMIT: usize = 200_000;
  pub struct RewrittenDoc { pub html: Vec<u8>, pub title: Option<String>, pub text: String }
  pub fn map_url(raw: &str, base: &url::Url, token: &str, role: FrameRole) -> Option<String>; // resolve, then to_torweb
  pub fn rewrite_html(body: &[u8], charset: Option<&str>, token: &str, role: FrameRole, doc_url: &url::Url) -> Result<RewrittenDoc, String>;
  pub fn rewrite_css(css: &str, token: &str, sheet_url: &url::Url) -> String;
  ```
- **URL attributes,** rewritten on any element:
  - `href`, `src`, `action`, `formaction`, `poster`, `background`, `data`, `xlink:href`;
  - `srcset` (every candidate);
  - `style` (through `rewrite_css`).
- **Removing URLs:** a URL that doesn't map (refused host, or a non-http(s) scheme) has its
  attribute removed. The exceptions are `data:` on `img`/`source`/`input[type=image]` `src`, which
  stays.
- **Frames:** `iframe`/`frame` `src` use `FrameRole::Nested`. A Nested document maps its own links
  with Nested too.
- **Removed outright:**
  - `<script>`, `<object>`, `<embed>`, `<applet>`, `<base>` (after it sets the base);
  - `<link>` with rel `preconnect`, `dns-prefetch`, `prefetch`, `prerender`, `preload`,
    `modulepreload` or `manifest`;
  - `<meta http-equiv="Content-Security-Policy">`;
  - every `on*` attribute, and `ping`.
- **Changed:**
  - `target` → `_self` (on `a`, `area`, `form`, `base`);
  - `<video>`/`<audio>` get `preload="none"`;
  - `<meta http-equiv=refresh>` has its URL mapped, or the tag is removed if the URL doesn't map;
  - `<noscript>` is unwrapped and its content kept, rewritten.
- **Added:** `<meta http-equiv="x-dns-prefetch-control" content="off">` once, first in `<head>`
  (or first in the document when there is no `<head>`).
- **CSS:**
  - `url(...)` (quoted, unquoted, escaped) is rewritten;
  - so are `@import "..."` / `@import url(...)`;
  - so are strings and `url()` inside `image-set()` / `-webkit-image-set()`;
  - `local(...)` entries are dropped from `@font-face src`, and a `src` left empty is removed;
  - `data:` URLs are kept.
- **Title and text:**
  - `title` is the `<title>` text, entities decoded;
  - `text` is the visible text (no script, style or noscript markup), whitespace collapsed, cut
    to `TEXT_LIMIT` chars.

- [ ] **Step 1: Write the failing tests.** All use `TOK` and the doc URL
  `https://site.example/a/b.html`. `T(p)` means
  `"http://torweb.localhost/0123456789abcdef0123456789abcdef/https/site.example" + p`.
  1. `rewrites_every_url_attribute`: run the fixture. Every listed attribute on every element in
     the output starts with `http://torweb.localhost/<TOK>/`, or `<TOK>.n/` for iframe/frame. Check
     by reparsing the output with lol_html and collecting attribute values.
  2. `root_relative_and_relative_urls_are_resolved`:
     - `/about` → `T("/about")`;
     - `c.html` → `T("/a/c.html")`;
     - `../../../x` → `T("/x")`;
     - `//cdn.example/y.png` → `http://torweb.localhost/<TOK>/https/cdn.example/y.png`.
  3. `base_href_is_applied_then_removed`: `<base href="https://other.example/dir/"><a href="p">`
     → href is `http://torweb.localhost/<TOK>/https/other.example/dir/p`, and the output has no
     `<base`.
  4. `meta_refresh_is_mapped_and_non_http_removed`:
     - `content="5;url=/next"` → `content="5;url=<T("/next")>"`;
     - `content="0;url=javascript:x"` → the tag is gone.
  5. `scripts_handlers_and_js_urls_are_removed`. The output has none of:
     - `<script` (inline or src), `onclick=`, `onload=`;
     - `javascript:`, `mailto:`;
     - `<object`, `<embed`, `<applet`.
  6. `targets_become_self`: `a target=_blank`, `form target=x` → `_self`.
  7. `resource_hints_and_page_csp_are_dropped`: none of the listed link rels, the meta CSP, or
     `ping=` remain.
  8. `dns_prefetch_off_meta_is_injected`: the output contains the meta exactly once, before any
     `<link`.
  9. `noscript_content_is_kept_and_rewritten`: `<noscript><img src="/n.png"></noscript>` → output
     contains `<img src="T("/n.png")">` and no `<noscript`.
  10. `style_attributes_and_style_blocks_are_rewritten`:
      - `style="background:url(/bg.png)"` → `T("/bg.png")`;
      - `<style>@import "x.css"; .a{background:url('i.png')}</style>` → both mapped, resolved
        against the doc URL.
  11. `css_rewrites_urls_imports_and_image_set`: against sheet `https://site.example/css/s.css`,
      each of these is mapped:
      - `url(a.png)`, `url("a b.png")`, `url( 'c.png' )`;
      - `@import "d.css"`, `@import url(e.css)`;
      - `image-set("f.png" 1x, url(g.png) 2x)`, and `-webkit-image-set`;
      - `url(data:image/png;base64,AA==)` is left unchanged.
  12. `css_strips_font_face_local`:
      - `src:local("Arial"), url(x.woff2) format("woff2")` → no `local(` left, url mapped;
      - `@font-face{font-family:X;src:local(X)}` → no `src:` left.
  13. `title_and_text_are_extracted`:
      - `<title>Hello &amp; co</title><style>.x{}</style><script>evil()</script><p>Hi   there</p>`
        → title `"Hello & co"`, text `"Hi there"`;
      - a 300 000-char body → `text.chars().count() == TEXT_LIMIT`.
  14. `non_utf8_bytes_are_preserved`: body `b"<p>caf\xE9</p><a href=\"/caf%E9\">x</a>"` with
      charset `windows-1252` → output contains byte `0xE9` inside `<p>`, and href `T("/caf%E9")`.
  15. `unmappable_urls_fail_closed`: `<img src="http://localhost/x"><a href="http://192.168.1.1/">`
      → both attributes are removed, and the output contains neither `localhost/x` nor
      `192.168.1.1`.
- [ ] **Step 2: Run** `cargo fetch …`, then
  `npm run tauri:test -- -DriveLetter T: -TestFilter tor_rewrite`. Expected: FAIL to compile.
- [ ] **Step 3: Implement** with `lol_html::rewrite_str`, or `HtmlRewriter` for bytes.
  - Pick the encoding from the `charset` label through `encoding_rs`, else UTF-8.
  - `<style>` text arrives in chunks: accumulate it, and replace the whole thing on the last chunk
    (as `ContentType::Html`).
  - `<noscript>`: if lol_html hands its content over as raw text, rewrite that text with a nested
    `rewrite_html` pass and insert it as HTML.
  - The CSS scanner is hand-written: tokenize strings, `url(`, comments and `@import`. No regex
    over raw CSS.
- [ ] **Step 4: Run Step 2's command.** Expected: 15 passed.
- [ ] **Step 5: Commit**
  ```bash
  git add src-tauri/src/tor_rewrite_rules.rs src-tauri/src/tor_rewrite_fixture.html src-tauri/src/lib.rs src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/pure-tests/Cargo.toml src-tauri/pure-tests/Cargo.lock src-tauri/pure-tests/src/lib.rs
  git commit -m "feat(tor): HTML/CSS rewriter that keeps every URL inside the Tor tab"
  ```

### Task 7: Tabs, routing, isolation, identity

**Files:**
- Create: `src-tauri/src/tor_session_rules.rs`
- Module lines in `lib.rs` and `pure-tests/src/lib.rs`

**Interfaces:**
- Consumes:
  - `tor_url_rules::{from_torweb, to_torweb, first_party_site, is_onion, FrameRole, TorwebParseError, valid_token}`;
  - `tor_http_rules::Dest`;
  - `tor_cookie_rules::{CookieJar, RequestContext}`.
- Produces:
  ```rust
  pub const MAX_TABS: usize = 64;
  #[derive(Debug, Clone, PartialEq, serde::Serialize)] pub struct DocSnapshot { pub url: String, pub title: String, pub text: String }
  pub struct FrameRequest<'a> { pub path_and_query: &'a str, pub dest: Dest, pub referer: Option<&'a str> }
  #[derive(Debug, Clone, PartialEq)] pub enum Route {
      NotFound,
      Refused { reason: String },
      Redirect { location: String },
      Fetch { token: String, url: url::Url, role: FrameRole, isolation: u64, first_party: String },
  }
  #[derive(Default)] pub struct TorSessions { /* private */ }
  impl TorSessions {
      pub fn open(&mut self, token: String) -> Result<(), String>;
      pub fn close(&mut self, token: &str) -> Vec<u64>;             // retired isolation keys
      pub fn is_open(&self, token: &str) -> bool;
      pub fn route(&mut self, req: &FrameRequest) -> Route;
      pub fn frame_url(&mut self, token: &str, target: &url::Url) -> Result<String, String>; // HTTPS-only applied; Top role
      pub fn note_document(&mut self, token: &str, role: FrameRole, url: &url::Url);
      pub fn store_cookies(&mut self, token: &str, first_party: &str, request_url: &url::Url, set_cookies: &[String], ctx: &RequestContext, now: std::time::SystemTime);
      pub fn cookie_header(&self, token: &str, first_party: &str, url: &url::Url, ctx: &RequestContext, now: std::time::SystemTime) -> Option<String>;
      pub fn note_hsts(&mut self, token: &str, host: &str);
      pub fn allow_http(&mut self, token: &str, host: &str) -> Result<(), String>;
      pub fn was_upgraded(&self, token: &str, host: &str) -> bool;
      pub fn downgrade_choice(&self, token: &str, url: &url::Url) -> bool; // offer "continue over HTTP": no exception yet and not HSTS
      pub fn clear(&mut self) -> Vec<u64>;                                  // every tab and the research key, for shutdown
      pub fn new_identity(&mut self, token: &str) -> Vec<u64>;
      pub fn new_identity_all(&mut self) -> Vec<u64>;
      pub fn research_key(&mut self) -> u64;
      pub fn set_snapshot(&mut self, token: &str, snap: DocSnapshot);
      pub fn snapshot(&self, token: &str) -> Option<DocSnapshot>;
  }
  ```
- **`route`:**
  - **Bad or unknown token:** if `referer` parses to an open token (Top or Nested), recover:
    `Redirect` to `to_torweb(ref_token, ref_role, ref_url.origin + path_and_query)`. Otherwise
    `NotFound`.
  - **Refused host:** `Refused`.
  - **`NotATarget` with an open token:** `NotFound`.
  - **Clearnet `http` without an exception:**
    - Document → record the host as upgraded, then `Redirect` to the https mapping;
    - any other dest → `Fetch` with the url switched to https.
  - **First party:**
    - Top + Document → the target's `first_party_site`;
    - otherwise the tab's current top first party, falling back to the target's own site.
  - **Isolation:** a key per (token, first party), from a process-wide counter. Keys are never
    reused.
- **`frame_url`:** a refused or invalid target gives `Err` with the copy:
  - `"This .onion address isn't valid. Check it for typos; one wrong letter makes a different address."`
  - `"Tor tabs can't open addresses on this PC or your local network."`
- **`allow_http`:** `Err("This site asked to always be opened securely, so plain HTTP isn't offered.")`
  for an HSTS host.

- [ ] **Step 1: Write the failing tests:**
  - `unknown_and_closed_tokens_are_not_found`:
    - `open(TOK)`; route `/{TOK}/https/a.example/` → `Fetch`;
    - `close(TOK)` returns a non-empty key list; the same route → `NotFound`;
    - `note_document(TOK, …)` after close leaves `is_open(TOK) == false`.
  - `plain_http_documents_upgrade_and_are_remembered`: a Document route
    `/{TOK}/http/news.example/a` → `Redirect { location: ".../{TOK}/https/news.example/a" }`, and
    `was_upgraded(TOK, "news.example")`.
  - `http_subresources_upgrade_silently`: Image `/{TOK}/http/cdn.example/i.png` → `Fetch` with url
    `https://cdn.example/i.png`.
  - `http_exception_and_onion_http_fetch_as_is`:
    - after `allow_http(TOK, "old.example")`, a Document `/{TOK}/http/old.example/` → `Fetch` with
      an `http` url;
    - `/{TOK}/http/{DDG}/` → `Fetch` http, with no exception needed.
  - `hsts_hosts_cannot_get_an_exception`: `note_hsts(TOK, "bank.example")` →
    `allow_http(TOK, "bank.example")` is `Err` with the copy above.
  - `isolation_is_per_tab_and_first_party`:
    - keys for (A, X), (A, Y) and (B, X) are all different, and (A, X) is stable;
    - after a Top Document on `www.x.example`, an Image from `cdn.other` uses the `x.example` key.
  - `new_identity_retires_keys_and_wipes_state`:
    - it returns the old keys;
    - the next key for the same site differs;
    - `cookie_header` → None; the http exception is gone; `snapshot` → None.
  - `root_relative_leftovers_recover_from_referer`:
    - `{ path_and_query: "/about?x=1", dest: Image, referer: Some(".../{TOK}/https/site.example/page") }`
      → `Redirect { location: ".../{TOK}/https/site.example/about?x=1" }`;
    - with no referer → `NotFound`;
    - with a closed-tab referer → `NotFound`.
  - `https_to_http_redirect_on_a_document_becomes_a_warning`:
    - `downgrade_choice(TOK, http://plain.example/)` is true;
    - after `note_hsts(TOK, "plain.example")` it is false;
    - `clear()` returns every live key, and afterwards `is_open(TOK)` is false.
  - `frame_url_applies_https_only_and_refuses_bad_targets`:
    - `frame_url(TOK, http://news.example/)` → the `https` mapping, and the host is recorded as
      upgraded;
    - the corrupted onion → `Err` with the onion copy;
    - `http://192.168.0.1/` → `Err` with the local copy.
  - `tabs_are_bounded`: 64 opens pass and the 65th is `Err`; reopening an open token is `Err`.
  - `research_key_changes_on_new_identity_all`: the key before differs from the key after.
- [ ] **Step 2: Run** `npm run tauri:test -- -DriveLetter T: -TestFilter tor_session`.
  Expected: FAIL to compile.
- [ ] **Step 3: Implement** `TorSessions`. State is per tab: isolation map, cookie jars keyed by
  first party, http exceptions, HSTS hosts, upgraded hosts, current top first party, snapshot.
- [ ] **Step 4: Run Step 2's command.** Expected: 12 passed.
- [ ] **Step 5: Commit**
  ```bash
  git add src-tauri/src/tor_session_rules.rs src-tauri/src/lib.rs src-tauri/pure-tests/src/lib.rs
  git commit -m "feat(tor): Tor tab sessions — routing, HTTPS-only, isolation keys, new identity"
  ```

### Task 8: HTTP/1.1 over any stream (`tor_wire.rs`)

**Files:**
- Create: `src-tauri/src/tor_wire.rs` (Tauri-free and Arti-free)
- Module lines in `lib.rs` and `pure-tests/src/lib.rs` (`#[path = "../../src/tor_wire.rs"] pub mod tor_wire;`)
- Deps (both):
  - `hyper = { version = "1", features = ["client", "http1"] }`, `hyper-util = { version = "0.1", features = ["tokio"] }`,
    `http-body-util = "0.1"`, `http = "1"`;
  - pure-tests `tokio` adds `net` and `time`;
  - dev-deps: `hyper` with the `server` feature.

**Interfaces:**
- Consumes `tor_tls_rules::{config_for, describe_tls_error, TlsFailure}`.
- Produces:
  ```rust
  pub const MAX_CONNS_PER_KEY: usize = 6;
  pub const IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);
  pub trait Connector: Send + Sync + 'static {
      type Stream: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin + 'static;
      fn connect<'a>(&'a self, host: &'a str, port: u16, isolation: u64)
          -> std::pin::Pin<Box<dyn std::future::Future<Output = std::io::Result<Self::Stream>> + Send + 'a>>;
  }
  #[derive(Clone, Copy)] pub struct WireTimeouts { pub connect: Duration, pub tls: Duration, pub headers: Duration, pub body: Duration } // Default: 60/30/60/120 s
  pub struct WireRequest { pub method: String, pub url: url::Url, pub headers: Vec<(String, String)>, pub body: Vec<u8>, pub isolation: u64 }
  #[derive(Debug)] pub enum WireError { Connect(String), Tls(TlsFailure), Timeout(&'static str), TooLarge, Protocol(String) }
  pub struct WireExchange { pub status: u16, pub headers: Vec<(String, String)>, /* private body */ }
  impl WireExchange { pub async fn read_body(self, limit: usize) -> Result<Vec<u8>, WireError>; pub fn discard(self); }
  pub struct WireClient<C: Connector> { /* private */ }
  impl<C: Connector> WireClient<C> {
      pub fn new(connector: C, timeouts: WireTimeouts) -> Self;
      pub async fn send(&self, req: WireRequest) -> Result<WireExchange, WireError>;
      pub fn retire(&self, isolation_keys: &[u64]);
  }
  ```
- **Pool:** keyed by (isolation, scheme, host, port), holding idle `hyper::client::conn::http1::SendRequest`s.
  - A per-key `tokio::sync::Semaphore` holds `MAX_CONNS_PER_KEY` permits.
  - A connection goes back to the pool only after its response body has been read in full or
    discarded.
  - An idle connection older than `IDLE_TIMEOUT` is dropped.
- **TLS:** https uses `tokio_rustls::TlsConnector::from(config_for(host))`. An IP-literal host
  becomes `ServerName::IpAddress`.
- **Body:** `read_body` uses `http_body_util::Limited`, and `TooLarge` when the limit is exceeded.

- [ ] **Step 1: Write the failing tests.**
  - The harness is a `TestConnector` that sends every host to one local `tokio::net::TcpListener`
    running a hyper http1 server. The server counts accepted connections and peak concurrent
    requests.
  - Server routes:
    - `/ok` → `"hi"`;
    - `/slow` → 100 ms, then `"ok"`;
    - `/big` → a 3 MB chunked body;
    - `/hang` → never answers.
  - Tests:
    - `keep_alive_reuses_one_connection`: 5 sequential `/ok` on key 1 → 5 × status 200, body
      `"hi"`, and the server saw 1 connection.
    - `different_isolation_keys_never_share_a_connection`: `/ok` on keys 1 and 2 → 2 connections.
    - `concurrency_per_key_is_capped`: 20 concurrent `/slow` on key 1 → all 200, and peak
      concurrency `<= 6`.
    - `retire_closes_pooled_connections`: `/ok` on key 1, `retire(&[1])`, `/ok` on key 1 → 2
      connections.
    - `chunked_bodies_and_limits`: `/big` with limit 4 MB → 3 MB read; with limit 1 MB →
      `TooLarge`.
    - `header_timeout_fires`: timeouts with `headers = 200 ms`, request `/hang` →
      `Err(WireError::Timeout("headers"))`.
    - `https_uses_the_tls_policy`: a local TLS server (rcgen, self-signed):
      - an `https://<DDG onion>/ok` request → 200;
      - an `https://shop.example/ok` request → `Err(WireError::Tls(f))` with `f.kind == "untrusted"`.
- [ ] **Step 2: Run** `cargo fetch …`, then
  `npm run tauri:test -- -DriveLetter T: -TestFilter tor_wire`. Expected: FAIL to compile.
- [ ] **Step 3: Implement** `WireClient`.
  - The connection task from `http1::handshake` is spawned with `tokio::spawn`.
  - `send` applies the `connect`, `tls` and `headers` timeouts with `tokio::time::timeout`.
  - `read_body` applies the `body` timeout.
- [ ] **Step 4: Run Step 2's command.** Expected: 7 passed.
- [ ] **Step 5: Commit**
  ```bash
  git add src-tauri/src/tor_wire.rs src-tauri/src/lib.rs src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/pure-tests/Cargo.toml src-tauri/pure-tests/Cargo.lock src-tauri/pure-tests/src/lib.rs
  git commit -m "feat(tor): pooled HTTP/1.1 client over any stream, with TLS policy and limits"
  ```

### Task 9: The torweb scheme and Tor commands

**Files:**
- Create: `src-tauri/src/tor_scheme.rs`
- Modify: `src-tauri/src/tor.rs` (Arti connector, `WireClient`, sessions, commands)
- Modify: `src-tauri/src/lib.rs`:
  - register the scheme;
  - handler entries for the new commands;
  - `tor_debug_load_html` behind `#[cfg(debug_assertions)]`.
- Modify: `src-tauri/tauri.conf.json` (`frame-src` gains `http://torweb.localhost torweb:`)
- Test: `tests/security/appCsp.test.mjs` (new)
- Deps (main): `getrandom = "0.3"`

**Interfaces:**
- Consumes:
  - Task 1's `ensure_ready` and `emit`;
  - Task 4's `dest_of`, `build_request_headers`, `filter_response_headers`, `classify`,
    `frame_headers`, `resolve_redirect`, `decode_body`, `info_page`, and the limits;
  - Task 6's `rewrite_html` / `rewrite_css`;
  - Task 7's `TorSessions`;
  - Task 8's `WireClient`.
- Produces commands (frontend contract, camelCase args per Tauri):
  ```rust
  #[tauri::command] pub async fn tor_open_tab() -> Result<String, String>;               // token; starts bootstrap if needed (non-blocking)
  #[tauri::command] pub fn tor_close_tab(token: String);
  #[tauri::command] pub fn tor_new_identity(token: String) -> Result<(), String>;
  #[tauri::command] pub fn tor_frame_url(token: String, url: String) -> Result<String, String>;
  #[tauri::command] pub fn tor_allow_http(token: String, host: String) -> Result<(), String>;
  #[tauri::command] pub fn tor_tab_text(token: String) -> Option<DocSnapshot>;
  #[tauri::command] pub async fn tor_fetch_page(url: String) -> Result<TorPage, String>;
  #[derive(serde::Serialize)] #[serde(rename_all = "camelCase")] pub struct TorPage { pub status: u16, pub url: String, pub content_type: String, pub body: String }
  #[cfg(debug_assertions)] #[tauri::command] pub fn tor_debug_load_html(token: String, url: String, html: String) -> Result<String, String>;
  ```
- Event `novaura://tor-tab-navigated` payload (camelCase):
  `{ token, url, title, kind, detail }`.
  - `kind` is `"page" | "error" | "blocked" | "http-warning" | "file"`.
  - It is emitted only for Top-role Document responses.
- Connector: `ArtiConnector` implements `Connector`.
  - It calls `client.connect_with_prefs((host, port), &prefs)`, where `prefs` has
    `connect_to_onion_services(BoolOrAuto::Explicit(true))` and `set_isolation(token)`.
  - The `IsolationToken` comes from a `HashMap<u64, IsolationToken>` (`IsolationToken::new()`
    for each new key). Retired keys are removed from it.

- [ ] **Step 1: Write the failing CSP test** `tests/security/appCsp.test.mjs`. It reads
  `src-tauri/tauri.conf.json` and checks:
  - the `frame-src` source list is exactly
    `['self' blob: data: http://cyprev.localhost cyprev: http://cygame.localhost cygame: http://torweb.localhost torweb:]`
    (order-insensitive set equality);
  - no `https:`, `http:` or `*` source appears in `frame-src`;
  - every other directive equals its value at `master` (paste those values into the test as
    constants).
- [ ] **Step 2: Run** `node --experimental-test-module-mocks --test tests/security/appCsp.test.mjs`.
  Expected: FAIL (torweb missing from `frame-src`).
- [ ] **Step 3: Implement** the CSP change, the commands, and `tor_scheme::handle`.
  - Token minting: `getrandom::fill(&mut [0u8; 16])`, hex lowercase.
  - Registration in `run()`:
    `.register_asynchronous_uri_scheme_protocol("torweb", |ctx, req, responder| { let app = ctx.app_handle().clone(); tauri::async_runtime::spawn(async move { responder.respond(tor_scheme::handle(&app, req).await) }); })`.
  - `handle` follows this order:
    1. **Route.** `dest_of(Sec-Fetch-Dest, Accept)`, then `sessions.route(...)`.
       - `NotFound` → 404 `info_page("This Tor tab has closed", "Open a new Tor tab to keep browsing.")`.
       - `Refused` → 403 `info_page("Not opened", reason)`; emit `blocked` if Top Document.
       - `Redirect` → 307 with `Location`.
    2. **Tor ready.** `ensure_ready()`. On failure → 503
       `info_page("Not connected to Tor yet", "Nothing was loaded. Sovereign is still connecting to the Tor network.")`;
       emit `error`.
    3. **Request.** Map the request's `Referer` (a torweb URL) back through `from_torweb`. Cookie
       context:
       - `same_site` = the target's site equals the first party;
       - `top_level_navigation` = Top Document;
       - `safe_method` = GET or HEAD.

       Build the headers and send. The body is the request body, for POST only.
    4. **Wire errors.**
       - `Tls` → 495 `info_page("This site's security certificate isn't trusted", "<f.message>. Sovereign stopped here so nobody can read or change the page on its way to you.")`;
         emit `error`.
       - `Connect`/`Timeout` on a Document whose host `was_upgraded` → emit `http-warning` with
         `detail` = the http URL; 502 `info_page("No secure connection", "<host> doesn't offer a secure (HTTPS) connection.")`.
       - Any other `Connect`/`Timeout` → 504 `info_page("The site didn't answer through Tor", "Onion sites are often offline. Try again later.")`.
    5. **Headers and redirects.** `filter_response_headers`, then store cookies and HSTS. For a 3xx
       with `Location`, call `resolve_redirect`:
       - `Follow` → the same 3xx with the mapped `Location`;
       - `DowngradeToHttp` on a Document with `downgrade_choice` → `http-warning`, as in step 4;
       - `Invalid` → 502 `info_page("This page tried to send you somewhere Sovereign can't follow", "")`.
    6. **Body, by `classify`:**
       - `Html` → read with `DOCUMENT_LIMIT` (Document) or `SUBRESOURCE_LIMIT`, `decode_body`,
         `rewrite_html(role)`. For a Top Document, `note_document`, `set_snapshot`, and emit `page`
         with the title.
       - `Css` → `rewrite_css`.
       - `Passthrough` → read, decode, return.
       - `File` (Document only) → `discard()`; emit `file` with
         `detail = "<content-type>[, <size> from Content-Length]"`; 200
         `info_page("This link is a file", "<detail>. Saving files through Tor comes in the next update; nothing was downloaded.")`.
    7. **Respond** with `frame_headers(content-type)`, plus `Location` where set.
  - `tor_fetch_page`:
    - GET only, on the research key;
    - follows up to 5 redirects with HTTPS-only (a downgrade → `Err("This site has no secure connection.")`);
    - `RESEARCH_LIMIT`, decoded, lossy UTF-8.
  - `tor_debug_load_html` stores a one-shot document for the tab. The next Top Document request for
    exactly `url` is served from `html` through steps 6–7 instead of being fetched. It returns the
    torweb URL.
  - New identity and close call `wire.retire(keys)` and drop the matching Arti tokens.
  - `tor::shutdown()` also runs `sessions.clear()` and retires those keys, so no cookie or page
    outlives the app, even in memory.
  - In debug builds, `log::debug!` the header names of the first 20 torweb requests. That answers
    whether WebView2 sends `Sec-Fetch-Dest` and `Referer` to custom schemes; record the answer in
    the ledger in Task 13.
- [ ] **Step 4: Run** Step 2's test (Expected: PASS), then `npm run tauri:check -- -DriveLetter T:`
  (Expected: `Finished`, no errors), then the full pure suite
  `npm run tauri:test -- -DriveLetter T: -TestFilter tor_` (Expected: every tor test passes).
- [ ] **Step 5: Commit**
  ```bash
  git add src-tauri/src/tor_scheme.rs src-tauri/src/tor.rs src-tauri/src/lib.rs src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/tauri.conf.json tests/security/appCsp.test.mjs
  git commit -m "feat(tor): torweb scheme — Tor tabs fetched through Arti, rewritten, sandboxed"
  ```

### Task 10: JS Tor service layer; remove the SOCKS and gateway path

**Files:**
- Create: `src/services/tor/torClient.js`
- Modify: `src/services/torOnionService.js` (rewrite per below)
- Modify: `src/services/nativeService.js` (delete `probeTorSocksStatus` and `fetchOnionRaw`)
- Modify: `src-tauri/src/lib.rs` (delete `TorStatus`, `probe_tor_socks_status`, `fetch_onion_raw`
  and their handler entries)
- Modify: `src/components/SovereignDesktop.jsx` (startup purge)
- Modify: `src-tauri/src/repair_rules.rs` (protected fragments `"services/tor/"`,
  `"toronionservice"`, `"tortabview"`, `"torcloudconfirm"`; test
  `tor_files_are_protected_from_auto_repair`)
- Test: `tests/tor/torOnionService.test.mjs`, `tests/tor/torClient.test.mjs`

**Interfaces:**
- Consumes Task 9's commands and event.
- `torClient.js` produces (every function goes through the transport, so tests and the smoke
  harness can swap it):
  ```js
  export function setTorTransport({ invoke, listen }) // listen(event, cb) -> Promise<unlisten>
  export async function torStatus()           // { state, percent?, message?, reason? }
  export async function torConnect()
  export function onTorStatus(cb)             // -> () => void
  export function onTorTabNavigated(cb)       // -> () => void; cb({ token, url, title, kind, detail })
  export async function openTorTab()          // -> token
  export async function closeTorTab(token)
  export async function newTorIdentity(token)
  export async function torFrameUrl(token, url)  // -> 'http://torweb.localhost/...'
  export async function allowTorHttp(token, host)
  export async function torTabText(token)     // -> { url, title, text } | null
  export async function torFetchPage(url)     // -> { status, url, contentType, body }
  ```
  The default transport uses `@tauri-apps/api/core` `invoke` and `@tauri-apps/api/event` `listen`
  when `isTauriNative()`. Otherwise every call rejects with `Error('TOR_NEEDS_DESKTOP')`.
- `torOnionService.js` produces:
  - `isV3OnionUrl(url)`: the checksum check, using `sha3_256` from `@noble/hashes/sha3.js` and
    hand-written base32.
  - `ONION_SERVICES`, with Tor Project `http://2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion`.
  - `clearSavedOnionData(database = db)`.
  - `torOnion`, the default export, with:
    - `subscribe` / `getStatus`, mirroring `onTorStatus`;
    - `searchDarknet(query)`;
    - `fetchOnionPage(onionUrl)`: memory `Map`, 1 h, at most 200 entries; `fetchedVia: 'BUILT_IN_TOR'`;
      throws on status ≥ 400;
    - `deepDarknetResearch(topic, { chat } = {})`: `chat(messages)` when given, else
      `dualInference.queryEngine('aura', …)`.
  - Removed: `parseHttpResponse`, `ONION_GATEWAY_PROVIDERS`, `resolveOnionGatewayUrl`,
    `fetchThroughTor`, `probeCircuitStatus`, and every `gatewayUrl` field.
  - The constructor never starts Tor.

- [ ] **Step 1: Write the failing tests.**
  - Mock with `mock.module`:
    - `../../src/database/sovereignDatabase.js`: a fake `db` whose `darknet_queries` /
      `darknet_pages` record `put` / `clear` calls;
    - `../../src/services/tor/torClient.js`: fake `torFetchPage` / `onTorStatus`;
    - `../../src/services/dualInferenceService.js`.
  - `torOnionService.test.mjs`:
    - `isV3OnionUrl checks the checksum`:
      - true for the three official addresses, with `http://`, `https://` and a path;
      - false for the corrupted Tor Project address, a 16-char v2 address, and `https://example.com`.
    - `the directory lists the corrected Tor Project address`: `ONION_SERVICES.map(s => s.id)` is
      the three ids; the Tor Project `onionUrl` is the new address.
    - `no public gateway is offered`:
      - the module has no `ONION_GATEWAY_PROVIDERS` export;
      - `torOnion.resolveOnionGatewayUrl === undefined`;
      - no search result has `gatewayUrl`.
    - `search goes through built-in Tor and saves nothing`:
      - `torFetchPage` is called once with `http://juhanurmihxlp77nkq76byazcldy2hlmovfu2epvl5ankdibsot4csyd.onion/search/?q=tor%20specs`;
      - a fake Ahmia body with one `/address/<v3>.onion` link gives a result with that `onionUrl`;
      - `darknet_queries.put` is never called.
    - `onion pages are cached in memory only`:
      - two `fetchOnionPage(DDG https URL)` calls → `torFetchPage` called once, with the https
        URL unchanged;
      - `darknet_pages.put` is never called.
    - `research uses the injected chat`:
      - `chat` receives a prompt containing `[ONION_SOURCE_1]`;
      - `dualInference.queryEngine` is not called;
      - the returned `synthesis` is chat's text.
    - `saved onion rows are cleared`: `clearSavedOnionData(fakeDb)` → both `clear()`s are called
      once.
  - `torClient.test.mjs`:
    - `calls go through the transport with Tauri argument names`: `torFrameUrl('t', 'https://a')`
      → `invoke('tor_frame_url', { token: 't', url: 'https://a' })`.
    - `navigated events reach subscribers and unsubscribe works`.
    - `without a transport outside the desktop every call rejects TOR_NEEDS_DESKTOP`.
- [ ] **Step 2: Run** `node --experimental-test-module-mocks --test tests/tor/`.
  Expected: FAIL (`torClient.js` missing; old exports still present).
- [ ] **Step 3: Implement** `torClient.js`, the rewrite of `torOnionService.js`, and the deletions
  in `nativeService.js` and `lib.rs`.
  - In `SovereignDesktop.jsx`, the startup effect also runs
    `import('../services/torOnionService.js').then(m => m.clearSavedOnionData()).catch(() => {})`.
  - Add the repair-rules fragments and test:
    - `validate_repair_rel_path("src/services/tor/torClient.js")`, `"src/services/torOnionService.js"`
      and `"src/components/windows/browser/TorTabView.jsx"` → `Err`;
    - `"src/components/windows/EditorWindow.jsx"` → `Ok`.
- [ ] **Step 4: Run:**
  - `node --experimental-test-module-mocks --test tests/tor/` → all pass;
  - `npm test` → every test passes (if any fails, report it by name);
  - `npm run tauri:test -- -DriveLetter T: -TestFilter repair` → passes;
  - `npm run tauri:check -- -DriveLetter T:` → `Finished`;
  - `grep -rn "probe_tor_socks_status\|fetch_onion_raw\|probeTorSocksStatus\|fetchOnionRaw\|resolveOnionGatewayUrl" src src-tauri/src`
    → no output.
- [ ] **Step 5: Commit**
  ```bash
  git add src/services/tor/torClient.js src/services/torOnionService.js src/services/nativeService.js src/components/SovereignDesktop.jsx src-tauri/src/lib.rs src-tauri/src/repair_rules.rs tests/tor/torOnionService.test.mjs tests/tor/torClient.test.mjs
  git commit -m "feat(tor): onion search and research on built-in Tor, memory-only; SOCKS and gateway path removed"
  ```

### Task 11: Cloud AI on Tor content, behind a warning

**Files:**
- Modify: `src/kernel/subsystems/AISubsystem.js` (`chat` options gain `beforeCloud`)
- Create: `src/services/tor/torAiGuard.js`
- Test: `tests/kernel/aiBeforeCloud.test.mjs`, `tests/tor/torAiGuard.test.mjs`

**Interfaces:**
- **`AISubsystem.chat`:** `options.beforeCloud?: (providerName: string) => Promise<boolean>`.
  - It is called once per `chat` call, just before the first cloud provider in the chain (after the
    air-gap check), with `getProvider(id)?.name || id`.
  - `false` → stop the chain and reject with `Error('CLOUD_DECLINED')`. No later provider is tried.
  - `true` → later cloud providers in the same call don't ask again.
  - Local providers (`builtin`, `ollama`, `lmstudio`, `webgpu`, `local`) never trigger it.
- **`torAiGuard.js`** produces:
  ```js
  export const torCloudWarning = (provider) => `This sends the page address and text to ${provider} over your normal connection, not Tor. ${provider} will see what you're reading.`;
  export function makeTorBeforeCloud(confirm) // confirm(provider) -> Promise<{ send: boolean, dontAskAgain: boolean }>; returns beforeCloud
  export function resetTorCloudConsent()      // tests
  ```
  "Don't ask again" lasts until Sovereign restarts: it is module memory, never storage.

- [ ] **Step 1: Write the failing tests.**
  - `aiBeforeCloud.test.mjs`:
    - mock every AISubsystem import that touches storage or the network: `cloudProviders.js`
      (`PROVIDERS: [{ id: 'gemini', name: 'Gemini' }, { id: 'openrouter', name: 'OpenRouter' }]`,
      `getProvider`, `providerChat` spy), the security-policy source, `sovereignRagService.js`,
      `engines/builtinAi.js` (no `installDir`), and the reasoning config;
    - use a fake kernel whose `localModel` is not ready and has no models;
    - set keys for both clouds;
    - tests:
      - `a local answer never asks`: `localModel` ready and answering `'local'` → result
        `'local'`, `beforeCloud` not called.
      - `declining stops before any cloud call` → rejects `CLOUD_DECLINED`, `providerChat` call
        count 0.
      - `approving asks once per request`: Gemini throws, OpenRouter answers → `beforeCloud`
        called once, `providerChat` called twice, result is OpenRouter's.
      - `without beforeCloud nothing changes` → `providerChat` is called.
  - `torAiGuard.test.mjs`:
    - `the warning copy is exact`:
      `torCloudWarning('Gemini') === "This sends the page address and text to Gemini over your normal connection, not Tor. Gemini will see what you're reading."`
    - `dont ask again lasts for the session`: `confirm` returns
      `{ send: true, dontAskAgain: true }` → the second call returns true without calling `confirm`.
    - `declining is not remembered`: `{ send: false, dontAskAgain: true }` → false, and the next
      call asks again.
- [ ] **Step 2: Run**
  `node --experimental-test-module-mocks --test tests/kernel/aiBeforeCloud.test.mjs tests/tor/torAiGuard.test.mjs`.
  Expected: FAIL.
- [ ] **Step 3: Implement** both pieces.
- [ ] **Step 4: Run** Step 2's command (Expected: PASS), then `npm test` (Expected: all pass).
- [ ] **Step 5: Commit**
  ```bash
  git add src/kernel/subsystems/AISubsystem.js src/services/tor/torAiGuard.js tests/kernel/aiBeforeCloud.test.mjs tests/tor/torAiGuard.test.mjs
  git commit -m "feat(tor): ask before Tor-tab content goes to a cloud AI provider"
  ```

### Task 12: Tor tabs in the Browser

**Files:**
- Create: `src/services/tor/torHistory.js`, `src/services/tor/torAddress.js`
- Create: `src/components/windows/browser/TorTabView.jsx`, `src/components/windows/browser/TorCloudConfirm.jsx`
- Modify: `src/components/windows/BrowserWindow.jsx`:
  - delete `onionSrcDoc`, `openOnionThroughTor`, `openOnionViaGateway`, the gateway UI and the
    srcdoc onion frame;
  - wire Tor tabs;
  - update the Genesis page copy at the ".onion through Tor" card.
- Modify: `src/components/windows/SovereignOnboardingWindow.jsx` (mission 02 copy)
- Create: `scripts/smoke/tor-tabs.html`, `scripts/smoke/tor-tabs.mjs`
- Test: `tests/tor/torHistory.test.mjs`, `tests/tor/torAddress.test.mjs`

**Interfaces:**
- Consumes Task 10's `torClient`, Task 11's `makeTorBeforeCloud` / `torCloudWarning`, and
  `torOnion`.
- Produces:
  ```js
  // torHistory.js — per-tab back/forward
  export const emptyTorHistory = { entries: [], index: -1, pending: null };
  export function torHistory(state, action) // action: {type:'navigated', url} | {type:'back'} | {type:'forward'} | {type:'reset'}
  export const canGoBack = (s) => s.index > 0;
  export const canGoForward = (s) => s.index < s.entries.length - 1;
  export const currentOf = (s) => s.entries[s.index] ?? null;
  // torAddress.js — what an address-bar entry means
  export const TOR_SEARCH = (q) => `https://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion/html/?q=${encodeURIComponent(q)}`;
  export function resolveTorAddress(input, { inTorTab }) // -> { kind: 'tor', url } | { kind: 'normal' } | { kind: 'invalid-onion', message }
  ```
- **`torHistory`:**
  - `back` / `forward` set `pending` to the target index and return state.
  - The caller navigates to `currentOf` of the pending index.
  - A `navigated` whose url equals the pending entry moves `index` there and clears `pending`.
  - Any other `navigated` truncates forward entries and pushes.
- **`resolveTorAddress`:**
  - `.onion` or `tor://` → `tor`. No scheme defaults to `http://`. An invalid checksum gives
    `invalid-onion` with the onion copy from Task 7.
  - In a Tor tab:
    - `http(s)://` or a bare domain (`x.y`) → `tor` (https:// added);
    - a mesh name or `nova://` / `aura://` → `normal`;
    - other words → `tor` with `TOR_SEARCH(words)`.
  - Outside a Tor tab, everything but onions → `normal`.
- **Browser behavior:**
  - **Tab model:** a Tor tab is `{ isTor: true, tor: { token, src, current, title, kind, detail, history } }`.
  - **Entering a Tor tab:**
    - a `.onion` entered in any tab turns that tab into a Tor tab;
    - the `+` button opens a menu: "New tab" / "New Tor tab (Ctrl+Shift+N)";
    - Ctrl+Shift+N while focus is in the Browser opens a Tor tab, starting at a chrome-rendered Tor
      start page (status plus a search box using `TOR_SEARCH`).
  - **Toggle** in the address bar:
    - a normal `https://` tab shows "Open in a Tor tab" (it converts in place);
    - a Tor tab shows "Leave Tor": the tab becomes a normal tab at the same https URL, after
      `closeTorTab`.
  - **Mesh entries:** a `normal` result typed in a Tor tab opens in a new normal tab and leaves the
    Tor tab alone.
  - **Navigating** a Tor tab: `torFrameUrl(token, url)`, then
    `frameRef.current.contentWindow.location.replace(frameUrl)`. Back and forward work the same way
    from `torHistory`.
  - **Reload:** `location.replace` of the current entry's frame URL.
  - **Events:**
    - `onTorTabNavigated` updates the matching tab (`current`, `title`, `kind`, `detail`,
      history `navigated`);
    - it sets the address-bar text when that tab is active;
    - the tab title is the page title, or the host.
  - **Badge:** "Through Tor" (purple) when `kind === 'page'`; "Tor" otherwise.
  - **Closing:** closing a Tor tab calls `closeTorTab`; unmounting the Browser closes every Tor tab.
  - **AI buttons on Tor tabs:**
    - onion → "Darknet Intel":
      `torOnion.deepDarknetResearch(current, { chat: (m) => kernel.ai.chat(m, { persona: 'aura', useRag: false, beforeCloud }) })`;
    - https → "AI Insights": `torTabText(token)`, then
      `kernel.ai.chat([{ role: 'user', content: <address + title + text> }], { persona: 'nova', useRag: false, beforeCloud })`;
    - `beforeCloud = makeTorBeforeCloud(provider => <opens TorCloudConfirm>)`;
    - `CLOUD_DECLINED` → the summary reads "Not sent. Nothing left this PC."
- **`TorTabView` copy:**
  - connecting: "Connecting to the Tor network — first time takes about a minute", with a progress
    bar showing `percent` and `message`;
  - failed: "Couldn't reach the Tor network: {reason}", with a "Try again" button (`torConnect`);
  - notice line: "Scripts are off. For Tor Browser-grade anonymity, use Tor Browser.";
  - a "New identity" button (`newTorIdentity`, then reload);
  - http-warning panel: "{host} doesn't offer a secure (HTTPS) connection.", with the button
    "Continue over plain HTTP — the Tor exit relay can read and change this page", which calls
    `allowTorHttp` and then navigates to `detail`;
  - file panel: "This link is a file ({detail}). Saving files through Tor comes in the next update;
    nothing was downloaded."
- **The frame:** it only mounts once the status is `ready`:
  `<iframe ref src={tor.src} sandbox="allow-forms" referrerPolicy="no-referrer" style={{ colorScheme: 'light' }} title={title}>`.
- **`TorCloudConfirm`** shows:
  - `torCloudWarning(provider)`;
  - a checkbox "Don't ask again until Sovereign restarts";
  - the buttons "Send to {provider}" and "Cancel".
- **Copy changes:**
  - The Genesis card reads: "Opens .onion sites and any https site through Sovereign's built-in Tor.
    Nothing to install." The metric is "Built-in Tor (Arti)".
  - Onboarding mission 02, the first sentence of `outOfTheBoxDifferentiator` becomes: "The Sovereign
    Browser has Tor built in: open a Tor tab and .onion sites and ordinary websites load through the
    Tor network, with scripts off and nothing to install." The AI Lounge sentences stay.

- [ ] **Step 1: Write the failing tests:**
  - `torHistory.test.mjs`:
    - `navigations push and truncate forward`;
    - `back then the matching navigated event moves the index`;
    - `a different navigation during a pending back pushes instead`;
    - `can go back/forward flags`.
  - `torAddress.test.mjs`:
    - `onions always go to Tor` (the bare DDG onion → `{ kind: 'tor', url: 'http://duckduckgo…onion' }`;
      `tor://x` is mapped too);
    - `a corrupted onion is refused with the copy`;
    - `words in a Tor tab search DuckDuckGo's onion` →
      `{ kind: 'tor', url: TOR_SEARCH('tor specs') }`;
    - `mesh names leave Tor` (`deca.nova` in a Tor tab → `{ kind: 'normal' }`);
    - `outside a Tor tab websites stay normal`.
- [ ] **Step 2: Run** `node --experimental-test-module-mocks --test tests/tor/torHistory.test.mjs tests/tor/torAddress.test.mjs`.
  Expected: FAIL.
- [ ] **Step 3: Implement** `torHistory.js` and `torAddress.js`. Run Step 2's command → PASS.
- [ ] **Step 4: Implement** `TorTabView.jsx`, `TorCloudConfirm.jsx`, the `BrowserWindow.jsx`
  wiring, and the copy changes.
- [ ] **Step 5: Write the smoke harness** `scripts/smoke/tor-tabs.{html,mjs}`, following the
  `scripts/smoke/pillar2-genfill-3d.*` pattern with `scripts/lib/cdp.mjs`.
  - It mounts `BrowserWindow` with `setTorTransport` set to a fake. The fake:
    - records invokes;
    - answers `tor_frame_url` with `http://torweb.localhost/<tok>/https/<host><path>`;
    - lets the script emit events.
  - Checks (each prints `ok`/`FAIL`):
    1. Ctrl+Shift+N opens a Tor tab that shows the connecting panel with a percent.
    2. After a `ready` status event, an iframe exists with:
       - `sandbox === "allow-forms"`;
       - `referrerPolicy === "no-referrer"`;
       - `style.colorScheme === "light"`;
       - a `src` starting `http://torweb.localhost/`.
    3. A `page` navigated event sets the address bar to the event's URL and the tab title to its
       title.
    4. A second navigated event, then Back → `tor_frame_url` is invoked with the first URL.
    5. An `http-warning` event shows the panel. Clicking its button invokes `tor_allow_http`, then
       `tor_frame_url` with the http URL.
    6. Typing `tor specs` + Enter in the Tor tab invokes `tor_frame_url` with `TOR_SEARCH('tor specs')`.
    7. "AI Insights" on a Tor https tab, with only a cloud provider configured, shows the confirm
       with the exact warning copy. Cancel → the summary is "Not sent. Nothing left this PC."
    8. Closing the tab invokes `tor_close_tab`.
    9. No visible text in the Browser contains "gateway".
  - Run `npx vite --port 5197 --strictPort` in the worktree (never touch 5199), then
    `node scripts/smoke/tor-tabs.mjs http://localhost:5197/`.
    Expected: `Tor Tabs Smoke Summary: 9/9 passed.`
- [ ] **Step 6: Run** `npm test`. Expected: all pass.
- [ ] **Step 7: Commit**
  ```bash
  git add src/services/tor/torHistory.js src/services/tor/torAddress.js src/components/windows/browser/TorTabView.jsx src/components/windows/browser/TorCloudConfirm.jsx src/components/windows/BrowserWindow.jsx src/components/windows/SovereignOnboardingWindow.jsx scripts/smoke/tor-tabs.html scripts/smoke/tor-tabs.mjs tests/tor/torHistory.test.mjs tests/tor/torAddress.test.mjs
  git commit -m "feat(tor): Tor tabs in the Browser — real pages through built-in Tor, scripts off"
  ```

### Task 13: Gated live check and docs

This needs the network, a debug build from Task 12's commit, and the owner's Sovereign closed. Ask
him to close it; never kill it.

The debug build opens his Main profile. The check opens Tor tabs and reads only. The one change to
his data is the intended `clearSavedOnionData`.

**Files:**
- Modify: `scripts/live/tor-live.mjs` (add the checks below as named subcommands)
- Modify: `MASTER_AUDIT_TODO.md`, `novaura_complete_overview_master.json`, and the spec's
  `**Status:**` line

- [ ] **Step 1: Build** the debug exe (Global Constraints command). Expected: success.
- [ ] **Step 2: Add the checks to `tor-live.mjs`, then run each.**
  - Shared setup:
    - Open the Browser with `novaura-open-window` and create Tor tabs through the real UI, using
      Ctrl+Shift+N over `Input.dispatchKeyEvent`.
    - Read results from `novaura://tor-tab-navigated` events and `tor_tab_text`, both collected by
      an in-page listener the script installs.
    - Use `Network.enable` on the page target. Use `Target.setAutoAttach` with `flatten: true`, so
      the frame's requests are seen if it lands in its own target.
  - Checks, each printing `ok <name>: <evidence>`:
    1. `bootstrap`: status reaches `ready`.
    2. `check`: `https://check.torproject.org/` → `kind: page`, and the text contains
       "Congratulations". Record the IP it shows.
    3. `identity`: New identity, then reload → the shown IP differs. Allow up to 3 tries; two
       circuits can share an exit.
    4. `ddg`: open the DDG onion `/html/`. Fill the search box by clicking into the frame and
       typing over CDP `Input.*` events (`tor specs`, Enter). The next `page` event URL contains
       `q=tor+specs` or `q=tor%20specs`, and the text has results.
    5. `post`: `tor_debug_load_html` a page whose form POSTs `a=1` to `https://httpbin.org/post`
       (fallback `https://postman-echo.com/post`). Submit it → the response text contains
       `"a": "1"`. This proves WebView2 hands POST bodies to the scheme.
    6. `torproject-onion`: the Tor Project onion → `kind: page`. The Network log shows stylesheet
       and image requests to `http://torweb.localhost/` that answered 200. Save a screenshot to the
       scratchpad and look at it.
    7. `leak`:
       - Before: resolve `example.com`, `example.net` and `example.org` yourself and note their
         IPs; snapshot `Get-DnsClientCache`.
       - Inject a page through `tor_debug_load_html` that loads, from those three hosts and from
         `leak-<random>.example.com`:
         - `img src`, `srcset`, CSS `url()`, `@import`, a font;
         - an iframe;
         - `link rel=dns-prefetch/preconnect`;
         - 30 `<a href>` links.
       - Pass when all three hold:
         - every Network request URL from the Tor frame starts with `http://torweb.localhost/`;
         - the DNS cache gains none of those four names;
         - `Get-NetTCPConnection -OwningProcess <app pid>` shows no remote address equal to their
           IPs.
    8. `color-scheme`: emulate `prefers-color-scheme: dark` on the page
       (`Emulation.setEmulatedMedia`). Inject a page with `body{background:#fff}` and
       `@media (prefers-color-scheme: dark){body{background:#000}}` → the pixel at the frame's
       centre is white.
    9. `file`: a direct link to a Tor Project `.asc` signature file → a `file` event, and the
       Downloads folder listing is unchanged.
    10. `normal-tabs`: a Cybeni preview and a mesh site still render. That is the `frame-src`
        sanity check.
  - Record in the ledger:
    - each check's evidence;
    - whether WebView2 sent `Sec-Fetch-Dest` and `Referer` (from the Task 9 debug log);
    - first-bootstrap time.
- [ ] **Step 3: Docs.**
  - `MASTER_AUDIT_TODO.md`: add a "Sovereign Tor — Plan A" entry, before the "Open / Remaining
    Optional" line in the current section. Include:
    - what was built;
    - the live-check evidence;
    - the exe size delta;
    - "Still open — Plan B: downloads through Tor, media click-to-play with Range, Settings → Tor;
      Plan C: bridges. Recommendation: no release between A and B."
  - `novaura_complete_overview_master.json`: insert one `work_log` entry and one `[OPEN]`
    `active_todo` entry (Plan B) as text, right after `"work_log": [\r\n` and
    `"active_todo": [\r\n`. The file doesn't round-trip through a JSON serializer exactly. Then
    confirm it still parses: `node -e "JSON.parse(require('fs').readFileSync('novaura_complete_overview_master.json','utf8'))"`.
  - Spec: set `**Status:** Plan A built and live-checked, <date>`.
- [ ] **Step 4: Run** `npm test` and `npm run tauri:test -- -DriveLetter T:`. Expected: everything
  passes. Report any failure by name.
- [ ] **Step 5: Commit**
  ```bash
  git add scripts/live/tor-live.mjs MASTER_AUDIT_TODO.md novaura_complete_overview_master.json docs/superpowers/specs/2026-11-24-sovereign-tor-design.md
  git commit -m "docs(tor): Plan A live-checked; audit and overview updated"
  ```
