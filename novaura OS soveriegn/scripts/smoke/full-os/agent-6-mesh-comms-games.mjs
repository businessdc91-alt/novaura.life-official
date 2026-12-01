// agent-6-mesh-comms-games.mjs — 18 Mesh, Comms, Marketplace, Knowledge, Finance & Arcade Apps QA

import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { launchBrowser, sleep } from '../../lib/cdp.mjs';
import {
  DEFAULT_BASE_URL,
  bootDesktop,
  crawlAppWindow,
  ensureViteServer,
  openAppClean,
  writeAgentReport,
} from './harness.mjs';

const AGENT_ID = 'agent-6-mesh-comms-games';
const [
  BASE_URL = DEFAULT_BASE_URL,
  OUT_DIR = 'scratch/full-os-products',
  PORT_ARG = '9616',
] = process.argv.slice(2);

const APPS = [
  'browser',
  'nova_search',
  'nova_registry',
  'sovereign_peering',
  'novamail',
  'novasocial',
  'ailounge',
  'novaphone',
  'marketplace',
  'encyclopedia',
  'mind_lab',
  'live_voice',
  'crypto_pulse',
  'retro_arcade',
  'holochess',
  'relay_duel',
  'cognitive_awakenings',
  'gilded_cage',
];

const ownVite = process.argv.length <= 2 ? await ensureViteServer(BASE_URL) : null;
const productDir = join(OUT_DIR, 'products', AGENT_ID);
mkdirSync(productDir, { recursive: true });

const b = await launchBrowser({
  width: 1560,
  height: 960,
  debugPort: Number(PORT_ARG) || 9616,
  downloadDir: productDir,
  stubPrint: true,
});

const appResults = [];
const products = [];

try {
  await bootDesktop(b, BASE_URL, OUT_DIR);

  // Create a real CSPRNG cryptographic identity via sovereignMesh so NovaMail / NovaSocial / NovaRegistry can sign & persist records
  await b.evaluate(`(async () => {
    const { getLocalIdentity, createLocalIdentity } = await import('/src/services/sovereignMesh.js');
    if (!getLocalIdentity()) {
      await createLocalIdentity('qaswarm', 'QA Swarm Operator', 'Full-OS Verification Node');
    }
  })()`);

  for (const appId of APPS) {
    const res = await crawlAppWindow(b, appId, OUT_DIR, { maxTabs: 10 });

    if (appId === 'novamail') {
      await openAppClean(b, 'novamail');
      await sleep(250);
      await b.clickButton('New Message').catch(() => {});
      await sleep(250);
      await b.setInput('input[placeholder*="nova.node" i]', 'ops@nova.node').catch(() => {});
      await b.setInput('input[placeholder*="Subject line" i]', 'Sovereign Full-OS E2E Dispatch').catch(() => {});
      await b.setInput('textarea[placeholder*="sovereign dispatch" i]', 'Automated end-to-end verification packet from NovaMail workspace.').catch(() => {});
      await b.clickButton('Send ↵').catch(() => {});
      await b.waitFor(`(async () => (await window.__SOVEREIGN_QA__.db.mailbox.count()) >= 1)()`, 8000);
      const mailCount = await b.evaluate(`window.__SOVEREIGN_QA__.db.mailbox.count()`);
      products.push({
        name: 'NovaMail Sent Encrypted Dispatch (Dexie mailbox)',
        appId: 'novamail',
        filePath: '(IndexedDB mailbox)',
        bytes: mailCount,
        expectedFormat: 'dexie',
        magicValid: mailCount >= 1,
        dexieTable: 'mailbox',
        persistedCount: mailCount,
        source: 'dexie-indexeddb',
        ok: mailCount >= 1,
      });
    }

    if (appId === 'novasocial') {
      await openAppClean(b, 'novasocial');
      await sleep(250);
      await b.clickButton('Create Transmission').catch(() => {});
      await sleep(250);
      await b.setInput(
        'textarea[placeholder*="building today" i], textarea[placeholder*="Share your" i]',
        'Sovereign OS 54-App Live Crawler verified zero crashes across all windows!'
      ).catch(() => {});
      await b.clickButton('Broadcast to Mesh').catch(() => {});
      await b.waitFor(`(async () => (await window.__SOVEREIGN_QA__.db.social_posts.count()) >= 1)()`, 8000);
      const postCount = await b.evaluate(`window.__SOVEREIGN_QA__.db.social_posts.count()`);
      products.push({
        name: 'NovaSocial Signed Transmission (Dexie social_posts)',
        appId: 'novasocial',
        filePath: '(IndexedDB social_posts)',
        bytes: postCount,
        expectedFormat: 'dexie',
        magicValid: postCount >= 1,
        dexieTable: 'social_posts',
        persistedCount: postCount,
        source: 'dexie-indexeddb',
        ok: postCount >= 1,
      });
    }

    if (appId === 'marketplace') {
      await openAppClean(b, 'marketplace');
      await sleep(250);
      await b.clickButton('Publish Creation').catch(() => {});
      await sleep(250);
      await b.setInput('input[placeholder*="CyberCity" i]', 'Sovereign QA Verification Blueprint').catch(() => {});
      await b.setInput('textarea[placeholder*="Explain features" i]', 'Verified multi-agent starter kit produced during live E2E test.').catch(() => {});
      await b.clickButton('Publish to Mesh Marketplace').catch(() => {});
      await b.waitFor(`(async () => (await window.__SOVEREIGN_QA__.db.marketplace_publications.count()) >= 1)()`, 8000);
      const pubCount = await b.evaluate(`window.__SOVEREIGN_QA__.db.marketplace_publications.count()`);
      products.push({
        name: 'Marketplace Publication (Dexie marketplace_publications)',
        appId: 'marketplace',
        filePath: '(IndexedDB marketplace_publications)',
        bytes: pubCount,
        expectedFormat: 'dexie',
        magicValid: pubCount >= 1,
        dexieTable: 'marketplace_publications',
        persistedCount: pubCount,
        source: 'dexie-indexeddb',
        ok: pubCount >= 1,
      });
    }

    if (appId === 'nova_registry') {
      await openAppClean(b, 'nova_registry');
      await sleep(250);
      await b.clickButton('Find a name').catch(() => {});
      await sleep(200);
      await b.setInput('input[placeholder="yourname"]', 'qaswarmnode').catch(() => {});
      await b.clickButton('Check', { exact: true }).catch(() => {});
      await b.waitFor(`(document.body.innerText || '').includes('Register qaswarmnode')`, 5000);
      await b.clickButton('Register ').catch(() => {});
      await b.waitFor(`(async () => ((await window.__SOVEREIGN_QA__.db.domain_claims.count()) + (await window.__SOVEREIGN_QA__.db.domain_records.count())) >= 1)()`, 8000);
      const claimsCount = await b.evaluate(`window.__SOVEREIGN_QA__.db.domain_claims.count()`);
      const recCount = await b.evaluate(`window.__SOVEREIGN_QA__.db.domain_records.count()`);
      const totalNames = claimsCount + recCount;
      products.push({
        name: 'Nova Registry .nova Name Claim/Record',
        appId: 'nova_registry',
        filePath: '(IndexedDB domain_claims/domain_records)',
        bytes: totalNames,
        expectedFormat: 'dexie',
        magicValid: totalNames >= 1,
        dexieTable: 'domain_claims',
        persistedCount: totalNames,
        source: 'dexie-indexeddb',
        ok: totalNames >= 1,
      });
    }

    appResults.push(res);
    console.log(`[${AGENT_ID}] ${res.status.toUpperCase()} ${appId} (tabs=${res.tabsClicked}, errs=${res.fatalErrors.length})`);
  }

  // Reload persistence check across IndexedDB
  await bootDesktop(b, BASE_URL, OUT_DIR);
  const reloadCounts = await b.evaluate(`(async () => ({
    mailbox: await window.__SOVEREIGN_QA__.db.mailbox.count(),
    social_posts: await window.__SOVEREIGN_QA__.db.social_posts.count(),
    marketplace_publications: await window.__SOVEREIGN_QA__.db.marketplace_publications.count(),
    domain_claims: (await window.__SOVEREIGN_QA__.db.domain_claims.count()) + (await window.__SOVEREIGN_QA__.db.domain_records.count()),
  }))()`);
  for (const p of products) {
    if (p.dexieTable && reloadCounts[p.dexieTable] !== undefined) {
      p.persistedCount = reloadCounts[p.dexieTable];
    }
  }
  await openAppClean(b, 'marketplace');
} finally {
  await b.close();
  if (ownVite && !ownVite.killed) ownVite.kill('SIGTERM');
}

const ok =
  appResults.length === APPS.length &&
  appResults.every(r => r.status === 'pass') &&
  products.length >= 3 &&
  products.every(p => p.ok);

const report = {
  agent: AGENT_ID,
  ok,
  appsExpected: APPS,
  appResults,
  products,
};
writeAgentReport(OUT_DIR, AGENT_ID, report);
console.log(`[${AGENT_ID}] Done: ${appResults.filter(r => r.status === 'pass').length}/${APPS.length} apps, ${products.filter(p => p.ok).length}/${products.length} products.`);
process.exit(ok ? 0 : 1);
