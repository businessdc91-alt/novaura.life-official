import test from 'node:test';
import assert from 'node:assert/strict';
import { torCloudWarning, makeTorBeforeCloud, resetTorCloudConsent } from '../../src/services/tor/torAiGuard.js';

test('the warning copy is exact', () => {
  assert.equal(
    torCloudWarning('Gemini'),
    "This sends the page address and text to Gemini over your normal connection, not Tor. Gemini will see what you're reading.",
  );
});

test('dont ask again lasts for the session', async () => {
  resetTorCloudConsent();
  let asked = 0;
  const before = makeTorBeforeCloud(async () => { asked += 1; return { send: true, dontAskAgain: true }; });
  assert.equal(await before('Gemini'), true);
  assert.equal(await before('OpenRouter'), true);
  assert.equal(asked, 1);
  resetTorCloudConsent();
  assert.equal(await before('Gemini'), true);
  assert.equal(asked, 2);
  resetTorCloudConsent();
});

test('declining is not remembered', async () => {
  resetTorCloudConsent();
  let asked = 0;
  const before = makeTorBeforeCloud(async () => { asked += 1; return { send: false, dontAskAgain: true }; });
  assert.equal(await before('Gemini'), false);
  assert.equal(await before('Gemini'), false);
  assert.equal(asked, 2);
  resetTorCloudConsent();
});
