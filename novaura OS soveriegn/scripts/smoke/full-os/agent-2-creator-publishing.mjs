// agent-2-creator-publishing.mjs — 6 Creator & Publishing Apps QA + Real Products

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

const AGENT_ID = 'agent-2-creator-publishing';
const [
  BASE_URL = DEFAULT_BASE_URL,
  OUT_DIR = 'scratch/full-os-products',
  PORT_ARG = '9612',
] = process.argv.slice(2);

const APPS = [
  'literature',
  'website_builder',
  'resume_builder',
  'card_creator',
  'greeting_cards',
  'card_forge',
];

const ownVite = process.argv.length <= 2 ? await ensureViteServer(BASE_URL) : null;
const productDir = join(OUT_DIR, 'products', AGENT_ID);
rmSync(productDir, { recursive: true, force: true });
mkdirSync(productDir, { recursive: true });

const b = await launchBrowser({
  width: 1560,
  height: 960,
  debugPort: Number(PORT_ARG) || 9612,
  downloadDir: productDir,
  stubPrint: true,
});

const appResults = [];
const products = [];

async function captureDownload(beforeSet, targetName, meta) {
  const dlPath = await b.waitForNewDownload(beforeSet, 25000).catch(() => null);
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

  // ── 1. Literature Forge ─────────────────────────────────────────────────
  const litRes = await crawlAppWindow(b, 'literature', OUT_DIR, { maxTabs: 10 });
  await openAppClean(b, 'literature');
  await b.evaluate(`(() => {
    const btn = document.querySelector('button[title="New Chapter"]');
    if (btn) btn.click();
    else [...document.querySelectorAll('button')].find(x => /\\+ New Chapter/i.test(x.innerText || ''))?.click();
  })()`);
  await sleep(300);
  await b.evaluate(`(() => {
    const ed = document.querySelector('[contenteditable="true"]');
    if (ed) {
      ed.focus();
      ed.innerText = 'Chapter 1: The Sovereign Citadel awakened beneath emerald auroras as Novaura peers synced across encrypted orbits.';
      ed.dispatchEvent(new Event('input', { bubbles: true }));
    }
  })()`);
  await sleep(450);

  for (const exp of [
    { label: 'Export Word Manuscript (.docx)', file: 'literature-manuscript.docx', fmt: 'docx', minBytes: 500 },
    { label: 'Export E-Book (.epub)', file: 'literature-ebook.epub', fmt: 'epub', minBytes: 500 },
    { label: 'Export Markdown (.md)', file: 'literature-manuscript.md', fmt: 'md', minBytes: 40 },
    { label: 'Export HTML (.html)', file: 'literature-manuscript.html', fmt: 'html', minBytes: 100 },
  ]) {
    const before = b.snapshotDownloadNames();
    await b.clickButton('Export', { exact: false }).catch(() => {});
    await sleep(150);
    await b.evaluate(`(() => {
      const want = ${JSON.stringify(exp.label.toLowerCase())};
      const btn = [...document.querySelectorAll('button')].find(x => (x.innerText || '').toLowerCase().includes(want));
      btn?.click();
    })()`);
    await captureDownload(before, exp.file, {
      name: exp.label,
      appId: 'literature',
      expectedFormat: exp.fmt,
      minBytes: exp.minBytes,
      dexieTable: 'manuscripts',
    });
    await sleep(200);
  }
  appResults.push(litRes);
  console.log(`[${AGENT_ID}] ${litRes.status.toUpperCase()} literature`);

  // ── 2. Website Builder ──────────────────────────────────────────────────
  const webRes = await crawlAppWindow(b, 'website_builder', OUT_DIR, { maxTabs: 8 });
  await openAppClean(b, 'website_builder');
  await b.clickButton('Templates').catch(() => {});
  await sleep(250);
  await b.clickButton('Use This Template').catch(() => {});
  await sleep(350);
  await b.clickButton('Save to Files').catch(() => {});
  await sleep(300);
  const beforeWebHtml = b.snapshotDownloadNames();
  await b.clickButton('Export HTML').catch(() => {});
  await captureDownload(beforeWebHtml, 'website-studio-export.html', {
    name: 'Website Builder Standalone HTML',
    appId: 'website_builder',
    expectedFormat: 'html',
    minBytes: 500,
    dexieTable: 'documents',
  });
  appResults.push(webRes);
  console.log(`[${AGENT_ID}] ${webRes.status.toUpperCase()} website_builder`);

  // ── 3. Resume Builder ───────────────────────────────────────────────────
  const resRes = await crawlAppWindow(b, 'resume_builder', OUT_DIR, { maxTabs: 6 });
  await openAppClean(b, 'resume_builder');
  await b.clickButton('Editor').catch(() => {});
  await sleep(200);
  await b.evaluate(`(() => {
    const nodes = [...document.querySelectorAll('[data-window-id]')];
    const win = nodes[nodes.length - 1];
    const inputs = [...(win?.querySelectorAll('input') || [])];
    if (inputs[0]) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inputs[0], 'Jordan Vance');
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
    }
    const ta = win?.querySelector('textarea');
    if (ta) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, 'Principal Systems Architect building local-first cryptographic Sovereign OS runtimes.');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
  })()`);
  await sleep(200);
  await b.clickButton('Preview').catch(() => {});
  await sleep(200);
  await b.clickButton('Save to Files').catch(() => {});
  await b.waitFor(
    `(async () => (await window.__SOVEREIGN_QA__.db.documents.toArray()).some(d => String(d.path || '').endsWith('_resume.md')))()`,
    10000
  );
  const resumeDoc = await b.evaluate(`(async () => {
    const docs = await window.__SOVEREIGN_QA__.db.documents.toArray();
    return docs.find(d => String(d.path || '').endsWith('_resume.md')) || null;
  })()`);
  if (resumeDoc?.content) {
    const mdPath = savePersistedRecordToDisk(join(productDir, 'jordan-vance-resume.md'), resumeDoc.content);
    products.push(verifySavedProduct(mdPath, {
      name: 'Executive ATS Resume (.md from Dexie)',
      appId: 'resume_builder',
      expectedFormat: 'md',
      minBytes: 80,
      dexieTable: 'documents',
      source: 'dexie-persisted-file',
    }));
  } else {
    products.push({ name: 'Executive ATS Resume (.md)', appId: 'resume_builder', ok: false, error: 'Not saved to db.documents' });
  }
  appResults.push(resRes);
  console.log(`[${AGENT_ID}] ${resRes.status.toUpperCase()} resume_builder`);

  // ── 4. Business Card Pro ────────────────────────────────────────────────
  const bizRes = await crawlAppWindow(b, 'card_creator', OUT_DIR, { maxTabs: 10 });
  await openAppClean(b, 'card_creator');
  await b.evaluate(`(() => {
    const nodes = [...document.querySelectorAll('[data-window-id]')];
    const win = nodes[nodes.length - 1];
    const inputs = [...(win?.querySelectorAll('input[type="text"], input:not([type])') || [])];
    if (inputs[0]) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inputs[0], 'Elena Voss');
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
    }
  })()`);
  await sleep(250);
  await b.clickButton('Save', { exact: true }).catch(() => {});
  await sleep(250);
  for (const exp of [
    { btn: 'Front 300 DPI PNG', file: 'business-card-front-300dpi.png', fmt: 'png', minBytes: 4000 },
    { btn: 'Back + QR 300 DPI PNG', file: 'business-card-back-qr-300dpi.png', fmt: 'png', minBytes: 4000 },
    { btn: 'vCard', file: 'business-card-contact.vcf', fmt: 'vcf', minBytes: 40 },
  ]) {
    const before = b.snapshotDownloadNames();
    await b.clickButton(exp.btn).catch(() => {});
    await captureDownload(before, exp.file, {
      name: `Business Card (${exp.btn})`,
      appId: 'card_creator',
      expectedFormat: exp.fmt,
      minBytes: exp.minBytes,
      dexieTable: 'documents',
    });
    await sleep(200);
  }
  appResults.push(bizRes);
  console.log(`[${AGENT_ID}] ${bizRes.status.toUpperCase()} card_creator`);

  // ── 5. Greeting Card Studio ─────────────────────────────────────────────
  const greetRes = await crawlAppWindow(b, 'greeting_cards', OUT_DIR, { maxTabs: 8 });
  await openAppClean(b, 'greeting_cards');
  await b.clickButton('Create Card').catch(() => {});
  await sleep(200);
  await b.clickButton('Swarm').catch(() => {});
  await sleep(200);
  await b.clickButton('Broadcast Card').catch(() => {});
  await sleep(300);
  const beforeGreetHtml = b.snapshotDownloadNames();
  await b.clickButton('Export HTML').catch(() => {});
  await captureDownload(beforeGreetHtml, 'greeting-card.html', {
    name: 'Greeting Card Animated HTML',
    appId: 'greeting_cards',
    expectedFormat: 'html',
    minBytes: 500,
  });
  await b.clickButton('Mail-Ready Print').catch(() => {});
  await sleep(350);
  const beforeGreetExt = b.snapshotDownloadNames();
  await b.clickButton('Exterior PNG').catch(() => {});
  await captureDownload(beforeGreetExt, 'greeting-card-exterior-300dpi.png', {
    name: 'Greeting Card Exterior Sheet PNG',
    appId: 'greeting_cards',
    expectedFormat: 'png',
    minBytes: 5000,
  });
  appResults.push(greetRes);
  console.log(`[${AGENT_ID}] ${greetRes.status.toUpperCase()} greeting_cards`);

  // ── 6. TCG Card Forge ───────────────────────────────────────────────────
  const tcgRes = await crawlAppWindow(b, 'card_forge', OUT_DIR, { maxTabs: 8 });
  await openAppClean(b, 'card_forge');
  await b.clickButton('Forge Card & Save to Vault').catch(() => {});
  await sleep(300);
  for (const exp of [
    { btn: 'Export 300 DPI PNG', file: 'tcg-card-300dpi.png', fmt: 'png', minBytes: 5000 },
    { btn: 'Spot-UV Foil Mask', file: 'tcg-card-spot-uv-mask.png', fmt: 'png', minBytes: 1500 },
  ]) {
    const before = b.snapshotDownloadNames();
    await b.clickButton(exp.btn).catch(() => {});
    await captureDownload(before, exp.file, {
      name: `TCG Card Forge (${exp.btn})`,
      appId: 'card_forge',
      expectedFormat: exp.fmt,
      minBytes: exp.minBytes,
      dexieTable: 'card_decks',
    });
    await sleep(250);
  }
  await b.clickButton('Deck & Vault').catch(() => {});
  await sleep(250);
  await b.clickButton('Save Deck').catch(() => {});
  await sleep(300);
  appResults.push(tcgRes);
  console.log(`[${AGENT_ID}] ${tcgRes.status.toUpperCase()} card_forge`);

  // ── Reload persistence verification across Dexie & localStorage ─────────
  await bootDesktop(b, BASE_URL, OUT_DIR);
  const persisted = await b.evaluate(`(async () => ({
    manuscripts: await window.__SOVEREIGN_QA__.db.manuscripts.count(),
    documents: await window.__SOVEREIGN_QA__.db.documents.count(),
    card_decks: await window.__SOVEREIGN_QA__.db.card_decks.count(),
    tcgCardsLS: Boolean(localStorage.getItem('novaura_tcg_custom_cards_v2')),
    greetingSentLS: Boolean(localStorage.getItem('sovereign_greeting_cards_sent')),
  }))()`);
  for (const p of products) {
    if (p.dexieTable && persisted[p.dexieTable] !== undefined) {
      p.persistedCount = persisted[p.dexieTable];
    }
  }
  await openAppClean(b, 'literature');
} finally {
  await b.close();
  if (ownVite && !ownVite.killed) ownVite.kill('SIGTERM');
}

const ok =
  appResults.length === APPS.length &&
  appResults.every(r => r.status === 'pass') &&
  products.length >= 10 &&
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
