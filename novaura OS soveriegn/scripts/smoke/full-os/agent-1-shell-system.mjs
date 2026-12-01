// agent-1-shell-system.mjs — Desktop Shell & 18 System/Settings/Guide Apps QA + Real Products

import { join } from 'node:path';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { launchBrowser, sleep } from '../../lib/cdp.mjs';
import {
  DEFAULT_BASE_URL,
  bootDesktop,
  classifyErrors,
  crawlAppWindow,
  ensureViteServer,
  openAppClean,
  verifySavedProduct,
  writeAgentReport,
} from './harness.mjs';

const AGENT_ID = 'agent-1-shell-system';
const [
  BASE_URL = DEFAULT_BASE_URL,
  OUT_DIR = 'scratch/full-os-products',
  PORT_ARG = '9611',
] = process.argv.slice(2);

const APPS = [
  'settings',
  'personalization',
  'graphics',
  'beta_hub',
  'setupguide',
  'welcome_guide',
  'onboarding_guide',
  'sovereign_repair',
  'disk_architect',
  'hypervisor',
  'ai_engines',
  'model_benchmarks',
  'sentinel',
  'aunlock',
  'founder_office',
  'credential_enclave',
  'developer_gateway',
  'files',
];

const ownVite = process.argv.length <= 2 ? await ensureViteServer(BASE_URL) : null;
const productDir = join(OUT_DIR, 'products', AGENT_ID);
rmSync(productDir, { recursive: true, force: true });
mkdirSync(productDir, { recursive: true });

const b = await launchBrowser({
  width: 1560,
  height: 960,
  debugPort: Number(PORT_ARG) || 9611,
  downloadDir: productDir,
  stubPrint: true,
});

const shellChecks = [];
const appResults = [];
const products = [];

try {
  await bootDesktop(b, BASE_URL, OUT_DIR);

  // ── 1. Desktop Shell Chrome + Negative-Path Chat Intent + Launcher Check ──
  const err0 = b.errors.length;
  await b.evaluate(`localStorage.setItem('novaura_onboarding_completed', 'true')`);

  // Open App Launcher via Ctrl+K, check 12 categories, verify aunlock is hidden
  await b.key('k', 'KeyK', 75, 2);
  const launcherOpen = await b.waitFor(
    `(document.body.innerText || '').includes('Sovereign App Launcher')`,
    6000
  );
  const aunlockHidden = await b.evaluate(`(() => {
    const inp = document.querySelector('input[placeholder*="Search apps"]');
    if (!inp) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(inp, 'aunlock');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await sleep(200);
  const aunlockTextVisible = await b.evaluate(`(() => {
    const headings = [...document.querySelectorAll('h4')].map(h => h.textContent?.trim().toLowerCase());
    return !headings.some(h => h?.includes('aunlock'));
  })()`);
  await b.screenshot(join(OUT_DIR, 'screenshots', 'shell_launcher.png'));
  // Close launcher modal
  await b.evaluate(`(() => {
    const inp = document.querySelector('input[placeholder*="Search apps"]');
    const modal = inp?.closest('.fixed');
    const closeBtn = modal?.querySelector('button');
    closeBtn?.click();
  })()`);
  await sleep(200);
  shellChecks.push({
    name: 'AppLauncherModal (Ctrl+K) renders and hides terminal-only aunlock',
    ok: Boolean(launcherOpen && aunlockHidden && aunlockTextVisible),
  });

  // Negative-path SovereignChatBar test: ordinary question MUST NOT spawn Commerce stores or Venture pipelines
  const storesBefore = await b.evaluate(`window.__SOVEREIGN_QA__.db.commerce_stores.count()`);
  const venturesBefore = await b.evaluate(`window.__SOVEREIGN_QA__.db.venture_pipelines.count()`);
  const chatInputPresent = await b.evaluate(`(() => {
    const inp = document.querySelector('input[placeholder*="Ask Aura" i], input[placeholder*="Command OS" i], input[placeholder*="Message" i], textarea[placeholder*="Ask Aura" i]');
    if (!inp) return false;
    inp.focus();
    const proto = inp.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(inp, 'Is the launch party still on Friday?');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
    const form = inp.closest('form');
    if (form) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    return true;
  })()`);
  await sleep(600);
  const storesAfter = await b.evaluate(`window.__SOVEREIGN_QA__.db.commerce_stores.count()`);
  const venturesAfter = await b.evaluate(`window.__SOVEREIGN_QA__.db.venture_pipelines.count()`);
  const chatErrs = classifyErrors(b.errors.slice(err0));
  shellChecks.push({
    name: 'Chat bar negative-path prompt does NOT falsely launch Venture or Commerce chains',
    ok: Boolean(chatInputPresent && storesAfter === storesBefore && venturesAfter === venturesBefore && chatErrs.fatalErrors.length === 0),
  });

  // ── 2. Crawl all 18 System/Settings/Guide apps + produce real products ────
  for (const appId of APPS) {
    // Keep aunlock safely after launcher verification; read-only crawl for sentinel/aunlock
    const res = await crawlAppWindow(b, appId, OUT_DIR, { maxTabs: 12 });

    // App-specific safe interactions & real products
    if (appId === 'personalization') {
      await b.evaluate(`(() => {
        const nodes = [...document.querySelectorAll('[data-window-id]')];
        const win = nodes[nodes.length - 1];
        const btn = [...(win?.querySelectorAll('button') || [])].find(x => /aurora|cyberstorm|matrix/i.test(x.innerText || ''));
        btn?.click();
      })()`);
      await sleep(250);
    }

    if (appId === 'sovereign_repair') {
      await b.evaluate(`(() => {
        const nodes = [...document.querySelectorAll('[data-window-id]')];
        const win = nodes[nodes.length - 1];
        const btn = [...(win?.querySelectorAll('button') || [])].find(x => /Probe|Run Live|Scan|Introspect/i.test(x.innerText || '') && !x.disabled);
        btn?.click();
      })()`);
      await sleep(450);
    }

    if (appId === 'settings') {
      await openAppClean(b, 'settings');
      await sleep(300);
      // Navigate to Beta / Diagnostics tab & download .json bundle
      const beforeDl = b.snapshotDownloadNames();
      const clickedBeta = await b.evaluate(`(() => {
        const nodes = [...document.querySelectorAll('[data-window-id]')];
        const win = nodes[nodes.length - 1];
        const btns = [...(win?.querySelectorAll('button') || [])];
        const beta = btns.find(x => /Beta & Diagnostics/i.test(x.innerText || '') && x.getBoundingClientRect().width > 0);
        beta?.click();
        return Boolean(beta);
      })()`);
      if (clickedBeta) await sleep(400);
      const clickedExport = await b.evaluate(`(() => {
        const nodes = [...document.querySelectorAll('[data-window-id]')];
        const win = nodes[nodes.length - 1];
        const dlBtn = [...(win?.querySelectorAll('button') || [])].find(x => /Download \\.json Bundle/i.test(x.innerText || '') && !x.disabled);
        dlBtn?.click();
        return Boolean(dlBtn);
      })()`);
      if (clickedExport) {
        const dlPath = await b.waitForNewDownload(beforeDl, 25000).catch(() => null);
        if (dlPath) {
          const finalPath = join(productDir, 'settings-diagnostics.json');
          if (dlPath !== finalPath) {
            try {
              if (existsSync(finalPath)) rmSync(finalPath, { force: true });
              renameSync(dlPath, finalPath);
            } catch {}
          }
          products.push(verifySavedProduct(existsSync(finalPath) ? finalPath : dlPath, {
            name: 'System Diagnostics Bundle (.json)',
            appId: 'settings',
            expectedFormat: 'json',
            minBytes: 120,
          }));
        } else {
          products.push({ name: 'System Diagnostics Bundle (.json)', appId: 'settings', expectedFormat: 'json', filePath: join(productDir, 'settings-diagnostics.json'), bytes: 0, magicValid: false, ok: false, error: 'Download timeout' });
        }
      } else {
        products.push({ name: 'System Diagnostics Bundle (.json)', appId: 'settings', expectedFormat: 'json', filePath: join(productDir, 'settings-diagnostics.json'), bytes: 0, magicValid: false, ok: false, error: 'Button not found' });
      }
    }

    if (appId === 'developer_gateway') {
      await openAppClean(b, 'developer_gateway');
      await sleep(300);
      await b.setInput('input[placeholder*="Next.js"]', 'QA Automation Microservice').catch(() => {});
      await b.clickButton('Create Sovereign API Key').catch(() => {});
      await b.waitFor(`(async () => (await window.__SOVEREIGN_QA__.db.developer_api_keys.count()) >= 1)()`, 8000);
      const keyCount = await b.evaluate(`window.__SOVEREIGN_QA__.db.developer_api_keys.count()`);
      products.push({
        name: 'Sovereign Gateway API Key (Dexie developer_api_keys)',
        appId: 'developer_gateway',
        filePath: '(IndexedDB developer_api_keys)',
        bytes: keyCount,
        expectedFormat: 'dexie',
        magicValid: keyCount >= 1,
        dexieTable: 'developer_api_keys',
        persistedCount: keyCount,
        source: 'dexie-indexeddb',
        ok: keyCount >= 1,
      });
    }

    if (appId === 'files') {
      await openAppClean(b, 'files');
      await sleep(300);
      await b.evaluate(`(() => {
        const nodes = [...document.querySelectorAll('[data-window-id]')];
        const win = nodes[nodes.length - 1];
        win?.querySelector('button[title="New Folder"]')?.click();
      })()`);
      await sleep(250);
      await b.setInput('input[placeholder="Folder name..."]', 'QA_Product_Vault').catch(() => {});
      await b.evaluate(`(() => {
        const nodes = [...document.querySelectorAll('[data-window-id]')];
        const win = nodes[nodes.length - 1];
        win?.querySelector('form button[type="submit"]')?.click();
      })()`);
      await b.waitFor(`(async () => (await window.__SOVEREIGN_QA__.db.documents.where('name').equals('QA_Product_Vault').count()) >= 1)()`, 8000);
      const docsCount = await b.evaluate(`window.__SOVEREIGN_QA__.db.documents.where('name').equals('QA_Product_Vault').count()`);
      products.push({
        name: 'Sovereign Workspace Folder (QA_Product_Vault)',
        appId: 'files',
        filePath: '(IndexedDB documents)',
        bytes: docsCount,
        expectedFormat: 'dexie',
        magicValid: docsCount >= 1,
        dexieTable: 'documents',
        persistedCount: docsCount,
        source: 'dexie-indexeddb',
        ok: docsCount >= 1,
      });
    }

    appResults.push(res);
    console.log(`[${AGENT_ID}] ${res.status.toUpperCase()} ${appId} (tabs=${res.tabsClicked}, errs=${res.fatalErrors.length})`);
  }

  // Verify reload persistence across real IndexedDB
  await bootDesktop(b, BASE_URL, OUT_DIR);
  const reloadCounts = await b.evaluate(`(async () => ({
    developer_api_keys: await window.__SOVEREIGN_QA__.db.developer_api_keys.count(),
    qaVaultFolder: await window.__SOVEREIGN_QA__.db.documents.where('name').equals('QA_Product_Vault').count(),
  }))()`);
  shellChecks.push({
    name: 'Reload persistence preserves Dev Gateway keys & Files workspace folder',
    ok: reloadCounts.developer_api_keys >= 1 && reloadCounts.qaVaultFolder >= 1,
    detail: JSON.stringify(reloadCounts),
  });
} finally {
  await b.close();
  if (ownVite && !ownVite.killed) ownVite.kill('SIGTERM');
}

const ok =
  appResults.length === APPS.length &&
  appResults.every(r => r.status === 'pass') &&
  shellChecks.every(s => s.ok) &&
  products.length >= 3 &&
  products.every(p => p.ok);

const report = {
  agent: AGENT_ID,
  ok,
  appsExpected: APPS,
  appResults,
  shellChecks,
  products,
};
writeAgentReport(OUT_DIR, AGENT_ID, report);
console.log(`[${AGENT_ID}] Done: ${appResults.filter(r => r.status === 'pass').length}/${APPS.length} apps, ${products.filter(p => p.ok).length}/${products.length} products.`);
process.exit(ok ? 0 : 1);
