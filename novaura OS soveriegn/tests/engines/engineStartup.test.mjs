// Desktop start-up of the local AI engines (owner report, 2026-11-24: "CUDA out
// of memory" with "Process 2280 has 17179869184.00 GiB memory in use" lines).
// - The chat model loads first and the image warm-up after it, so the warm-up's
//   room check sees what the chat model really took (it fills the card).
// - A warm-up that still runs out of memory leaves the model for first use; it
//   is not an error.
// - PyTorch prints NVML's "not available" value (2^64-1 bytes) as a size on
//   Windows; those lines are dropped from messages.
// - A successful start posts no notification (the system bar shows the status).

import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const src = (p) => new URL(`../../src/${p}`, import.meta.url).href;

// The OOM text ComfyUI reported on the owner's PC.
const OOM = 'Generation failed: CUDA out of memory. Tried to allocate 26.00 MiB. GPU 0 has a total capacity of 24.00 GiB of which 11.47 GiB is free. '
  + 'Process 2280 has 17179869184.00 GiB memory in use. Process 9096 has 17179869184.00 GiB memory in use. '
  + 'Process 8860 has 17179869184.00 GiB memory in use. Of the allocated memory 9.10 GiB is allocated by PyTorch.';

const events = [];
const status = [];
let runWorkflowImpl = async () => [];
let roomForModel = true;
const comfy = {
  getEngineConfig: async () => ({ autoStart: true, installDir: 'C:/engine' }),
  installStatus: async () => ({ installed: true, running: false }),
  ensureComfyRunning: async () => { events.push('image engine start'); },
  applyStopOnExit: async () => {},
  runWorkflow: (...a) => runWorkflowImpl(...a),
  setEngineStatus: (s) => { status.push(s); },
  getEngineStatus: () => status.at(-1) || { message: '' },
  needsClassicLoading: async () => false,
  restartWithClassicLoading: async () => {},
  hasRoomFor: async () => roomForModel,
  modelLabel: () => 'Stable Diffusion XL 1.0',
};
mock.module(src('services/engines/comfyEngine.js'), { namedExports: comfy });
mock.module(src('services/engines/checkpoints.js'), { namedExports: { buildWarmupWorkflow: () => ({ warm: true }) } });
mock.module(src('services/engines/imageGen.js'), { namedExports: { pickImageModel: async () => 'sdxl.safetensors' } });

const { cleanEngineError } = await import(src('services/engines/mediaRoom.js'));
// A fresh copy per test: autostart runs once per launch.
let copy = 0;
const fresh = () => import(`${src('services/engines/engineAutostart.js')}?copy=${++copy}`);

beforeEach(() => {
  events.length = 0;
  status.length = 0;
  runWorkflowImpl = async () => [];
  roomForModel = true;
});

test('engine errors drop the impossible per-process sizes and keep the rest', () => {
  const clean = cleanEngineError(OOM);
  assert.ok(!clean.includes('17179869184'), clean);
  assert.ok(clean.includes('Tried to allocate 26.00 MiB'));
  assert.ok(clean.includes('11.47 GiB is free'));
  assert.ok(clean.includes('9.10 GiB is allocated by PyTorch'));
  // A real per-process size (Linux reports them) stays.
  assert.equal(cleanEngineError('Process 12 has 5.25 GiB memory in use.'), 'Process 12 has 5.25 GiB memory in use.');
});

test('a warm-up that runs out of memory waits for first use instead of failing', async () => {
  const { warmModel } = await fresh();
  runWorkflowImpl = async () => { throw new Error(OOM); };
  const loaded = await warmModel('sdxl.safetensors', { warm: true });
  assert.equal(loaded, false);
  const last = status.at(-1);
  assert.equal(last.phase, 'ready');
  assert.match(last.message, /loads on first use/);
});

test('a warm-up that fails another way still reports it, without the impossible sizes', async () => {
  const { warmModel } = await fresh();
  runWorkflowImpl = async () => { throw new Error(`Generation timed out. ${OOM.slice(OOM.indexOf('Process'))}`); };
  await assert.rejects(() => warmModel('sdxl.safetensors', { warm: true }), (err) => {
    assert.match(err.message, /did not load: Generation timed out/);
    assert.ok(!err.message.includes('17179869184'));
    return true;
  });
});

test('a successful start posts no notification', async () => {
  const { autostartEngine } = await fresh();
  const notes = [];
  await autostartEngine({ notify: (n) => notes.push(n) });
  assert.deepEqual(notes, []);
  assert.equal(status.at(-1).phase, 'ready');
});

test('a start whose warm-up ran out of memory posts no notification', async () => {
  const { autostartEngine } = await fresh();
  runWorkflowImpl = async () => { throw new Error(OOM); };
  const notes = [];
  await autostartEngine({ notify: (n) => notes.push(n) });
  assert.deepEqual(notes, []);
});

test('the chat model loads before the image engine starts', async () => {
  const { autostartLocalAi } = await fresh();
  await autostartLocalAi({
    notify: () => {},
    startChat: async () => {
      events.push('chat start');
      await new Promise(r => setTimeout(r, 20));
      events.push('chat model loaded');
    },
  });
  assert.deepEqual(events, ['chat start', 'chat model loaded', 'image engine start']);
});

test('the image engine still starts when the chat model fails', async () => {
  const { autostartLocalAi } = await fresh();
  await autostartLocalAi({ notify: () => {}, startChat: async () => { throw new Error('no chat'); } });
  assert.deepEqual(events, ['image engine start']);
});
