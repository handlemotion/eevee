import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkCallback, parseAgyModels } from '../src/antigravity/agy.js';
import { validateProfileImage } from '../src/auth/auth.js';
import { isAllowedRedirectUri } from '../src/auth/device.js';
import { decrypt, encrypt, keyringFromKey } from '../src/crypto.js';
import {
  buildOnePasswordTaskPrompt,
  normalizeApiOrigin,
  ONEPASSWORD_DEFAULT_API_ORIGIN,
  validateServiceAccountToken,
} from '../src/onepassword/helpers.js';
import {
  buildVaultPromptSection,
  freeVaultName,
  VAULT_TEMPLATES,
  vaultNameFrom,
  vaultRef,
  vaultRefs,
} from '../src/vault/types.js';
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

test('validateProfileImage accepts safe data URLs or null and rejects unsafe or oversized values', () => {
  assert.deepEqual(validateProfileImage(null), { ok: true, value: null });
  assert.deepEqual(validateProfileImage(''), { ok: true, value: null });

  const webp = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
  assert.deepEqual(validateProfileImage(webp), { ok: true, value: webp });

  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.deepEqual(validateProfileImage(png), { ok: true, value: png });

  assert.equal(validateProfileImage('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=').ok, false);
  assert.equal(validateProfileImage('https://example.com/avatar.png').ok, false);
  assert.equal(validateProfileImage(123).ok, false);
  assert.equal(validateProfileImage(`data:image/png;base64,${'A'.repeat(400_000)}`).ok, false);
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
      chatEngine: 'auto',
      taskEngine: 'auto',
      proactive: DEFAULT_ACCOUNT_SETTINGS.proactive,
    },
  );
  assert.deepEqual(
    normalizeAccountSettings({
      model: 'invalid-model',
      voice: 'UnknownVoice',
      thinkingLevel: 'extreme',
      idleTimeoutMs: 500,
      proactive: {
        enabled: false,
        maxDailyAlerts: 99,
        pollIntervalMinutes: 1,
        quietHoursStart: 25,
        quietHoursEnd: -2,
      },
    }),
    {
      model: 'gemini-live-duplex-1',
      voice: 'Fola',
      thinkingLevel: 'low',
      idleTimeoutMs: 10_000,
      chatEngine: 'auto',
      taskEngine: 'auto',
      proactive: {
        enabled: false,
        maxDailyAlerts: 20,
        pollIntervalMinutes: 5,
        quietHoursStart: -1,
        quietHoursEnd: -1,
        disabledConnectionIds: [],
      },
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

test('normalizeDeviceSettings validates discoveredTvs, localBridgePort, tvMac, and tvUdn', () => {
  const normalized = normalizeDeviceSettings({
    tvIp: '192.168.1.245',
    tvMac: '34-e6-e6-b-75-32',
    tvUdn: 'uuid:lg-tv-123',
    localBridgePort: 47821,
    discoveredTvs: [
      {
        name: 'Living Room TV',
        ip: '192.168.1.245',
        mac: '34:e6:e6:b:75:32',
        model: 'OLED65C3',
        udn: 'uuid:lg-tv-123',
        seenAt: 1700000000000,
      },
      // Duplicate IP should be ignored
      { name: 'Duplicate', ip: '192.168.1.245' },
      // Public IP should be dropped
      { name: 'Bad', ip: '8.8.8.8' },
    ],
  });

  assert.equal(normalized.tvMac, '34:E6:E6:0B:75:32');
  assert.equal(normalized.tvUdn, 'uuid:lg-tv-123');
  assert.equal(normalized.localBridgePort, 47821);
  assert.deepEqual(normalized.discoveredTvs, [
    {
      name: 'Living Room TV',
      ip: '192.168.1.245',
      mac: '34:E6:E6:0B:75:32',
      model: 'OLED65C3',
      udn: 'uuid:lg-tv-123',
      seenAt: 1700000000000,
    },
  ]);

  const badPort = normalizeDeviceSettings({ localBridgePort: 80 }, normalized);
  assert.equal(badPort.localBridgePort, 47821);
});

test('1Password helpers validate service account tokens, API origins, and task prompts', () => {
  const validToken = 'ops_eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9_valid_token';
  assert.equal(validateServiceAccountToken(`  ${validToken}  `), validToken);
  assert.throws(() => validateServiceAccountToken(''), /Enter a 1Password Service Account token/);
  assert.throws(() => validateServiceAccountToken('not-an-ops-token'), /start with ops_/);
  assert.throws(() => validateServiceAccountToken('ops_short'), /start with ops_/);

  assert.equal(
    normalizeApiOrigin('https://api.1password.com', ONEPASSWORD_DEFAULT_API_ORIGIN),
    'https://api.1password.com',
  );
  assert.equal(
    normalizeApiOrigin('https://api.1password.eu/v1', ONEPASSWORD_DEFAULT_API_ORIGIN),
    'https://api.1password.eu',
  );
  assert.equal(
    normalizeApiOrigin('https://evil.example.com', ONEPASSWORD_DEFAULT_API_ORIGIN),
    ONEPASSWORD_DEFAULT_API_ORIGIN,
  );
  assert.equal(
    normalizeApiOrigin('http://api.1password.com', ONEPASSWORD_DEFAULT_API_ORIGIN),
    ONEPASSWORD_DEFAULT_API_ORIGIN,
  );

  assert.equal(buildOnePasswordTaskPrompt('Book a flight', undefined), 'Book a flight');
  const saPrompt = buildOnePasswordTaskPrompt('Book a flight', {
    mode: 'service_account',
    serviceAccountToken: validToken,
  });
  assert.match(saPrompt, /OP_SERVICE_ACCOUNT_TOKEN/);
  assert.match(saPrompt, /op item list/);
  assert.doesNotMatch(saPrompt, new RegExp(validToken));

  const aaPrompt = buildOnePasswordTaskPrompt('Book a flight', {
    mode: 'agentic_autofill',
    accessToken: 'op_o_u_secret',
    integrationKey: 'ops_key_secret',
    apiOrigin: ONEPASSWORD_DEFAULT_API_ORIGIN,
  });
  assert.match(aaPrompt, /ONEPASSWORD_ACCESS_TOKEN/);
  assert.match(aaPrompt, /fillCredential/);
  assert.doesNotMatch(aaPrompt, /op_o_u_secret/);
  assert.doesNotMatch(aaPrompt, /ops_key_secret/);
});

test('Vault helpers derive names, refs, and metadata-only task prompt sections', () => {
  assert.equal(vaultNameFrom('Stripe (live) login'), 'stripe_live_login');
  assert.equal(vaultNameFrom('123 Bank'), 'item_123_bank');
  assert.equal(freeVaultName('stripe', new Set(['stripe', 'stripe_2'])), 'stripe_3');
  assert.equal(vaultRef('openai', 'value', 'secret'), 'openai');
  assert.equal(vaultRef('stripe', 'password', 'login'), 'stripe_password');
  assert.deepEqual(
    vaultRefs({ name: 'visa', kind: 'card', fields: VAULT_TEMPLATES.card }),
    ['visa_holder', 'visa_number', 'visa_expiry', 'visa_cvc'],
  );

  assert.equal(buildVaultPromptSection([]), '');
  const prompt = buildVaultPromptSection([
    { name: 'stripe_login', title: 'Stripe', kind: 'login', url: 'https://dashboard.stripe.com/login' },
    { name: 'personal_visa', title: 'Personal Visa', kind: 'card', url: null },
  ]);
  assert.match(prompt, /eevee-vault/);
  assert.match(prompt, /stripe_login \(login: Stripe · dashboard\.stripe\.com\)/);
  assert.match(prompt, /personal_visa \(card: Personal Visa\)/);
});

test("every route reading c.get('user') is protected by requireUser middleware", () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const middlewares = Array.from(
    src.matchAll(/^app\.use\('([^']+)',\s*requireUser\);/gm),
    (m) => m[1]!,
  );

  const lines = src.split('\n');
  const uncovered: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]!.match(/^app\.(get|post|put|patch|delete|all)\('([^']+)'/);
    if (!match) continue;
    const method = match[1]!.toUpperCase();
    const path = match[2]!;

    let end = i + 1;
    while (end < lines.length && !/^(app\.|export default\b)/.test(lines[end]!)) {
      end++;
    }
    const body = lines.slice(i, end).join('\n');
    if (!body.includes("c.get('user')")) continue;

    const covered = middlewares.some(
      (mw) => mw === path || (mw.endsWith('/*') && path.startsWith(mw.slice(0, -1))),
    );
    if (!covered) {
      uncovered.push(`${method} ${path}`);
    }
  }

  assert.deepEqual(uncovered, []);
});

test('/v1/settings/overview returns listSecretNames directly without double-wrapping { name }', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const start = src.indexOf("app.get('/v1/settings/overview'");
  assert.ok(start !== -1, 'expected /v1/settings/overview route');
  const end = src.indexOf('function scheduleWaitUntil', start);
  const routeBody = src.slice(start, end);
  assert.doesNotMatch(routeBody, /secretNames\.map\(\s*\(name\)\s*=>\s*\(\{\s*name\s*\}\)\s*\)/);
  assert.match(routeBody, /secrets:\s*secretNames,/);
});
