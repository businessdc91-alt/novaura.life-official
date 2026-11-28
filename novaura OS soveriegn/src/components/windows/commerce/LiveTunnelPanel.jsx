import React, { useState, useEffect, useMemo } from 'react';
import {
  Radio, QrCode, Play, Square, RefreshCw, Copy, Check, ExternalLink,
  ShieldCheck, Activity, Smartphone, Download, KeyRound, AlertTriangle, X,
} from 'lucide-react';
import {
  getTunnelPreferences,
  saveTunnelPreferences,
  detectTunnelEnvironment,
  buildMobileQrTargets,
  renderPrintableQrSignPng,
  isSafeCustomPublicUrl,
  isPublicTunnelMode,
  isSandboxCheckoutAllowed,
} from '../../../services/commerce/tunnelService.js';

function triggerDownloadDataUrl(dataUrl, filename) {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function isSafeExternalHref(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

export function MobileQrModal({ open, onClose, store, tunnelStatus }) {
  const targets = useMemo(
    () => buildMobileQrTargets(tunnelStatus, store?.slug),
    [tunnelStatus, store?.slug]
  );
  const [selectedId, setSelectedId] = useState('');
  const [copied, setCopied] = useState(false);

  const activeTarget = targets.find((t) => t.id === selectedId) || targets[0] || null;

  if (!open) return null;

  const isStoreMismatch = Boolean(
    tunnelStatus?.activeSlug && store?.slug && tunnelStatus.activeSlug !== store.slug
  );
  const servedStoreName = tunnelStatus?.activeStoreName || store?.name || 'NovAura Sovereign Store';
  const servedStoreSlug = tunnelStatus?.activeSlug || store?.slug || 'store';

  const handleCopy = () => {
    if (!activeTarget?.url) return;
    navigator.clipboard?.writeText(activeTarget.url).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleDownloadSign = () => {
    if (!activeTarget?.url) return;
    const png = renderPrintableQrSignPng({
      storeName: servedStoreName,
      url: activeTarget.url,
      badge: activeTarget.id === 'public_https' ? 'SCAN TO SHOP LIVE HTTPS' : 'SCAN ON WI-FI TO SHOP',
    });
    if (png) {
      triggerDownloadDataUrl(png, `novaura-qr-pos-${servedStoreSlug}.png`);
    }
  };

  return (
    <div
      data-testid="mobile-qr-modal"
      className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-cyan-500/40 shadow-2xl overflow-hidden">
        <div className="px-4 py-3 bg-slate-950 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Smartphone className="w-4 h-4 text-cyan-400" />
            <span className="text-xs font-bold uppercase tracking-wider text-slate-100">
              Mobile Live Checkout QR
            </span>
          </div>
          <button
            type="button"
            data-testid="close-mobile-qr-btn"
            onClick={onClose}
            className="p-1 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {!activeTarget ? (
            <div className="p-6 text-center text-xs text-slate-400 bg-slate-950 rounded-xl border border-slate-800">
              Start the Live Storefront Tunnel first to generate a scannable mobile QR code.
            </div>
          ) : (
            <>
              {targets.length > 1 && (
                <div className="flex gap-1.5 flex-wrap">
                  {targets.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setSelectedId(t.id)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer ${
                        activeTarget.id === t.id
                          ? 'bg-cyan-500/20 border-cyan-400 text-cyan-200'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                      }`}
                    >
                      {t.badge}
                    </button>
                  ))}
                </div>
              )}

              {isStoreMismatch && (
                <div
                  data-testid="mobile-qr-store-mismatch-banner"
                  className="p-2.5 rounded-xl bg-amber-950/50 border border-amber-500/40 text-[11px] text-amber-200 flex items-start gap-2"
                >
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span>
                    Live tunnel is currently publishing <strong>{servedStoreName}</strong> (<code className="font-mono">/{servedStoreSlug}</code>), while your workspace has <strong>{store?.name}</strong> selected. Click <strong>Hot-Sync</strong> to switch the live tunnel store.
                  </span>
                </div>
              )}

              <div className="flex flex-col items-center gap-3 p-4 rounded-2xl bg-slate-950 border border-slate-800">
                <div className="text-[11px] font-mono text-cyan-300 uppercase tracking-wider">
                  {activeTarget.label}
                </div>
                <div className="p-3 bg-white rounded-xl shadow-lg">
                  <img
                    data-testid="mobile-qr-img"
                    src={activeTarget.qrSvgDataUrl}
                    alt={`QR Code for ${activeTarget.url}`}
                    className="w-52 h-52 block"
                  />
                </div>
                <div className="text-xs font-bold text-slate-100">{servedStoreName}</div>
                <div
                  data-testid="mobile-qr-url"
                  className="w-full p-2 rounded-lg bg-slate-900 border border-slate-800 font-mono text-[11px] text-cyan-300 text-center break-all select-text"
                >
                  {activeTarget.url}
                </div>
              </div>

              <div className="flex gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={handleCopy}
                  className="flex-1 flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-white border border-slate-700 cursor-pointer"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copied ? 'Copied URL' : 'Copy Live URL'}</span>
                </button>
                <button
                  type="button"
                  data-testid="download-qr-sign-btn"
                  onClick={handleDownloadSign}
                  className="flex-1 flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-xs font-bold text-white cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>POS QR Sign (PNG)</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default function LiveTunnelPanel({
  activeStore,
  tunnelStatus,
  tunnelBusy,
  tunnelError,
  onStartTunnel,
  onStopTunnel,
  onSyncStore,
  onOpenQrModal,
  onRefreshPulse,
  namedToken: liftedNamedToken,
  onNamedTokenChange,
  adminToken: liftedAdminToken,
  onAdminTokenChange,
  webhookSecrets: liftedWebhookSecrets,
  onWebhookSecretsChange,
  gatewayCreds: liftedGatewayCreds,
  onGatewayCredsChange,
}) {
  const [envInfo, setEnvInfo] = useState(null);
  const [prefs, setPrefs] = useState(() => getTunnelPreferences());
  const [localNamedToken, setLocalNamedToken] = useState('');
  const [localAdminToken, setLocalAdminToken] = useState('');
  const [showSecrets, setShowSecrets] = useState(false);
  const [localError, setLocalError] = useState('');
  const [localWebhookSecrets, setLocalWebhookSecrets] = useState({
    stripeWebhookSecret: '',
    squareSignatureKey: '',
    squareNotificationUrl: '',
    paypalWebhookToken: '',
  });
  const [localGatewayCreds, setLocalGatewayCreds] = useState({
    stripeSecretKey: '',
    stripeConnectAccountId: '',
    squareAccessToken: '',
    squareLocationId: '',
    squareSandbox: true,
  });
  const [copiedKey, setCopiedKey] = useState('');

  const namedToken = liftedNamedToken !== undefined ? liftedNamedToken : localNamedToken;
  const setNamedToken = onNamedTokenChange || setLocalNamedToken;
  const adminToken = liftedAdminToken !== undefined ? liftedAdminToken : localAdminToken;
  const setAdminToken = onAdminTokenChange || setLocalAdminToken;
  const webhookSecrets = liftedWebhookSecrets !== undefined ? liftedWebhookSecrets : localWebhookSecrets;
  const setWebhookSecrets = onWebhookSecretsChange || setLocalWebhookSecrets;
  const gatewayCreds = liftedGatewayCreds !== undefined ? liftedGatewayCreds : localGatewayCreds;
  const setGatewayCreds = onGatewayCredsChange || setLocalGatewayCreds;

  useEffect(() => {
    let cancelled = false;
    detectTunnelEnvironment()
      .then((info) => {
        if (!cancelled) setEnvInfo(info);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const updatePref = (patch) => {
    const next = saveTunnelPreferences(patch);
    setPrefs(next);
  };

  const copyText = (key, text) => {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(''), 1800);
  };

  const isRunning = Boolean(tunnelStatus?.running);
  const isLiveHttps = Boolean(
    isRunning &&
      tunnelStatus?.publicUrl &&
      (tunnelStatus?.runtime !== 'tauri' ||
        tunnelStatus?.cloudflaredRunning ||
        tunnelStatus?.publicUrlSource === 'self_hosted')
  );
  // I1: Cloudflare modes are third-party relays (opt-in). Local mode can sit behind the merchant's
  // own HTTPS server (N3). Sandbox test checkout is for local testing only, never on a public store.
  const isThirdPartyRelay = isPublicTunnelMode(prefs.mode);
  const showOwnPublicUrl = prefs.mode === 'local' || prefs.mode === 'named';
  const effectivePublicUrl = showOwnPublicUrl ? String(prefs.customPublicUrl || '').trim() : '';
  const sandboxAllowedHere = isSandboxCheckoutAllowed({ mode: prefs.mode, customPublicUrl: effectivePublicUrl });
  const sandboxOn = sandboxAllowedHere && Boolean(prefs.allowLocalTestCheckout);
  const tel = tunnelStatus?.telemetry || {};
  const recentEvents = Array.isArray(tunnelStatus?.recentEvents) ? tunnelStatus.recentEvents : [];
  const primaryLiveUrl =
    tunnelStatus?.shortQrUrl ||
    tunnelStatus?.storefrontUrl ||
    (isLiveHttps ? tunnelStatus?.publicUrl : '') ||
    tunnelStatus?.lanUrl ||
    tunnelStatus?.localUrl ||
    '';

  const handleLaunch = () => {
    setLocalError('');
    if (effectivePublicUrl && !isSafeCustomPublicUrl(effectivePublicUrl)) {
      setLocalError('Public HTTPS address must start with https:// and contain a valid domain only (e.g. https://shop.yourdomain.com).');
      return;
    }
    if (prefs.mode === 'named' && !effectivePublicUrl) {
      setLocalError('A Cloudflare Named Tunnel needs its public HTTPS address (the hostname you routed to the tunnel).');
      return;
    }
    onStartTunnel({
      mode: prefs.mode,
      port: Number(prefs.port) || 0,
      allowLan: Boolean(prefs.allowLan),
      namedToken,
      customPublicUrl: effectivePublicUrl,
      allowLocalTestCheckout: sandboxOn,
      webhookSecrets,
      gatewayCreds,
      companionUrl: prefs.companionUrl || '',
      adminToken,
    });
  };

  const handleSync = () => {
    setLocalError('');
    onSyncStore({
      allowLocalTestCheckout: sandboxOn,
      webhookSecrets,
      gatewayCreds,
      companionUrl: prefs.companionUrl || '',
      adminToken,
    });
  };

  return (
    <div
      data-testid="live-tunnel-panel"
      className="p-4 bg-gradient-to-br from-slate-900 via-slate-900 to-cyan-950/30 border border-cyan-500/40 rounded-2xl space-y-4"
    >
      {/* Header Row */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2.5">
          <div className={`w-9 h-9 rounded-xl flex items-center justify-center border ${
            isRunning
              ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-300'
              : 'bg-cyan-500/15 border-cyan-500/30 text-cyan-300'
          }`}>
            <Radio className={`w-4 h-4 ${isRunning ? 'animate-pulse' : ''}`} />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-100">
                Live Storefront Server &amp; Mobile Checkout
              </h3>
              <span
                data-testid="tunnel-status-badge"
                className={`text-[10px] font-mono px-2 py-0.5 rounded-full font-bold border ${
                  isRunning
                    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/40'
                    : 'bg-slate-800 text-slate-400 border-slate-700'
                }`}
              >
                {isRunning
                  ? isLiveHttps
                    ? 'LIVE HTTPS'
                    : tunnelStatus?.lanUrl
                    ? 'LIVE LAN WI-FI'
                    : 'LIVE LOCAL'
                  : 'OFFLINE'}
              </span>
              {envInfo?.airgapped && (
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40">
                  AIR-GAP LOCK ACTIVE
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Serves your storefront, server-priced checkout and signed payment webhooks from this PC. Local by default; going public is your choice: your own HTTPS server, or a Cloudflare relay.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {!isRunning ? (
            <button
              type="button"
              data-testid="tunnel-start-btn"
              disabled={tunnelBusy || !activeStore}
              onClick={handleLaunch}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold shadow-lg shadow-emerald-950/50 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" />
              <span>{tunnelBusy ? 'Starting Live Server...' : 'Go Live (Start Tunnel)'}</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                data-testid="tunnel-open-qr-btn"
                onClick={onOpenQrModal}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-bold cursor-pointer"
              >
                <QrCode className="w-3.5 h-3.5" />
                <span>Mobile QR Code</span>
              </button>
              <button
                type="button"
                data-testid="tunnel-hotsync-btn"
                disabled={tunnelBusy}
                onClick={handleSync}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-100 text-xs font-semibold border border-slate-700 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${tunnelBusy ? 'animate-spin' : ''}`} />
                <span>Hot-Sync</span>
              </button>
              <button
                type="button"
                data-testid="tunnel-stop-btn"
                disabled={tunnelBusy}
                onClick={() => onStopTunnel({ companionUrl: prefs.companionUrl, adminToken })}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-rose-950/70 hover:bg-rose-900/70 text-rose-200 text-xs font-semibold border border-rose-500/40 cursor-pointer"
              >
                <Square className="w-3.5 h-3.5" />
                <span>Stop</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Mode & Configuration Controls */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
        <div>
          <label className="text-[10px] text-slate-400 uppercase block mb-1">Tunnel Transport Mode</label>
          <select
            data-testid="tunnel-mode-select"
            value={prefs.mode}
            onChange={(e) => updatePref({ mode: e.target.value })}
            className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-100"
          >
            <option value="local">Local — this PC / same Wi-Fi, no third party (default)</option>
            <option value="quick">Cloudflare Quick Tunnel — third-party relay (traffic passes through Cloudflare)</option>
            <option value="named">Cloudflare Named Tunnel — third-party relay (traffic passes through Cloudflare)</option>
          </select>
        </div>

        {envInfo?.runtime === 'browser' ? (
          <div>
            <label className="text-[10px] text-slate-400 uppercase block mb-1">Companion Live Server URL</label>
            <input
              data-testid="tunnel-companion-url-input"
              type="text"
              value={prefs.companionUrl || ''}
              onChange={(e) => updatePref({ companionUrl: e.target.value.trim() })}
              placeholder="http://127.0.0.1:8787"
              className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg font-mono text-cyan-300 select-text"
            />
          </div>
        ) : (
          <div>
            <label className="text-[10px] text-slate-400 uppercase block mb-1">
              Local Port (0 = Auto) {envInfo?.lanIp ? `• LAN ${envInfo.lanIp}` : ''}
            </label>
            <input
              type="number"
              min={0}
              max={65535}
              value={prefs.port ?? 0}
              onChange={(e) => updatePref({ port: Number(e.target.value) || 0 })}
              className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg font-mono text-slate-100"
            />
          </div>
        )}

        <div className="flex flex-col justify-center gap-1.5 pt-1">
          <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              data-testid="tunnel-allow-lan-checkbox"
              checked={Boolean(prefs.allowLan)}
              onChange={(e) => updatePref({ allowLan: e.target.checked })}
              className="accent-cyan-400"
            />
            <span>Also serve on this Wi-Fi network (0.0.0.0) for phones nearby</span>
          </label>
          <label className={`flex items-center gap-2 text-[11px] ${sandboxAllowedHere ? 'text-slate-300 cursor-pointer' : 'text-slate-500 cursor-not-allowed'}`}>
            <input
              type="checkbox"
              data-testid="tunnel-sandbox-checkbox"
              checked={sandboxOn}
              disabled={!sandboxAllowedHere}
              onChange={(e) => updatePref({ allowLocalTestCheckout: e.target.checked })}
              className="accent-emerald-400"
            />
            <span>
              Allow sandbox test checkout (no charge, local testing only)
              {!sandboxAllowedHere && ' — off for public storefronts'}
            </span>
          </label>
        </div>
      </div>

      {isThirdPartyRelay && (
        <div
          data-testid="tunnel-third-party-notice"
          className="p-2.5 rounded-xl bg-amber-950/40 border border-amber-500/40 text-[11px] text-amber-200 flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <span>
            Third-party relay: every buyer request, including names and shipping addresses, passes through Cloudflare,
            which ends HTTPS on its servers and can read it. To keep it off any third party, use Local mode behind your
            own HTTPS server and enter its address.
          </span>
        </div>
      )}

      {showOwnPublicUrl && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
          {prefs.mode === 'named' && (
            <input
              type="password"
              value={namedToken}
              onChange={(e) => setNamedToken(e.target.value)}
              placeholder="Cloudflare Named Tunnel Token (passed via env TUNNEL_TOKEN only)"
              className="px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg font-mono text-slate-100 select-text"
            />
          )}
          <div className={prefs.mode === 'named' ? '' : 'md:col-span-2'}>
            <label className="text-[10px] text-slate-400 uppercase block mb-1">
              {prefs.mode === 'named'
                ? 'Named Tunnel public HTTPS address (required)'
                : 'Your own public HTTPS address (optional — your server or VPS reverse proxy)'}
            </label>
            <input
              type="text"
              data-testid="tunnel-public-url-input"
              value={prefs.customPublicUrl || ''}
              onChange={(e) => updatePref({ customPublicUrl: e.target.value.trim() })}
              placeholder="https://shop.yourdomain.com"
              className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg font-mono text-cyan-300 select-text"
            />
          </div>
        </div>
      )}

      {/* cloudflared Detection Info */}
      {envInfo?.runtime === 'tauri' && !envInfo.cloudflaredAvailable && prefs.mode !== 'local' && (
        <div className="p-2.5 rounded-xl bg-amber-950/40 border border-amber-500/30 text-[11px] text-amber-200 flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            <span>
              <code className="font-mono text-amber-100">cloudflared</code> not detected yet — Local/LAN server works immediately, or install Cloudflare Quick Tunnel via{' '}
              <code className="font-mono bg-slate-950 px-1.5 py-0.5 rounded">winget install Cloudflare.cloudflared</code>.
            </span>
          </div>
          <button
            type="button"
            onClick={() => copyText('winget', 'winget install Cloudflare.cloudflared')}
            className="px-2 py-1 rounded bg-amber-500/20 border border-amber-400/30 text-[10px] font-mono cursor-pointer"
          >
            {copiedKey === 'winget' ? 'Copied!' : 'Copy Install Cmd'}
          </button>
        </div>
      )}

      {/* Error Notice */}
      {(localError || tunnelError || tunnelStatus?.tunnelError) && (
        <div
          data-testid="tunnel-error-banner"
          className="p-2.5 rounded-xl bg-rose-950/50 border border-rose-500/40 text-xs text-rose-200 flex items-center gap-2"
        >
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{localError || tunnelError || tunnelStatus?.tunnelError}</span>
        </div>
      )}

      {/* Optional Payment Rail & Verified Webhook Secrets Drawer */}
      <div className="border-t border-slate-800/80 pt-3">
        <button
          type="button"
          onClick={() => setShowSecrets(!showSecrets)}
          className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-300 hover:text-cyan-300 cursor-pointer"
        >
          <KeyRound className="w-3.5 h-3.5 text-cyan-400" />
          <span>{showSecrets ? 'Hide Live Gateway & HMAC Webhook Secrets' : 'Configure Live Payment Gateway & HMAC Webhook Secrets'}</span>
        </button>

        {showSecrets && (
          <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
            <input
              type="password"
              value={gatewayCreds.stripeSecretKey}
              onChange={(e) => setGatewayCreds((p) => ({ ...p, stripeSecretKey: e.target.value }))}
              placeholder="Stripe Secret Key (sk_live_... or sk_test_...)"
              className="px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg font-mono text-slate-100 select-text"
            />
            <input
              type="password"
              value={webhookSecrets.stripeWebhookSecret}
              onChange={(e) => setWebhookSecrets((p) => ({ ...p, stripeWebhookSecret: e.target.value }))}
              placeholder="Stripe Webhook Signing Secret (whsec_...)"
              className="px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg font-mono text-slate-100 select-text"
            />
            <input
              type="password"
              value={gatewayCreds.squareAccessToken}
              onChange={(e) => setGatewayCreds((p) => ({ ...p, squareAccessToken: e.target.value }))}
              placeholder="Square Access Token"
              className="px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg font-mono text-slate-100 select-text"
            />
            <input
              type="password"
              value={webhookSecrets.squareSignatureKey}
              onChange={(e) => setWebhookSecrets((p) => ({ ...p, squareSignatureKey: e.target.value }))}
              placeholder="Square Webhook HMAC-SHA256 Signature Key"
              className="px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg font-mono text-slate-100 select-text"
            />
            <input
              type="text"
              value={gatewayCreds.squareLocationId}
              onChange={(e) => setGatewayCreds((p) => ({ ...p, squareLocationId: e.target.value }))}
              placeholder="Square Location ID"
              className="px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg font-mono text-slate-100 select-text"
            />
            <input
              type="password"
              value={webhookSecrets.paypalWebhookToken}
              onChange={(e) => setWebhookSecrets((p) => ({ ...p, paypalWebhookToken: e.target.value }))}
              placeholder="PayPal Webhook Auth Token (X-Novaura-Paypal-Token)"
              className="px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg font-mono text-slate-100 select-text"
            />
            {envInfo?.runtime === 'browser' && (
              <input
                type="password"
                value={adminToken}
                onChange={(e) => setAdminToken(e.target.value)}
                placeholder="Companion Server Admin Sync Token (optional)"
                className="md:col-span-2 px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg font-mono text-slate-100 select-text"
              />
            )}
          </div>
        )}
      </div>

      {/* Live Endpoint URLs & Real-Time Visitor / Order Pulse */}
      {isRunning && (
        <div className="space-y-3 pt-2 border-t border-slate-800">
          {/* Primary Live URL Bar */}
          {primaryLiveUrl && (
            <div className="p-2.5 rounded-xl bg-slate-950 border border-emerald-500/30 flex items-center justify-between gap-2 flex-wrap">
              <div className="min-w-0 flex-1">
                <div className="text-[10px] uppercase text-emerald-400 font-bold">Live Mobile Storefront URL</div>
                <div
                  data-testid="tunnel-live-url"
                  className="font-mono text-xs text-cyan-300 truncate select-text"
                >
                  {primaryLiveUrl}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => copyText('live_url', primaryLiveUrl)}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-100 flex items-center gap-1 cursor-pointer"
                >
                  {copiedKey === 'live_url' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  <span>Copy</span>
                </button>
                {isSafeExternalHref(primaryLiveUrl) && (
                  <a
                    href={primaryLiveUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-2.5 py-1.5 rounded-lg bg-emerald-600/25 hover:bg-emerald-600/40 border border-emerald-500/40 text-[11px] text-emerald-200 flex items-center gap-1 font-semibold"
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>Open</span>
                  </a>
                )}
              </div>
            </div>
          )}

          {/* Webhook Callback Endpoints */}
          {tunnelStatus?.webhookUrls && Object.keys(tunnelStatus.webhookUrls).length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              {Object.entries(tunnelStatus.webhookUrls).map(([rail, url]) => (
                <div key={rail} className="p-2 rounded-lg bg-slate-950/90 border border-slate-800 flex items-center justify-between gap-1.5">
                  <div className="min-w-0">
                    <div className="text-[9px] uppercase font-bold text-slate-400 flex items-center gap-1">
                      <ShieldCheck className="w-3 h-3 text-cyan-400" />
                      <span>{rail} HMAC Webhook</span>
                    </div>
                    <div className="font-mono text-[10px] text-slate-300 truncate">{url}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => copyText(`wh_${rail}`, url)}
                    className="p-1 text-slate-400 hover:text-cyan-300 shrink-0 cursor-pointer"
                    title="Copy webhook URL"
                  >
                    {copiedKey === `wh_${rail}` ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Real-Time Visitor & Order Pulse Metrics */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-[10px] font-bold uppercase tracking-wider text-cyan-300 flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5" />
                <span>Real-Time Visitor, Checkout &amp; Webhook Pulse</span>
              </div>
              <button
                type="button"
                data-testid="tunnel-refresh-pulse-btn"
                onClick={() => onRefreshPulse({ companionUrl: prefs.companionUrl, adminToken })}
                className="text-[10px] font-mono text-slate-400 hover:text-cyan-300 flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Refresh Pulse</span>
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800">
                <div className="text-[10px] text-slate-400">Storefront Views</div>
                <div data-testid="pulse-views" className="text-lg font-mono font-bold text-cyan-300">
                  {tel.storefrontViews || 0}
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800">
                <div className="text-[10px] text-slate-400">Checkouts</div>
                <div data-testid="pulse-checkouts" className="text-lg font-mono font-bold text-indigo-300">
                  {tel.checkoutsStarted || 0}
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800">
                <div className="text-[10px] text-slate-400">Verified Hooks</div>
                <div data-testid="pulse-webhooks-ok" className="text-lg font-mono font-bold text-emerald-400">
                  {tel.webhooksVerified || 0}
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800">
                <div className="text-[10px] text-slate-400">Blocked (401)</div>
                <div data-testid="pulse-webhooks-rejected" className="text-lg font-mono font-bold text-rose-400">
                  {tel.webhooksRejected || 0}
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800">
                <div className="text-[10px] text-slate-400">Synced Orders</div>
                <div data-testid="pulse-orders-synced" className="text-lg font-mono font-bold text-amber-300">
                  {tel.ordersSynced || 0}
                </div>
              </div>
            </div>

            {recentEvents.length > 0 && (
              <div
                data-testid="pulse-event-log"
                className="max-h-36 overflow-y-auto rounded-xl bg-slate-950 border border-slate-800 divide-y divide-slate-900 font-mono text-[10px]"
              >
                {[...recentEvents].reverse().slice(0, 12).map((ev, i) => (
                  <div key={`${ev.tsMs}-${i}`} className="px-2.5 py-1.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`px-1.5 py-0.5 rounded font-bold shrink-0 ${
                        ev.status >= 400
                          ? 'bg-rose-500/20 text-rose-300'
                          : ev.kind.includes('webhook') || ev.kind.includes('order')
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : 'bg-cyan-500/15 text-cyan-300'
                      }`}>
                        {ev.status}
                      </span>
                      <span className="text-slate-400 shrink-0">{ev.method}</span>
                      <span className="text-slate-200 truncate">{ev.detail || ev.path}</span>
                    </div>
                    <span className="text-slate-500 shrink-0">
                      {ev.tsMs ? new Date(ev.tsMs).toLocaleTimeString() : ''}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
