import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadDesktopConfig } from '../src/config.js';
import { DesktopStore, maskApiKey, type SecretCipher } from '../src/secrets.js';

function mockKeychainCipher(): SecretCipher {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('hex')}`, 'utf8'),
    decryptString: (buf) => {
      const str = buf.toString('utf8');
      assert.ok(str.startsWith('enc:'));
      return Buffer.from(str.slice(4), 'hex').toString('utf8');
    },
  };
}

test('maskApiKey hides the middle of the key and handles short keys safely', () => {
  assert.equal(maskApiKey('AIzaSyD1234567890abcd'), 'AIza••••••abcd');
  assert.equal(maskApiKey('short'), '••••••••');
});

test('DesktopStore encrypts API key via safeStorage (Keychain), enforces 0600, and never stores plaintext', () => {
  const dir = mkdtempSync(join(tmpdir(), 'granola-secrets-test-'));
  try {
    const store = new DesktopStore({
      userDataDir: dir,
      cipher: mockKeychainCipher(),
      defaults: loadDesktopConfig({}),
      env: {},
    });

    assert.equal(store.getApiKeyStatus().configured, false);
    assert.equal(store.getApiKeyStatus().source, 'none');

    const secret = 'AIzaSyTestSecretKey987654';
    const saved = store.saveApiKey(secret);
    assert.equal(saved.configured, true);
    assert.equal(saved.source, 'keychain');
    assert.equal(saved.maskedKey, 'AIza••••••7654');

    const rawFile = readFileSync(join(dir, 'secrets.enc.json'), 'utf8');
    assert.ok(!rawFile.includes(secret), 'plaintext key must never appear on disk');
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(dir, 'secrets.enc.json')).mode & 0o777, 0o600);
    }

    // Reload from a fresh store instance.
    const reloaded = new DesktopStore({
      userDataDir: dir,
      cipher: mockKeychainCipher(),
      defaults: loadDesktopConfig({}),
      env: {},
    });
    assert.equal(reloaded.getApiKey().key, secret);
    assert.equal(reloaded.getApiKey().source, 'keychain');

    const cleared = reloaded.clearApiKey();
    assert.equal(cleared.configured, false);
    assert.equal(reloaded.getApiKey().key, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DesktopStore falls back to GEMINI_API_KEY env when no Keychain secret is saved', () => {
  const dir = mkdtempSync(join(tmpdir(), 'granola-secrets-env-'));
  try {
    const store = new DesktopStore({
      userDataDir: dir,
      cipher: mockKeychainCipher(),
      defaults: loadDesktopConfig({}),
      env: { GEMINI_API_KEY: 'AIzaSyEnvFallbackKey1122' },
    });

    const status = store.getApiKeyStatus();
    assert.equal(status.configured, true);
    assert.equal(status.source, 'env');
    assert.equal(status.maskedKey, 'AIza••••••1122');

    // Persisting user settings clamps sensitivity and timeout bounds.
    const updated = store.updateSettings({
      voice: 'Aoede',
      thinkingLevel: 'high',
      wakeSensitivity: 2.5,
      idleTimeoutMs: 500,
    });
    assert.equal(updated.voice, 'Aoede');
    assert.equal(updated.thinkingLevel, 'high');
    assert.equal(updated.wakeSensitivity, 0.9);
    assert.equal(updated.idleTimeoutMs, 10_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DesktopStore defaults wakePhrase to Hey Eevee and migrates legacy Hey Granola settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'granola-wake-migration-'));
  try {
    const fresh = new DesktopStore({
      userDataDir: dir,
      cipher: mockKeychainCipher(),
      defaults: loadDesktopConfig({}),
      env: {},
    });
    assert.equal(fresh.getSettings().wakePhrase, 'Hey Eevee');
    assert.equal(fresh.getSettings().thinkingLevel, 'low');

    // Legacy persisted settings with "Hey Granola" and legacy default prompt migrate automatically to Eevee.
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({
        wakePhrase: 'Hey Granola',
        systemInstruction: 'You are Granola, a sharp, concise personal voice assistant living in the user\'s macOS menu bar.',
      }),
      'utf8',
    );
    const migrated = new DesktopStore({
      userDataDir: dir,
      cipher: mockKeychainCipher(),
      defaults: loadDesktopConfig({}),
      env: {},
    });
    assert.equal(migrated.getSettings().wakePhrase, 'Hey Eevee');
    assert.match(migrated.getSettings().systemInstruction, /You are Eevee/);
    assert.match(migrated.getSettings().systemInstruction, /colgar/i);

    // Custom user wake phrases and custom system instructions are preserved.
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({ wakePhrase: 'Hey Computer', systemInstruction: 'Custom pirate assistant.' }),
      'utf8',
    );
    const custom = new DesktopStore({
      userDataDir: dir,
      cipher: mockKeychainCipher(),
      defaults: loadDesktopConfig({}),
      env: {},
    });
    assert.equal(custom.getSettings().wakePhrase, 'Hey Computer');
    assert.equal(custom.getSettings().systemInstruction, 'Custom pirate assistant.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
