import assert from 'node:assert/strict';
import test from 'node:test';
import type { Env } from '../src/env.js';
import worker from '../src/index.js';
import { START_WINDOW_MS, TOKEN_ENDPOINT, TokenNotConfiguredError, mintEphemeralToken } from '../src/token.js';

const NOW = 1_700_000_000_000;

function envWith(overrides: Partial<Env> = {}): Env {
  return {
    DB: {} as Env['DB'],
    CONFIRMATIONS: {} as Env['CONFIRMATIONS'],
    ...overrides,
  };
}

interface Captured {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(captured: Captured[], reply: unknown = { name: 'auth_tokens/abc123' }) {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    captured.push({ url: String(url), init });
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

test('refuses to mint without a key, and never touches the network', async () => {
  const captured: Captured[] = [];
  await assert.rejects(
    () => mintEphemeralToken(envWith(), { fetch: fakeFetch(captured), now: () => NOW }),
    (error: unknown) => error instanceof TokenNotConfiguredError && error.code === 'token_not_configured',
  );
  assert.equal(captured.length, 0);
});

test('sends the verified request: v1beta endpoint, x-goog-api-key header, session setup locked in', async () => {
  const captured: Captured[] = [];
  const result = await mintEphemeralToken(envWith({ GEMINI_API_KEY: 'worker-secret-not-for-logging' }), {
    fetch: fakeFetch(captured),
    now: () => NOW,
  });

  assert.equal(captured.length, 1);
  const call = captured[0];
  assert.ok(call);

  assert.equal(call.url, 'https://generativelanguage.googleapis.com/v1beta/auth_tokens');
  assert.equal(call.url, TOKEN_ENDPOINT);
  assert.ok(!call.url.includes('worker-secret'), 'the key must not travel in the URL');
  assert.ok(!call.url.includes('key='), 'no query-string key');
  assert.equal(call.init?.method, 'POST');

  const headers = (call.init?.headers ?? {}) as Record<string, string>;
  assert.equal(headers['x-goog-api-key'], 'worker-secret-not-for-logging');
  assert.equal(headers['content-type'], 'application/json');
  assert.ok(!String(call.init?.body ?? '').includes('worker-secret-not-for-logging'));

  const body = JSON.parse(String(call.init?.body)) as Record<string, unknown>;
  assert.equal(body.uses, 1);
  assert.equal(body.expireTime, new Date(NOW + 300_000).toISOString());
  assert.equal(
    body.newSessionExpireTime,
    new Date(NOW + START_WINDOW_MS).toISOString(),
    'a slow start must not burn the token',
  );
  const setup = body.bidiGenerateContentSetup as Record<string, unknown>;
  assert.equal(setup.model, 'models/gemini-live-duplex-1');
  assert.deepEqual(setup.generationConfig, { responseModalities: ['AUDIO'] });
  assert.deepEqual(setup.inputAudioTranscription, {});

  assert.equal(result.token, 'auth_tokens/abc123');
  assert.equal(result.startBy, new Date(NOW + START_WINDOW_MS).toISOString());
  assert.equal(result.expiresAt, new Date(NOW + 300_000).toISOString());
  assert.equal(result.model, 'gemini-live-duplex-1');
  assert.equal(result.sessionIdleTimeoutSeconds, 60);
  assert.ok(
    !JSON.stringify(result).includes('worker-secret-not-for-logging'),
    'the API key must never appear in a client response',
  );
});

test('a Google refusal is an error, not a token', async () => {
  const failing = (async () => new Response('API_KEY_INVALID', { status: 400 })) as unknown as typeof fetch;
  await assert.rejects(
    () => mintEphemeralToken(envWith({ GEMINI_API_KEY: 'bad' }), { fetch: failing, now: () => NOW }),
    /Ephemeral token request failed \(400\)/,
  );
});

test('a response with no token name is rejected', async () => {
  const captured: Captured[] = [];
  await assert.rejects(
    () => mintEphemeralToken(envWith({ GEMINI_API_KEY: 'a-key' }), { fetch: fakeFetch(captured, {}), now: () => NOW }),
    /did not contain a token name/,
  );
});

test('POST /token refuses an anonymous caller before it looks for a key', async () => {
  // The 503 for a missing key is tested with a real session in auth.test.ts;
  // here the point is the door: no session, no token, no Google call.
  const response = await worker.fetch(
    new Request('https://granola-edge.example/token', { method: 'POST' }),
    envWith(),
    {} as ExecutionContext,
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error?: string };
  assert.equal(body.error, 'unauthorized');
});

test('health reports which cloud capabilities are wired, without secrets', async () => {
  const response = await worker.fetch(
    new Request('https://granola-edge.example/health'),
    envWith({ GEMINI_API_KEY: 'secret-value' }),
    {} as ExecutionContext,
  );
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.geminiKeyConfigured, true);
  assert.equal(body.memoryDriver, 'd1');
  assert.ok(!JSON.stringify(body).includes('secret-value'));
});
