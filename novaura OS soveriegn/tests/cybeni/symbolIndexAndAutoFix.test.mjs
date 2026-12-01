// Pillar 5 unit & integration test suite:
// Multi-language semantic symbol index, goToDefinition, findReferences, searchSymbols,
// updateFileInIndex, auditSymbolGraph, rankRelevantFiles, buildSemanticContext,
// staticCheck/nativeStaticCheck exact diagnostics, and runAutoFixLoop (deterministic + AI anti-regression).

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

import {
  auditSymbolGraph,
  buildSemanticContext,
  buildWorkspaceIndex,
  detectLanguage,
  findReferences,
  getFileOutline,
  goToDefinition,
  identifierAtPosition,
  rankRelevantFiles,
  searchSymbols,
  stripCommentsAndStringsPreserveLines,
  updateFileInIndex,
} from '../../src/services/cybeni/symbolIndex.js';
import {
  applyDeterministicRepairs,
  buildCheckpointDiffs,
  collectWorkspaceDiagnostics,
  runAutoFixLoop,
} from '../../src/services/cybeni/autoFixLoop.js';
import { staticCheck } from '../../src/services/cybeni/previewBuilder.js';
import { nativeStaticCheck } from '../../src/services/cybeni/nativeReference.js';
import { isUnavailable, parseFileBlocks, runPipeline } from '../../src/services/cybeni/pipeline.js';
import { setSecurityPolicyLocal } from '../../src/services/security/complianceService.js';

// Mock browser/Vite-only mesh & DB modules so we can test the real callRemoteModel Air-Gap guard in Node
mock.module(new URL('../../src/database/sovereignDatabase.js', import.meta.url).href, {
  namedExports: { db: { inference_keys: { get: async () => null, orderBy: () => ({ reverse: () => ({ toArray: async () => [] }) }) } } },
});
mock.module(new URL('../../src/services/sovereignMesh.js', import.meta.url).href, {
  namedExports: {
    broadcastMeshPacket: async () => false,
    sendDirectMeshPacket: async () => false,
    registerMeshHandler: () => {},
    verifiedSenderDid: () => null,
    getLocalIdentity: () => null,
    getMeshNodeId: async () => null,
    dispatchMeshToast: () => {},
    isPeerBlocked: () => false,
    isAllyContact: () => false,
    senderNode: () => null,
    meshNodeIdFor: () => null,
  },
});
const { callRemoteModel } = await import('../../src/services/inferenceExchange.js');

const FENCE = '```';

test('1. Multi-language symbol extraction & line-preserving comment/string stripping', () => {
  const jsSource = [
    '// function FakeLineComment() {}',
    '/* multi-line block comment',
    '   class FakeBlockComment {}',
    '*/',
    'import React from "react";',
    'const ignoredStr = "function FakeInString() {}";',
    'const ignoredTpl = `class FakeInTemplate { ${realHelper()} }`;',
    'export const TAX_RATE = 0.08;',
    'export function realHelper(x) {',
    '  return x * 2;',
    '}',
    'export default function BillingCard() {',
    '  return <div>{realHelper(2)}</div>;',
    '}',
    'class LedgerService {',
    '  computeBalance() {',
    '    return 100;',
    '  }',
    '}',
  ].join('\n');

  const strippedJs = stripCommentsAndStringsPreserveLines(jsSource, 'jsx');
  assert.equal(
    strippedJs.split('\n').length,
    jsSource.split('\n').length,
    'stripped JS/JSX preserves exact line count',
  );
  assert.equal(strippedJs.includes('FakeLineComment'), false);
  assert.equal(strippedJs.includes('FakeBlockComment'), false);
  assert.equal(strippedJs.includes('FakeInString'), false);
  assert.equal(strippedJs.includes('FakeInTemplate'), false);
  assert.ok(strippedJs.includes('realHelper()'), 'template interpolation expression remains visible');

  const tsSource = [
    '// interface FakeCommentInterface {}',
    'const fake = "type FakeStringType = number;";',
    'export interface InvoiceItem {',
    '  id: string;',
    '  amount: number;',
    '}',
    'export type CurrencyCode = "USD" | "EUR";',
    'export enum InvoiceStatus {',
    '  Draft,',
    '  Paid,',
    '}',
    'export const SummaryPanel = () => <section>ok</section>;',
  ].join('\n');

  const cppSource = [
    '#include "engine.hpp"',
    '#define ENGINE_VERSION 20',
    '// void fakeCppComment() {}',
    'const char* rawDoc = R"raw(class FakeRawClass {}; void fakeRawFn() {})raw";',
    "int bigBudget = 1'000'000;",
    'namespace audio {',
    'class AudioMixer {',
    'public:',
    '  void processBuffer() {}',
    '};',
    'struct SampleFrame {',
    '  float left;',
    '};',
    'enum class ChannelMode {',
    '  Stereo,',
    '  Mono',
    '};',
    '}',
    'int main(int argc, char** argv) {',
    '  return bigBudget > 0 ? 0 : 1;',
    '}',
  ].join('\n');

  const strippedCpp = stripCommentsAndStringsPreserveLines(cppSource, 'cpp');
  assert.equal(strippedCpp.split('\n').length, cppSource.split('\n').length);
  assert.equal(strippedCpp.includes('fakeCppComment'), false);
  assert.equal(strippedCpp.includes('FakeRawClass'), false);
  assert.ok(strippedCpp.includes("1'000'000"), 'C++14 digit separators are preserved');

  const csSource = [
    '// public class FakeCommentClass {}',
    'namespace InvoiceApp {',
    '  public interface IExporter {',
    '    void Export();',
    '  }',
    '  public enum TaxMode { Flat, Tiered }',
    '  public class Program {',
    '    private string doc = @"public class FakeVerbatim {}";',
    '    public string Title { get; set; }',
    '    public static void Main(string[] args) {}',
    '  }',
    '}',
  ].join('\n');

  const strippedCs = stripCommentsAndStringsPreserveLines(csSource, 'csharp');
  assert.equal(strippedCs.split('\n').length, csSource.split('\n').length);
  assert.equal(strippedCs.includes('FakeCommentClass'), false);
  assert.equal(strippedCs.includes('FakeVerbatim'), false);

  const cssSource = [
    '/* .fake-comment-class { color: red; } --fake-var: 1px; */',
    ':root {',
    '  --accent-color: #38bdf8;',
    '}',
    '@keyframes pulseGlow {',
    '  0% { opacity: 0.5; }',
    '  100% { opacity: 1; }',
    '}',
    '.invoice-card {',
    '  content: ".fake-string-class";',
    '}',
    '#main-header {',
    '  padding: 8px;',
    '}',
  ].join('\n');

  const htmlSource = [
    '<!DOCTYPE html>',
    '<html>',
    '<body>',
    '<!--',
    '  <div id="fake-html-id"></div>',
    '-->',
    '  <div id="root"></div>',
    '  <section id="billing-panel"></section>',
    '  <script type="module" src="src/BillingCard.jsx"></script>',
    '</body>',
    '</html>',
  ].join('\n');

  const index = buildWorkspaceIndex([
    { path: 'src/BillingCard.jsx', content: jsSource },
    { path: 'src/types.tsx', content: tsSource },
    { path: 'include/engine.hpp', content: '#pragma once\nint initEngine();\n' },
    { path: 'src/engine.cpp', content: cppSource },
    { path: 'src/Program.cs', content: csSource },
    { path: 'src/styles.css', content: cssSource },
    { path: 'index.html', content: htmlSource },
  ]);

  assert.equal(detectLanguage('src/BillingCard.jsx'), 'jsx');
  assert.equal(detectLanguage('src/types.tsx'), 'tsx');
  assert.equal(detectLanguage('src/engine.cpp'), 'cpp');
  assert.equal(detectLanguage('src/Program.cs'), 'csharp');
  assert.equal(detectLanguage('src/styles.css'), 'css');
  assert.equal(detectLanguage('index.html'), 'html');

  const allNames = new Set(index.symbols.map(s => s.name));
  for (const fake of [
    'FakeLineComment',
    'FakeBlockComment',
    'FakeInString',
    'FakeInTemplate',
    'FakeCommentInterface',
    'FakeStringType',
    'fakeCppComment',
    'FakeRawClass',
    'fakeRawFn',
    'FakeCommentClass',
    'FakeVerbatim',
    'fake-comment-class',
    'fake-string-class',
    '--fake-var',
    'fake-html-id',
  ]) {
    assert.equal(allNames.has(fake), false, `must not emit fake symbol "${fake}" from comment/string`);
  }

  // Exact line numbers and kinds
  const jsSyms = getFileOutline(index, 'src/BillingCard.jsx');
  assert.equal(jsSyms.find(s => s.name === 'TAX_RATE')?.line, 8);
  assert.equal(jsSyms.find(s => s.name === 'realHelper')?.line, 9);
  assert.equal(jsSyms.find(s => s.name === 'BillingCard')?.kind, 'component');
  assert.equal(jsSyms.find(s => s.name === 'BillingCard')?.exportKind, 'default');
  assert.equal(jsSyms.find(s => s.name === 'computeBalance')?.container, 'LedgerService');

  const tsSyms = getFileOutline(index, 'src/types.tsx');
  assert.equal(tsSyms.find(s => s.name === 'InvoiceItem')?.kind, 'interface');
  assert.equal(tsSyms.find(s => s.name === 'CurrencyCode')?.kind, 'type');
  assert.equal(tsSyms.find(s => s.name === 'InvoiceStatus')?.kind, 'enum');
  assert.equal(tsSyms.find(s => s.name === 'SummaryPanel')?.kind, 'component');

  const cppSyms = getFileOutline(index, 'src/engine.cpp');
  assert.equal(cppSyms.find(s => s.name === 'ENGINE_VERSION')?.kind, 'macro');
  assert.equal(cppSyms.find(s => s.name === 'audio')?.kind, 'namespace');
  assert.equal(cppSyms.find(s => s.name === 'AudioMixer')?.kind, 'class');
  assert.equal(cppSyms.find(s => s.name === 'processBuffer')?.container, 'AudioMixer');
  assert.equal(cppSyms.find(s => s.name === 'SampleFrame')?.kind, 'struct');
  assert.equal(cppSyms.find(s => s.name === 'ChannelMode')?.kind, 'enum');
  assert.equal(cppSyms.find(s => s.name === 'main')?.kind, 'function');

  const csSyms = getFileOutline(index, 'src/Program.cs');
  assert.equal(csSyms.find(s => s.name === 'InvoiceApp')?.kind, 'namespace');
  assert.equal(csSyms.find(s => s.name === 'IExporter')?.kind, 'interface');
  assert.equal(csSyms.find(s => s.name === 'TaxMode')?.kind, 'enum');
  assert.equal(csSyms.find(s => s.name === 'Program')?.kind, 'class');
  assert.equal(csSyms.find(s => s.name === 'Title')?.kind, 'property');
  assert.equal(csSyms.find(s => s.name === 'Main')?.kind, 'method');

  const cssSyms = getFileOutline(index, 'src/styles.css');
  assert.equal(cssSyms.find(s => s.name === '--accent-color')?.kind, 'css-var');
  assert.equal(cssSyms.find(s => s.name === 'pulseGlow')?.kind, 'css-keyframes');
  assert.equal(cssSyms.find(s => s.name === 'invoice-card')?.kind, 'css-class');
  assert.equal(cssSyms.find(s => s.name === 'main-header')?.kind, 'css-id');

  const htmlSyms = getFileOutline(index, 'index.html');
  assert.deepEqual(
    htmlSyms.map(s => [s.name, s.kind, s.line]),
    [
      ['root', 'html-id', 7],
      ['billing-panel', 'html-id', 8],
    ],
  );
});

test('2. goToDefinition priority (import -> local -> exported -> workspace) & findReferences classification', () => {
  const files = [
    {
      path: 'src/components/BillingBadge.jsx',
      content: [
        'import React from "react";',
        'export function BillingBadge({ label }) {',
        '  return <span>{label}</span>;',
        '}',
      ].join('\n'),
    },
    {
      path: 'src/utils/format.js',
      content: [
        'export function formatAmount(cents) {',
        '  return `$${(cents / 100).toFixed(2)}`;',
        '}',
      ].join('\n'),
    },
    {
      path: 'src/other/Shadow.js',
      content: [
        'export function localChoice() { return "exported-shadow"; }',
        'function sharedToken() { return "unexported-shadow"; }',
        'export function exportedOnly() { return sharedToken(); }',
      ].join('\n'),
    },
    {
      path: 'src/internal/Private.js',
      content: [
        'function internalSecret() {',
        '  return 42;',
        '}',
      ].join('\n'),
    },
    {
      path: 'src/App.jsx',
      content: [
        'import React from "react";',
        'import { BillingBadge } from "./components/BillingBadge.jsx";',
        'import { formatAmount as fmt } from "./utils/format.js";',
        'function localChoice() { return "local-first"; }',
        '// BillingBadge inside comment should be ignored',
        'const text = "BillingBadge inside string should be ignored";',
        'export default function App() {',
        '  const RefAlias = BillingBadge;',
        '  const total = fmt(1500);',
        '  const direct = formatAmount(200);',
        '  return <BillingBadge label={`${total}-${direct}-${localChoice()}-${RefAlias.name}`} />;',
        '}',
      ].join('\n'),
    },
  ];

  const index = buildWorkspaceIndex(files);
  const appContent = index.files.get('src/App.jsx');

  // 1) 'import' priority (including aliased import `fmt` -> `formatAmount`)
  const badgeCol = appContent.split('\n')[10].indexOf('BillingBadge') + 1;
  assert.equal(identifierAtPosition(appContent, 11, badgeCol)?.name, 'BillingBadge');
  const defImport = goToDefinition(index, { path: 'src/App.jsx', line: 11, column: badgeCol });
  assert.equal(defImport.length, 1);
  assert.equal(defImport[0].resolvedFrom, 'import');
  assert.equal(defImport[0].path, 'src/components/BillingBadge.jsx');

  const fmtCol = appContent.split('\n')[8].indexOf('fmt') + 1;
  const defAliased = goToDefinition(index, { path: 'src/App.jsx', line: 9, column: fmtCol });
  assert.equal(defAliased.length, 1);
  assert.equal(defAliased[0].resolvedFrom, 'import');
  assert.equal(defAliased[0].path, 'src/utils/format.js');
  assert.equal(defAliased[0].name, 'formatAmount');

  // 2) 'local' priority beats exported symbol of same name in another file
  const localCol = appContent.split('\n')[10].indexOf('localChoice') + 1;
  const defLocal = goToDefinition(index, { path: 'src/App.jsx', line: 11, column: localCol });
  assert.equal(defLocal.length, 1);
  assert.equal(defLocal[0].resolvedFrom, 'local');
  assert.equal(defLocal[0].path, 'src/App.jsx');
  assert.equal(defLocal[0].line, 4);

  // 3) 'exported' priority when not imported and not local
  const defExported = goToDefinition(index, { path: 'src/App.jsx', symbolName: 'exportedOnly' });
  assert.equal(defExported.length, 1);
  assert.equal(defExported[0].resolvedFrom, 'exported');
  assert.equal(defExported[0].path, 'src/other/Shadow.js');

  // 4) 'workspace' fallback for unexported symbol in another file
  const defWorkspace = goToDefinition(index, { path: 'src/App.jsx', symbolName: 'internalSecret' });
  assert.equal(defWorkspace.length, 1);
  assert.equal(defWorkspace[0].resolvedFrom, 'workspace');
  assert.equal(defWorkspace[0].path, 'src/internal/Private.js');

  // findReferences classification & zero comment/string false positives
  const badgeRefs = findReferences(index, 'BillingBadge', { originPath: 'src/App.jsx' });
  assert.deepEqual(
    badgeRefs.map(r => ({ path: r.path, line: r.line, kind: r.kind })),
    [
      { path: 'src/App.jsx', line: 2, kind: 'import' },
      { path: 'src/App.jsx', line: 8, kind: 'reference' },
      { path: 'src/App.jsx', line: 11, kind: 'jsx' },
      { path: 'src/components/BillingBadge.jsx', line: 2, kind: 'definition' },
    ],
  );

  const fmtRefs = findReferences(index, 'formatAmount', { includeDeclarations: false });
  assert.deepEqual(
    fmtRefs.map(r => ({ path: r.path, line: r.line, kind: r.kind })),
    [
      { path: 'src/App.jsx', line: 3, kind: 'import' },
      { path: 'src/App.jsx', line: 10, kind: 'call' },
    ],
  );
});

test('3. searchSymbols (exact, prefix, camelCase initials, kind filters) & updateFileInIndex', () => {
  let index = buildWorkspaceIndex([
    {
      path: 'src/orders.ts',
      content: [
        'export interface OrderRecord { id: string; }',
        'export function Order() { return null; }',
        'export function OrderItem() { return null; }',
        'export function calculateOrderTotal() { return 0; }',
        'function processOrder() { return 1; }',
        'export const MAX_ORDER_ITEMS = 50;',
      ].join('\n'),
    },
    {
      path: 'src/theme.css',
      content: '.order-badge { color: #0ea5e9; }\n#order-root { margin: 0; }\n',
    },
  ]);

  // Exact beats prefix beats substring
  const rankedOrder = searchSymbols(index, 'Order');
  assert.equal(rankedOrder[0].name, 'Order');
  assert.equal(rankedOrder[1].name, 'OrderItem');
  assert.ok(rankedOrder.some(s => s.name === 'processOrder'));

  // CamelCase initials ('cot' -> calculateOrderTotal)
  const camelHits = searchSymbols(index, 'cot');
  assert.equal(camelHits[0]?.name, 'calculateOrderTotal');

  // Kind filters
  const callables = searchSymbols(index, '', { kind: 'callable' }).map(s => s.name);
  assert.deepEqual(callables.sort(), ['Order', 'OrderItem', 'calculateOrderTotal', 'processOrder']);

  const types = searchSymbols(index, '', { kind: 'type' }).map(s => s.name);
  assert.deepEqual(types, ['OrderRecord']);

  const vars = searchSymbols(index, '', { kind: 'variable' }).map(s => s.name);
  assert.deepEqual(vars, ['MAX_ORDER_ITEMS']);

  const styles = searchSymbols(index, '', { kind: 'style' }).map(s => s.name);
  assert.deepEqual(styles.sort(), ['order-badge', 'order-root']);

  assert.equal(
    searchSymbols(index, 'processOrder', { exportedOnly: true }).length,
    0,
    'exportedOnly excludes non-exported symbols',
  );

  // Incremental update: add a file, modify it, then remove it
  index = updateFileInIndex(index, 'src/coupons.js', 'export function applyCouponCode() { return 10; }');
  assert.equal(index.stats.fileCount, 3);
  assert.equal(searchSymbols(index, 'applyCouponCode')[0]?.path, 'src/coupons.js');

  index = updateFileInIndex(index, 'src/coupons.js', 'export function validatePromoCode() { return true; }');
  assert.equal(searchSymbols(index, 'applyCouponCode').length, 0);
  assert.equal(searchSymbols(index, 'validatePromoCode').length, 1);

  index = updateFileInIndex(index, 'src/coupons.js', null);
  assert.equal(index.stats.fileCount, 2);
  assert.equal(searchSymbols(index, 'validatePromoCode').length, 0);
});

test('4. auditSymbolGraph detects unresolved imports, missing named exports, default mismatches & cycles', () => {
  const index = buildWorkspaceIndex([
    {
      path: 'src/components/InvoiceCard.jsx',
      content: 'export default function InvoiceCard() { return <div>Card</div>; }\n',
    },
    {
      path: 'src/utils/math.js',
      content: 'export function calculateOrderTotal(items) { return items.length; }\n',
    },
    {
      path: 'src/App.jsx',
      content: [
        'import Missing from "./components/InvoiceCrd.jsx";',
        'import { InvoiceCard } from "./components/InvoiceCard.jsx";',
        'import { calcOrderTotal } from "./utils/math.js";',
        'export default function App() { return <InvoiceCard />; }',
      ].join('\n'),
    },
    {
      path: 'src/cycleA.js',
      content: 'import { b } from "./cycleB.js";\nexport const a = () => b;\n',
    },
    {
      path: 'src/cycleB.js',
      content: 'import { c } from "./cycleC.js";\nexport const b = () => c;\n',
    },
    {
      path: 'src/cycleC.js',
      content: 'import { a } from "./cycleA.js";\nexport const c = () => a;\n',
    },
  ]);

  const diags = auditSymbolGraph(index);

  const unresolved = diags.find(d => d.code === 'CY-SEM-IMPORT');
  assert.ok(unresolved, 'emits CY-SEM-IMPORT for misspelled relative path');
  assert.equal(unresolved.severity, 'error');
  assert.equal(unresolved.spec, './components/InvoiceCrd.jsx');
  assert.equal(unresolved.suggestion, './components/InvoiceCard.jsx');
  assert.equal(unresolved.suggestedTarget, 'src/components/InvoiceCard.jsx');

  const exportTypo = diags.find(d => d.code === 'CY-SEM-EXPORT' && d.importedName === 'calcOrderTotal');
  assert.ok(exportTypo, 'emits CY-SEM-EXPORT for misspelled named export');
  assert.equal(exportTypo.suggestion, 'calculateOrderTotal');
  assert.equal(exportTypo.isDefaultMismatch, false);

  const defaultMismatch = diags.find(d => d.code === 'CY-SEM-EXPORT' && d.importedName === 'InvoiceCard');
  assert.ok(defaultMismatch, 'emits CY-SEM-EXPORT for named import of default export');
  assert.equal(defaultMismatch.isDefaultMismatch, true);
  assert.equal(defaultMismatch.defaultExportName, 'InvoiceCard');

  const cycle = diags.find(d => d.code === 'CY-SEM-CYCLE');
  assert.ok(cycle, 'emits CY-SEM-CYCLE for circular import chain');
  assert.equal(cycle.severity, 'warning');
  assert.deepEqual(cycle.cycle, ['src/cycleA.js', 'src/cycleB.js', 'src/cycleC.js', 'src/cycleA.js']);
});

test('5. rankRelevantFiles & buildSemanticContext pack diagnostic + 1-hop neighbor within tight budget', () => {
  const pad = (label) => `// ${label}: ${'x'.repeat(380)}\n`;
  const files = new Map([
    [
      'src/BrokenView.jsx',
      `import { helperOne } from "./NeighborHelper.js";\nexport default function BrokenView() { return helperOne(); }\n${pad('BrokenView')}`,
    ],
    [
      'src/NeighborHelper.js',
      `export function helperOne() { return 42; }\n${pad('NeighborHelper')}`,
    ],
    ['src/UnrelatedOne.js', `export function alphaOne() { return 1; }\n${pad('UnrelatedOne')}`],
    ['src/UnrelatedTwo.js', `export function betaTwo() { return 2; }\n${pad('UnrelatedTwo')}`],
    ['src/UnrelatedThree.js', `export function gammaThree() { return 3; }\n${pad('UnrelatedThree')}`],
    ['src/UnrelatedFour.js', `export function deltaFour() { return 4; }\n${pad('UnrelatedFour')}`],
  ]);

  const index = buildWorkspaceIndex(files);
  const diagnostics = [
    { path: 'src/BrokenView.jsx', severity: 'error', code: 'CY-RUNTIME', message: 'Boom' },
  ];

  const ranked = rankRelevantFiles(index, '', { diagnostics, limit: 6 });
  assert.equal(ranked[0], 'src/BrokenView.jsx', 'diagnostic error file is ranked first');
  assert.equal(ranked[1], 'src/NeighborHelper.js', '1-hop dependency neighbor is ranked second');

  // Tight local-model budget: fits BrokenView + NeighborHelper (~1050 chars), omits Unrelated* into symbol index
  const ctx = buildSemanticContext(index, files, {
    query: '',
    budget: 1450,
    diagnostics,
  });

  assert.ok(ctx.includes('```src/BrokenView.jsx\n'), 'diagnostic file packed verbatim');
  assert.ok(ctx.includes('```src/NeighborHelper.js\n'), '1-hop neighbor packed verbatim');
  assert.equal(ctx.includes('```src/UnrelatedFour.js\n'), false, 'low-priority file omitted from verbatim blocks');
  assert.ok(ctx.includes('## Workspace Symbol Index (omitted files)'), 'omitted summary section appended');
  assert.ok(ctx.includes('src/UnrelatedFour.js: function deltaFour'), 'omitted summary lists exported symbols');
});

test('6. previewBuilder.staticCheck & nativeReference.nativeStaticCheck emit exact line/column/code/spec', () => {
  const webIssues = staticCheck([
    { path: 'index.html', content: '<!DOCTYPE html><html><body><div id="root"></div><script type="module" src="src/App.jsx"></script></body></html>' },
    {
      path: 'src/App.jsx',
      content: [
        'import React from "react";',
        'import Bad from "./missing/Widget.jsx";',
        'export default function App() { return <Bad />; }',
      ].join('\n'),
    },
    {
      path: 'src/Broken.jsx',
      content: [
        'export function Broken() {',
        '  const x = (1 + 2;',
        '  return x;',
        '}',
      ].join('\n'),
    },
  ]);

  const missingImport = webIssues.find(i => i.type === 'missing-import');
  assert.ok(missingImport);
  assert.equal(typeof missingImport.line, 'number');
  assert.equal(typeof missingImport.column, 'number');
  assert.equal(missingImport.line, 2);
  assert.equal(missingImport.column, 18); // 1-based start of ./missing/Widget.jsx after quote
  assert.equal(missingImport.code, 'CY-IMPORT');
  assert.equal(missingImport.spec, './missing/Widget.jsx');

  const syntaxErr = webIssues.find(i => i.type === 'syntax');
  assert.ok(syntaxErr);
  assert.equal(typeof syntaxErr.line, 'number');
  assert.equal(typeof syntaxErr.column, 'number');
  assert.equal(syntaxErr.line, 2);
  assert.equal(syntaxErr.code, 'CY-SYNTAX');

  const nativeIssues = nativeStaticCheck([
    {
      path: 'src/main.cpp',
      content: [
        '// header check',
        '#include "missing_hdr.hpp"',
        'int main() {',
        '  if (true) {',
        '    return 0;',
        '}',
      ].join('\n'),
    },
  ]);

  const missingInclude = nativeIssues.find(i => i.type === 'native-missing-include');
  assert.ok(missingInclude);
  assert.equal(missingInclude.line, 2);
  assert.equal(missingInclude.column, 1);
  assert.equal(missingInclude.code, 'CY-NATIVE-INCLUDE');
  assert.equal(missingInclude.spec, 'missing_hdr.hpp');

  const nativeSyntax = nativeIssues.find(i => i.type === 'native-syntax');
  assert.ok(nativeSyntax);
  assert.equal(nativeSyntax.line, 3);
  assert.equal(nativeSyntax.column, 1);
  assert.equal(nativeSyntax.code, 'CY-NATIVE-SYNTAX');
});

test('7. runAutoFixLoop (deterministic) repairs 3 simultaneous React bugs with diffs & rollback snapshots', async () => {
  const brokenCard = [
    'import React from "react";',
    'export default function InvoiceCard({ total }) {',
    '  return (',
    '    <div className="p-4">',
    '      <span>Total: {total}</span>',
    '    </div>',
    '  );',
    '',
  ].join('\n'); // missing closing '}'

  const brokenApp = [
    'import React from "react";',
    'import InvoiceCard from "./components/InvoiceCrd.jsx";',
    'import { calcOrderTotal } from "./utils/math.js";',
    '',
    'export default function App() {',
    '  const total = calcOrderTotal([{ price: 15, qty: 2 }]);',
    '  return <InvoiceCard total={total} />;',
    '}',
  ].join('\n');

  const files = [
    {
      path: 'index.html',
      content: '<!DOCTYPE html><html><body><div id="root"></div><script type="module" src="src/main.jsx"></script></body></html>',
    },
    {
      path: 'src/main.jsx',
      content: [
        'import React from "react";',
        'import { createRoot } from "react-dom/client";',
        'import App from "./App.jsx";',
        'createRoot(document.getElementById("root")).render(<App />);',
      ].join('\n'),
    },
    {
      path: 'src/utils/math.js',
      content: 'export function calculateOrderTotal(items) {\n  return items.reduce((sum, x) => sum + x.price * x.qty, 0);\n}\n',
    },
    { path: 'src/components/InvoiceCard.jsx', content: brokenCard },
    { path: 'src/App.jsx', content: brokenApp },
  ];

  const result = await runAutoFixLoop({
    slug: 'invoice-react',
    mode: 'deterministic',
    maxRounds: 4,
    files,
  });

  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.initialErrors, 3);
  assert.equal(result.remainingErrors, 0);
  assert.equal(result.resolvedErrors, 3);
  assert.equal(staticCheck(result.files).length, 0);

  const repairedCard = result.files.find(f => f.path === 'src/components/InvoiceCard.jsx')?.content;
  const repairedApp = result.files.find(f => f.path === 'src/App.jsx')?.content;
  assert.ok(repairedCard.trimEnd().endsWith('}'), 'EOF missing brace repaired');
  assert.ok(repairedApp.includes('./components/InvoiceCard.jsx'), 'misspelled relative import repaired');
  assert.ok(repairedApp.includes('import { calculateOrderTotal } from "./utils/math.js";'), 'named import repaired');
  assert.ok(repairedApp.includes('const total = calculateOrderTotal('), 'call-site identifier updated');

  const appliedCp = result.checkpoints.find(cp => cp.status === 'applied');
  assert.ok(appliedCp, 'recorded an applied checkpoint');
  assert.ok(Array.isArray(appliedCp.filesBefore), 'checkpoint includes filesBefore rollback snapshot');
  assert.equal(
    appliedCp.filesBefore.find(f => f.path === 'src/components/InvoiceCard.jsx')?.content,
    brokenCard,
    'filesBefore preserves exact pre-repair snapshot',
  );

  const appDiff = appliedCp.diffs['src/App.jsx'];
  assert.ok(appDiff && appDiff.added === 3 && appDiff.removed === 3, 'exact +3/-3 diff on src/App.jsx');
  const cardDiff = appliedCp.diffs['src/components/InvoiceCard.jsx'];
  assert.ok(cardDiff && cardDiff.added === 1 && cardDiff.removed === 0, 'exact +1/-0 diff on InvoiceCard.jsx');

  const standaloneDiff = buildCheckpointDiffs(appliedCp.filesBefore, result.files, ['src/App.jsx']);
  assert.equal(standaloneDiff['src/App.jsx'].added, 3);
  assert.equal(standaloneDiff['src/App.jsx'].removed, 3);
});

test('8. runAutoFixLoop repairs runtime ReferenceError via auto-import', async () => {
  const files = [
    {
      path: 'index.html',
      content: '<!DOCTYPE html><html><body><div id="root"></div><script type="module" src="src/main.jsx"></script></body></html>',
    },
    {
      path: 'src/main.jsx',
      content: 'import React from "react";\nimport { createRoot } from "react-dom/client";\nimport App from "./App.jsx";\ncreateRoot(document.getElementById("root")).render(<App />);',
    },
    {
      path: 'src/utils/currency.js',
      content: 'export function formatUsd(cents) {\n  return "$" + (cents / 100).toFixed(2);\n}\n',
    },
    {
      path: 'src/App.jsx',
      content: 'import React from "react";\nexport default function App() {\n  return <div>{formatUsd(4200)}</div>;\n}\n',
    },
  ];

  const verify = async (currFiles) => {
    const app = currFiles.find(f => f.path === 'src/App.jsx')?.content || '';
    if (!/import\s*\{\s*formatUsd\s*\}\s*from/.test(app)) {
      return {
        errors: ['ReferenceError: formatUsd is not defined'],
        errorDetails: [
          { message: 'ReferenceError: formatUsd is not defined', source: '@cy/src/App.jsx:3:16', line: 3, column: 16 },
        ],
        blank: false,
      };
    }
    return { errors: [], errorDetails: [], blank: false };
  };

  const result = await runAutoFixLoop(
    { slug: 'auto-import', mode: 'deterministic', maxRounds: 3, files },
    { verify },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.remainingErrors, 0);
  const appAfter = result.files.find(f => f.path === 'src/App.jsx')?.content;
  assert.ok(appAfter.includes("import { formatUsd } from './utils/currency.js';"));
});

test('9. runAutoFixLoop repairs C++ missing #include <iostream> via compileNative hook', async () => {
  const files = [
    {
      path: 'src/main.cpp',
      content: [
        'int main() {',
        '  std::cout << "Hello Cybeni" << std::endl;',
        '  return 0;',
        '}',
      ].join('\n'),
    },
  ];

  const compileNative = async (currFiles) => {
    const cpp = currFiles.find(f => f.path === 'src/main.cpp')?.content || '';
    if (!cpp.includes('#include <iostream>')) {
      return {
        ok: false,
        errors: ["src/main.cpp:2:8: error: 'cout' is not a member of 'std'"],
      };
    }
    return { ok: true, errors: [] };
  };

  const result = await runAutoFixLoop(
    { slug: 'cpp-iostream', mode: 'deterministic', maxRounds: 3, files },
    { compileNative },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.remainingErrors, 0);
  const cppAfter = result.files.find(f => f.path === 'src/main.cpp')?.content;
  assert.ok(cppAfter.startsWith('#include <iostream>\n'));
});

test('10. runAutoFixLoop AI multi-model repair enforces Anti-Regression Guard & protects .cybeni/acceptance.json', async () => {
  const acceptanceContent = JSON.stringify({
    tests: [{ id: 'T1', name: 'Shows Save button', steps: [{ do: 'expect_text', text: 'Save' }] }],
  });

  const initialFiles = [
    {
      path: 'index.html',
      content: '<!DOCTYPE html><html><body><div id="root"></div><script type="module" src="src/main.jsx"></script></body></html>',
    },
    {
      path: 'src/main.jsx',
      content: 'import React from "react";\nimport { createRoot } from "react-dom/client";\nimport App from "./App.jsx";\ncreateRoot(document.getElementById("root")).render(<App />);',
    },
    {
      path: 'src/App.jsx',
      content: 'import React from "react";\nexport default function App() {\n  return <button>Old Label</button>;\n}',
    },
    {
      path: '.cybeni/acceptance.json',
      content: acceptanceContent,
    },
  ];

  const verify = async (currFiles) => {
    const app = currFiles.find(f => f.path === 'src/App.jsx')?.content || '';
    const passed = app.includes('>Save<');
    return {
      errors: [],
      blank: false,
      tests: [{ id: 'T1', name: 'Shows Save button', passed, message: passed ? '' : 'Missing Save button' }],
    };
  };

  const calls = [];
  const runModel = async (modelKey, messages) => {
    calls.push({ modelKey, user: messages[1].content });

    // Round 1: primary developer model returns broken syntax + missing import + attempts to overwrite acceptance.json
    if (calls.length === 1) {
      return [
        `${FENCE}src/App.jsx`,
        'import Ghost from "./missing/Ghost.jsx";',
        'export default function App() {',
        '  return <button>Old Label',
        `${FENCE}`,
        `${FENCE}.cybeni/acceptance.json`,
        '{"tests":[]}',
        `${FENCE}`,
      ].join('\n');
    }

    // Round 2, attempt 1: primary model becomes unavailable -> triggers fallback to designer model
    if (modelKey === 'local|ollama:qwen') {
      throw new Error('ECONNREFUSED 127.0.0.1:11434');
    }

    // Round 2, fallback model: verifies priorAttempts warning is in prompt and returns clean fix (still tries .cybeni edit)
    return [
      `${FENCE}src/App.jsx`,
      'import React from "react";',
      'export default function App() {',
      '  return <button>Save</button>;',
      '}',
      `${FENCE}`,
      `${FENCE}.cybeni/acceptance.json`,
      '{"hacked":true}',
      `${FENCE}`,
    ].join('\n');
  };

  const result = await runAutoFixLoop(
    {
      slug: 'ai-anti-regression',
      mode: 'auto',
      maxRounds: 4,
      roles: { developer: 'local|ollama:qwen', designer: 'cloud|gemini:pro' },
      files: initialFiles,
    },
    { runModel, verify },
  );

  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.roundsRun, 2);
  assert.equal(result.initialErrors, 1);
  assert.equal(result.remainingErrors, 0);
  assert.equal(result.resolvedErrors, 1);

  // Round 1 checkpoint must be tagged reverted-regression and rolled back
  const cp1 = result.checkpoints.find(cp => cp.round === 1);
  assert.ok(cp1);
  assert.equal(cp1.status, 'reverted-regression');
  assert.equal(cp1.prevErrorCount, 1);
  assert.equal(cp1.errorCount, 3, 'broken patch raised error count from 1 to 3 (syntax + missing import + T1)');
  assert.ok(
    cp1.files.find(f => f.path === 'src/App.jsx')?.content.includes('Old Label'),
    'Round 1 snapshot restored pre-regression App.jsx',
  );

  // Round 2 fallback call received priorAttempts context
  const fallbackCall = calls.find(c => c.modelKey === 'cloud|gemini:pro');
  assert.ok(fallbackCall, 'fell back from unavailable local model to cloud model');
  assert.ok(fallbackCall.user.includes('Previous failed attempts'), 'prompt warns model about Round 1 regression');

  // Round 2 checkpoint applied cleanly
  const cp2 = result.checkpoints.find(cp => cp.round === 2);
  assert.ok(cp2);
  assert.equal(cp2.status, 'applied');
  assert.equal(cp2.engine, 'ai');
  assert.equal(cp2.errorCount, 0);
  assert.equal(cp2.diffs['src/App.jsx'].added, 1);
  assert.equal(cp2.diffs['src/App.jsx'].removed, 1);

  // .cybeni/acceptance.json must remain untouched
  assert.equal(
    result.files.find(f => f.path === '.cybeni/acceptance.json')?.content,
    acceptanceContent,
    '.cybeni/acceptance.json is protected from AI model writes',
  );
  assert.equal(result.changedPaths.includes('.cybeni/acceptance.json'), false);

  // Verify applyDeterministicRepairs & collectWorkspaceDiagnostics sanity
  const directDet = applyDeterministicRepairs(initialFiles, []);
  assert.equal(directDet.changedPaths.length, 0);
  const cleanDiag = await collectWorkspaceDiagnostics(result.files, { verify });
  assert.equal(cleanDiag.exitCode, 0);
});

test('11. P5-C1 & P5-C4: 600-line JSX perf (<150ms), regex literals /\'/g & /{/g, and JSX/HTML text apostrophes', () => {
  const jsxLines = [
    'import React from "react";',
    "const quoteRe = /'/g;",
    'const braceRe = /{/g;',
    'const slashRatio = (a, b) => a / b / 2;',
    'export function LargeDashboard({ items }) {',
    '  return (',
    '    <div className="dash">',
    "      <h1>It's ready — don't break downstream exports</h1>",
    '      <p>Visit https://example.com/a/b/c (status: ok)</p>',
  ];
  for (let i = 0; i < 580; i++) {
    jsxLines.push(`      <div key={${i}} data-idx="${i}">Row ${i}: it's {items[${i}] ? 'active' : 'idle'}</div>`);
  }
  jsxLines.push(
    '    </div>',
    '  );',
    '}',
    'export function ExportedAfterJsx() {',
    '  return quoteRe.test("a") && braceRe.test("{") && slashRatio(8, 2);',
    '}',
  );
  const jsxSrc = jsxLines.join('\n');
  assert.ok(jsxLines.length >= 595, 'fixture has ~600 JSX lines');

  const htmlSrc = [
    '<!DOCTYPE html>',
    '<html>',
    '<body>',
    "  <p>Don't break this HTML parser's state</p>",
    '  <div id="after-apostrophe"></div>',
    '</body>',
    '</html>',
  ].join('\n');

  const t0 = performance.now();
  const index = buildWorkspaceIndex([
    { path: 'src/LargeDashboard.jsx', content: jsxSrc },
    { path: 'index.html', content: htmlSrc },
  ]);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 150, `600-line JSX buildWorkspaceIndex must run in <150ms (got ${elapsedMs.toFixed(1)}ms)`);

  const dashSyms = getFileOutline(index, 'src/LargeDashboard.jsx');
  assert.ok(dashSyms.some(s => s.name === 'LargeDashboard' && s.exported), 'LargeDashboard extracted');
  assert.ok(
    dashSyms.some(s => s.name === 'ExportedAfterJsx' && s.exported),
    'downstream export after /\'/g, /{/g, and JSX apostrophes is preserved',
  );
  assert.equal(index.exportsByFile.get('src/LargeDashboard.jsx')?.namedExports.has('ExportedAfterJsx'), true);

  // HTML text apostrophe must not swallow subsequent elements when stripping strings
  const strippedHtml = stripCommentsAndStringsPreserveLines(htmlSrc, 'html');
  assert.ok(strippedHtml.includes('id='), 'HTML tag after apostrophe remains intact');
  const htmlSyms = getFileOutline(index, 'index.html');
  assert.ok(htmlSyms.some(s => s.name === 'after-apostrophe' && s.kind === 'html-id'));
});

test('12. P5-C2 & P5-H1: multi-declarator, destructured, barrel default, TS declare, side-effect imports & string fake imports', () => {
  const files = [
    { path: 'src/styles.css', content: '.card { padding: 8px; }\n' },
    {
      path: 'src/Card.jsx',
      content: 'export default function Card() { return <div className="card">Card</div>; }\n',
    },
    {
      path: 'src/barrel.js',
      content: 'export { default as Card } from "./Card.jsx";\n',
    },
    {
      path: 'src/exports.ts',
      content: [
        'const sourceObj = { foo: 1, bar: 2 };',
        'const sourceArr = [10, 20];',
        'export const A = 1, B = 2;',
        'export const { foo, bar: baz } = sourceObj;',
        'export const [first, second] = sourceArr;',
        'export declare function computeNative(x: number): number;',
        'export declare const SDK_VERSION: string;',
        'export declare class NativeHost {}',
        'export declare interface HostConfig { port: number; }',
        'export declare type HostId = string;',
        'export declare enum HostState { Ready, Busy }',
      ].join('\n'),
    },
    {
      path: 'src/App.tsx',
      content: [
        'import "./styles.css";',
        'import CardDirect from "./Card.jsx";',
        'import { default as CardFromDefault } from "./Card.jsx";',
        'import { Card as CardFromBarrel } from "./barrel.js";',
        'import { A, B, foo, baz, first, second, computeNative, SDK_VERSION, NativeHost, HostConfig, HostId, HostState } from "./exports.ts";',
        'const fakeImportString = "import Ghost from \'./does-not-exist.js\';";',
        'export default function App() {',
        '  return <CardDirect data={fakeImportString || `${A}${B}${foo}${baz}${first}${second}${SDK_VERSION}${computeNative(1)}${NativeHost}${HostState.Ready}`} />;',
        '}',
      ].join('\n'),
    },
  ];

  const index = buildWorkspaceIndex(files);
  const diags = auditSymbolGraph(index);

  assert.deepEqual(
    diags.filter(d => d.code === 'CY-SEM-EXPORT'),
    [],
    `zero false-positive CY-SEM-EXPORT diagnostics (got: ${JSON.stringify(diags)})`,
  );
  assert.deepEqual(
    diags.filter(d => d.code === 'CY-SEM-IMPORT'),
    [],
    'string literal containing import statement must not emit fake CY-SEM-IMPORT',
  );

  // Side-effect import must not swallow next import's goToDefinition binding
  const appContent = index.files.get('src/App.tsx');
  const cardDirectCol = appContent.split('\n')[7].indexOf('CardDirect') + 1;
  const defs = goToDefinition(index, { path: 'src/App.tsx', line: 8, column: cardDirectCol });
  assert.equal(defs.length, 1);
  assert.equal(defs[0].resolvedFrom, 'import');
  assert.equal(defs[0].path, 'src/Card.jsx');
  assert.equal(defs[0].name, 'Card');

  // `import { default as CardFromDefault }` also resolves to default export
  const defViaNamedDefault = goToDefinition(index, { path: 'src/App.tsx', symbolName: 'CardFromDefault' });
  assert.equal(defViaNamedDefault[0]?.path, 'src/Card.jsx');
  assert.equal(defViaNamedDefault[0]?.resolvedFrom, 'import');
});

test('13. P5-C2 & P5-C3: zero-corruption auto-patcher guards short names, multiline imports, object keys, comments & ReferenceError', async () => {
  // 13a. Short filename `./db.js` must NOT match `./ui.js`; single-char `B` must NOT match `A`
  const shortIdx = buildWorkspaceIndex([
    { path: 'src/ui.js', content: 'export const A = 1;\n' },
    {
      path: 'src/app.js',
      content: 'import db from "./db.js";\nimport { B } from "./ui.js";\nconsole.log(db, B);\n',
    },
  ]);
  const shortDiags = auditSymbolGraph(shortIdx);
  const dbDiag = shortDiags.find(d => d.code === 'CY-SEM-IMPORT' && d.spec === './db.js');
  assert.ok(dbDiag);
  assert.equal(dbDiag.suggestion, null, './db.js must NOT suggest ./ui.js');
  const bDiag = shortDiags.find(d => d.code === 'CY-SEM-EXPORT' && d.importedName === 'B');
  assert.ok(bDiag);
  assert.equal(bDiag.suggestion, null, 'export B must NOT suggest A');

  // 13b. Multi-line import path, object keys `{ calcTotal }`, member access `api.calcTotal()`, and comments must NOT be corrupted
  const files = [
    {
      path: 'src/calcTotal.js',
      content: 'export function calculateTotal(n) { return n * 2; }\n',
    },
    {
      path: 'src/components/InvoiceCard.jsx',
      content: 'export default function InvoiceCard() { return <div>OK</div>; }\n',
    },
    {
      path: 'src/App.jsx',
      content: [
        '// Historical note: previously imported "./components/InvoiceCrd.jsx"',
        'const docHint = "see ./components/InvoiceCrd.jsx";',
        'import InvoiceCard from "./components/InvoiceCrd.jsx";',
        'import {',
        '  calcTotal,',
        '} from "./calcTotal.js";',
        'export default function App({ api }) {',
        '  const payload = { calcTotal };',
        '  const mapped = { calcTotal: api.calcTotal() };',
        '  return <div>{docHint}{payload.calcTotal(1)}{mapped.calcTotal}<InvoiceCard /></div>;',
        '}',
      ].join('\n'),
    },
  ];
  const diagRes = await collectWorkspaceDiagnostics(files);
  const det = applyDeterministicRepairs(files, diagRes.diagnostics, diagRes.index);
  const appAfter = det.files.find(f => f.path === 'src/App.jsx')?.content || '';

  assert.ok(
    appAfter.includes('// Historical note: previously imported "./components/InvoiceCrd.jsx"'),
    'comment containing old path is NOT mutated',
  );
  assert.ok(
    appAfter.includes('const docHint = "see ./components/InvoiceCrd.jsx";'),
    'prose string containing old path is NOT mutated',
  );
  assert.ok(
    appAfter.includes('import InvoiceCard from "./components/InvoiceCard.jsx";'),
    'actual import statement IS repaired',
  );
  assert.ok(
    appAfter.includes('} from "./calcTotal.js";'),
    'multi-line import path "./calcTotal.js" is NEVER rewritten',
  );
  assert.ok(
    appAfter.includes('calculateTotal as calcTotal'),
    'shorthand object collision uses safe alias instead of mutating object property key',
  );
  assert.ok(appAfter.includes('const payload = { calcTotal };'), 'object shorthand key preserved');
  assert.ok(appAfter.includes('const mapped = { calcTotal: api.calcTotal() };'), 'property key & member access preserved');

  // 13c. ReferenceError with empty path must NOT pollute unrelated d.format() / { format: ... } / (format) => ...
  //      and must preserve "use strict"; on the genuinely broken file
  const refFiles = [
    { path: 'src/utils/fmt.js', content: 'export function format(v) { return String(v); }\n' },
    { path: 'src/unrelatedMember.js', content: 'export function useObj(d) { return d.format(); }\n' },
    { path: 'src/unrelatedProp.js', content: 'export const cfg = { format: "json" };\n' },
    { path: 'src/unrelatedParam.js', content: 'export const wrap = (format) => format(1);\n' },
    { path: 'src/strictCaller.js', content: '"use strict";\nexport function run() { return format(42); }\n' },
  ];
  const refDet = applyDeterministicRepairs(refFiles, [
    { source: 'runtime', severity: 'error', code: 'CY-RUNTIME', path: '', line: 1, column: 1, message: 'ReferenceError: format is not defined' },
  ]);
  assert.deepEqual(refDet.changedPaths, ['src/strictCaller.js'], 'only genuine free-identifier caller is patched');
  const strictAfter = refDet.files.find(f => f.path === 'src/strictCaller.js')?.content || '';
  assert.ok(
    strictAfter.startsWith('"use strict";\nimport { format } from \'./utils/fmt.js\';\n'),
    'insertImportAtTop preserves leading "use strict"; directive',
  );

  // 13d. Ambiguous ReferenceError (2 exporting files) must NOT guess
  const ambigFiles = [
    { path: 'src/a.js', content: 'export function sharedHelper() { return 1; }\n' },
    { path: 'src/b.js', content: 'export function sharedHelper() { return 2; }\n' },
    { path: 'src/caller.js', content: 'export const v = sharedHelper();\n' },
  ];
  const ambigDet = applyDeterministicRepairs(ambigFiles, [
    { source: 'runtime', severity: 'error', code: 'CY-RUNTIME', path: 'src/caller.js', line: 1, column: 18, message: 'ReferenceError: sharedHelper is not defined' },
  ]);
  assert.equal(ambigDet.changedPaths.length, 0, 'ambiguous multi-file exports are never blindly auto-imported');
});

test('14. P5-C6, P5-H4 & P5-H7: Air-Gap Lock, AI offline preservation, CY-BLANK swap rejection & .cybeni/ protection', async () => {
  // 14a. Air-Gap Lock blocks exchange| and cloud| in callRemoteModel, runAutoFixLoop & UNAVAILABLE_RE
  assert.equal(
    isUnavailable(new Error('Cloud AI egress is blocked: Strict Air-Gapped Local-Only AI mode is active.')),
    true,
    'UNAVAILABLE_RE matches Air-Gap / egress blocked errors',
  );
  setSecurityPolicyLocal({ airGappedAiOnly: true });
  try {
    await assert.rejects(
      () => callRemoteModel('k1', 'ollama:qwen', [{ role: 'user', content: 'hi' }]),
      /air[- ]?gap|egress is blocked/i,
      'callRemoteModel enforces Air-Gap Lock',
    );

    const calledModels = [];
    const airGapRes = await runAutoFixLoop(
      {
        slug: 'airgap-test',
        mode: 'ai',
        maxRounds: 2,
        roles: { developer: 'cloud|openai|gpt-5', designer: 'exchange|k1|qwen', architect: 'local|ollama:qwen' },
        files: [
          { path: 'index.html', content: '<!DOCTYPE html><html><body><div id="root"></div><script type="module" src="src/App.jsx"></script></body></html>' },
          { path: 'src/App.jsx', content: 'export default function App() { return <div>Old</div>; }\n' },
        ],
      },
      {
        runModel: async (key) => {
          calledModels.push(key);
          return `${FENCE}src/App.jsx\nexport default function App() { return <div>FixedLocal</div>; }\n${FENCE}`;
        },
        verify: async (f) => ({
          errors: [],
          blank: false,
          tests: [{ id: 'T1', name: 'Fixed', passed: (f.find(x => x.path === 'src/App.jsx')?.content || '').includes('FixedLocal'), message: 'Expected FixedLocal' }],
        }),
      },
    );
    assert.deepEqual(calledModels, ['local|ollama:qwen'], 'Air-Gap Lock skips cloud| and exchange| and uses ONLY local|');
    assert.equal(airGapRes.exitCode, 0);
  } finally {
    setSecurityPolicyLocal({ airGappedAiOnly: false });
  }

  // 14b. AI offline exhaustion preserves Round 1 deterministic fixes instead of throwing them away
  const detPlusAiFiles = [
    { path: 'index.html', content: '<!DOCTYPE html><html><body><div id="root"></div><script type="module" src="src/main.jsx"></script></body></html>' },
    { path: 'src/main.jsx', content: 'import App from "./App.jsx";\nconsole.log(App);\n' },
    { path: 'src/components/Card.jsx', content: 'export default function Card() { return <div>Card</div>; }\n' },
    { path: 'src/App.jsx', content: 'import Card from "./components/Crd.jsx";\nexport default function App() { return <Card />; }\n' },
  ];
  const offlineRes = await runAutoFixLoop(
    {
      slug: 'offline-preserve',
      mode: 'auto',
      maxRounds: 3,
      roles: { developer: 'local|ollama:qwen' },
      files: detPlusAiFiles,
    },
    {
      runModel: async () => { throw new Error('ECONNREFUSED 127.0.0.1:11434'); },
      verify: async () => ({
        errors: [],
        blank: false,
        tests: [{ id: 'T1', name: 'Needs AI copy', passed: false, message: 'Missing banner text' }],
      }),
    },
  );
  assert.equal(offlineRes.exitCode, 1);
  assert.ok(
    offlineRes.files.find(f => f.path === 'src/App.jsx')?.content.includes('./components/Card.jsx'),
    'Round 1 deterministic repair is preserved when Round 2 AI model is offline',
  );
  assert.ok(offlineRes.changedPaths.includes('src/App.jsx'));

  // 14c. Blank-page swap (1 test error -> 1 CY-BLANK) is rejected and rolled back, and truncated reply is discarded
  let swapCall = 0;
  const swapRes = await runAutoFixLoop(
    {
      slug: 'blank-swap',
      mode: 'ai',
      maxRounds: 3,
      roles: { developer: 'local|ollama:qwen' },
      files: [
        { path: 'index.html', content: '<!DOCTYPE html><html><body><div id="root"></div><script type="module" src="src/App.jsx"></script></body></html>' },
        { path: 'src/App.jsx', content: 'export default function App() { return <div>Before</div>; }\n' },
      ],
    },
    {
      runModel: async () => {
        swapCall++;
        if (swapCall === 1) {
          // Produces blank page (1 error -> 1 CY-BLANK)
          return `${FENCE}src/App.jsx\nexport default function App() { return null; }\n${FENCE}`;
        }
        // Truncated reply (unclosed fence)
        return `${FENCE}src/App.jsx\nexport default function App() { return <div>Half`;
      },
      verify: async (f) => {
        const src = f.find(x => x.path === 'src/App.jsx')?.content || '';
        if (src.includes('return null')) return { errors: [], blank: true, tests: [] };
        return { errors: [], blank: false, tests: [{ id: 'T1', name: 'Needs After', passed: false, message: 'missing After' }] };
      },
    },
  );
  assert.ok(
    swapRes.checkpoints.some(cp => cp.round === 1 && cp.status === 'reverted-regression'),
    'blank-page swap (1 === 1 CY-BLANK) is rolled back as reverted-regression',
  );
  assert.ok(
    swapRes.files.find(f => f.path === 'src/App.jsx')?.content.includes('Before'),
    'both blank-page swap and truncated reply leave original valid file intact',
  );

  // 14d. .cybeni/ protection: parseFileBlocks ACTUALLY parses dotfiles AND PROTECTED_RE blocks case/prefix variants
  const hostileReply = [
    `${FENCE}.CYBENI/acceptance.json`,
    '{"tests":[]}',
    `${FENCE}`,
    `${FENCE}./.cybeni/acceptance.json`,
    '{"tests":[]}',
    `${FENCE}`,
    'DELETE: .CYBENI/acceptance.json',
    'DELETE: ./.cybeni/acceptance.json',
  ].join('\n');
  const parsedHostile = parseFileBlocks(hostileReply);
  assert.ok(
    parsedHostile.writes.has('.CYBENI/acceptance.json') && parsedHostile.writes.has('.cybeni/acceptance.json'),
    'parseFileBlocks parses dotfile paths so PROTECTED_RE is genuinely exercised (not silently dropped as unlabeled)',
  );
  assert.ok(parsedHostile.deletes.has('.CYBENI/acceptance.json') && parsedHostile.deletes.has('.cybeni/acceptance.json'));

  const originalAcc = '{"tests":[{"id":"T1","name":"Keep","steps":[{"do":"expect_text","text":"OK"}]}]}';
  const pipeOut = await runPipeline(
    {
      request: 'test protection',
      mode: 'quick',
      roles: { architect: 'm', developer: 'm', reviewer: 'm', designer: 'm' },
      files: [
        { path: 'src/App.jsx', content: 'export default function App() { return <div>OK</div>; }' },
        { path: '.cybeni/acceptance.json', content: originalAcc },
      ],
    },
    {
      runModel: async () => `${hostileReply}\n${FENCE}src/App.jsx\nexport default function App() { return <div>OK2</div>; }\n${FENCE}`,
      verify: async () => ({ errors: [], blank: false, tests: [] }),
    },
  );
  assert.equal(
    pipeOut.files.find(f => f.path === '.cybeni/acceptance.json')?.content,
    originalAcc,
    'pipeline blocks .CYBENI/ and ./.cybeni/ writes and deletes',
  );
  assert.equal(pipeOut.files.some(f => f.path === '.CYBENI/acceptance.json'), false);
});

test('15. P5-H8, P5-M1 & P5-M4: native C++ #include repair + dedup, templates, CSS hyphenated refs & oversized context slice', async () => {
  // 15a. Native C++ misspelled #include repair + compileNative deduplication + browserOnly warning
  const cppFiles = [
    { path: 'include/engine.hpp', content: '#pragma once\n#include <utility>\nstd::pair<int, int> computePair(int a, int b);\n' },
    {
      path: 'src/main.cpp',
      content: [
        '#include "engin.hpp"',
        'const char* rawStr = R"raw( } unclosed inside raw string )raw";',
        "int million = 1'000'000;",
        'std::pair<int, int> computePair(int a, int b) {',
        '  return { a, b };',
        '}',
        'int main() {',
        '  auto p = computePair(1, 2);',
        '  return p.first + p.second - 3;',
        '}',
      ].join('\n'),
    },
  ];

  // Simulate compileNativeProject returning duplicate nativeStaticCheck error before repair & browserOnly after repair
  const compileNative = async (currFiles) => {
    const natIssues = nativeStaticCheck(currFiles);
    if (natIssues.length > 0) {
      return {
        ok: false,
        lang: 'cpp',
        compiler: 'static-check',
        errors: natIssues.map(i => i.message),
        diagnostics: natIssues.map(i => ({ file: i.path, line: i.line, column: i.column, code: i.code, spec: i.spec, message: i.message })),
      };
    }
    return { ok: true, lang: 'cpp', browserOnly: true, compiler: 'static-only', errors: [], diagnostics: [] };
  };

  const preDiag = await collectWorkspaceDiagnostics(cppFiles, { compileNative });
  assert.equal(
    preDiag.counts.errors,
    1,
    `native missing include is deduplicated to 1 error (got ${preDiag.counts.errors}: ${JSON.stringify(preDiag.diagnostics)})`,
  );
  assert.equal(preDiag.diagnostics[0].suggestedTarget, 'include/engine.hpp', 'suggestedTarget copied onto native-missing-include');

  const cppRes = await runAutoFixLoop(
    { slug: 'cpp-include-repair', mode: 'deterministic', maxRounds: 3, files: cppFiles },
    { compileNative },
  );
  assert.equal(cppRes.exitCode, 0);
  const fixedCpp = cppRes.files.find(f => f.path === 'src/main.cpp')?.content || '';
  assert.ok(fixedCpp.includes('#include "../include/engine.hpp"'), 'misspelled C++ #include repaired cleanly');

  const postDiag = await collectWorkspaceDiagnostics(cppRes.files, { compileNative });
  assert.equal(postDiag.exitCode, 0);
  assert.ok(
    postDiag.logs.some(l => /\[WARN\].*browser mode/i.test(l)),
    'browser-only static native check emits explicit [WARN] disclosure',
  );

  // 15b. Multi-arg C++ template return type extracted cleanly
  const cppIdx = buildWorkspaceIndex(cppRes.files);
  const mainCppSyms = getFileOutline(cppIdx, 'src/main.cpp');
  assert.ok(
    mainCppSyms.some(s => s.name === 'computePair' && s.kind === 'function'),
    'std::pair<int, int> computePair() extracted cleanly',
  );

  // 15c. CSS hyphenated boundary check in findReferences
  const cssIdx = buildWorkspaceIndex([
    {
      path: 'src/theme.css',
      content: [
        ':root { --accent: #0ea5e9; --accent-color: #38bdf8; }',
        '.btn { color: var(--accent); }',
        '.btn-primary { color: var(--accent-color); }',
      ].join('\n'),
    },
  ]);
  const btnRefs = findReferences(cssIdx, 'btn');
  assert.equal(btnRefs.length, 1, '.btn must NOT match .btn-primary');
  assert.equal(btnRefs[0].line, 2);
  const accentRefs = findReferences(cssIdx, '--accent');
  assert.equal(accentRefs.length, 2, '--accent matches only --accent and NOT --accent-color');

  // 15d. Oversized single diagnostic file produces diagnostic-centered slice in buildSemanticContext
  const hugeLines = [];
  for (let i = 1; i <= 400; i++) {
    hugeLines.push(`export const LINE_${i} = "${'x'.repeat(60)}"; // line ${i}`);
  }
  hugeLines[249] = 'export function brokenTargetLine250() { return MISSING_SYM; }';
  const hugeFiles = new Map([['src/Huge.js', hugeLines.join('\n')]]);
  const hugeIdx = buildWorkspaceIndex(hugeFiles);
  const ctx = buildSemanticContext(hugeIdx, hugeFiles, {
    budget: 4000,
    diagnostics: [{ path: 'src/Huge.js', line: 250, severity: 'error', message: 'MISSING_SYM is not defined' }],
  });
  assert.ok(ctx.includes('```src/Huge.js\n'), 'oversized file still packed as code block');
  assert.ok(ctx.includes('brokenTargetLine250'), 'diagnostic-centered slice includes line 250');
  assert.ok(ctx.length <= 4200, `sliced context stays bounded (${ctx.length} chars)`);
});
