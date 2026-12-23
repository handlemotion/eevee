import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import type { Env } from '../src/env.js';
import { buildApnsPayload, sendPush } from '../src/push/apns.js';

const aps = (message: Parameters<typeof buildApnsPayload>[0]) =>
  buildApnsPayload(message).aps as { alert: { body: string }; sound?: string; 'interruption-level': string };

test('urgency decides whether a message rings', () => {
  // iOS labels 'time-sensitive' notifications, so even critical ones stay 'active'.
  const critical = aps({ text: 'your flight was cancelled', urgency: 'critical' });
  assert.equal(critical['interruption-level'], 'active');
  assert.equal(critical.sound, 'default');

  const done = aps({ text: 'your report is ready', urgency: 'timely' });
  assert.equal(done['interruption-level'], 'active');
  assert.equal(done.sound, 'default');

  const fyi = aps({ text: 'rain later', urgency: 'fyi' });
  assert.equal(fyi['interruption-level'], 'passive');
  assert.equal(fyi.sound, undefined);
});

test('links read as their label and long messages stay under Apple’s size limit', () => {
  assert.equal(aps({ text: 'see [the PR](https://x.com/a_(b))', urgency: 'timely' }).alert.body, 'see the PR');
  assert.ok(Buffer.byteLength(JSON.stringify(buildApnsPayload({ text: '🎉'.repeat(3000), urgency: 'timely' }))) < 4096);
});

test('sends to each phone on its own Apple server and forgets deleted apps', async (t) => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const deleted: unknown[] = [];
  const env = {
    APNS_KEY_P8: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    APNS_KEY_ID: 'KEY',
    APPLE_TEAM_ID: 'TEAM',
    DB: {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          all: async () => ({ results: [{ token: 'aa', environment: 'production' }, { token: 'bb', environment: 'sandbox' }] }),
          run: async () => void (sql.startsWith('delete') && deleted.push(args[0])),
        }),
      }),
    },
  } as unknown as Env;
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    urls.push(url);
    assert.match((init.headers as Record<string, string>).authorization!, /^bearer [\w-]+\.[\w-]+\.[\w-]{86}$/);
    return url.endsWith('/bb') ? Response.json({ reason: 'Unregistered' }, { status: 410 }) : new Response();
  });
  await sendPush(env, 'user', { text: 'hi', urgency: 'timely' });
  assert.deepEqual(urls, ['https://api.push.apple.com/3/device/aa', 'https://api.sandbox.push.apple.com/3/device/bb']);
  assert.deepEqual(deleted, ['bb']);
});
