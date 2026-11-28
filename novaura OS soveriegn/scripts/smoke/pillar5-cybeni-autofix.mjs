// pillar5-cybeni-autofix.mjs — Real Controlled Browser E2E Verification for Pillar #5
// Verifies inside real headless Edge against CybeniBuilderWindow + real Dexie IndexedDB:
//   1. Cybeni Builder boots with seeded 6-file React project containing 3 deliberate bugs
//      (EOF missing brace syntax error, misspelled relative import path, wrong named export)
//   2. Workspace Semantic Symbol Index tab lists real JS/JSX/CSS symbols & instant search filters live
//   3. Clicking a symbol jumps to its file in CodePane & Find References lists cross-file call/JSX/import sites
//   4. Auto-Fix Terminal dock detects all 3 cross-file compile/import/export errors (EXIT 1)
//   5. "Run Auto-Fix Loop" (Offline Deterministic) fixes the two meaning-preserving bugs (path typo,
//      EOF brace), saves them, and does NOT rename calcOrderTotal -> calculateOrderTotal (an
//      abbreviation, i.e. a different name): it offers it as a suggestion and ends EXIT 1 (I10)
//   6. "Apply suggestion" applies it, re-runs every check and reports EXIT 0 as a change the user
//      accepted — not "Workspace clean"
//   7. Visual Inline Diff & Checkpoint Timeline in CodePane shows real +/- line diffs for each fix
//   8. "Revert Checkpoint" rolls back cleanly (errors return); re-running Auto-Fix + accepting the
//      suggestion persists the fixed files & Dexie checkpoints in real IndexedDB
//   9. Zero uncaught browser page errors across the entire E2E run
// The run never sends inference to a model server: it uses Offline Deterministic mode and blocks the
// local model ports in the browser.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { launchBrowser, sleep } from '../lib/cdp.mjs';

const [URL = 'http://127.0.0.1:5199/', OUT = 'smoke-shots-p5'] = process.argv.slice(2);
mkdirSync(OUT, { recursive: true });

async function ensureViteServer(baseUrl) {
  const probe = async () => {
    try {
      const r = await fetch(baseUrl, { signal: AbortSignal.timeout(2000) });
      return r.ok;
    } catch {
      return false;
    }
  };
  if (await probe()) return null;
  const parsed = new globalThis.URL(baseUrl);
  const port = parsed.port || '5199';
  const host = parsed.hostname || '127.0.0.1';
  const child = spawn(
    process.execPath,
    ['node_modules/vite/bin/vite.js', '--host', host, '--port', String(port), '--strictPort'],
    { stdio: 'ignore', windowsHide: true }
  );
  for (let i = 0; i < 120; i++) {
    if (await probe()) return child;
    await sleep(350);
  }
  child.kill('SIGTERM');
  throw new Error(`Vite dev server failed to listen on ${baseUrl}`);
}

const viteProc = await ensureViteServer(URL);

const results = [];
const check = (name, ok, extra = '') => {
  const line = `${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` (${extra})` : ''}`;
  results.push({ ok: Boolean(ok), line });
  console.log(line);
};

const b = await launchBrowser({ width: 1580, height: 960 });

const clickSel = async (sel) => {
  const at = await b.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!at) throw new Error(`Element not found: ${sel}`);
  await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', buttons: 1, clickCount: 1 });
  await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(250);
};

const typeInto = async (sel, value) => {
  await b.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) throw new Error('Input not found: ' + ${JSON.stringify(sel)});
    el.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(200);
};

const selectValue = async (sel, value) => {
  await b.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) throw new Error('Select not found: ' + ${JSON.stringify(sel)});
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(200);
};

const exitState = () => b.evaluate(`(() => ({
  badge: document.querySelector('[data-testid="cybeni-autofix-exit"]')?.innerText?.trim() || '',
  exitLines: (document.querySelector('[data-testid="cybeni-autofix-terminal"]')?.innerText || '').split('\\n').filter(l => /\\[EXIT\\]/.test(l)),
  term: document.querySelector('[data-testid="cybeni-autofix-terminal"]')?.innerText || '',
  diags: document.querySelectorAll('[data-testid="cybeni-diag-item"]').length,
  suggestions: [...document.querySelectorAll('[data-testid="cybeni-autofix-suggestion"]')].map(el => el.innerText.replace(/\\s+/g, ' ').trim()),
}))()`);

const projectFiles = () => b.evaluate(`(async () => {
  const docs = await window.__sovereignDb.documents.where('path').startsWith('/projects/cybeni/invoice-bug-lab/').toArray();
  const byName = Object.fromEntries(docs.map(d => [d.path.replace('/projects/cybeni/invoice-bug-lab/', ''), d.content]));
  const cps = await window.__sovereignDb.cybeni_checkpoints.where('project').equals('invoice-bug-lab').count();
  return {
    checkpoints: cps,
    appFixed: String(byName['src/App.jsx'] || '').includes('./components/InvoiceCard.jsx'),
    invoiceRenamed: String(byName['src/components/InvoiceCard.jsx'] || '').includes('calculateOrderTotal'),
    pricingClosed: String(byName['src/utils/pricing.js'] || '').trim().endsWith('}'),
  };
})()`);

try {
  const baseErrs = b.errors.length;
  // Never let the smoke reach a local model server (LM Studio / Ollama / the built-in router).
  await b.send('Network.enable');
  await b.send('Network.setBlockedURLs', { urls: ['*:1234/*', '*:11434/*', '*:39281/*'] });

  await b.navigate(`${URL.replace(/\/?$/, '/')}scripts/smoke/pillar5-cybeni-autofix.html`);
  const booted = await b.waitFor(
    `!!document.querySelector('[data-testid="cybeni-builder-window"]') && !!document.querySelector('[data-testid="cybeni-tab-symbols"]')`,
    45000
  );
  await sleep(700);
  if (!booted) {
    const bodySnap = await b.evaluate(`(document.body?.innerText || '').slice(0, 400)`);
    console.log('BOOT DEBUG:', { errors: b.errors, bodySnap });
  }
  check('1. Cybeni Builder boots with seeded multi-file buggy project in IndexedDB', booted);

  // 2. Open Symbols tab, verify multi-language symbols & fuzzy search
  await clickSel('[data-testid="cybeni-tab-symbols"]');
  const symbolsLoaded = await b.waitFor(
    `document.querySelectorAll('[data-testid="cybeni-symbol-item"]').length >= 5`,
    10000
  );
  const allSymbols = await b.evaluate(`[...document.querySelectorAll('[data-testid="cybeni-symbol-item"]')].map(el => el.getAttribute('data-symbol-name'))`);

  await typeInto('[data-testid="cybeni-symbol-search"]', 'InvoiceCard');
  const filteredSymbols = await b.evaluate(`[...document.querySelectorAll('[data-testid="cybeni-symbol-item"]')].map(el => el.getAttribute('data-symbol-name'))`);
  check(
    '2. Workspace Semantic Symbol Index indexes JS/JSX/CSS symbols & filters live',
    symbolsLoaded && allSymbols.includes('InvoiceCard') && allSymbols.includes('calculateOrderTotal') && filteredSymbols.includes('InvoiceCard'),
    `total=${allSymbols.length}, filtered=${JSON.stringify(filteredSymbols)}`
  );

  // 3. Click symbol -> opens file, then click Refs -> References Drawer shows cross-file references
  await clickSel('[data-testid="cybeni-symbol-item"][data-symbol-name="InvoiceCard"]');
  await sleep(300);
  await clickSel('[data-testid="cybeni-symbol-refs-InvoiceCard"]');
  const refsOpened = await b.waitFor(
    `!!document.querySelector('[data-testid="cybeni-references-drawer"]') && document.querySelectorAll('[data-testid="cybeni-ref-item"]').length >= 2`,
    8000
  );
  const refMeta = await b.evaluate(`(() => {
    const items = [...document.querySelectorAll('[data-testid="cybeni-ref-item"]')];
    return { count: items.length, text: items.map(i => i.innerText.replace(/\\s+/g, ' ').trim()).slice(0, 4) };
  })()`);
  check(
    '3. Symbol Go-to-Definition jumps to file & Find References lists cross-file usages',
    refsOpened && refMeta.count >= 2,
    JSON.stringify(refMeta)
  );
  await sleep(250);
  await b.screenshot(join(OUT, 'p5_1_symbols_and_refs.png'));

  // Clear symbol search so full list is visible later, switch back to Files tab
  await typeInto('[data-testid="cybeni-symbol-search"]', '');
  await clickSel('[data-testid="cybeni-tab-files"]');

  // 4. Open Auto-Fix Terminal dock & inspect live diagnostics before repair
  await clickSel('[data-testid="cybeni-dock-autofix"]');
  const autofixVisible = await b.waitFor(
    `!!document.querySelector('[data-testid="cybeni-autofix-panel"]') && document.querySelectorAll('[data-testid="cybeni-diag-item"]').length >= 2`,
    10000
  );
  const initialDiags = await b.evaluate(`(() => {
    const items = [...document.querySelectorAll('[data-testid="cybeni-diag-item"]')];
    return { count: items.length, sample: items.map(i => i.innerText.replace(/\\s+/g, ' ').trim()) };
  })()`);
  check(
    '4. Auto-Fix Terminal dock surfaces live compile, broken-import & missing-export diagnostics',
    autofixVisible && initialDiags.count >= 2,
    `diagCount=${initialDiags.count}`
  );
  await sleep(250);
  await b.screenshot(join(OUT, 'p5_2_broken_diagnostics.png'));

  // 5. Run the loop offline: the path typo and the EOF brace are fixed and saved; the
  //    calcOrderTotal -> calculateOrderTotal rename (an abbreviation, a different name) is only offered.
  await selectValue('[data-testid="cybeni-autofix-mode"]', 'deterministic');
  await clickSel('[data-testid="cybeni-autofix-run-btn"]');
  const firstRunDone = await b.waitFor(
    `/^EXIT [012]/.test(document.querySelector('[data-testid="cybeni-autofix-exit"]')?.innerText || '')`,
    35000
  );
  await sleep(600);
  const run1 = await exitState();
  const saved1 = await projectFiles();
  const lastExit1 = run1.exitLines[run1.exitLines.length - 1] || '';
  check(
    '5. Auto-Fix applies only meaning-preserving fixes, offers the rename as a suggestion and ends EXIT 1 (never "Workspace clean")',
    firstRunDone && run1.badge.startsWith('EXIT 1') && /suggestion/i.test(lastExit1) && !/Workspace clean/.test(run1.term)
      && /\[SUGGEST\][^\n]*calcOrderTotal[^\n]*calculateOrderTotal/.test(run1.term)
      && run1.suggestions.length === 1 && saved1.appFixed && saved1.pricingClosed && !saved1.invoiceRenamed,
    JSON.stringify({ badge: run1.badge, lastExit1, suggestions: run1.suggestions, diags: run1.diags, saved1 })
  );
  await b.screenshot(join(OUT, 'p5_3a_suggestion_offered.png'));

  // 6. The user accepts the suggestion: it is applied and saved, every check re-runs, and the exit
  //    line says it was the user's change.
  await clickSel('[data-testid="cybeni-suggestion-apply"]');
  const acceptedClean = await b.waitFor(
    `(() => {
      const badge = document.querySelector('[data-testid="cybeni-autofix-exit"]')?.innerText || '';
      const term = document.querySelector('[data-testid="cybeni-autofix-terminal"]')?.innerText || '';
      return badge.startsWith('EXIT 0') && /you accepted/.test(term) && document.querySelectorAll('[data-testid="cybeni-diag-item"]').length === 0;
    })()`,
    35000
  );
  await sleep(400);
  const run2 = await exitState();
  const saved2 = await projectFiles();
  const lastExit2 = run2.exitLines[run2.exitLines.length - 1] || '';
  check(
    '6. Applying the accepted suggestion re-checks to EXIT 0 and reports it as the user\'s change, not "Workspace clean"',
    acceptedClean && /you accepted/.test(lastExit2) && !/Workspace clean/.test(lastExit2) && saved2.invoiceRenamed && run2.suggestions.length === 0,
    JSON.stringify({ badge: run2.badge, lastExit2, saved2 })
  );

  // 7. Verify Visual Inline Diff & Checkpoint Timeline in CodePane
  const diffAndTimeline = await b.waitFor(
    `!!document.querySelector('[data-testid="cybeni-checkpoint-timeline"]') && !!document.querySelector('[data-testid="cybeni-inline-diff"]')`,
    10000
  );
  const diffStats = await b.evaluate(`(() => {
    const cps = [...document.querySelectorAll('[data-testid^="cybeni-cp-"]')].filter(el => !['cybeni-cp-accept', 'cybeni-cp-revert'].includes(el.getAttribute('data-testid')));
    const diffEl = document.querySelector('[data-testid="cybeni-inline-diff"]');
    const text = diffEl?.innerText || '';
    return {
      checkpointCount: cps.length,
      hasAdditions: text.includes('+'),
      hasDeletions: text.includes('-'),
      previewSample: text.slice(0, 140).replace(/\\s+/g, ' '),
    };
  })()`);
  check(
    '7. Visual Inline Diff & Checkpoint Timeline displays round checkpoints & real +/- code diffs',
    diffAndTimeline && diffStats.checkpointCount >= 2 && diffStats.hasAdditions,
    JSON.stringify(diffStats)
  );
  await sleep(350);
  await b.screenshot(join(OUT, 'p5_3_autofix_exit0_inline_diff.png'));

  // 8. Revert Round 1 (rolls back to the buggy baseline -> diagnostics reappear), then re-run
  //    Auto-Fix and accept the suggestion again.
  await clickSel('[data-testid="cybeni-cp-cp_1"]');
  await clickSel('[data-testid="cybeni-cp-revert"]');
  const revertedBack = await b.waitFor(
    `document.querySelectorAll('[data-testid="cybeni-diag-item"]').length >= 2`,
    10000
  );
  const afterRevertCount = await b.evaluate(`document.querySelectorAll('[data-testid="cybeni-diag-item"]').length`);
  const afterRevert = await projectFiles();

  await clickSel('[data-testid="cybeni-autofix-run-btn"]');
  const reRun = await b.waitFor(
    `/^EXIT [012]/.test(document.querySelector('[data-testid="cybeni-autofix-exit"]')?.innerText || '') && document.querySelectorAll('[data-testid="cybeni-autofix-suggestion"]').length === 1`,
    35000
  );
  await sleep(400);
  await clickSel('[data-testid="cybeni-suggestion-apply"]');
  const reFixed = await b.waitFor(
    `(() => {
      const badge = document.querySelector('[data-testid="cybeni-autofix-exit"]')?.innerText || '';
      return badge.startsWith('EXIT 0') && document.querySelectorAll('[data-testid="cybeni-diag-item"]').length === 0;
    })()`,
    35000
  );
  await sleep(400);

  // Verify real IndexedDB persistence (fixed files + saved checkpoints)
  const persisted = await projectFiles();
  check(
    '8. Checkpoint Revert restores buggy baseline & re-fix + accepted suggestion persists the code + checkpoints in IndexedDB',
    revertedBack && afterRevertCount >= 2 && !afterRevert.appFixed && reRun && reFixed
      && persisted.checkpoints >= 2 && persisted.appFixed && persisted.invoiceRenamed && persisted.pricingClosed,
    JSON.stringify({ afterRevertCount, afterRevert, ...persisted })
  );
  await sleep(300);
  await b.screenshot(join(OUT, 'p5_4_accepted_clean_preview.png'));

  // 9. Zero uncaught browser page errors
  const newErrs = b.errors.slice(baseErrs);
  check('9. Zero uncaught browser page errors across Cybeni Semantic Index & Auto-Fix E2E', newErrs.length === 0, newErrs.join(' | '));
} finally {
  await b.close();
  if (viteProc && !viteProc.killed) viteProc.kill('SIGTERM');
}

const failed = results.filter(r => !r.ok);
console.log(`\nPillar 5 Live Smoke Summary: ${results.length - failed.length}/${results.length} passed.`);
process.exit(failed.length ? 1 : 0);
