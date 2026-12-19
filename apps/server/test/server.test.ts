import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCallback, parseAgyModels } from '../src/antigravity/agy.js';
import { isAllowedRedirectUri } from '../src/auth/device.js';
import { decrypt, encrypt, keyringFromKey } from '../src/crypto.js';
import {
  DEFAULT_ACCOUNT_SETTINGS,
  DEFAULT_DEVICE_SETTINGS,
  normalizeAccountSettings,
  normalizeDeviceSettings,
  parseSettingsJson,
} from '../src/settings.js';

test('AES-GCM envelope roundtrips and rejects wrong AAD', async () => {
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  const b64Key = btoa(String.fromCharCode(...rawKey));
  const ring = keyringFromKey(b64Key);

  const { value } = await encrypt(ring, 'super-secret-token', 'user-secret|u1|BOAT_API_KEY');
  const plain = await decrypt(ring, value, 'user-secret|u1|BOAT_API_KEY');
  assert.equal(plain, 'super-secret-token');

  await assert.rejects(() => decrypt(ring, value, 'user-secret|u2|BOAT_API_KEY'));
});

test('parseAgyModels parses piped agy models output', () => {
  const parsed = parseAgyModels('gemini-4-neon-high\tGemini Neon (High)\ngemini-4-hydrogen-low  Gemini Hydrogen (Low)\n');
  assert.deepEqual(parsed, [
    { model: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
    { model: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
  ]);
});

test('checkCallback validates both HTTPS bare codes and localhost redirects', () => {
  const httpsConsent =
    'https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc123';
  assert.equal(checkCallback(httpsConsent, '4/0AX4XfWh_valid_code_12345'), '4/0AX4XfWh_valid_code_12345');

  const localConsent =
    'https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A40185%2Fauth%2Fcallback&state=xyz';
  assert.equal(
    checkCallback(localConsent, 'http://localhost:40185/auth/callback?code=hello&state=xyz'),
    'http://localhost:40185/auth/callback?code=hello&state=xyz',
  );
  assert.throws(() => checkCallback(localConsent, 'http://localhost:40185/auth/callback?code=hello&state=wrong'));
});

test('isAllowedRedirectUri only allows loopback and eevee://', () => {
  assert.equal(isAllowedRedirectUri('eevee://auth/callback'), true);
  assert.equal(isAllowedRedirectUri('http://127.0.0.1:43210/cb'), true);
  assert.equal(isAllowedRedirectUri('https://evil.example.com/cb'), false);
});

test('normalizeAccountSettings validates and clamps values', () => {
  assert.deepEqual(normalizeAccountSettings(undefined), DEFAULT_ACCOUNT_SETTINGS);
  assert.deepEqual(
    normalizeAccountSettings({
      model: 'gemini-live-1',
      voice: 'Aoede',
      thinkingLevel: 'high',
      idleTimeoutMs: 45_000,
    }),
    {
      model: 'gemini-live-1',
      voice: 'Aoede',
      thinkingLevel: 'high',
      idleTimeoutMs: 45_000,
    },
  );
  assert.deepEqual(
    normalizeAccountSettings({
      model: 'invalid-model',
      voice: 'UnknownVoice',
      thinkingLevel: 'extreme',
      idleTimeoutMs: 500,
    }),
    {
      model: 'gemini-live-duplex-1',
      voice: 'Fola',
      thinkingLevel: 'medium',
      idleTimeoutMs: 10_000,
    },
  );
});

test('normalizeDeviceSettings validates and clamps per-device overrides', () => {
  assert.deepEqual(normalizeDeviceSettings(undefined), DEFAULT_DEVICE_SETTINGS);
  assert.deepEqual(
    normalizeDeviceSettings({
      wakeWordEnabled: false,
      wakeSensitivity: 0.75,
      soundEffects: false,
    }),
    {
      wakeWordEnabled: false,
      wakeSensitivity: 0.75,
      soundEffects: false,
    },
  );
  assert.deepEqual(
    normalizeDeviceSettings({
      wakeWordEnabled: 'yes',
      wakeSensitivity: 5,
      soundEffects: 1,
    }),
    {
      wakeWordEnabled: true,
      wakeSensitivity: 0.9,
      soundEffects: true,
    },
  );
  assert.deepEqual(parseSettingsJson('not json'), {});
  assert.deepEqual(parseSettingsJson('{"soundEffects":false}'), { soundEffects: false });
});
