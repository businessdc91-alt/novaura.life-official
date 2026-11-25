// beforeCloud: asked once per chat call, just before the first cloud provider.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

const providerChat = mock.fn(async () => 'cloud');
mock.module('../../src/services/cloudProviders.js', {
  namedExports: {
    PROVIDERS: [{ id: 'gemini', name: 'Gemini' }, { id: 'openrouter', name: 'OpenRouter' }],
    getProvider: (id) => [{ id: 'gemini', name: 'Gemini' }, { id: 'openrouter', name: 'OpenRouter' }].find(p => p.id === id),
    providerChat: (...a) => providerChat(...a),
  },
});
mock.module('../../src/database/sovereignDatabase.js', { namedExports: { db: {} } });
mock.module('../../src/services/reasoningConfig.js', {
  namedExports: {
    hydrateReasoningConfigFromDb: async () => {},
    resolveReasoningParams: () => ({ think: false, reasoningEffort: undefined }),
  },
});
mock.module('../../src/services/security/complianceService.js', {
  namedExports: { getSecurityPolicy: () => ({ airGappedAiOnly: false }) },
});
mock.module('../../src/services/sovereignRagService.js', {
  namedExports: { buildContinuityContext: async () => ({ contextString: '' }) },
});
mock.module('../../src/services/engines/builtinAi.js', {
  namedExports: { builtinStatus: async () => ({}), builtinChat: async () => 'builtin' },
});

const { AISubsystem } = await import('../../src/kernel/subsystems/AISubsystem.js');

function make(localReply) {
  const ai = new AISubsystem();
  ai._kernel = {
    localModel: {
      isReady: Boolean(localReply),
      hasModelsFor: () => Boolean(localReply),
      lastProbeAt: Date.now(),
      chat: async () => localReply,
    },
  };
  ai._apiKeys.gemini = 'k1';
  ai._apiKeys.openrouter = 'k2';
  return ai;
}
const msgs = [{ role: 'user', content: 'hi' }];
const opts = (extra) => ({ useRag: false, noCache: true, ...extra });

test('a local answer never asks', async () => {
  providerChat.mock.resetCalls();
  const beforeCloud = mock.fn(async () => true);
  const out = await make('local').chat(msgs, opts({ beforeCloud }));
  assert.equal(out, 'local');
  assert.equal(beforeCloud.mock.callCount(), 0);
});

test('declining stops before any cloud call', async () => {
  providerChat.mock.resetCalls();
  await assert.rejects(
    make(null).chat(msgs, opts({ beforeCloud: async () => false })),
    /CLOUD_DECLINED/,
  );
  assert.equal(providerChat.mock.callCount(), 0);
});

test('approving asks once per request', async () => {
  providerChat.mock.resetCalls();
  providerChat.mock.mockImplementationOnce(async () => { throw new Error('gemini down'); });
  const asked = [];
  const out = await make(null).chat(msgs, opts({ beforeCloud: async (name) => { asked.push(name); return true; } }));
  assert.deepEqual(asked, ['Gemini']);
  assert.equal(providerChat.mock.callCount(), 2);
  assert.equal(out, 'cloud');
});

test('without beforeCloud nothing changes', async () => {
  providerChat.mock.resetCalls();
  const out = await make(null).chat(msgs, opts());
  assert.equal(out, 'cloud');
  assert.equal(providerChat.mock.callCount(), 1);
});

test('a keyless cloud provider is never asked about', async () => {
  providerChat.mock.resetCalls();
  const ai = make(null);
  ai._apiKeys.gemini = '';
  ai._apiKeys.openrouter = '';
  const beforeCloud = mock.fn(async () => true);
  await assert.rejects(ai.chat(msgs, opts({ beforeCloud })), (err) => err.message !== 'CLOUD_DECLINED');
  assert.equal(beforeCloud.mock.callCount(), 0);
  assert.equal(providerChat.mock.callCount(), 0);
});

test('only keyed providers are asked about', async () => {
  providerChat.mock.resetCalls();
  const ai = make(null);
  ai._apiKeys.gemini = '';
  const asked = [];
  const out = await ai.chat(msgs, opts({ beforeCloud: async (n) => { asked.push(n); return true; } }));
  assert.deepEqual(asked, ['OpenRouter']);
  assert.equal(providerChat.mock.callCount(), 1);
  assert.equal(out, 'cloud');
});
