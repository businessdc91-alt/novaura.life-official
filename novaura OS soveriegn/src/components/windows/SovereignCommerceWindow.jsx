import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Store, Sparkles, Package, Globe, CreditCard, Megaphone, TrendingUp, RefreshCw, Rocket, QrCode, Radio
} from 'lucide-react';
import { useKernel } from '../../kernel/useKernel.js';
import {
  listStores,
  saveStore,
  deleteStore,
  createBlankStore,
  listStoreProducts,
  saveProduct,
  deleteProduct,
  listStoreOrders,
  listLedgerEntries,
  appendLedgerEntry,
  listCampaigns,
  saveCampaign,
  getPaymentRailSettings,
  savePaymentRailSettings,
  processOrderThroughGuardrails,
  refundStoreOrder,
} from '../../services/commerce/commerceStoreService.js';
import {
  getTunnelPreferences,
  startCommerceTunnel,
  stopCommerceTunnel,
  syncStoreToRunningTunnel,
  getCommerceTunnelStatus,
  syncIncomingTunnelOrders,
} from '../../services/commerce/tunnelService.js';
import StoreArchitectTab from './commerce/StoreArchitectTab.jsx';
import CatalogSuppliersTab from './commerce/CatalogSuppliersTab.jsx';
import DomainsHostingTab from './commerce/DomainsHostingTab.jsx';
import PaymentsFulfillmentTab from './commerce/PaymentsFulfillmentTab.jsx';
import AdStudioTab from './commerce/AdStudioTab.jsx';
import ProfitLedgerTab from './commerce/ProfitLedgerTab.jsx';
import { MobileQrModal } from './commerce/LiveTunnelPanel.jsx';

const TABS = [
  { id: 'architect', label: 'AI Store Architect', icon: Sparkles },
  { id: 'catalog', label: 'Catalog & Suppliers', icon: Package },
  { id: 'domains', label: 'Domains & Hosting', icon: Globe },
  { id: 'payments', label: 'Payments & Orders', icon: CreditCard },
  { id: 'ads', label: 'Ad Studio', icon: Megaphone },
  { id: 'ledger', label: 'P&L & 5% Split', icon: TrendingUp },
];

export default function SovereignCommerceWindow() {
  const { kernel } = useKernel();
  const [activeTab, setActiveTab] = useState('architect');
  const [stores, setStores] = useState([]);
  const [selectedStoreId, setSelectedStoreId] = useState('');
  const [products, setProducts] = useState([]);
  const [orders, setOrders] = useState([]);
  const [ledgerEntries, setLedgerEntries] = useState([]);
  const [campaigns, setCampaigns] = useState([]);
  const [railSettings, setRailSettings] = useState(() => getPaymentRailSettings());
  const [loading, setLoading] = useState(false);
  const [tunnelStatus, setTunnelStatus] = useState(null);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [tunnelError, setTunnelError] = useState('');
  const [showQrModal, setShowQrModal] = useState(false);

  // P3-C4: Lift tunnel secrets & credentials into SovereignCommerceWindow so tab switches NEVER wipe them
  const [tunnelNamedToken, setTunnelNamedToken] = useState('');
  const [tunnelAdminToken, setTunnelAdminToken] = useState('');
  const [tunnelWebhookSecrets, setTunnelWebhookSecrets] = useState({
    stripeWebhookSecret: '',
    squareSignatureKey: '',
    squareNotificationUrl: '',
    paypalWebhookToken: '',
  });
  const [tunnelGatewayCreds, setTunnelGatewayCreds] = useState({
    stripeSecretKey: '',
    stripeConnectAccountId: '',
    squareAccessToken: '',
    squareLocationId: '',
    squareSandbox: true,
  });

  const pulseInFlightRef = useRef(false);
  const syncDebounceTimerRef = useRef(null);
  const syncSeqRef = useRef(0);
  const tunnelOptsRef = useRef({
    allowLocalTestCheckout: getTunnelPreferences().allowLocalTestCheckout ?? true,
    webhookSecrets: {},
    gatewayCreds: {},
    companionUrl: getTunnelPreferences().companionUrl || '',
    adminToken: '',
  });

  useEffect(() => {
    tunnelOptsRef.current = {
      ...tunnelOptsRef.current,
      webhookSecrets: tunnelWebhookSecrets,
      gatewayCreds: tunnelGatewayCreds,
      adminToken: tunnelAdminToken,
    };
  }, [tunnelWebhookSecrets, tunnelGatewayCreds, tunnelAdminToken]);

  useEffect(() => {
    return () => {
      if (syncDebounceTimerRef.current) {
        clearTimeout(syncDebounceTimerRef.current);
        syncDebounceTimerRef.current = null;
      }
    };
  }, []);

  const activeStore = stores.find(s => s.id === selectedStoreId) || stores[0] || null;
  const resolvedStoreId = activeStore?.id || '';

  const reloadAll = useCallback(async (targetStoreId = null) => {
    setLoading(true);
    try {
      const [allStores, allLedger] = await Promise.all([listStores(), listLedgerEntries()]);
      setStores(allStores);
      setLedgerEntries(allLedger);
      const effectiveId = targetStoreId || selectedStoreId || allStores[0]?.id || '';
      if (effectiveId) {
        const [prods, ords, camps] = await Promise.all([
          listStoreProducts(effectiveId),
          listStoreOrders(effectiveId),
          listCampaigns(effectiveId),
        ]);
        setProducts(prods);
        setOrders(ords);
        setCampaigns(camps);
      } else {
        setProducts([]);
        setOrders([]);
        setCampaigns([]);
      }
    } finally {
      setLoading(false);
    }
  }, [selectedStoreId]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [allStores, allLedger] = await Promise.all([listStores(), listLedgerEntries()]);
      if (cancelled) return;
      setStores(allStores);
      setLedgerEntries(allLedger);
      const effectiveId = selectedStoreId || allStores[0]?.id || '';
      if (!effectiveId) return;
      const [prods, ords, camps] = await Promise.all([
        listStoreProducts(effectiveId),
        listStoreOrders(effectiveId),
        listCampaigns(effectiveId),
      ]);
      if (cancelled) return;
      setProducts(prods);
      setOrders(ords);
      setCampaigns(camps);
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedStoreId]);

  // P3-H6: Hydrate live tunnel status on mount so closing & reopening Commerce Studio never shows stale OFFLINE
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const prefs = getTunnelPreferences();
        const st = await getCommerceTunnelStatus({
          companionUrl: prefs.companionUrl || '',
          adminToken: tunnelOptsRef.current.adminToken || '',
        });
        if (!cancelled && st?.running) {
          setTunnelStatus(st);
        }
      } catch {
        // Companion server offline or auth required on initial mount — remain cleanly offline
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const scheduleDebouncedHotSync = useCallback((targetStore) => {
    if (!targetStore) return;
    if (syncDebounceTimerRef.current) {
      clearTimeout(syncDebounceTimerRef.current);
    }
    const seq = ++syncSeqRef.current;
    syncDebounceTimerRef.current = setTimeout(async () => {
      syncDebounceTimerRef.current = null;
      try {
        const freshProds = await listStoreProducts(targetStore.id);
        const st = await syncStoreToRunningTunnel({
          store: targetStore,
          products: freshProds,
          ...tunnelOptsRef.current,
        });
        if (st && seq === syncSeqRef.current) {
          setTunnelStatus(st);
        }
      } catch {
        // Non-fatal background sync error
      }
    }, 350);
  }, []);

  const handleSelectStore = (id) => {
    setSelectedStoreId(id);
  };

  const handleCreateBlankStore = async (opts) => {
    const draft = createBlankStore(opts);
    const saved = await saveStore(draft);
    setSelectedStoreId(saved.id);
    await reloadAll(saved.id);
  };

  const handleDeleteStore = async (storeId) => {
    const doomed = stores.find((s) => s.id === storeId);
    // P3-H5: Stop the live tunnel cleanly if the currently published storefront is deleted
    if (
      tunnelStatus?.running &&
      (tunnelStatus.activeStoreId === storeId || (doomed?.slug && tunnelStatus.activeSlug === doomed.slug))
    ) {
      try {
        const stopped = await stopCommerceTunnel(tunnelOptsRef.current);
        setTunnelStatus(stopped);
      } catch {
        // Best effort teardown before deleting Dexie rows
      }
    }
    await deleteStore(storeId);
    const nextId = selectedStoreId === storeId ? '' : selectedStoreId;
    setSelectedStoreId(nextId);
    await reloadAll(nextId);
  };

  const handleApplyBlueprint = async ({ storeDraft, productDrafts, campaignDrafts }) => {
    const saved = await saveStore(storeDraft);
    for (const prod of productDrafts || []) {
      await saveProduct({ ...prod, storeId: saved.id });
    }
    for (const cmp of campaignDrafts || []) {
      await saveCampaign({ ...cmp, storeId: saved.id });
    }
    setSelectedStoreId(saved.id);
    await reloadAll(saved.id);
  };

  const handleUpdateStore = async (updated) => {
    const saved = await saveStore(updated);
    setStores(prev => prev.map(s => (s.id === saved.id ? saved : s)));
    // Only auto-hot-sync when editing the store currently published on the live tunnel (debounced 350ms)
    if (
      tunnelStatus?.running &&
      (!tunnelStatus.activeStoreId || tunnelStatus.activeStoreId === saved.id)
    ) {
      scheduleDebouncedHotSync(saved);
    }
  };

  const handleSaveProduct = async (prod) => {
    await saveProduct(prod);
    await reloadAll(resolvedStoreId);
    if (
      tunnelStatus?.running &&
      activeStore &&
      (!tunnelStatus.activeStoreId || tunnelStatus.activeStoreId === activeStore.id)
    ) {
      scheduleDebouncedHotSync(activeStore);
    }
  };

  const handleDeleteProduct = async (productId) => {
    await deleteProduct(productId);
    await reloadAll(resolvedStoreId);
    if (
      tunnelStatus?.running &&
      activeStore &&
      (!tunnelStatus.activeStoreId || tunnelStatus.activeStoreId === activeStore.id)
    ) {
      scheduleDebouncedHotSync(activeStore);
    }
  };

  const handleRefreshPulse = useCallback(async (opts = {}) => {
    // P3-C3: Strict in-flight poll lock prevents concurrent 2.5s polls from racing order ingestion
    if (pulseInFlightRef.current) return;
    pulseInFlightRef.current = true;
    const merged = { ...tunnelOptsRef.current, ...opts };
    try {
      const st = await getCommerceTunnelStatus({
        companionUrl: merged.companionUrl,
        adminToken: merged.adminToken,
      });
      setTunnelStatus(st);
      if (st?.running && Array.isArray(st.pendingOrders) && st.pendingOrders.length > 0) {
        // P3-H5: Sync pending orders across ALL stores in Dexie (never drop Store A orders while viewing Store B)
        const allDexieStores = await listStores();
        const res = await syncIncomingTunnelOrders({
          store: activeStore,
          stores: allDexieStores,
          pendingOrders: st.pendingOrders,
          companionUrl: merged.companionUrl,
          adminToken: merged.adminToken,
        });
        if (res.syncedCount > 0) {
          await reloadAll(activeStore?.id || null);
          const refreshed = await getCommerceTunnelStatus({
            companionUrl: merged.companionUrl,
            adminToken: merged.adminToken,
          });
          setTunnelStatus(refreshed);
        }
      }
    } catch {
      // Non-fatal pulse poll error
    } finally {
      pulseInFlightRef.current = false;
    }
  }, [activeStore, reloadAll]);

  // Poll live tunnel pulse & stream incoming orders into Dexie every 2.5s while live
  useEffect(() => {
    if (!tunnelStatus?.running) return undefined;
    const id = setInterval(() => {
      handleRefreshPulse();
    }, 2500);
    return () => clearInterval(id);
  }, [tunnelStatus?.running, handleRefreshPulse]);

  const handleStartTunnel = async (opts) => {
    if (!activeStore) return;
    setTunnelBusy(true);
    setTunnelError('');
    tunnelOptsRef.current = {
      allowLocalTestCheckout: opts.allowLocalTestCheckout,
      webhookSecrets: opts.webhookSecrets || tunnelWebhookSecrets,
      gatewayCreds: opts.gatewayCreds || tunnelGatewayCreds,
      companionUrl: opts.companionUrl || '',
      adminToken: opts.adminToken ?? tunnelAdminToken,
    };
    try {
      const freshProds = await listStoreProducts(activeStore.id);
      const st = await startCommerceTunnel({
        store: activeStore,
        products: freshProds,
        ...opts,
      });
      setTunnelStatus(st);
      setRailSettings(getPaymentRailSettings());
    } catch (err) {
      setTunnelError(err?.message || 'Failed to launch live storefront tunnel.');
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleStopTunnel = async (opts = {}) => {
    setTunnelBusy(true);
    setTunnelError('');
    try {
      const st = await stopCommerceTunnel({ ...tunnelOptsRef.current, ...opts });
      setTunnelStatus(st);
    } catch (err) {
      setTunnelError(err?.message || 'Could not stop tunnel cleanly.');
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleSyncTunnelStore = async (opts = {}) => {
    if (!activeStore) return;
    setTunnelBusy(true);
    setTunnelError('');
    const seq = ++syncSeqRef.current;
    tunnelOptsRef.current = { ...tunnelOptsRef.current, ...opts };
    try {
      const freshProds = await listStoreProducts(activeStore.id);
      const st = await syncStoreToRunningTunnel({
        store: activeStore,
        products: freshProds,
        ...tunnelOptsRef.current,
      });
      if (st && seq === syncSeqRef.current) setTunnelStatus(st);
    } catch (err) {
      setTunnelError(err?.message || 'Failed to hot-sync storefront.');
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleSaveRailSettings = (patch) => {
    const next = savePaymentRailSettings(patch);
    setRailSettings(next);
  };

  const handleReleaseOrder = async (order) => {
    if (!activeStore) return;
    // P3-H8: Preserve original externalPaymentId for audit & idempotency trail while explicitly approving held release
    await processOrderThroughGuardrails({
      store: activeStore,
      order: {
        ...order,
        confirmedVia: 'operator_manual_verified',
        settlementStatus: 'settled',
      },
      settlementStatus: 'settled',
      autoSubmitSupplier: true,
      allowHeldReeval: true,
    });
    await reloadAll(resolvedStoreId);
  };

  const handleRefundOrder = async (order) => {
    if (!activeStore) return;
    await refundStoreOrder({ store: activeStore, order });
    await reloadAll(resolvedStoreId);
  };

  const handleSaveCampaign = async (cmp) => {
    await saveCampaign(cmp);
    await reloadAll(resolvedStoreId);
  };

  const handleLogAdSpend = async ({ channel, amountCents }) => {
    if (!activeStore) return;
    await appendLedgerEntry({
      storeId: activeStore.id,
      type: 'ad_spend',
      rail: channel,
      amountCents: -Math.abs(amountCents),
    });
    await reloadAll(resolvedStoreId);
  };

  return (
    <div className="flex flex-col h-full bg-slate-950 text-slate-100 select-none overflow-hidden font-sans">
      {/* Header Bar */}
      <div className="px-4 py-3 bg-slate-900/90 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0 flex-wrap">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
            <Store className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-xs font-bold text-slate-100">Sovereign Commerce Studio</h2>
              <span className="text-[9px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 font-mono font-bold border border-emerald-500/30">
                DUAL MESH + WEB
              </span>
              <span className="text-[9px] px-2 py-0.5 rounded-full bg-cyan-500/15 text-cyan-300 font-mono border border-cyan-500/30">
                5% NET-PROFIT SPLIT
              </span>
            </div>
            <span className="text-[10px] text-slate-400">
              {activeStore
                ? `${activeStore.name} • /${activeStore.slug}/storefront/merchandise • ${activeStore.meshDomain}`
                : 'AI Dropshipping, Multi-Rail Checkout (Square / Stripe / PayPal + Cash App Pay + Venmo) & Cheapest TLD Hosting'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {stores.length > 0 && (
            <select
              value={resolvedStoreId}
              onChange={(e) => handleSelectStore(e.target.value)}
              className="px-2.5 py-1 bg-slate-950 border border-slate-700 rounded-lg text-xs text-slate-200 outline-none"
            >
              {stores.map(s => (
                <option key={s.id} value={s.id}>{s.name} (/{s.slug})</option>
              ))}
            </select>
          )}
          {tunnelStatus?.running && (
            <button
              type="button"
              data-testid="header-mobile-qr-btn"
              onClick={() => setShowQrModal(true)}
              className="flex items-center gap-1.5 px-2.5 py-1 bg-emerald-500/20 hover:bg-emerald-500/30 text-xs text-emerald-200 font-bold rounded-lg border border-emerald-400/40 cursor-pointer"
            >
              <Radio className="w-3 h-3 animate-pulse text-emerald-300" />
              <QrCode className="w-3.5 h-3.5" />
              <span>Live QR</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent('novaura-open-window', { detail: { appId: 'venture_studio', toggle: false } }))}
            className="flex items-center gap-1 px-2.5 py-1 bg-cyan-500/20 hover:bg-cyan-500/30 text-xs text-cyan-200 font-semibold rounded-lg border border-cyan-500/40 cursor-pointer"
          >
            <Rocket className="w-3.5 h-3.5" />
            <span>Autonomous Venture</span>
          </button>
          <button
            type="button"
            onClick={() => reloadAll(resolvedStoreId)}
            disabled={loading}
            className="flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 rounded-lg border border-slate-700 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-cyan-400' : ''}`} />
            <span>Sync</span>
          </button>
        </div>
      </div>

      {/* Tab Bar */}
      <div className="px-4 py-2 bg-slate-950 border-b border-slate-800 flex gap-1.5 overflow-x-auto shrink-0">
        {TABS.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              data-testid={`commerce-tab-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                isActive
                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto p-5 select-text">
        {activeTab === 'architect' && (
          <StoreArchitectTab
            kernel={kernel}
            stores={stores}
            activeStore={activeStore}
            platformHost={railSettings.platformHost || 'novaura.xyz'}
            onSelectStore={handleSelectStore}
            onCreateBlankStore={handleCreateBlankStore}
            onDeleteStore={handleDeleteStore}
            onApplyBlueprint={handleApplyBlueprint}
            onUpdateStore={handleUpdateStore}
          />
        )}

        {activeTab === 'catalog' && (
          <CatalogSuppliersTab
            activeStore={activeStore}
            products={products}
            onSaveProduct={handleSaveProduct}
            onDeleteProduct={handleDeleteProduct}
          />
        )}

        {activeTab === 'domains' && (
          <DomainsHostingTab
            kernel={kernel}
            activeStore={activeStore}
            products={products}
            railSettings={railSettings}
            onSaveRailSettings={handleSaveRailSettings}
            onUpdateStore={handleUpdateStore}
            tunnelStatus={tunnelStatus}
            tunnelBusy={tunnelBusy}
            tunnelError={tunnelError}
            onStartTunnel={handleStartTunnel}
            onStopTunnel={handleStopTunnel}
            onSyncTunnelStore={handleSyncTunnelStore}
            onOpenQrModal={() => setShowQrModal(true)}
            onRefreshPulse={handleRefreshPulse}
            tunnelNamedToken={tunnelNamedToken}
            onTunnelNamedTokenChange={setTunnelNamedToken}
            tunnelAdminToken={tunnelAdminToken}
            onTunnelAdminTokenChange={setTunnelAdminToken}
            tunnelWebhookSecrets={tunnelWebhookSecrets}
            onTunnelWebhookSecretsChange={setTunnelWebhookSecrets}
            tunnelGatewayCreds={tunnelGatewayCreds}
            onTunnelGatewayCredsChange={setTunnelGatewayCreds}
          />
        )}

        {activeTab === 'payments' && (
          <PaymentsFulfillmentTab
            activeStore={activeStore}
            orders={orders}
            railSettings={railSettings}
            onSaveRailSettings={handleSaveRailSettings}
            onUpdateStore={handleUpdateStore}
            onRefundOrder={handleRefundOrder}
            onReleaseOrder={handleReleaseOrder}
          />
        )}

        {activeTab === 'ads' && (
          <AdStudioTab
            kernel={kernel}
            activeStore={activeStore}
            products={products}
            campaigns={campaigns}
            onSaveCampaign={handleSaveCampaign}
            onLogAdSpend={handleLogAdSpend}
          />
        )}

        {activeTab === 'ledger' && (
          <ProfitLedgerTab
            stores={stores}
            activeStore={activeStore}
            ledgerEntries={ledgerEntries}
          />
        )}
      </div>

      <MobileQrModal
        open={showQrModal}
        onClose={() => setShowQrModal(false)}
        store={activeStore}
        tunnelStatus={tunnelStatus}
      />
    </div>
  );
}

