import assert from 'node:assert/strict';
import test from 'node:test';
import { START_WINDOW_MS, TOKEN_ENDPOINT, TokenNotConfiguredError, mintEphemeralToken } from '../src/live/token.js';
import { loadConfig } from '../src/config.js';

const NOW = 1_700_000_000_000;

function config(apiKey: string | undefined) {
  const base = loadConfig({});
  return { ...base, gemini: { ...base.gemini, apiKey } };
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
    () => mintEphemeralToken(config(undefined), { fetchImpl: fakeFetch(captured), now: NOW }),
    (error: unknown) => error instanceof TokenNotConfiguredError && error.code === 'token_not_configured',
  );
  assert.equal(captured.length, 0);
});

test('sends the verified request: v1beta endpoint, x-goog-api-key header, session setup locked in', async () => {
  const captured: Captured[] = [];
  const result = await mintEphemeralToken(config('test-key-not-for-logging'), {
    fetchImpl: fakeFetch(captured),
    now: NOW,
  });

  const call = captured[0];
  assert.ok(call, 'the token endpoint must be called exactly once');
  assert.equal(captured.length, 1);

  // URL and method.
  assert.equal(call.url, 'https://generativelanguage.googleapis.com/v1beta/auth_tokens');
  assert.equal(call.url, TOKEN_ENDPOINT);
  assert.ok(!call.url.includes('test-key'), 'the key must not travel in the URL');
  assert.ok(!call.url.includes('key='), 'no query-string key');
  assert.equal(call.init?.method, 'POST');

  // Header, never the body.
  const headers = (call.init?.headers ?? {}) as Record<string, string>;
  assert.equal(headers['x-goog-api-key'], 'test-key-not-for-logging');
  assert.equal(headers['content-type'], 'application/json');
  assert.ok(!JSON.stringify(call.init?.body ?? '').includes('test-key-not-for-logging'));

  // Body shape.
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

  // What the client gets.
  assert.equal(result.token, 'auth_tokens/abc123');
  assert.equal(result.model, 'gemini-live-duplex-1');
  assert.equal(result.startBy, new Date(NOW + START_WINDOW_MS).toISOString());
  assert.equal(result.expiresAt, new Date(NOW + 300_000).toISOString());
  assert.equal(result.sessionIdleTimeoutSeconds, 60);
  assert.ok(
    !JSON.stringify(result).includes('test-key-not-for-logging'),
    'the API key must never appear in a client response',
  );
});

test('a Google refusal is an error, not a token', async () => {
  const captured: Captured[] = [];
  const failing = (async () => new Response('API_KEY_INVALID', { status: 400 })) as unknown as typeof fetch;
  await assert.rejects(
    () => mintEphemeralToken(config('bad-key'), { fetchImpl: failing, now: NOW }),
    /Ephemeral token request failed \(400\)/,
  );
  assert.equal(captured.length, 0);
});

test('a response with no token name is rejected', async () => {
  const captured: Captured[] = [];
  await assert.rejects(
    () => mintEphemeralToken(config('a-key'), { fetchImpl: fakeFetch(captured, {}), now: NOW }),
    /did not contain a token name/,
  );
});
