// The Chain Weaver's intent router. Chat sends every message here before Aura
// answers, so ordinary conversation must match nothing and run nothing; only a
// clear command starts a chain. Terminal `chain intent` and the Weaver window are
// explicit, and keep their briefing fallback. Existing installs get chains added
// to DEFAULT_CHAINS later (the autonomous venture chain) without losing edits.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const rows = new Map();
const workflowChains = {
  rows,
  toArray: async () => [...rows.values()].map(r => structuredClone(r)),
  get: async (id) => (rows.has(id) ? structuredClone(rows.get(id)) : undefined),
  put: async (r) => { rows.set(r.id, structuredClone(r)); return r.id; },
};
const db = { workflow_chains: workflowChains, chain_executions: { put: async () => {}, toArray: async () => [] } };
const src = (p) => new URL(`../../src/${p}`, import.meta.url).href;
mock.module(src('database/sovereignDatabase.js'), { defaultExport: db, namedExports: { db } });
mock.module(src('kernel/IPCBus.js'), { namedExports: { ipc: { on: () => {}, emit: () => {} } } });
mock.module(src('services/sovereignRagService.js'), { namedExports: { sovereignRag: {} } });
mock.module(src('services/nativeService.js'), { namedExports: { cleanSystemTempCache: async () => ({}) } });
mock.module(src('services/dualInferenceService.js'), { namedExports: { dualInferenceService: {} } });

const { matchIntent, default: ChainLogicWeaverService } = await import(src('services/chainLogicWeaverService.js'));

const VENTURE = 'chain_autonomous_venture';

test('chat: ordinary conversation matches no chain', () => {
  for (const msg of [
    'Is the launch party still on Friday?',
    'what brand is my graphics card',
    'can you clean up this paragraph for me',
    'tell me about the lore of Aura',
    'how do I start a franchise?',
    'I want to launch my career in music',
    'hello Aura',
  ]) {
    assert.equal(matchIntent(msg, { strict: true }), null, msg);
  }
});

test('chat: a clear launch command matches the venture chain', () => {
  for (const msg of [
    'Launch a cyberpunk collector trading card brand',
    'please start a venture selling enamel pins',
    'Aura, create a streetwear merch brand called Ember Tide',
  ]) {
    assert.equal(matchIntent(msg, { strict: true }), VENTURE, msg);
  }
});

test('chat: clear commands still reach the other chains', () => {
  assert.equal(matchIntent('ingest the lore document', { strict: true }), 'chain_doc_ingest');
  assert.equal(matchIntent('purge the cache', { strict: true }), 'chain_storage_sentinel');
  assert.equal(matchIntent('handshake with the new mesh peer', { strict: true }), 'chain_peer_handshake');
  assert.equal(matchIntent('give me my morning briefing', { strict: true }), 'chain_daily_briefing');
});

test('explicit dispatch: a bare "launch" is not a venture', () => {
  assert.equal(matchIntent('launch the lore document ingest'), 'chain_doc_ingest');
  assert.equal(matchIntent('launch a trading card brand'), VENTURE);
  assert.equal(matchIntent('start a franchise'), VENTURE);
});

async function service() {
  const svc = new ChainLogicWeaverService();
  await svc.ready;
  return svc;
}

test('chat dispatch with no match runs nothing', async () => {
  rows.clear();
  const svc = await service();
  const ran = [];
  svc.executeChain = async (id) => { ran.push(id); return { success: true, execution: { chainId: id } }; };
  const res = await svc.dispatchIntent('Is the launch party still on Friday?', { strict: true, fallback: false });
  assert.deepEqual(ran, []);
  assert.equal(res.matched, false);
});

test('chat dispatch with a match runs that chain and says so', async () => {
  rows.clear();
  const svc = await service();
  const ran = [];
  svc.executeChain = async (id) => { ran.push(id); return { success: true, execution: { chainId: id } }; };
  const res = await svc.dispatchIntent('Launch a cyberpunk collector trading card brand', { strict: true, fallback: false });
  assert.deepEqual(ran, [VENTURE]);
  assert.equal(res.matched, true);
  assert.equal(res.chainId, VENTURE);
  assert.ok(res.chainName);
  assert.equal(res.execution.chainId, VENTURE);
});

test('explicit dispatch with no match keeps the briefing fallback', async () => {
  rows.clear();
  const svc = await service();
  const ran = [];
  svc.executeChain = async (id) => { ran.push(id); return { success: true, execution: { chainId: id } }; };
  const res = await svc.dispatchIntent('something unrelated');
  assert.deepEqual(ran, ['chain_daily_briefing']);
  assert.equal(res.matched, false);
  assert.equal(res.execution.chainId, 'chain_daily_briefing');
});

test('an existing install gets newly added default chains, keeping its own edits', async () => {
  rows.clear();
  const old = ['chain_doc_ingest', 'chain_storage_sentinel', 'chain_peer_handshake', 'chain_daily_briefing'];
  for (const id of old) rows.set(id, { id, name: `edited ${id}`, isActive: false, nodes: [], edges: [] });
  const svc = await service();
  assert.ok(rows.has(VENTURE), 'venture chain added to the table');
  assert.ok(svc._chains.some(c => c.id === VENTURE), 'venture chain loaded');
  for (const id of old) assert.equal(rows.get(id).name, `edited ${id}`, `${id} keeps its edits`);
  assert.equal(svc._chains.length, old.length + 1);
});
