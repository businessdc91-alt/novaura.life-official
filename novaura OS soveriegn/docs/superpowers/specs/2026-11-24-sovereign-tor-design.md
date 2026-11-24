# Sovereign Tor — Built-in Tor (Arti) and Tor Tabs — Design

**Date:** 2026-11-24
**Owner:** Dillan Copeland
**Status:** Approved by the owner, 2026-11-24

## Intent & why

Sovereign's Browser opens `.onion` addresses only when the user has already installed and started
Tor Browser or the Tor service (it probes `127.0.0.1:9050`/`9150`). Otherwise it offers a public
gateway that is not anonymous. Even with Tor running, it shows a stripped text copy: no images, no
styling, and links switched off. The owner wants Tor to just work, with nothing for the user to
install. He also wants Tor tabs to be real browsing (option 3, chosen 2026-11-24):

- pages look right, with images, styles and fonts;
- links and forms work;
- this works for `.onion` sites and ordinary websites alike;
- scripts are off.

Tor is built into Sovereign using **Arti**, the Tor Project's Rust implementation, instead of
downloading the C `tor.exe`. This follows the owner's "native over wrappers" rule. Arti is also
where Tor is heading: the Tor Project plans for it to replace the C client and then C Tor itself.
Arti ships monthly (2.8.0 on 2026-11-03), and its onion-service client is "ready for use".

### Feasibility spike (2026-11-24, throwaway, outside the repo)

- **Build.** `arti-client` 0.48.0 (MIT/Apache-2.0, MSRV 1.92) built on this machine's GNU
  toolchain (`stable-x86_64-pc-windows-gnu`, rustc 1.99) in 6 min 14 s cold, across 409 crates.
  - Features used: `tokio`, `native-tls`, `compression`, `onion-service-client`, `vanguards`,
    `static-sqlite`.
  - The standalone exe was 20 MB stripped and imports only Windows system DLLs: no OpenSSL, nothing
    extra to ship.
- **Bootstrap.** 53.5 s on first run, because it downloads the network directory. 1.3–1.7 s on
  later runs, from cache.
- **Tor Project onion over `http`:** `200 OK`, real page; 14.7 s on the first visit, 6.7 s on the
  second.
- **Ahmia onion over `http`:** `200 OK`.
- **DuckDuckGo onion over `https`:** `200 OK`, with the certificate validated by SChannel through
  `tokio-native-tls` over the Arti stream; 8–20 s.
- **Two bugs found:**
  - The Tor Project address in `torOnionService.js` is corrupted. Its v3 checksum is wrong (Arti:
    "Invalid onion address"). The official address from onion.torproject.org is
    `2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion`; its checksum is valid and it
    loaded.
  - `isV3OnionUrl` checks only length and alphabet, so it could not catch a corrupted address.

## Goals

1. **Built-in Tor client.**
   - One Arti client inside the Tauri app, started on demand the first time anything needs Tor.
   - Bootstrap progress is shown to the user.
   - State and cache live under the app's data directory.
   - It stops with Sovereign.
   - Nothing is downloaded, no extra program runs, and no SOCKS port is opened.
2. **Tor tabs in the Browser.**
   - A `.onion` address always opens in a Tor tab.
   - Any `https://` website can be opened in a Tor tab: new-tab menu, a toggle on the tab, or
     Ctrl+Shift+N.
   - Pages render with images, CSS and fonts. Links work, and GET and POST forms work, so search
     boxes and simple logins on script-free sites function.
   - Every byte comes through Tor. Scripts never run.
3. **Isolation like Tor Browser.**
   - Separate circuits per tab *and* per first-party site within a tab.
   - **New identity** gives fresh circuits and wipes that tab's cookies.
4. **Cookies.**
   - Kept per tab, per site, in memory only.
   - Wiped on tab close, New identity, or Sovereign exit.
   - Never handed to WebView2.
5. **Transport security.**
   - Ordinary websites are **HTTPS-only**: `http://` is upgraded. If the site has no HTTPS, an
     in-tab warning page offers "Continue over plain HTTP — the Tor exit relay can read and change
     this page".
   - `.onion` over `http` is allowed, because Tor encrypts it end to end.
   - A `.onion` over `https` with a self-signed certificate is accepted, because the address
     authenticates the server.
   - Certificate errors on ordinary websites are a hard stop with an explanation.
   - Certificates are checked against **Mozilla's root list**, the same trust list Tor Browser's
     Firefox base uses. Windows' certificate store is not used. That means no user-installed or
     antivirus interception roots, and no online revocation fetch, which would go outside Tor.
6. **Browser chrome stays truthful.**
   - The address bar shows the real address currently in the frame, and the tab shows its real
     title.
   - Back and forward work inside a Tor tab.
   - A Tor badge appears only when every part of the page came through Tor.
7. **Downloads through Tor.**
   - Content that isn't a page (archives, executables, documents) shows a download bar in the
     Browser chrome, not in the frame.
   - Saving streams through Tor to the user's Downloads folder.
   - A warning explains that files opened outside Tor can reveal the user.
8. **Media click-to-play.** Audio and video load through Tor (Range requests) only after a click,
   like Tor Browser's Safest level.
9. **Existing Tor features move to Arti.**
   - `fetchOnionPage`, `searchDarknet` (Ahmia via Tor) and `deepDarknetResearch` use the built-in
     client.
   - The default search in a Tor tab is DuckDuckGo's onion service.
   - They stop writing to disk. Today `searchDarknet` saves every query to `darknet_queries`, and
     `fetchOnionPage` caches page text in `darknet_pages` for an hour.
     - Both become memory-only for the session.
     - Rows already saved are cleared once on upgrade.
     - The tables stay in the schema, so no Dexie version bump is needed.
   - **AI on Tor content (owner decision, 2026-11-24): cloud AI is allowed, behind a warning.**
     - The Browser's AI buttons ("Darknet Intel", "AI Insights") work on Tor tabs.
     - Local models (built-in AI, LM Studio) run with no prompt.
     - Before Tor-tab content goes to a cloud provider, a confirm says: "This sends the page
       address and text to {provider} over your normal connection, not Tor. {provider} will see
       what you're reading."
     - The confirm offers "Don't ask again until Sovereign restarts".
10. **Fixes.**
    - Correct the Tor Project directory entry.
    - Validate the v3 checksum in both JS and Rust.
    - Support `https://` onion addresses, which today get plain HTTP on port 80.
11. **Settings → Tor.**
    - Status and progress, plus New identity for all tabs.
    - Clear Tor data, which deletes Arti's state and cache.
    - A "Connect to Tor when Sovereign starts" switch, off by default.
    - An off switch for built-in Tor.

## Non-goals (this design)

- **Scripts in Tor tabs.** Tor Browser's protection depends on Firefox anti-fingerprinting work that
  WebView2 doesn't have, so a script could identify the user. Not offered at all.
- **Looking identical to Tor Browser on the wire.** Sovereign's TLS and HTTP fingerprints differ.
  The Tor tab says so plainly and points people who need Tor Browser-grade anonymity to Tor Browser.
- **Hosting onion services.** Arti can, but publishing `.nova` sites as onions is a later idea.
- **Routing other Sovereign traffic through Tor** (AI providers, mesh, updates). Later.
- **Bridges / pluggable transports** for networks that block Tor. These are sequenced as their own
  follow-on plan, not cut. They need an obfs4/snowflake transport binary.
- **Letterboxing (owner decision, 2026-11-24: off).** Tor tabs fill the tab exactly. A site's
  stylesheet can still measure the page area's size, and that can help it recognize a returning
  user. The owner accepted that for better-looking pages.
  - The invisible fixes still apply:
    - strip `@font-face local()`, which probes installed fonts;
    - fix the frame's color scheme to light, which hides the system dark-mode setting.
- **A public gateway fallback.** The current one is removed. It isn't anonymous, and it can't
  display anyway: it frames an `https://` page, and the app's `frame-src` blocks that.
  `MASTER_AUDIT_TODO.md` says never to widen `frame-src`, because it is the only thing that blocks
  a frame navigating itself. Bridges are the answer for networks that block Tor.

## Anti-goals (a failure even if it "works")

- **Any request from a Tor tab leaving the PC outside Tor, DNS included.** The design fails closed:
  if Arti isn't connected, nothing loads. A missed URL fails to load; it never goes direct.
- **Tor-tab content reaching Sovereign itself:** its IPC commands, DOM, IndexedDB vault or
  localStorage.
- **The Tor scheme working as an open proxy inside the app.** Only a live Tor tab, holding its
  unguessable token, can fetch through it. Mesh sites, Additions, Cybeni previews and other frames
  cannot.
- **Writing Tor browsing to disk:** history, cookies, page cache. Arti's directory cache and guard
  state are allowed; Tor needs them and they are not browsing data.
- **A silent fallback** to a public gateway or a direct connection.

## Constraints

- Sovereign only (`novaura OS soveriegn/`, Tauri 2 / React / Rust). Never edit `NovAura-WebOS/`.
- **Build:** the app crate builds only through `scripts/tauri-gnu.ps1` (GNU toolchain).
  - Raise `rust-version` in `src-tauri/Cargo.toml` from 1.90 to 1.92 (arti-client 0.48's MSRV).
  - Expect about 6 minutes added to a cold build, and a larger installer (measure it; the
    spike's standalone exe was 20 MB).
- **Dependency:** `arti-client` 0.48 with `default-features = false` and the spike's feature set,
  pinned by `Cargo.lock`. Bump it with Sovereign releases; Arti releases monthly and its notes carry
  security fixes.
- **Tests:**
  - Pure logic goes in `*_rules.rs` files, tested through the `pure-tests` crate
    (`npm run tauri:test`). Tauri modules stay thin.
  - JS tests: `node --experimental-test-module-mocks --test "tests/**/*.test.mjs"`.
- **Pattern:** reuse the `cyprev` custom-scheme pattern (`src-tauri/src/preview.rs`): a session
  token in the path and a CSP on every response.
  - **Security note carried over from `preview.rs`:** WebView2 injects Tauri's IPC bridge into
    custom-protocol frames, and Tauri treats app protocols as local origins. The Tor frame's CSP
    must therefore never allow `http://ipc.localhost`, in `connect-src`, `form-action` or anywhere
    else.
- **App CSP:** `frame-src` in `src-tauri/tauri.conf.json` gains the Tor scheme
  (`http://torweb.localhost torweb:`), the same way `cyprev` and `cygame` were added. Nothing else
  widens, and never `https:`.
  - This is the backstop for anything the rewriter misses. A link left as `https://site/...` that
    gets clicked would navigate the frame off torweb, and `frame-src` blocks that.
  - The `on_navigation` guard in `lib.rs` does not cover iframes, so it is not a backstop.
- **Size limits:** no KB-scale caps (owner rule). Page subresources are bounded generously to
  protect memory. Downloads stream to disk with no cap.
- **Docs:** finishing includes updating `MASTER_AUDIT_TODO.md` and
  `novaura_complete_overview_master.json`.

## Approaches considered

- **A — A custom scheme served by Rust, fetching through in-process Arti (CHOSEN).**
  - The Tor frame only ever talks to `http://torweb.localhost/<tab-token>/...`. The Rust handler
    fetches each request through Arti, rewrites URLs to stay inside that space, and attaches a CSP
    that allows nothing else.
  - Anything the rewriter misses fails to load instead of leaking.
  - Tabs stay inside the Browser window, and no port is opened.
- **B — A separate WebView2 window with `--proxy-server` pointed at a local SOCKS port served by
  Arti.** Rejected:
  - WebView2's proxy setting is per environment, so this means a separate native window and data
    folder, not a tab.
  - It opens a SOCKS port other programs could use.
  - WebRTC and DNS-prefetch leaks need Chromium flags to plug.
  - It brings back the JS engine we don't want running.
- **C — Today's text-only copy, but with Arti.** That is option 1; the owner chose option 3.
- **D — Download the C Tor expert bundle and run `tor.exe`.** Rejected in favor of Arti, given the
  spike evidence and the owner's native preference.

## The how (decided)

### Rust

- **`src-tauri/src/tor.rs`** holds the thin Tauri glue (client lifecycle, commands, events), and
  **`tor_scheme.rs`** the `torweb` request handler.
- **`src-tauri/src/tor_wire.rs`** is HTTP/1.1 over any stream (pooling, TLS, limits). It knows
  neither Tauri nor Arti, so it is tested against local servers.
- The pure, tested logic is split by job into `*_rules.rs` files (planning refinement, 2026-11-24;
  one file would pass 1,500 lines):
  - `tor_status_rules.rs`: the status machine;
  - `tor_url_rules.rs`: mapping between torweb URLs and target URLs, v3 onion checksum
    validation, first-party site, and refused local hosts;
  - `tor_tls_rules.rs`: the TLS policy;
  - `tor_http_rules.rs`: request and response header filtering, the CSP string, redirects,
    content classification, and body decoding;
  - `tor_cookie_rules.rs`: cookie-jar rules (domain, path, expiry, Secure, SameSite);
  - `tor_rewrite_rules.rs`: HTML and CSS URL rewriting;
  - `tor_session_rules.rs`: tabs, routing, and isolation-key derivation.

### Client lifecycle

- One `TorClient` for the app, created with `TorClient::builder()...create_unbootstrapped()` using
  `TorClientConfigBuilder::from_directories(<app data>/tor/state, <app data>/tor/cache)`.
- `bootstrap()` runs on the first need. Its progress comes from `bootstrap_events()` and is emitted
  to the UI as an event.
- Status: `off | connecting(percent, message) | ready | failed(reason)`.
- The client is dropped on exit.

### Isolation

- Each (tab, first-party site) pair gets its own `IsolationToken`, applied through
  `StreamPrefs::set_isolation`.
- New identity replaces a tab's tokens and clears its cookies.

### The `torweb` scheme

- Registered with `register_asynchronous_uri_scheme_protocol`, so fetches are async on the Tauri
  runtime.
- **URL form:** `http://torweb.localhost/<tabToken>/<http|https>/<host>[:port]/<path>?<query>`.
  - Nested frames inside a Tor page use `<tabToken>.n`, so their documents never move the tab's
    address bar.
  - Path-relative links resolve correctly on their own, but root-relative links (`/about`) would
    resolve to `http://torweb.localhost/about` and leave the tab's space. The rewriter therefore
    resolves every URL against the document and writes it out absolute.
  - A request that still arrives outside a tab's space, with a `Referer` from an open tab, is
    redirected to the same path on the referring page's site.
- `tor_open_tab` mints a 128-bit random token into a live set; `tor_close_tab` drops it and its
  cookies. An unknown token gets a 404 page.
- **Requests are rebuilt from scratch.** WebView2's headers are never forwarded. Every Sovereign
  user sends the same fixed User-Agent and `Accept-Language: en-US,en;q=0.5`, with nothing about
  the machine. `Referer` is sent only within the same site.
- **Responses are filtered before they reach WebView2:**
  - `Set-Cookie` goes to the tab's jar.
  - The site's own CSP, `X-Frame-Options`, `Alt-Svc`, `Link` preloads and HSTS are dropped. HSTS is
    honored for the tab's lifetime.
  - Only `Content-Type` and `Content-Language` pass through, as an allowlist.
  - Every torweb response adds:
    - `Referrer-Policy: unsafe-url`. The frame's origin is opaque, so any stricter policy sends
      no path, and the handler could not apply the same-site `Referer` rule. Frame requests only
      ever reach torweb, so the full URL never leaves the PC.
    - `X-DNS-Prefetch-Control: off`.
    - `Cache-Control: no-store`.
  - torweb responses never carry `Access-Control-Allow-Origin`.
- **Choices are made in the Browser chrome, never by a torweb link.** A page can link to any path
  inside its own tab's space, so a torweb route like "allow plain HTTP" could be triggered by the
  page itself. "Continue over plain HTTP" is a button in the chrome that calls a command.
- **Redirects** go back to the frame as a 3xx whose `Location` is mapped into torweb space, so the
  frame's URL always matches the real address and relative links keep resolving.
- **Rewriting:**
  - HTML attributes: `href`, `src`, `srcset`, `action`, `poster`, `background`, `style url()`,
    `<base href>` and `<meta http-equiv=refresh>`.
  - Inline `<style>` and CSS files: `url()` and `@import`.
  - Absolute `http(s)` and protocol-relative URLs are mapped into torweb space with the same token.
  - `target="_blank"` and other named targets become `_self`.
  - `<script>`, `<noscript>` handling, and `on*` attributes are removed as a second line of defense
    behind the CSP and sandbox.
- **CSP on every torweb response.** Use explicit hosts, because the frame's origin is opaque and
  `'self'` would not match.

  ```text
  default-src 'none'; script-src 'none'; connect-src 'none';
  img-src http://torweb.localhost data:; style-src http://torweb.localhost 'unsafe-inline';
  font-src http://torweb.localhost data:; media-src http://torweb.localhost;
  frame-src http://torweb.localhost; form-action http://torweb.localhost;
  base-uri 'none'; object-src 'none'; sandbox allow-forms
  ```

### The frame in `BrowserWindow.jsx`

- `<iframe sandbox="allow-forms" referrerPolicy="no-referrer">`: no scripts, no same-origin, no
  popups, no top navigation.

### Chrome and frame sync

- The frame is cross-origin to the chrome, so the Rust handler tells the Browser what the frame
  loaded. It emits `tor-tab-navigated { tabToken, url, title, kind }` for each document it serves,
  and a download notice for content that isn't a page.
- Back and forward use a per-tab history the Browser keeps from those events (planning
  correction, 2026-11-24). The window's joint session history is shared by every frame on the
  Sovereign desktop, so `history.back()` could move a different window's frame.
  - The chrome navigates the frame with `contentWindow.location.replace(...)`.
  - Responses are `no-store`, so every traversal reaches the handler and emits its event.

### TLS

- **rustls everywhere, with the `ring` crypto provider and Mozilla's roots (`webpki-roots`).**
  - Arti is built with its `rustls` feature instead of `native-tls`.
  - Page TLS uses `tokio-rustls` over the Arti `DataStream`.
  - The app installs the provider once at startup.
- **Why not SChannel (found in review):** `native-tls` on Windows validates certificates through
  `CertGetCertificateChain` without `CERT_CHAIN_CACHE_ONLY_URL_RETRIEVAL` or
  `CERT_CHAIN_DISABLE_AIA` (`schannel` 0.1.30, `tls_stream.rs` around lines 678–705).
  - When a chain is incomplete or a root is new, Windows itself fetches the missing certificate
    over the normal network and DNS, outside Tor.
  - The first spike used SChannel and worked, but couldn't show this leak.
- **Plan Task 1 gate:** prove the rustls build on the GNU toolchain first. A rustls variant of the
  spike was written, but its build hit Windows out-of-memory (os error 1455), not a code error;
  LM Studio held about 40 GB at the time.
  - First fallback: the `aws-lc-rs` provider.
  - SChannel is not a fallback.
- Self-signed certificates are accepted only for `.onion` hosts.
- Ordinary websites are HTTPS-only. The "continue over HTTP" choice is a torweb route that records
  the exception for that tab and host only.
- **Leak-check addition:** an incomplete certificate chain must be refused, with no outside fetch.
  - A Tor exit can't reach a server on this PC, so this is an in-memory TLS handshake test
    against the real client config, not a live one.
  - rustls never fetches missing certificates, so there is nothing to leak.
- **Already proven:** the app already compiles rustls with `ring` on the GNU toolchain, through
  the updater's `reqwest`. The gate's remaining risk is Arti's own crates and static SQLite.
- `schannel` stays in the tree for the updater's certificate check. The gate checks that no `tor-*`
  crate reaches `native-tls` or `schannel`, not that `schannel` is absent.

### `torOnionService.js`

- Calls new commands (`tor_status`, `tor_fetch_page` for the research and search features) instead
  of `probe_tor_socks_status` and `fetch_onion_raw`. Those two commands, and probing ports
  9050/9150, are removed.
- The public-gateway option is removed: `resolveOnionGatewayUrl`, `ONION_GATEWAY_PROVIDERS`,
  `openOnionViaGateway`, and its "Open through gateway" button.
- `isV3OnionUrl` validates the checksum. The corrupted directory entry is replaced with the official
  address.

### UI

- **Tor tab:** a purple Tor badge, a first-connect progress panel ("Connecting to the Tor network —
  first time takes about a minute"), a New identity button, and a one-line "Scripts are off. For Tor
  Browser-grade anonymity, use Tor Browser."
- **Settings → Tor:** as in Goal 11.

### Tests

- **Pure Rust tests:**
  - URL mapping round-trips, including ports, IPv6 literals, query strings and fragments;
  - checksum validation, including the corrupted address as a negative case;
  - rewriting of every attribute above, `srcset`, CSS `url()`/`@import`, `<base>` and meta refresh;
  - header filtering and the CSP string;
  - cookie-jar rules;
  - isolation keys.
- **JS tests** for the `torOnionService` changes.

### Gated live check (needs the network; like Sentinel's)

- In a Tor tab, `check.torproject.org` says "Congratulations".
- New identity changes the exit IP it shows.
- The DuckDuckGo onion search form works.
- The Tor Project onion renders with its CSS and images.
- **Leak check:** load a test page whose resources point at outside hosts into a Tor tab.
  - A debug-build-only command injects the page, because a Tor exit can't reach a local server.
  - Over CDP, confirm the Tor frame made zero requests to anything but `torweb.localhost`.
  - Windows' DNS cache gains none of the page's host names.
  - The app opens no TCP connection to those hosts' addresses. Its only connections are Arti's.

## What's left to the builder

Plan A (`docs/superpowers/plans/2026-11-24-sovereign-tor-plan-a.md`) settles the first five items
below:

- `hyper` over the Arti stream, pooled per isolation key;
- `lol_html` with a hand-written CSS scanner;
- `Sec-Fetch-Dest`, with an `Accept` fallback;
- the Firefox 140 ESR User-Agent;
- fixed timeouts and size bounds.

The list as written at design time:

- **HTTP/1.1 client over the Arti stream:** `hyper` with a custom connector, or a focused client.
  It must handle chunked bodies, gzip/deflate/br, and keep-alive per circuit.
- **HTML rewriter:** a streaming rewriter such as `lol_html`, or an html5ever-based pass. Also the
  CSS `url()` scanner.
- **How the handler tells a frame's document request from a subresource** (for example
  `Sec-Fetch-Dest` if WebView2 sends it to custom schemes, else Accept plus content type).
- The exact fixed User-Agent string, timeouts, and subresource size bounds.
- Bootstrap UI copy and Settings layout.
- Plan order. A sensible split:
  1. Client, scheme, rewriting, CSP, Tor tabs, isolation, cookies, TLS rules, and the fixes.
  2. Downloads, media click-to-play, and Settings → Tor.
  3. Bridges and pluggable transports.

## Decisions log

- **Owner (2026-11-23/24):**
  - Arti built in, not a downloaded `tor.exe`.
  - Option 3: real pages with scripts off, for `.onion` and ordinary sites.
  - Cloud AI on Tor tabs allowed, behind a warning.
  - Letterboxing off.
- **Builder-check rulings (Claude, 2026-11-24):**
  - rustls with Mozilla roots instead of SChannel, because SChannel fetches outside Tor.
  - Research features become memory-only, and saved rows are cleared.
  - The public gateway is removed: it is broken today and can't be fixed without widening
    `frame-src`.
  - Only `torweb` is added to `frame-src`.
  - Strip `@font-face local()` and fix the frame's color scheme.
- **Planning refinements (Claude, 2026-11-24), all recorded above:**
  - The pure logic is split into several `tor_*_rules.rs` files.
  - Nested frames get `.n`, and every URL is rewritten absolute, with `Referer` recovery.
  - Per-tab back and forward, instead of the joint session history.
  - Interstitial choices happen in the chrome.
  - `Referrer-Policy: unsafe-url` and `X-DNS-Prefetch-Control: off` on torweb responses.
  - The leak checks are reshaped for a Tor exit that can't reach this PC.

## Found while reading (not in scope, verify separately)

The app CSP's `frame-src` (`tauri.conf.json`) allows only `'self'`, `blob:`, `data:`, `cyprev` and
`cygame`. Ordinary `https://` sites opened in a normal (non-Tor) Browser tab load in an iframe
(`BrowserWindow.jsx`, around line 1578), so the installed app blocks them. Both the builder check
and I read it that way; it has not been run. By the audit's rule, `frame-src` is not widened.
Showing ordinary sites in normal tabs therefore needs its own design. A torweb-style direct-fetch
scheme would need its own security review.
