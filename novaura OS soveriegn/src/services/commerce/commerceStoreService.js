/**
 * NovAura Sovereign Commerce — Dexie Storefront Persistence & Fulfillment Orchestrator
 * Manages all 6 commerce_* tables, Ed25519-signed `.nova` mesh publishing,
 * idempotent order guardrail execution, proportional refunds, and ZIP server export.
 */

import { db } from '../../database/sovereignDatabase.js';
import {
  evaluateFulfillmentGuardrails,
  computeProportionalRefund,
  isSandboxTestOrder,
  PLATFORM_PROFIT_FEE_PCT,
} from './pricingEngine.js';
import { submitSupplierOrder } from './supplierAdapters.js';
import { sanitizeStoreSlug, DEFAULT_PLATFORM_HOST } from './domainService.js';
import { buildStandaloneStorefrontHtml, buildDeployableCommerceServerBundle } from './storefrontBuilder.js';

const SUPPLIER_CREDS_KEY = 'novaura_commerce_supplier_creds_v1';
const PAYMENT_CREDS_KEY = 'novaura_commerce_payment_creds_v1';
const REGISTRAR_CREDS_KEY = 'novaura_commerce_registrar_creds_v1';

function readLocalJson(key, fallback = {}) {
  if (typeof localStorage === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeLocalJson(key, value) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

export function getSupplierCredentials() {
  return readLocalJson(SUPPLIER_CREDS_KEY, {});
}

export function saveSupplierCredentials(supplierId, creds) {
  const all = getSupplierCredentials();
  all[supplierId] = creds;
  writeLocalJson(SUPPLIER_CREDS_KEY, all);
  return all;
}

export function getPaymentRailSettings() {
  return readLocalJson(PAYMENT_CREDS_KEY, {
    square: { locationId: '', connectMerchantId: '', enabled: true },
    stripe: { connectAccountId: '', enabled: true },
    paypal: { merchantPayerId: '', enabled: true },
    platformHost: DEFAULT_PLATFORM_HOST,
    tldMarkupCents: 200,
    liveBackendUrl: '',
  });
}

export function savePaymentRailSettings(patch) {
  const next = { ...getPaymentRailSettings(), ...(patch || {}) };
  writeLocalJson(PAYMENT_CREDS_KEY, next);
  return next;
}

export function getRegistrarCredentials() {
  return readLocalJson(REGISTRAR_CREDS_KEY, {});
}

export function saveRegistrarCredentials(registrarId, creds) {
  const all = getRegistrarCredentials();
  all[registrarId] = creds;
  writeLocalJson(REGISTRAR_CREDS_KEY, all);
  return all;
}

export function createBlankStore({
  name,
  niche = 'Curated Specialty Gear',
  ownerId = 'operator',
  fundingMode = 'instant_float',
  primaryRail = 'square',
} = {}) {
  const now = new Date().toISOString();
  const cleanName = String(name || 'My Sovereign Store').trim();
  const slug = sanitizeStoreSlug(cleanName);
  return {
    id: `store_${slug}_${Date.now().toString(36)}`,
    slug,
    ownerId,
    name: cleanName,
    tagline: `Curated ${niche}`,
    niche,
    heroTitle: cleanName,
    heroSubtitle: `Direct-to-door ${niche} powered by NovAura Commerce`,
    accentColor: '#06b6d4',
    customDomain: '',
    meshDomain: `${slug}.nova`,
    meshCid: '',
    platformFeePct: PLATFORM_PROFIT_FEE_PCT,
    primaryRail,
    fundingMode,
    pricingPolicy: {
      targetMarginPct: 48,
      minMarginPct: 25,
      platformFeePct: PLATFORM_PROFIT_FEE_PCT,
    },
    status: 'draft',
    createdAt: now,
    updatedAt: now,
  };
}

export async function listStores() {
  const rows = await db.commerce_stores.toArray();
  return rows.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

export async function saveStore(store) {
  const now = new Date().toISOString();
  const slug = sanitizeStoreSlug(store.slug || store.name);
  const record = {
    ...store,
    id: store.id || `store_${slug}_${Date.now().toString(36)}`,
    slug,
    meshDomain: store.meshDomain || `${slug}.nova`,
    platformFeePct: Number(store.platformFeePct ?? PLATFORM_PROFIT_FEE_PCT),
    updatedAt: now,
    createdAt: store.createdAt || now,
  };
  await db.commerce_stores.put(record);
  return record;
}

export async function deleteStore(storeId) {
  await db.commerce_stores.delete(storeId);
  const [prods, orders, ledger, camps, domains] = await Promise.all([
    db.commerce_products.where('storeId').equals(storeId).primaryKeys(),
    db.commerce_orders.where('storeId').equals(storeId).primaryKeys(),
    db.commerce_ledger.where('storeId').equals(storeId).primaryKeys(),
    db.commerce_campaigns.where('storeId').equals(storeId).primaryKeys(),
    db.commerce_domains.where('storeId').equals(storeId).primaryKeys(),
  ]);
  await Promise.all([
    db.commerce_products.bulkDelete(prods),
    db.commerce_orders.bulkDelete(orders),
    db.commerce_ledger.bulkDelete(ledger),
    db.commerce_campaigns.bulkDelete(camps),
    db.commerce_domains.bulkDelete(domains),
  ]);
}

export async function listStoreProducts(storeId) {
  if (!storeId) return [];
  const rows = await db.commerce_products.where('storeId').equals(storeId).toArray();
  return rows.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

export async function saveProduct(product) {
  const record = {
    ...product,
    id: product.id || `prod_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    updatedAt: new Date().toISOString(),
  };
  await db.commerce_products.put(record);
  return record;
}

export async function deleteProduct(productId) {
  await db.commerce_products.delete(productId);
}

export async function listStoreOrders(storeId) {
  const rows = storeId
    ? await db.commerce_orders.where('storeId').equals(storeId).toArray()
    : await db.commerce_orders.toArray();
  return rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export async function saveOrder(order) {
  const now = new Date().toISOString();
  const record = {
    ...order,
    id: order.id || `ord_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    createdAt: order.createdAt || now,
    updatedAt: now,
  };
  await db.commerce_orders.put(record);
  return record;
}

export async function listLedgerEntries(storeId = null) {
  const rows = storeId
    ? await db.commerce_ledger.where('storeId').equals(storeId).toArray()
    : await db.commerce_ledger.toArray();
  return rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export async function appendLedgerEntry(entry) {
  const record = {
    ...entry,
    id: entry.id || `led_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    createdAt: entry.createdAt || new Date().toISOString(),
  };
  await db.commerce_ledger.put(record);
  return record;
}

export async function listCampaigns(storeId) {
  if (!storeId) return [];
  const rows = await db.commerce_campaigns.where('storeId').equals(storeId).toArray();
  return rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export async function saveCampaign(campaign) {
  const record = {
    ...campaign,
    id: campaign.id || `cmp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    createdAt: campaign.createdAt || new Date().toISOString(),
  };
  await db.commerce_campaigns.put(record);
  return record;
}

export async function listDomains(storeId) {
  if (!storeId) return [];
  return await db.commerce_domains.where('storeId').equals(storeId).toArray();
}

export async function saveDomainRecord(rec) {
  const record = {
    ...rec,
    id: rec.id || `dom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    updatedAt: new Date().toISOString(),
  };
  await db.commerce_domains.put(record);
  return record;
}

/**
 * Publish a cryptographically Ed25519-signed storefront directly onto the `.nova` Sovereign Mesh.
 */
export async function publishStoreToNovaMesh(storeId) {
  const store = await db.commerce_stores.get(storeId);
  if (!store) throw new Error('Store not found.');
  const products = await listStoreProducts(storeId);
  const railSettings = getPaymentRailSettings();
  const apiBaseUrl = railSettings.liveBackendUrl
    ? `${String(railSettings.liveBackendUrl).replace(/\/+$/, '')}/api/stores/${store.slug}`
    : '';

  const htmlContent = buildStandaloneStorefrontHtml({
    store,
    products,
    mode: 'mesh',
    apiBaseUrl,
  });

  const { publishHostedSite } = await import('../sovereignMesh.js');
  const meshDomain = store.meshDomain || `${store.slug}.nova`;
  const siteRecord = await publishHostedSite({
    domain: meshDomain,
    title: `${store.name} — Sovereign Storefront`,
    favicon: '🛍️',
    category: 'Commerce & Storefronts',
    htmlContent,
    isPinned: true,
  });

  const updated = await saveStore({
    ...store,
    meshDomain: siteRecord.domain,
    meshCid: siteRecord.cid,
    status: store.customDomain ? 'live' : 'published_mesh',
  });

  return { store: updated, siteRecord, htmlLength: htmlContent.length };
}

/**
 * Export all Sovereign Commerce stores + products as a deployable 24/7 multi-tenant ZIP archive.
 */
export async function exportDeployableServerZip({ platformHost = DEFAULT_PLATFORM_HOST } = {}) {
  const stores = await listStores();
  const productsByStoreId = {};
  for (const s of stores) {
    productsByStoreId[s.id] = await listStoreProducts(s.id);
  }
  const files = buildDeployableCommerceServerBundle({ stores, productsByStoreId, platformHost });
  const { buildZip } = await import('../zipService.js');
  const bytes = buildZip(files.map(f => ({ name: f.path, bytes: new TextEncoder().encode(f.content) })));
  return { bytes, files };
}

/**
 * Run an incoming paid order through all fulfillment guardrails, optionally submit live supplier purchase,
 * and write immutable double-entry ledger records including the 5% net-profit platform split.
 */
export async function processOrderThroughGuardrails({
  store,
  order,
  liveSupplierQuote = null,
  supplierCredentials = null,
  settlementStatus = 'pending',
  autoSubmitSupplier = true,
  allowHeldReeval = false,
}) {
  const existingOrders = await listStoreOrders(store.id);
  const existingById = order?.id ? existingOrders.find((o) => o.id === order.id) : null;
  const existingByExt = order?.externalPaymentId
    ? existingOrders.find((o) => o.externalPaymentId && o.externalPaymentId === order.externalPaymentId)
    : null;

  const isHeldRecord = (rec) => Boolean(rec && String(rec.status || '').startsWith('HOLD_'));
  const canUpgradeHeldSameOrder =
    Boolean(existingById) &&
    isHeldRecord(existingById) &&
    (allowHeldReeval || settlementStatus === 'settled');

  // Build idempotency set over BOTH order.id (for already-processed/non-held orders) AND externalPaymentId
  const existingIds = new Set();
  for (const o of existingOrders) {
    if (canUpgradeHeldSameOrder && o.id === existingById.id) {
      continue;
    }
    if (o.externalPaymentId) existingIds.add(o.externalPaymentId);
    if (o.id && !isHeldRecord(o)) existingIds.add(o.id);
  }

  const check = evaluateFulfillmentGuardrails({
    order,
    existingOrderIds: existingIds,
    liveSupplierQuote,
    storePricingPolicy: store.pricingPolicy || {},
    fundingMode: store.fundingMode || 'instant_float',
    settlementStatus,
  });

  // P3-C1: Non-destructive DUPLICATE_IGNORED — NEVER call saveOrder() on an already-processed order!
  if (check.status === 'DUPLICATE_IGNORED') {
    const existing = existingById || existingByExt || order;
    return { order: existing, decision: check, check, ledgerEntries: [] };
  }

  if (!check.approved) {
    const heldOrder = await saveOrder({
      ...order,
      storeId: store.id,
      status: check.status,
      guardrailReason: check.reason,
      settlement: check.settlement || order.settlement || null,
    });
    return { order: heldOrder, decision: check, check, ledgerEntries: [] };
  }

  let supplierOrderId = order.supplierOrderId || '';
  let finalStatus = 'PAID_READY_TO_FULFILL';
  let supplierNote = '';

  const primarySupplier = order.items?.[0]?.supplier || 'unlinked';
  if (autoSubmitSupplier && primarySupplier !== 'unlinked') {
    const creds = supplierCredentials || getSupplierCredentials()[primarySupplier];
    try {
      const submitted = await submitSupplierOrder(primarySupplier, {
        order,
        items: order.items,
        credentials: creds,
      });
      supplierOrderId = submitted.supplierOrderId;
      finalStatus = 'ORDERED_WITH_SUPPLIER';
    } catch (err) {
      finalStatus = 'FAILED_SUPPLIER_ERROR';
      supplierNote = err?.message || 'Supplier API rejected order.';
    }
  }

  const savedOrder = await saveOrder({
    ...order,
    storeId: store.id,
    status: finalStatus,
    supplierOrderId,
    guardrailReason: supplierNote || check.reason,
    settlement: check.settlement,
  });

  // P3-C3: Deterministic ledger entry IDs (`${order.id}:${type}`) prevent duplicate ledger rows under retries/races
  const s = check.settlement;
  const ledgerSpecs = [
    { type: 'sale_gross', amountCents: s.grossRevenueCents },
    { type: 'gateway_fee', amountCents: -s.gatewayFeeCents },
    { type: 'supplier_purchase', amountCents: -s.supplierCostCents },
    { type: 'shipping_cost', amountCents: -s.supplierShippingCents },
    { type: 'platform_profit_fee_5pct', amountCents: s.platformProfitFeeCents },
  ];
  const ledgerEntries = await Promise.all(
    ledgerSpecs.map((entry) =>
      appendLedgerEntry({
        id: `${savedOrder.id}:${entry.type}`,
        storeId: store.id,
        orderId: savedOrder.id,
        type: entry.type,
        rail: savedOrder.rail,
        amountCents: entry.amountCents,
      })
    )
  );

  return { order: savedOrder, decision: check, check, ledgerEntries };
}

/** Sandbox test orders kept per store in Commerce Studio (they carry no money; I2). */
export const MAX_SANDBOX_TEST_ORDERS_PER_STORE = 50;

/**
 * Keep only the newest sandbox test orders of a store, so test checkouts (which anyone on the
 * local network could send while sandbox checkout is on) can never pile up. Real orders are never
 * touched. Returns the number of sandbox orders removed.
 */
export async function pruneSandboxTestOrders(storeId, keep = MAX_SANDBOX_TEST_ORDERS_PER_STORE) {
  if (!storeId) return 0;
  // listStoreOrders sorts newest first.
  const sandbox = (await listStoreOrders(storeId)).filter((o) => isSandboxTestOrder(o));
  if (sandbox.length <= keep) return 0;
  const doomed = sandbox.slice(Math.max(0, keep));
  for (const o of doomed) {
    await db.commerce_orders.delete(o.id);
  }
  return doomed.length;
}

/**
 * Operator "Verify & Release" of a held order: re-run it through every guardrail as settled and,
 * if it passes, buy from the supplier. Sandbox test orders took no payment and are refused outright
 * (C1b) — they are never booked, never sent to a supplier, and the UI never offers Release for them.
 */
export async function releaseHeldStoreOrder({ store, order }) {
  if (!store || !order) throw new Error('Store and order are required to release a held order.');
  if (isSandboxTestOrder(order)) {
    throw new Error(`Order ${order.id} is a sandbox test order (no payment was taken) and cannot be released.`);
  }
  // Preserve the original externalPaymentId for the audit & idempotency trail.
  return processOrderThroughGuardrails({
    store,
    order: { ...order, confirmedVia: 'operator_manual_verified', settlementStatus: 'settled' },
    settlementStatus: 'settled',
    autoSubmitSupplier: true,
    allowHeldReeval: true,
  });
}

/**
 * Refund an order and proportionally reverse the 5% platform net-profit fee.
 */
export async function refundStoreOrder({ store, order, refundAmountCents }) {
  if (!order) throw new Error('Order is required to issue a refund.');
  if (isSandboxTestOrder(order)) {
    throw new Error(`Order ${order.id} is a sandbox test order (no payment was taken); there is nothing to refund.`);
  }
  if (order.status === 'REFUNDED') {
    throw new Error(`Order ${order.id} has already been refunded.`);
  }
  if (String(order.status || '').startsWith('HOLD_') || !order.settlement) {
    throw new Error(`Cannot refund held or unsettled order ${order.id} (status: ${order.status || 'unknown'}).`);
  }

  const targetRefund = refundAmountCents ?? order.settlement?.grossChargedCents ?? order.subtotalCents ?? 0;
  const calc = computeProportionalRefund({
    orderSettlement: order.settlement || { grossChargedCents: targetRefund, platformProfitFeeCents: 0 },
    refundAmountCents: targetRefund,
  });

  const updated = await saveOrder({
    ...order,
    status: 'REFUNDED',
    refundedCents: calc.refundAmountCents,
    refundedPlatformFeeCents: calc.refundPlatformFeeCents,
  });

  await appendLedgerEntry({
    id: `${order.id}:refund`,
    storeId: store.id,
    orderId: order.id,
    type: 'refund',
    rail: order.rail || 'square',
    amountCents: -calc.refundAmountCents,
  });

  if (calc.refundPlatformFeeCents > 0) {
    await appendLedgerEntry({
      id: `${order.id}:refund_platform_profit_fee_5pct`,
      storeId: store.id,
      orderId: order.id,
      type: 'platform_profit_fee_5pct',
      rail: order.rail || 'square',
      amountCents: -calc.refundPlatformFeeCents,
    });
  }

  return { order: updated, refund: calc };
}

