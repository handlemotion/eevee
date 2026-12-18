import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import type { Env } from '../src/env.js';
import worker from '../src/index.js';
import { createTestD1, type TestD1 } from './shims/d1.js';

/**
 * Auth at the worker boundary: the real Better Auth handler, the real Drizzle
 * D1 adapter, the real migrations, over Node's SQLite. Nothing is mocked except
 * Google's token endpoint.
 */

const migrations = ['0001_memory.sql', '0002_auth.sql', '0003_memory_fts.sql'].map((file) =>
  readFileSync(fileURLToPath(new URL(`../migrations/${file}`, import.meta.url)), 'utf8'),
);

function freshEnv(overrides: Partial<Env> = {}): { env: Env; db: TestD1 } {
  const db = createTestD1();
  for (const sql of migrations) db.exec(sql);
  return {
    db,
    env: {
      DB: db as unknown as Env['DB'],
      CONFIRMATIONS: {} as Env['CONFIRMATIONS'],
      BETTER_AUTH_SECRET: 'test-secret-value-that-is-long-enough-32',
      BETTER_AUTH_URL: 'https://granola-edge.example',
      GRANOLA_ALLOWED_ORIGIN: 'http://127.0.0.1:5173',
      GEMINI_API_KEY: 'gemini-key-not-for-clients',
      ...overrides,
    },
  };
}

function call(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(`https://granola-edge.example${path}`, init), env, {} as ExecutionContext);
}

async function signUp(env: Env, email = 'rodrigo@handlemotion.com'): Promise<string> {
  const response = await call(env, '/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'correct-horse-battery', name: 'Rodrigo' }),
  });
  const body = (await response.json()) as { token?: string };
  assert.equal(response.status, 200, `sign-up failed: ${JSON.stringify(body)}`);
  assert.ok(typeof body.token === 'string' && body.token.length > 10, 'sign-up returns a session token');
  return body.token;
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = 'granola-verifier-0123456789-abcdefghijklmnop';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const binary = [...new Uint8Array(digest)].map((byte) => String.fromCharCode(byte)).join('');
  const challenge = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { verifier, challenge };
}

const LOOPBACK = 'http://127.0.0.1:43821/callback';

test('an anonymous caller cannot mint a token against the user key', async () => {
  const { env, db } = freshEnv();
  const response = await call(env, '/token', { method: 'POST' });
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error?: string; message?: string };
  assert.equal(body.error, 'unauthorized');
  assert.match(body.message ?? '', /Bearer/);
  db.close();
});

test('an anonymous caller cannot read or write memory either', async () => {
  const { env, db } = freshEnv();
  for (const path of ['/v1/memory/save', '/v1/memory/search', '/v1/confirmations']) {
    const response = await call(env, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello', kind: 'fact', summary: 'x', idempotencyKey: 'k' }),
    });
    assert.equal(response.status, 401, `${path} must refuse an anonymous caller`);
  }
  db.close();
});

test('the device flow mints a bearer session, and that session mints a token', async () => {
  const { env, db } = freshEnv();
  const browserToken = await signUp(env);
  const { verifier, challenge } = await pkce();

  // Browser leg: a signed-in browser asks for a code and is sent back to the app.
  const start = await call(
    env,
    `/v1/auth/desktop/start?redirect_uri=${encodeURIComponent(LOOPBACK)}&state=abc123&code_challenge=${challenge}`,
    { headers: { authorization: `Bearer ${browserToken}` } },
  );
  assert.equal(start.status, 302);
  const location = start.headers.get('location') ?? '';
  assert.ok(location.startsWith(LOOPBACK), `expected the loopback callback, got ${location}`);
  const code = new URL(location).searchParams.get('code');
  assert.ok(typeof code === 'string' && code.length > 20);
  assert.equal(new URL(location).searchParams.get('state'), 'abc123');

  // App leg: trade the code for its own token.
  const exchange = await call(env, '/v1/auth/desktop/exchange', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier: verifier }),
  });
  assert.equal(exchange.status, 200);
  const granted = (await exchange.json()) as { token: string; expiresAt: string; user: { email: string } };
  assert.ok(granted.token.length > 20);
  assert.equal(granted.user.email, 'rodrigo@handlemotion.com');
  assert.ok(new Date(granted.expiresAt).getTime() > Date.now());

  // The token is a session: it answers who it is.
  const session = await call(env, '/v1/auth/session', {
    headers: { authorization: `Bearer ${granted.token}` },
  });
  assert.equal(session.status, 200);
  const who = (await session.json()) as { user: { email: string } };
  assert.equal(who.user.email, 'rodrigo@handlemotion.com');

  // And it is what /token wants. Google is stubbed: this is about the door.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ name: 'auth_tokens/from-session' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
  try {
    const minted = await call(env, '/token', {
      method: 'POST',
      headers: { authorization: `Bearer ${granted.token}` },
    });
    assert.equal(minted.status, 200);
    const token = (await minted.json()) as { token: string };
    assert.equal(token.token, 'auth_tokens/from-session');
  } finally {
    globalThis.fetch = realFetch;
  }

  db.close();
});

test('a code is single use', async () => {
  const { env, db } = freshEnv();
  const browserToken = await signUp(env);
  const { verifier, challenge } = await pkce();
  const start = await call(
    env,
    `/v1/auth/desktop/start?redirect_uri=${encodeURIComponent(LOOPBACK)}&code_challenge=${challenge}`,
    { headers: { authorization: `Bearer ${browserToken}` } },
  );
  const code = new URL(start.headers.get('location') ?? '').searchParams.get('code') ?? '';

  const first = await call(env, '/v1/auth/desktop/exchange', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier: verifier }),
  });
  assert.equal(first.status, 200);

  const second = await call(env, '/v1/auth/desktop/exchange', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier: verifier }),
  });
  assert.equal(second.status, 400);
  assert.equal(((await second.json()) as { error: string }).error, 'code_used');
  db.close();
});

test('a wrong PKCE verifier is refused, and the code survives for the right one', async () => {
  const { env, db } = freshEnv();
  const browserToken = await signUp(env);
  const { verifier, challenge } = await pkce();
  const start = await call(
    env,
    `/v1/auth/desktop/start?redirect_uri=${encodeURIComponent(LOOPBACK)}&code_challenge=${challenge}`,
    { headers: { authorization: `Bearer ${browserToken}` } },
  );
  const code = new URL(start.headers.get('location') ?? '').searchParams.get('code') ?? '';

  const wrong = await call(env, '/v1/auth/desktop/exchange', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier: 'not-the-verifier' }),
  });
  assert.equal(wrong.status, 400);
  assert.equal(((await wrong.json()) as { error: string }).error, 'invalid_verifier');

  const right = await call(env, '/v1/auth/desktop/exchange', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier: verifier }),
  });
  assert.equal(right.status, 200, 'a failed verifier must not burn the code');
  db.close();
});

test('an expired code is refused', async () => {
  const { env, db } = freshEnv();
  const browserToken = await signUp(env);
  const start = await call(env, `/v1/auth/desktop/start?redirect_uri=${encodeURIComponent(LOOPBACK)}`, {
    headers: { authorization: `Bearer ${browserToken}` },
  });
  const code = new URL(start.headers.get('location') ?? '').searchParams.get('code') ?? '';

  // Age the row past its five minutes.
  db.exec("update device_codes set expires_at = 1");
  const exchange = await call(env, '/v1/auth/desktop/exchange', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(exchange.status, 400);
  assert.equal(((await exchange.json()) as { error: string }).error, 'code_expired');
  db.close();
});

test('a redirect that is not loopback or granola:// is refused', async () => {
  const { env, db } = freshEnv();
  const browserToken = await signUp(env);
  const response = await call(
    env,
    `/v1/auth/desktop/start?redirect_uri=${encodeURIComponent('https://evil.example/callback')}`,
    { headers: { authorization: `Bearer ${browserToken}` } },
  );
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as { error: string }).error, 'invalid_redirect');
  db.close();
});

test('a granola:// deep link is an allowed redirect', async () => {
  const { env, db } = freshEnv();
  const browserToken = await signUp(env);
  const response = await call(
    env,
    `/v1/auth/desktop/start?redirect_uri=${encodeURIComponent('granola://auth/callback')}&state=s1`,
    { headers: { authorization: `Bearer ${browserToken}` } },
  );
  assert.equal(response.status, 302);
  const location = response.headers.get('location') ?? '';
  assert.ok(location.startsWith('granola://auth/callback?code='), location);
  db.close();
});

test('the start endpoint sends a signed-out browser to sign in, and back again', async () => {
  const { env, db } = freshEnv();
  const response = await call(
    env,
    `/v1/auth/desktop/start?redirect_uri=${encodeURIComponent(LOOPBACK)}&state=abc`,
  );
  assert.equal(response.status, 302);
  const location = response.headers.get('location') ?? '';
  assert.ok(location.startsWith('/signin?next='), location);
  const next = new URL(`https://granola-edge.example${location}`).searchParams.get('next') ?? '';
  assert.match(next, /^\/v1\/auth\/desktop\/start\?/);
  assert.match(next, /redirect_uri=/);
  db.close();
});

test('the sign-in page is served and posts to Better Auth', async () => {
  const { env, db } = freshEnv();
  const response = await call(env, '/signin?next=%2Fv1%2Fauth%2Fdesktop%2Fstart');
  assert.equal(response.status, 200);
  const page = await response.text();
  assert.match(page, /Sign in to Granola/);
  assert.match(page, /'\/api\/auth\/' \+ mode/);
  assert.match(page, /submit\('sign-in\/email'\)/);
  assert.match(page, /"\/v1\/auth\/desktop\/start"/);
  db.close();
});

test('a signed-in session with no Gemini key still gets a clear 503', async () => {
  const { env, db } = freshEnv({ GEMINI_API_KEY: undefined });
  const browserToken = await signUp(env);
  const response = await call(env, '/token', {
    method: 'POST',
    headers: { authorization: `Bearer ${browserToken}` },
  });
  assert.equal(response.status, 503);
  assert.equal(((await response.json()) as { error: string }).error, 'token_not_configured');
  db.close();
});

test('health reports auth without leaking the secret', async () => {
  const { env, db } = freshEnv();
  const response = await call(env, '/health');
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.authConfigured, true);
  assert.equal(body.memorySearch, 'fts5');
  assert.ok(!JSON.stringify(body).includes('test-secret-value-that-is-long-enough-32'));
  db.close();
});
