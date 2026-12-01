// run-all.mjs — Master Multi-Agent Full-OS QA & Ending-Product Showcase Orchestrator
// Runs all 6 headless Edge browser agents in 2 parallel waves across all 54 Sovereign OS apps,
// collects verified real ending products on disk + Dexie reload persistence, asserts 54/54 coverage,
// and writes QA_REPORT.json + QA_REPORT.html.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_BASE_URL, ensureViteServer } from './harness.mjs';

const [
  BASE_URL = DEFAULT_BASE_URL,
  OUT_DIR = 'scratch/full-os-products',
] = process.argv.slice(2);

const WAVES = [
  [
    { script: 'agent-1-shell-system.mjs', port: 9611 },
    { script: 'agent-2-creator-publishing.mjs', port: 9612 },
  ],
  [
    { script: 'agent-3-media-audio-3d.mjs', port: 9613 },
    { script: 'agent-4-venture-commerce.mjs', port: 9614 },
  ],
  [
    { script: 'agent-5-engineering-agency.mjs', port: 9615 },
    { script: 'agent-6-mesh-comms-games.mjs', port: 9616 },
  ],
];

function extractRegisteredAppIds() {
  const src = readFileSync(resolve('src/config/appRegistry.js'), 'utf8');
  const start = src.indexOf('export const APP_REGISTRY = [');
  const end = src.indexOf('export const APP_MAP', start);
  const slice = src.slice(start, end);
  return [...slice.matchAll(/\n\s+id:\s*'([a-z0-9_]+)'/g)].map(m => m[1]);
}

function runAgentProcess(scriptName, baseUrl, outDir, port) {
  return new Promise((resolveRun) => {
    const fullScript = resolve('scripts/smoke/full-os', scriptName);
    const child = spawn(process.execPath, [fullScript, baseUrl, outDir, String(port)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const logs = [];
    child.stdout.on('data', chunk => {
      const text = chunk.toString();
      logs.push(text);
      process.stdout.write(text);
    });
    child.stderr.on('data', chunk => {
      const text = chunk.toString();
      logs.push(text);
      process.stderr.write(text);
    });
    child.on('exit', code => {
      resolveRun({ scriptName, exitCode: code ?? 1, logs: logs.join('') });
    });
  });
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderHtmlReport(summary) {
  const appRows = summary.apps
    .map(a => `
      <tr class="${a.status === 'pass' ? 'row-pass' : 'row-fail'}">
        <td><code>${esc(a.appId)}</code></td>
        <td><span class="badge ${a.status === 'pass' ? 'badge-pass' : 'badge-fail'}">${esc(a.status.toUpperCase())}</span></td>
        <td>${a.tabsClicked}/${a.tabsDiscovered}</td>
        <td>${a.anchorsScanned} (bad: ${a.invalidAnchors?.length || 0})</td>
        <td>${a.brokenImages?.length || 0}</td>
        <td>${a.fatalErrors?.length || 0}</td>
        <td class="err-cell">${esc((a.fatalErrors || []).join(' | ') || '—')}</td>
      </tr>`)
    .join('');

  const prodRows = summary.products
    .map(p => `
      <tr class="${p.ok ? 'row-pass' : 'row-fail'}">
        <td><strong>${esc(p.name)}</strong></td>
        <td><code>${esc(p.appId)}</code></td>
        <td><code>${esc(p.expectedFormat)}</code></td>
        <td>${Number(p.bytes || 0).toLocaleString()}</td>
        <td>${p.magicValid ? 'YES' : 'NO'}</td>
        <td>${esc(p.dexieTable || '—')}${p.persistedCount != null ? ` (${p.persistedCount})` : ''}</td>
        <td class="path-cell"><code>${esc(p.filePath || '')}</code></td>
      </tr>`)
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>NovAura Sovereign OS — Full-OS 54-App Live Browser QA &amp; Product Report</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #020617; color: #e2e8f0; margin: 0; padding: 28px; }
  h1, h2 { margin: 0 0 12px; color: #f8fafc; }
  .meta { color: #94a3b8; font-size: 13px; margin-bottom: 24px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; margin-bottom: 28px; }
  .card { background: #0f172a; border: 1px solid #1e293b; border-radius: 12px; padding: 14px 16px; }
  .card .num { font-size: 26px; font-weight: 800; color: #22d3ee; }
  .card .lbl { font-size: 12px; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.05em; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 32px; background: #0f172a; border-radius: 10px; overflow: hidden; }
  th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid #1e293b; font-size: 12px; vertical-align: top; }
  th { background: #1e293b; color: #cbd5e1; text-transform: uppercase; font-size: 11px; letter-spacing: 0.04em; }
  .badge { padding: 2px 8px; border-radius: 999px; font-weight: 700; font-size: 11px; }
  .badge-pass { background: rgba(16, 185, 129, 0.18); color: #34d399; border: 1px solid rgba(16, 185, 129, 0.4); }
  .badge-fail { background: rgba(244, 63, 94, 0.2); color: #fb7185; border: 1px solid rgba(244, 63, 94, 0.45); }
  .err-cell { color: #fda4af; max-width: 340px; word-break: break-word; }
  .path-cell { color: #7dd3fc; max-width: 380px; word-break: break-all; }
  code { font-family: ui-monospace, monospace; font-size: 11px; }
</style>
</head>
<body>
  <h1>NovAura Sovereign OS — Full-OS Live Browser QA &amp; Real Product Report</h1>
  <div class="meta">Generated ${esc(summary.generatedAt)} · Target <code>${esc(summary.baseUrl)}</code> · Duration ${(summary.durationMs / 1000).toFixed(1)}s</div>
  <div class="cards">
    <div class="card"><div class="num">${summary.passedApps}/${summary.registeredApps}</div><div class="lbl">Registered Apps Passed</div></div>
    <div class="card"><div class="num">${summary.passedProducts}/${summary.totalProducts}</div><div class="lbl">Verified Ending Products</div></div>
    <div class="card"><div class="num">${summary.totalTabsClicked}</div><div class="lbl">Tabs &amp; Views Clicked</div></div>
    <div class="card"><div class="num">${summary.fatalErrorCount}</div><div class="lbl">Fatal Browser Errors</div></div>
  </div>
  <h2>Real Ending Products Generated &amp; Verified</h2>
  <table>
    <thead><tr><th>Product</th><th>App</th><th>Format</th><th>Size (Bytes)</th><th>Magic Valid</th><th>Dexie Persisted</th><th>Path</th></tr></thead>
    <tbody>${prodRows}</tbody>
  </table>
  <h2>All ${summary.registeredApps} Registered Sovereign OS Apps</h2>
  <table>
    <thead><tr><th>App ID</th><th>Status</th><th>Tabs</th><th>Links</th><th>Broken Imgs</th><th>Fatal Errors</th><th>Details</th></tr></thead>
    <tbody>${appRows}</tbody>
  </table>
</body>
</html>`;
}

rmSync(join(OUT_DIR, 'products'), { recursive: true, force: true });
rmSync(join(OUT_DIR, 'reports'), { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });
const startedAt = Date.now();
const viteProc = await ensureViteServer(BASE_URL, { VITE_SOVEREIGN_OPEN_BETA: 'true' });

const agentOutcomes = [];
try {
  for (const wave of WAVES) {
    const waveRuns = await Promise.all(wave.map(w => runAgentProcess(w.script, BASE_URL, OUT_DIR, w.port)));
    agentOutcomes.push(...waveRuns);
  }
} finally {
  if (viteProc && !viteProc.killed) viteProc.kill('SIGTERM');
}

const reports = [];
for (const wave of WAVES) {
  for (const w of wave) {
    const agentId = w.script.replace(/\.mjs$/, '');
    const rPath = join(OUT_DIR, 'reports', `${agentId}.json`);
    if (existsSync(rPath)) {
      reports.push(JSON.parse(readFileSync(rPath, 'utf8')));
    } else {
      reports.push({ agent: agentId, ok: false, error: 'Missing report JSON', appResults: [], products: [] });
    }
  }
}

const registeredIds = extractRegisteredAppIds();
const apps = reports.flatMap(r => r.appResults || []);
const coveredSet = new Set(apps.map(a => a.appId));
const missingApps = registeredIds.filter(id => !coveredSet.has(id));
const products = reports.flatMap(r => r.products || []);
const shellChecks = reports.flatMap(r => [...(r.shellChecks || []), ...(r.checks || [])]);
const fatalErrorCount = apps.reduce((sum, a) => sum + (a.fatalErrors?.length || 0), 0);

const summary = {
  generatedAt: new Date().toISOString(),
  baseUrl: BASE_URL,
  durationMs: Date.now() - startedAt,
  registeredApps: registeredIds.length,
  auditedApps: apps.length,
  passedApps: apps.filter(a => a.status === 'pass').length,
  missingApps,
  totalTabsClicked: apps.reduce((sum, a) => sum + (a.tabsClicked || 0), 0),
  totalProducts: products.length,
  passedProducts: products.filter(p => p.ok).length,
  fatalErrorCount,
  shellChecks,
  agentOutcomes: agentOutcomes.map(({ scriptName, exitCode }) => ({ scriptName, exitCode })),
  apps,
  products,
};

const jsonPath = join(OUT_DIR, 'QA_REPORT.json');
const htmlPath = join(OUT_DIR, 'QA_REPORT.html');
writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
writeFileSync(htmlPath, renderHtmlReport(summary), 'utf8');

const allOk =
  agentOutcomes.every(o => o.exitCode === 0) &&
  reports.every(r => r.ok) &&
  missingApps.length === 0 &&
  summary.passedApps === registeredIds.length &&
  summary.passedProducts === summary.totalProducts &&
  shellChecks.every(c => c.ok);

console.log('\n============================================================');
console.log(`Full-OS 54-App Live Browser QA Summary: ${summary.passedApps}/${summary.registeredApps} apps passed | ${summary.passedProducts}/${summary.totalProducts} products verified | missing=[${missingApps.join(',')}]`);
console.log(`Report HTML: ${resolve(htmlPath)}`);
console.log(`Report JSON: ${resolve(jsonPath)}`);
console.log('============================================================\n');

process.exit(allOk ? 0 : 1);
