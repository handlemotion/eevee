import {
  HashEmbedder,
  type ConfirmationDecision,
  type MemoryKind,
  type NewConfirmationRequest,
} from '@granola/shared';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { AntigravityError } from './antigravity/agy.js';
import {
  disconnectAntigravity,
  finishAntigravitySignIn,
  getAntigravityStatus,
  startAntigravitySignIn,
} from './antigravity/sign-in.js';
import { checkSession, getAuth, type AuthedUser } from './auth/auth.js';
import { createDeviceCode, DeviceFlowError, exchangeDeviceCode } from './auth/device.js';
import {
  BoatAuthError,
  connectBoatWithCode,
  createBoatAuthorizeUrl,
  disconnectBoat,
  getBoatAuthStatus,
  takeBoatState,
} from './boat/auth.js';
import { intVar, type Env } from './env.js';
import {
  createCloudLiveInteraction,
  getCloudVoiceStatus,
  revokeCloudLiveToken,
  type CloudLiveInteractionInput,
} from './live/interactions.js';
import { D1MemoryStore } from './memory/d1.js';
import { ALLOWED_USER_SECRETS, deleteSecret, getSecret, listSecretNames, setSecret } from './secrets.js';
import { mintEphemeralToken, TokenNotConfiguredError } from './token.js';
import { dashboardPage, loginPage } from './ui/pages.js';

export { ConfirmationStoreObject } from './do/confirmation-object.js';
export { TaskCoordinator } from './do/task-coordinator.js';

type Variables = {
  user: AuthedUser;
};

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// CORS for browser and desktop clients.
app.use('*', async (c, next) => {
  const allowed = (c.env.ALLOWED_ORIGIN ?? 'https://eevee.work')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  return cors({
    origin: (origin) => (allowed.includes(origin) ? origin : allowed[0] ?? '*'),
    allowHeaders: ['content-type', 'authorization'],
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    credentials: true,
  })(c, next);
});

app.onError((err, c) => {
  if (err instanceof TokenNotConfiguredError) {
    return c.json({ error: err.code, message: err.message }, 503);
  }
  if (err instanceof AntigravityError) {
    return c.json({ error: err.code, message: err.message }, err.status);
  }
  if (err instanceof BoatAuthError) {
    return c.json({ error: err.code, message: err.message }, err.status);
  }
  if (err instanceof DeviceFlowError) {
    return c.json({ error: err.code, message: err.message }, err.status);
  }
  console.error('unhandled error', err);
  return c.json({ error: 'internal_error', message: err.message || 'Internal error' }, 500);
});

// ---------------------------------------------------------------- Health & Pages

app.get('/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'eevee',
    features: ['auth-otp', 'tasks-do', 'boat-oauth', 'computers', 'antigravity-agy', 'memory', 'confirmations', 'live-voice'],
    model: c.env.LIVE_MODEL ?? 'gemini-live-duplex-1',
    authConfigured: Boolean(c.env.BETTER_AUTH_SECRET?.trim()),
    secretsConfigured: Boolean(c.env.SECRETS_KEK?.trim()),
    geminiKeyConfigured: Boolean(c.env.GEMINI_API_KEY?.trim()),
    boatOAuthConfigured: Boolean(c.env.BOAT_OAUTH_CLIENT_ID?.trim() && c.env.BOAT_OAUTH_CLIENT_SECRET?.trim()),
    emailFrom: c.env.EMAIL_FROM ?? 'sign-in@eevee.work',
  });
});

app.get('/login', (c) => c.html(loginPage(c.req.query('next') ?? '/')));
app.get('/signin', (c) => c.redirect(`/login${c.req.query('next') ? `?next=${encodeURIComponent(c.req.query('next')!)}` : ''}`));

app.get('/', async (c) => {
  const session = await checkSession(c.req.raw, c.env);
  if (!session.ok) return c.redirect('/login');
  return c.html(dashboardPage(session.user));
});

// ---------------------------------------------------------------- Better Auth & Desktop Device Flow

app.all('/api/auth/*', (c) => getAuth(c.env).handler(c.req.raw));

app.get('/v1/auth/session', async (c) => {
  const session = await checkSession(c.req.raw, c.env);
  if (!session.ok) return c.json({ error: 'unauthorized', message: 'Sign in required' }, 401);
  return c.json({ user: session.user });
});

app.get('/v1/auth/desktop/start', async (c) => {
  const session = await checkSession(c.req.raw, c.env);
  if (!session.ok) {
    const url = new URL(c.req.url);
    return c.redirect(`/login?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`);
  }
  const redirectUri = c.req.query('redirect_uri') ?? '';
  const state = c.req.query('state') ?? '';
  const codeChallenge = c.req.query('code_challenge');
  const code = await createDeviceCode(c.env, {
    userId: session.user.id,
    redirectUri,
    ...(codeChallenge ? { codeChallenge } : {}),
  });
  const target = new URL(redirectUri);
  target.searchParams.set('code', code);
  if (state) target.searchParams.set('state', state);
  return c.redirect(target.toString());
});

async function readBody<T extends Record<string, unknown>>(c: { req: { json: <U>() => Promise<U> } }): Promise<Partial<T>> {
  return c.req.json<Partial<T>>().catch(() => ({} as Partial<T>));
}

app.post('/v1/auth/desktop/exchange', async (c) => {
  const body = await readBody<{ code: string; codeVerifier: string; code_verifier: string }>(c);
  const result = await exchangeDeviceCode(c.env, {
    code: body.code ?? '',
    codeVerifier: body.codeVerifier ?? body.code_verifier,
    userAgent: c.req.header('user-agent'),
  });
  return c.json(result);
});

// ---------------------------------------------------------------- Authenticated API (/v1/* & /token)

async function requireUser(c: { req: { raw: Request }; env: Env; set: (k: 'user', v: AuthedUser) => void }, next: () => Promise<void>) {
  const session = await checkSession(c.req.raw, c.env);
  if (!session.ok) {
    return new Response(
      JSON.stringify({
        error: 'unauthorized',
        message: 'Sign in at /login or send Authorization: Bearer <session-token>.',
      }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    );
  }
  c.set('user', session.user);
  await next();
}

app.use('/token', requireUser);
app.use('/v1/tasks/*', requireUser);
app.use('/v1/tasks', requireUser);
app.use('/v1/antigravity/*', requireUser);
app.use('/v1/antigravity', requireUser);
app.use('/v1/boat/status', requireUser);
app.use('/v1/boat/connect', requireUser);
app.use('/v1/boat', requireUser);
app.use('/v1/secrets/*', requireUser);
app.use('/v1/secrets', requireUser);
app.use('/v1/computers/*', requireUser);
app.use('/v1/computers', requireUser);
app.use('/v1/memory/*', requireUser);
app.use('/v1/confirmations/*', requireUser);
app.use('/v1/confirmations', requireUser);
app.use('/v1/idempotency/*', requireUser);
app.use('/v1/live/*', requireUser);

// --- Tasks (delegated through per-user TaskCoordinator Durable Object) ---

function taskStub(env: Env, userId: string): DurableObjectStub {
  return env.TASKS.get(env.TASKS.idFromName(`user:${userId}`));
}

app.get('/v1/tasks', async (c) => {
  const user = c.get('user');
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 30), 1), 100);
  const { results } = await c.env.DB.prepare(
    'select id, session_id as sessionId, description, status, target, computer_id as computerId, sandbox_id as sandboxId, command_id as commandId, runner, model, urgency, stdout, stderr, exit_code as exitCode, error, created_at as createdAt, started_at as startedAt, finished_at as finishedAt, updated_at as updatedAt from tasks where user_id = ? order by created_at desc limit ?',
  )
    .bind(user.id, limit)
    .all();
  return c.json({ tasks: results });
});

app.get('/v1/tasks/:id', async (c) => {
  const user = c.get('user');
  const row = await c.env.DB.prepare(
    'select id, session_id as sessionId, description, status, target, computer_id as computerId, sandbox_id as sandboxId, command_id as commandId, runner, model, urgency, stdout, stderr, exit_code as exitCode, error, created_at as createdAt, started_at as startedAt, finished_at as finishedAt, updated_at as updatedAt from tasks where id = ? and user_id = ?',
  )
    .bind(c.req.param('id'), user.id)
    .first();
  if (!row) return c.json({ error: 'not_found' }, 404);
  return c.json({ task: row });
});

app.post('/v1/tasks', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    description: string;
    target: 'boat' | 'computer';
    computerId: string;
    model: string;
    sessionId: string;
    timeoutSeconds: number;
    urgency: 'routine' | 'urgent' | 'context_only';
  }>(c);

  if (typeof body.description !== 'string' || !body.description.trim()) {
    return c.json({ error: 'invalid_request', message: 'description is required' }, 400);
  }
  const target = body.target === 'computer' ? 'computer' : 'boat';
  return taskStub(c.env, user.id).fetch('https://task-coordinator/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      userId: user.id,
      description: body.description.trim(),
      target,
      computerId: body.computerId,
      model: body.model,
      sessionId: body.sessionId,
      timeoutSeconds: body.timeoutSeconds,
      urgency: body.urgency,
    }),
  });
});

app.post('/v1/tasks/:id/cancel', async (c) => {
  const user = c.get('user');
  return taskStub(c.env, user.id).fetch('https://task-coordinator/cancel', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: user.id, taskId: c.req.param('id') }),
  });
});

// --- Connected Computers (local Mac/Linux sidecar workers) ---

function describeSessionDevice(userAgent: string | null): { name: string; platform: string } {
  const ua = userAgent ?? '';
  let platform = 'unknown';
  let osLabel = 'Device';
  if (/Macintosh|Mac OS X|Darwin/i.test(ua)) {
    platform = 'darwin';
    osLabel = 'Mac';
  } else if (/Windows/i.test(ua)) {
    platform = 'win32';
    osLabel = 'Windows';
  } else if (/iPhone|iPad/i.test(ua)) {
    platform = 'darwin';
    osLabel = /iPad/i.test(ua) ? 'iPad' : 'iPhone';
  } else if (/Linux/i.test(ua)) {
    platform = 'linux';
    osLabel = 'Linux';
  }

  if (/Eevee|Granola|Electron/i.test(ua)) {
    return { name: `${osLabel} · Eevee`, platform };
  }
  if (/Edg\//i.test(ua)) return { name: `${osLabel} · Edge`, platform };
  if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) return { name: `${osLabel} · Chrome`, platform };
  if (/Firefox\//i.test(ua)) return { name: `${osLabel} · Firefox`, platform };
  if (/Safari\//i.test(ua)) return { name: `${osLabel} · Safari`, platform };
  return { name: osLabel, platform };
}

app.get('/v1/computers', async (c) => {
  const user = c.get('user');
  const [compRes, sessRes] = await Promise.all([
    c.env.DB.prepare(
      'select id, name, platform, capabilities, last_seen_at as lastSeenAt, created_at as createdAt from computers where user_id = ? order by last_seen_at desc',
    )
      .bind(user.id)
      .all<{ id: string; name: string; platform: string; capabilities: string; lastSeenAt: number; createdAt: number }>(),
    c.env.DB.prepare(
      'select "id", "userAgent", "updatedAt", "createdAt", "expiresAt" from "session" where "userId" = ? order by "updatedAt" desc limit 10',
    )
      .bind(user.id)
      .all<{ id: string; userAgent: string | null; updatedAt: string; createdAt: string; expiresAt: string }>(),
  ]);

  const now = Date.now();
  const devices: Array<{ id: string; name: string; platform: string; lastSeenAt: number; createdAt: number; kind?: string }> =
    compRes.results.map((r) => ({ ...r, kind: 'computer' }));

  const seenNames = new Set(devices.map((d) => d.name));
  for (const s of sessRes.results) {
    const exp = Date.parse(s.expiresAt);
    if (Number.isFinite(exp) && exp < now) continue;
    const { name, platform } = describeSessionDevice(s.userAgent);
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    const updated = Date.parse(s.updatedAt) || now;
    const created = Date.parse(s.createdAt) || updated;
    devices.push({ id: s.id, name, platform, lastSeenAt: updated, createdAt: created, kind: 'session' });
  }

  return c.json({ computers: devices });
});

app.post('/v1/computers/register', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ id: string; name: string; platform: string; capabilities: string[] }>(c);
  const id = body.id?.trim() || crypto.randomUUID();
  const name = body.name?.trim() || 'My Computer';
  const platform = body.platform?.trim() || 'darwin';
  const capabilities = JSON.stringify(Array.isArray(body.capabilities) ? body.capabilities : ['agy']);
  const now = Date.now();
  await c.env.DB.prepare(
    'insert into computers (id, user_id, name, platform, capabilities, last_seen_at, created_at) values (?, ?, ?, ?, ?, ?, ?) ' +
      'on conflict (id) do update set name = excluded.name, platform = excluded.platform, capabilities = excluded.capabilities, last_seen_at = excluded.last_seen_at where computers.user_id = excluded.user_id',
  )
    .bind(id, user.id, name, platform, capabilities, now, now)
    .run();
  return c.json({ computer: { id, name, platform, lastSeenAt: now } });
});

app.get('/v1/computers/:id/poll', async (c) => {
  const user = c.get('user');
  const computerId = c.req.param('id');
  const now = Date.now();
  await c.env.DB.prepare('update computers set last_seen_at = ? where id = ? and user_id = ?')
    .bind(now, computerId, user.id)
    .run();

  // Claim the oldest queued computer task for this user (matching computerId or any computer).
  const candidate = await c.env.DB.prepare(
    "select id, description, model, session_id as sessionId, urgency from tasks where user_id = ? and target = 'computer' and status = 'queued' and (computer_id is null or computer_id = ?) order by created_at asc limit 1",
  )
    .bind(user.id, computerId)
    .first<{ id: string; description: string; model: string | null; sessionId: string; urgency: string }>();

  if (!candidate) return c.json({ task: null });

  const claim = await c.env.DB.prepare(
    "update tasks set status = 'running', computer_id = ?, started_at = ?, updated_at = ? where id = ? and status = 'queued'",
  )
    .bind(computerId, now, now, candidate.id)
    .run();
  if ((claim.meta.changes ?? 0) !== 1) return c.json({ task: null });

  return c.json({ task: candidate });
});

app.post('/v1/computers/:id/tasks/:taskId/complete', async (c) => {
  const user = c.get('user');
  const taskId = c.req.param('taskId');
  const body = await readBody<{ status: 'completed' | 'failed'; stdout: string; stderr: string; exitCode: number; error: string }>(c);
  const status = body.status === 'failed' ? 'failed' : 'completed';
  const now = Date.now();
  await c.env.DB.prepare(
    'update tasks set status = ?, stdout = ?, stderr = ?, exit_code = ?, error = ?, finished_at = ?, updated_at = ? where id = ? and user_id = ?',
  )
    .bind(
      status,
      body.stdout ?? '',
      body.stderr ?? '',
      body.exitCode ?? (status === 'completed' ? 0 : 1),
      body.error ?? null,
      now,
      now,
      taskId,
      user.id,
    )
    .run();
  return c.json({ ok: true, taskId, status });
});

// --- Antigravity CLI (agy) Google AI Subscription Auth ---

app.get('/v1/antigravity/status', async (c) => {
  const user = c.get('user');
  return c.json(await getAntigravityStatus(c.env, user.id));
});

app.post('/v1/antigravity/sign-in', async (c) => {
  const user = c.get('user');
  return c.json(await startAntigravitySignIn(c.env, user.id));
});

app.post('/v1/antigravity/sign-in/finish', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ url: string; code: string }>(c);
  return c.json(await finishAntigravitySignIn(c.env, user.id, body.url ?? body.code));
});

app.delete('/v1/antigravity', async (c) => {
  const user = c.get('user');
  await disconnectAntigravity(c.env, user.id);
  return c.json({ ok: true });
});

// --- Boat.dev OAuth (https://docs.boat.dev/oauth-apps) ---

app.get('/v1/boat/status', async (c) => {
  const user = c.get('user');
  return c.json(await getBoatAuthStatus(c.env, user.id));
});

app.post('/v1/boat/connect', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ returnTo: string }>(c);
  const returnTo = typeof body.returnTo === 'string' && body.returnTo.startsWith('/') ? body.returnTo : '/';
  return c.json(await createBoatAuthorizeUrl(c.env, user.id, c.req.url, returnTo));
});

app.get('/v1/boat/callback', async (c) => {
  const error = c.req.query('error');
  if (error) {
    return c.redirect(`/?boat_error=${encodeURIComponent(c.req.query('error_description') || error)}`);
  }
  const code = c.req.query('code') ?? '';
  const state = c.req.query('state') ?? '';
  if (!code || !state) return c.redirect('/?boat_error=missing_code');
  const saved = await takeBoatState(c.env, state);
  if (!saved) return c.redirect('/?boat_error=expired_state');
  await connectBoatWithCode(c.env, saved.user_id, code, saved.verifier, c.req.url);
  return c.redirect(saved.return_to || '/');
});

app.delete('/v1/boat', async (c) => {
  const user = c.get('user');
  await disconnectBoat(c.env, user.id);
  return c.json({ ok: true });
});

// --- Per-User Encrypted Secrets ---

app.get('/v1/secrets', async (c) => {
  const user = c.get('user');
  return c.json({ secrets: await listSecretNames(c.env, user.id) });
});

app.put('/v1/secrets', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ name: string; value: string }>(c);
  const name = body.name?.trim() ?? '';
  const value = body.value?.trim() ?? '';
  if (!(ALLOWED_USER_SECRETS as readonly string[]).includes(name) || !value) {
    return c.json({ error: 'invalid_request', message: 'Valid secret name and non-empty value are required' }, 400);
  }
  await setSecret(c.env, user.id, name, value);
  return c.json({ ok: true, name });
});

app.delete('/v1/secrets/:name', async (c) => {
  const user = c.get('user');
  const deleted = await deleteSecret(c.env, user.id, c.req.param('name'));
  return c.json({ ok: true, deleted });
});

// --- Gemini Live Ephemeral Token & Cloud Voice Interactions ---

const handleToken = async (c: { get: (k: 'user') => AuthedUser; env: Env; json: (d: unknown, s?: number) => Response }) => {
  const user = c.get('user');
  const userKey = await getSecret(c.env, user.id, 'GEMINI_API_KEY').catch(() => undefined);
  return c.json(await mintEphemeralToken(c.env, userKey));
};
app.post('/token', handleToken);
app.post('/v1/live/token', handleToken);

app.get('/v1/live/status', async (c) => {
  return c.json(await getCloudVoiceStatus(c.env, c.get('user').id));
});

app.post('/v1/live/interactions', async (c) => {
  const body = await readBody<CloudLiveInteractionInput & Record<string, unknown>>(c);
  return c.json(await createCloudLiveInteraction(c.env, c.get('user').id, body));
});

app.post('/v1/live/interactions/:id/revoke', async (c) => {
  const body = await readBody<{ authToken: string }>(c);
  if (typeof body.authToken === 'string' && body.authToken.trim()) {
    await revokeCloudLiveToken(c.env, c.get('user').id, c.req.param('id'), body.authToken);
  }
  return c.json({ ok: true });
});

// --- Per-User Memory (D1 + FTS5) ---

function memoryFor(env: Env, userId: string): D1MemoryStore {
  return new D1MemoryStore(env.DB, userId, new HashEmbedder(intVar(env.EMBEDDING_DIMENSIONS, 768)));
}

app.post('/v1/memory/save', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ text: string; kind: MemoryKind; metadata: Record<string, unknown> }>(c);
  if (typeof body.text !== 'string' || typeof body.kind !== 'string') {
    return c.json({ error: 'invalid_request', message: 'text and kind are required' }, 400);
  }
  const record = await memoryFor(c.env, user.id).save({
    text: body.text,
    kind: body.kind,
    ...(body.metadata ? { metadata: body.metadata } : {}),
  });
  return c.json({ record });
});

app.post('/v1/memory/search', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ query: string; kind: MemoryKind; limit: number }>(c);
  if (typeof body.query !== 'string') {
    return c.json({ error: 'invalid_request', message: 'query is required' }, 400);
  }
  const hits = await memoryFor(c.env, user.id).search({
    text: body.query,
    ...(body.kind ? { kind: body.kind } : {}),
    ...(body.limit !== undefined ? { limit: body.limit } : {}),
  });
  return c.json({ hits: hits.map((h) => ({ ...h.record, score: Number(h.score.toFixed(3)) })) });
});

app.post('/v1/memory/context', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ query: string; limit: number }>(c);
  const context = await memoryFor(c.env, user.id).buildSessionContext(
    body.query ?? 'recent preferences and active tasks',
    body.limit ?? 8,
  );
  return c.json({ inputMode: 'silent', context });
});

// --- Confirmations & Idempotency (Durable Object) ---

function gateStub(env: Env, userId: string): DurableObjectStub {
  return env.CONFIRMATIONS.get(env.CONFIRMATIONS.idFromName(`user:${userId}`));
}

const callGate = (env: Env, userId: string, op: unknown) =>
  gateStub(env, userId).fetch('https://confirmation-gate/op', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(op),
  });

app.post('/v1/confirmations', async (c) => {
  const body = await c.req.json<NewConfirmationRequest>().catch(() => ({} as NewConfirmationRequest));
  if (typeof body.summary !== 'string' || typeof body.idempotencyKey !== 'string') {
    return c.json({ error: 'invalid_request', message: 'summary and idempotencyKey are required' }, 400);
  }
  return callGate(c.env, c.get('user').id, { op: 'prompt', input: body });
});

app.get('/v1/confirmations', (c) => callGate(c.env, c.get('user').id, { op: 'listPending' }));
app.get('/v1/confirmations/:id', (c) => callGate(c.env, c.get('user').id, { op: 'get', id: c.req.param('id') }));
app.post('/v1/confirmations/:id/consume', (c) => callGate(c.env, c.get('user').id, { op: 'consume', id: c.req.param('id') }));
app.post('/v1/confirmations/:id/fail', async (c) => {
  const body = await readBody<{ reason: string }>(c);
  return callGate(c.env, c.get('user').id, {
    op: 'fail',
    id: c.req.param('id'),
    reason: body.reason ?? 'The approved action did not finish.',
  });
});
app.post('/v1/confirmations/:id/decision', async (c) => {
  const body = await readBody<{ decision: 'approved' | 'denied'; channel: ConfirmationDecision['channel']; spokenPhrase: string }>(c);
  if (body.decision !== 'approved' && body.decision !== 'denied') {
    return c.json({ error: 'invalid_request', message: 'decision must be "approved" or "denied"' }, 400);
  }
  const decision: ConfirmationDecision = {
    confirmationId: c.req.param('id'),
    status: body.decision,
    decidedAt: new Date().toISOString(),
    channel: body.channel ?? 'notification',
    ...(body.spokenPhrase ? { spokenPhrase: body.spokenPhrase } : {}),
  };
  return callGate(c.env, c.get('user').id, { op: 'decide', decision });
});

app.post('/v1/idempotency/claim', async (c) => {
  const body = await readBody<{ key: string; toolName: string }>(c);
  if (typeof body.key !== 'string') return c.json({ error: 'invalid_request', message: 'key is required' }, 400);
  return callGate(c.env, c.get('user').id, { op: 'idemClaim', key: body.key, toolName: body.toolName ?? 'unknown' });
});

app.post('/v1/idempotency/complete', async (c) => {
  const body = await readBody<{ key: string; result: unknown }>(c);
  if (typeof body.key !== 'string') return c.json({ error: 'invalid_request', message: 'key is required' }, 400);
  return callGate(c.env, c.get('user').id, { op: 'idemComplete', key: body.key, result: body.result ?? null });
});

export default app;
