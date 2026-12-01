// agent-5-engineering-agency.mjs — 6 Engineering, Cybeni Agency, Git & Automation Apps QA + Real Products

import { join } from 'node:path';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { launchBrowser, sleep } from '../../lib/cdp.mjs';
import {
  DEFAULT_BASE_URL,
  bootDesktop,
  crawlAppWindow,
  ensureViteServer,
  openAppClean,
  savePersistedRecordToDisk,
  verifySavedProduct,
  writeAgentReport,
} from './harness.mjs';

const AGENT_ID = 'agent-5-engineering-agency';
const [
  BASE_URL = DEFAULT_BASE_URL,
  OUT_DIR = 'scratch/full-os-products',
  PORT_ARG = '9615',
] = process.argv.slice(2);

const APPS = [
  'cybeni',
  'nova_hub',
  'chain_weaver',
  'terminal',
  'template_library',
  'discovery_forge',
];

const ownVite = process.argv.length <= 2 ? await ensureViteServer(BASE_URL) : null;
const productDir = join(OUT_DIR, 'products', AGENT_ID);
rmSync(productDir, { recursive: true, force: true });
mkdirSync(productDir, { recursive: true });

const b = await launchBrowser({
  width: 1580,
  height: 960,
  debugPort: Number(PORT_ARG) || 9615,
  downloadDir: productDir,
  stubPrint: true,
});

const appResults = [];
const products = [];
const checks = [];

async function captureDownload(beforeSet, targetName, meta) {
  const dlPath = await b.waitForNewDownload(beforeSet, 18000).catch(() => null);
  if (!dlPath) {
    products.push({ ...meta, filePath: join(productDir, targetName), bytes: 0, magicValid: false, ok: false, error: 'Download timeout' });
    return null;
  }
  const finalPath = join(productDir, targetName);
  if (dlPath !== finalPath) {
    try {
      if (existsSync(finalPath)) rmSync(finalPath, { force: true });
      renameSync(dlPath, finalPath);
    } catch {}
  }
  const actual = existsSync(finalPath) ? finalPath : dlPath;
  const verified = verifySavedProduct(actual, meta);
  products.push(verified);
  return verified;
}

try {
  await bootDesktop(b, BASE_URL, OUT_DIR);

  // Seed a multi-file buggy React project + held order for Cybeni Auto-Fix + Tri-AI Agency verification
  await b.evaluate(`(async () => {
    const { createProject, listProjects, replaceProjectFiles } = await import('/src/services/cybeni/projectStore.js');
    const db = window.__SOVEREIGN_QA__.db;
    const files = [
      { path: 'index.html', content: '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>PulseMetrics Portal</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"><' + '/script></body></html>' },
      { path: 'src/main.jsx', content: "import React from 'react';\\nimport { createRoot } from 'react-dom/client';\\nimport App from './App.jsx';\\ncreateRoot(document.getElementById('root')).render(<App />);" },
      { path: 'src/components/StatusCard.jsx', content: "import React from 'react';\\nexport default function StatusCard({ metric = 99.8 }) { return <div><h2>Uptime {metric}%</h2><button type='button'>Inspect</button></div>; }" },
      { path: 'src/App.jsx', content: "import React, { useState } from 'react';\\nimport StatusCard from './components/StatusCrad.jsx';\\nexport default function App() { const [c, setC] = useState(0); return <main><h1>PulseMetrics</h1><StatusCard /><button type='button' onClick={() => setC(x => x + 1)}>Run {c}</button></main>; }" },
    ];
    const existing = await listProjects().catch(() => []);
    if (!existing.some(p => p.slug === 'qa-agency-studio')) {
      await createProject('qa-agency-studio', 'react');
    }
    await replaceProjectFiles('qa-agency-studio', files);
    const storeId = 'store_qa_agency_1';
    await db.commerce_stores.put({ id: storeId, slug: 'qa-agency-drop', ownerId: 'local', name: 'QA Agency Drop', niche: 'Apparel', status: 'active', updatedAt: new Date().toISOString() });
    await db.commerce_orders.put({ id: 'ord_qa_777', storeId, externalPaymentId: 'pi_qa_777', rail: 'stripe', status: 'HOLD_AWAITING_SETTLEMENT', totalCents: 4999, buyerName: 'Jordan Lee', buyerEmail: 'jordan@example.com', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  })()`);

  // ── 1. Cybeni Builder + Symbol Index + Tri-AI Agency + Ship Exports ──────
  const cybRes = await crawlAppWindow(b, 'cybeni', OUT_DIR, { props: { project: 'qa-agency-studio' }, maxTabs: 6 });

  await b.clickSelector('[data-testid="cybeni-view-agency"]').catch(() => {});
  const agencyMounted = await b.waitFor(`!!document.querySelector('[data-testid="cybeni-agency-workspace"]')`, 10000);
  await b.clickSelector('[data-testid="agency-tab-qa"]').catch(() => {});
  await b.waitFor(`!!document.querySelector('[data-testid="agency-run-browser-audit"]')`, 8000);
  await b.clickSelector('[data-testid="agency-run-browser-audit"]').catch(() => {});
  const qaFixed = await b.waitFor(
    `(document.querySelector('[data-testid="cybeni-agency-workspace"]')?.innerText || '').includes('Passed (live-browser-audit')`,
    55000
  );
  checks.push({ name: 'Cybeni Agency Browser QA + Auto-Fix repaired buggy import & passed Desktop+Mobile', ok: Boolean(agencyMounted && qaFixed) });

  // Export ZIP and Standalone HTML via Ship menu
  for (const exp of [
    { item: 'Download project (.zip)', file: 'cybeni-qa-agency-studio.zip', fmt: 'zip', minBytes: 500 },
    { item: 'Download as one HTML file', file: 'cybeni-qa-agency-studio.html', fmt: 'html', minBytes: 300 },
  ]) {
    const before = b.snapshotDownloadNames();
    await b.clickButton('Ship').catch(() => {});
    await sleep(180);
    await b.clickButton(exp.item).catch(() => {});
    await captureDownload(before, exp.file, {
      name: `Cybeni Ship (${exp.item})`,
      appId: 'cybeni',
      expectedFormat: exp.fmt,
      minBytes: exp.minBytes,
      dexieTable: 'documents',
    });
    await sleep(250);
  }
  await b.screenshot(join(OUT_DIR, 'screenshots', 'cybeni_agency_qa.png'));
  appResults.push(cybRes);
  console.log(`[${AGENT_ID}] ${cybRes.status.toUpperCase()} cybeni`);

  // ── 2. Nova Hub (Create Git Repo + Issue + Export Git Bundle .json) ─────
  const hubRes = await crawlAppWindow(b, 'nova_hub', OUT_DIR, { maxTabs: 6 });
  await b.clickButton('New Repository').catch(() => {});
  await sleep(250);
  await b.setInput('input[placeholder="my-sovereign-app"]', 'qa-sovereign-repo').catch(() => {});
  await b.clickButton('Create Repository').catch(() => {});
  await sleep(400);
  await b.clickButton('New Issue').catch(() => {});
  await sleep(200);
  await b.setInput('input[placeholder*="WebSocket"]', 'Verify E2E production bundle export').catch(() => {});
  await b.clickButton('Save Issue').catch(() => {});
  await sleep(300);
  const beforeHubZip = b.snapshotDownloadNames();
  await b.clickButton('Export Bundle').catch(() => {});
  await captureDownload(beforeHubZip, 'nova-hub-repo-bundle.json', {
    name: 'NovaHub Git Repository Bundle (.json)',
    appId: 'nova_hub',
    expectedFormat: 'json',
    minBytes: 150,
    dexieTable: 'git_repositories',
  });
  appResults.push(hubRes);
  console.log(`[${AGENT_ID}] ${hubRes.status.toUpperCase()} nova_hub`);

  // ── 3. Chain Logic Weaver ────────────────────────────────────────────────
  const chainRes = await crawlAppWindow(b, 'chain_weaver', OUT_DIR, { maxTabs: 8 });
  appResults.push(chainRes);
  console.log(`[${AGENT_ID}] ${chainRes.status.toUpperCase()} chain_weaver`);

  // ── 4. Terminal (Create file in Dexie FS + Reload + Mirror to Disk) ─────
  const termRes = await crawlAppWindow(b, 'terminal', OUT_DIR, { maxTabs: 4 });
  await b.evaluate(`(() => {
    const runCmd = (cmd) => {
      const inp = document.querySelector('input[type="text"].flex-1');
      if (!inp) return false;
      inp.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inp, cmd);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const form = inp.closest('form');
      if (form) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      else inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      return true;
    };
    runCmd('mkdir qa_artifacts');
    setTimeout(() => runCmd('echo Sovereign_QA_Verified_Product > qa_artifacts/proof.txt'), 150);
  })()`);
  await sleep(700);
  const proofDoc = await b.evaluate(`(async () => {
    const docs = await window.__SOVEREIGN_QA__.db.documents.toArray();
    return docs.find(d => String(d.path || '').includes('proof.txt')) || null;
  })()`);
  if (proofDoc?.content) {
    const txtPath = savePersistedRecordToDisk(join(productDir, 'terminal-proof.txt'), proofDoc.content);
    products.push(verifySavedProduct(txtPath, {
      name: 'Terminal Created File (proof.txt from Dexie)',
      appId: 'terminal',
      expectedFormat: 'txt',
      minBytes: 10,
      dexieTable: 'documents',
      source: 'dexie-persisted-file',
    }));
  } else {
    products.push({ name: 'Terminal Created File (proof.txt)', appId: 'terminal', ok: false, error: 'Not found in db.documents' });
  }
  appResults.push(termRes);
  console.log(`[${AGENT_ID}] ${termRes.status.toUpperCase()} terminal`);

  // ── 5 & 6. Template Library & Discovery Forge ────────────────────────────
  for (const appId of ['template_library', 'discovery_forge']) {
    const r = await crawlAppWindow(b, appId, OUT_DIR, { maxTabs: 8 });
    appResults.push(r);
    console.log(`[${AGENT_ID}] ${r.status.toUpperCase()} ${appId}`);
  }

  // Reload persistence check
  await bootDesktop(b, BASE_URL, OUT_DIR);
  const persisted = await b.evaluate(`(async () => ({
    git_repositories: await window.__SOVEREIGN_QA__.db.git_repositories.count(),
    documents: await window.__SOVEREIGN_QA__.db.documents.count(),
  }))()`);
  for (const p of products) {
    if (p.dexieTable && persisted[p.dexieTable] !== undefined) p.persistedCount = persisted[p.dexieTable];
  }
  await openAppClean(b, 'nova_hub');
} finally {
  await b.close();
  if (ownVite && !ownVite.killed) ownVite.kill('SIGTERM');
}

const ok =
  appResults.length === APPS.length &&
  appResults.every(r => r.status === 'pass') &&
  checks.every(c => c.ok) &&
  products.length >= 4 &&
  products.every(p => p.ok);

const report = {
  agent: AGENT_ID,
  ok,
  appsExpected: APPS,
  appResults,
  checks,
  products,
};
writeAgentReport(OUT_DIR, AGENT_ID, report);
console.log(`[${AGENT_ID}] Done: ${appResults.filter(r => r.status === 'pass').length}/${APPS.length} apps, ${products.filter(p => p.ok).length}/${products.length} products.`);
process.exit(ok ? 0 : 1);
