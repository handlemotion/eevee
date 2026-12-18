import {
  HashEmbedder,
  type ConfirmationDecision,
  type NewConfirmationRequest,
} from '@granola/shared';
import { createAuth } from './auth/auth.js';
import { DeviceFlowError, createDeviceCode, exchangeDeviceCode } from './auth/device.js';
import { checkSession } from './auth/require.js';
import { signInPage } from './auth/signin-page.js';
import { intVar, type Env, type TaskQueueMessageRef } from './env.js';
import { D1MemoryStore } from './memory/d1.js';
import { TokenNotConfiguredError, mintEphemeralToken } from './token.js';

export { ConfirmationStoreObject } from './safety/confirmation-object.js';

/**
 * Granola edge worker.
 *
 * Cloud side only: auth, token minting, memory, and the confirmation gate.
 *
 * What is deliberately NOT here:
 * - media. The desktop client negotiates WebRTC with Google directly, so audio
 *   and video never pass through this Worker.
 * - agy, shell and filesystem work. Those need the user's machine, so they stay
 *   in the local sidecar (services/backend + apps/desktop).
 */

const GATE_OBJECT_NAME = 'global';

import { consumeTaskBatch, enqueueTaskJob, type TaskQueueMessage } from './jobs/queue.js';

export default {
  /** Queue consumer: one task job per batch, forwarded to the backend. */
  async queue(batch: MessageBatch<TaskQueueMessageRef>, env: Env): Promise<void> {
    await consumeTaskBatch(batch as unknown as MessageBatch<TaskQueueMessage>, env);
  },

  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    const cors = corsHeaders(env);
    if (method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      const response = await route(request, env, path, method);
      for (const [key, value] of Object.entries(cors)) response.headers.set(key, value);
      return response;
    } catch (error) {
      if (error instanceof TokenNotConfiguredError) {
        return withCors(json({ error: error.code, message: error.message }, 503), cors);
      }
      return withCors(
        json({ error: 'internal_error', message: error instanceof Error ? error.message : String(error) }, 500),
        cors,
      );
    }
  },
};

async function route(request: Request, env: Env, path: string, method: string): Promise<Response> {
  const url = new URL(request.url);
  if (method === 'GET' && path === '/health') {
    return json({
      status: 'ok',
      cloud: ['auth', 'token', 'memory', 'confirmations'],
      model: env.GRANOLA_LIVE_MODEL ?? 'gemini-live-duplex-1',
      geminiKeyConfigured: (env.GEMINI_API_KEY ?? '').trim() !== '',
      authConfigured: (env.BETTER_AUTH_SECRET ?? '').trim() !== '',
      memoryDriver: 'd1',
      memorySearch: 'fts5',
    });
  }

  // --- Auth ---------------------------------------------------------------
  // Better Auth owns /api/auth/*: sign-in, sign-up, session, sign-out.
  if (path.startsWith('/api/auth/')) {
    return createAuth(env).handler(request);
  }

  // The one page the device flow needs. Replace it with the real site later.
  if (method === 'GET' && path === '/signin') {
    return html(signInPage(url.searchParams.get('next') ?? '/'));
  }

  if (method === 'POST' && path === '/v1/tasks') {
    const session = await checkSession(request, env);
    if (!session.ok) return unauthorized();
    const body = await readJson<{
      taskId?: string;
      description?: string;
      sessionId?: string;
      timeoutSeconds?: number;
      urgency?: 'routine' | 'urgent' | 'context_only';
    }>(request);
    if (typeof body.description !== 'string' || body.description.trim() === '') {
      return json({ error: 'invalid_request', message: 'description is required' }, 400);
    }
    const callId = crypto.randomUUID();
    try {
      await enqueueTaskJob(env, {
        jobId: callId,
        callId,
        sessionId: body.sessionId ?? 'default',
        taskId: body.taskId ?? callId,
        description: body.description,
        ...(body.timeoutSeconds !== undefined ? { timeoutSeconds: body.timeoutSeconds } : {}),
        urgency: body.urgency ?? 'routine',
      });
    } catch (error) {
      return json(
        { error: 'queue_unavailable', message: error instanceof Error ? error.message : String(error) },
        503,
      );
    }
    return json({ status: 'queued', jobId: callId, scheduling: 'WHEN_IDLE' }, 202);
  }

  if (method === 'GET' && path === '/v1/auth/session') {
    const session = await checkSession(request, env);
    if (!session.ok) return unauthorized();
    return json({ user: session.user });
  }

  // Browser leg of the desktop device flow: needs a browser session, then hands
  // the app a one-time code over its loopback callback or granola:// link.
  if (method === 'GET' && path === '/v1/auth/desktop/start') {
    const session = await checkSession(request, env);
    if (!session.ok) {
      const next = `${url.pathname}${url.search}`;
      return redirect(`/signin?next=${encodeURIComponent(next)}`);
    }
    const redirectUri = url.searchParams.get('redirect_uri') ?? '';
    const state = url.searchParams.get('state') ?? '';
    const codeChallenge = url.searchParams.get('code_challenge');
    try {
      const code = await createDeviceCode(env, {
        userId: session.user.id,
        redirectUri,
        ...(codeChallenge !== null ? { codeChallenge } : {}),
      });
      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      if (state !== '') target.searchParams.set('state', state);
      return redirect(target.toString());
    } catch (error) {
      if (error instanceof DeviceFlowError) return json({ error: error.code, message: error.message }, error.status);
      throw error;
    }
  }

  // App leg: trade the one-time code for a bearer session token.
  if (method === 'POST' && path === '/v1/auth/desktop/exchange') {
    const body = await readJson<{ code?: string; codeVerifier?: string; code_verifier?: string }>(request);
    try {
      const result = await exchangeDeviceCode(env, {
        code: body.code ?? '',
        codeVerifier: body.codeVerifier ?? body.code_verifier,
        userAgent: request.headers.get('user-agent') ?? undefined,
      });
      return json(result);
    } catch (error) {
      if (error instanceof DeviceFlowError) return json({ error: error.code, message: error.message }, error.status);
      throw error;
    }
  }

  // --- Everything below acts for the user, so it needs their session -------
  // Without this an anonymous caller could mint a token against the user's
  // Gemini key, read their memory, or approve their confirmations.
  const needsSession =
    (method === 'POST' && path === '/token') ||
    path.startsWith('/v1/memory/') ||
    path.startsWith('/v1/confirmations') ||
    path.startsWith('/v1/idempotency/');

  if (needsSession) {
    const session = await checkSession(request, env);
    if (!session.ok) return unauthorized();
  }

  if (method === 'POST' && path === '/token') {
    return json(await mintEphemeralToken(env));
  }

  if (method === 'POST' && path === '/v1/memory/save') {
    const body = await readJson<{ text?: string; kind?: string; metadata?: Record<string, unknown> }>(request);
    if (typeof body.text !== 'string' || typeof body.kind !== 'string') {
      return json({ error: 'invalid_request', message: 'text and kind are required' }, 400);
    }
    const memory = memoryStore(env);
    const record = await memory.save({
      text: body.text,
      kind: body.kind as 'preference' | 'active_task' | 'conversation_summary' | 'fact',
      ...(body.metadata !== undefined ? { metadata: body.metadata } : {}),
    });
    return json({ record });
  }

  if (method === 'POST' && path === '/v1/memory/search') {
    const body = await readJson<{ query?: string; kind?: string; limit?: number }>(request);
    if (typeof body.query !== 'string') {
      return json({ error: 'invalid_request', message: 'query is required' }, 400);
    }
    const hits = await memoryStore(env).search({
      text: body.query,
      ...(body.kind !== undefined
        ? { kind: body.kind as 'preference' | 'active_task' | 'conversation_summary' | 'fact' }
        : {}),
      ...(body.limit !== undefined ? { limit: body.limit } : {}),
    });
    return json({ hits: hits.map((hit) => ({ ...hit.record, score: Number(hit.score.toFixed(3)) })) });
  }

  if (method === 'POST' && path === '/v1/memory/context') {
    const body = await readJson<{ query?: string; limit?: number }>(request);
    const context = await memoryStore(env).buildSessionContext(
      body.query ?? 'recent preferences and active tasks',
      body.limit ?? 8,
    );
    // Fed to the live session with input_mode: "silent".
    return json({ inputMode: 'silent', context });
  }

  if (method === 'POST' && path === '/v1/confirmations') {
    const body = await readJson<NewConfirmationRequest>(request);
    if (typeof body.summary !== 'string' || typeof body.idempotencyKey !== 'string') {
      return json({ error: 'invalid_request', message: 'summary and idempotencyKey are required' }, 400);
    }
    return json(await callGate(env, { op: 'prompt', input: body }), 201);
  }

  if (method === 'GET' && path === '/v1/confirmations') {
    return callGate(env, { op: 'listPending' });
  }

  const decisionMatch = /^\/v1\/confirmations\/([^/]+)\/decision$/.exec(path);
  if (method === 'POST' && decisionMatch !== null) {
    const confirmationId = decisionMatch[1] ?? '';
    const body = await readJson<{
      decision?: 'approved' | 'denied';
      channel?: ConfirmationDecision['channel'];
      spokenPhrase?: string;
    }>(request);
    if (body.decision !== 'approved' && body.decision !== 'denied') {
      return json({ error: 'invalid_request', message: 'decision must be "approved" or "denied"' }, 400);
    }
    const decision: ConfirmationDecision = {
      confirmationId,
      status: body.decision,
      decidedAt: new Date().toISOString(),
      channel: body.channel ?? 'notification',
      ...(body.spokenPhrase !== undefined ? { spokenPhrase: body.spokenPhrase } : {}),
    };
    return callGate(env, { op: 'decide', decision });
  }

  const confirmationMatch = /^\/v1\/confirmations\/([^/]+)$/.exec(path);
  if (method === 'GET' && confirmationMatch !== null) {
    return callGate(env, { op: 'get', id: confirmationMatch[1] ?? '' });
  }

  const consumeMatch = /^\/v1\/confirmations\/([^/]+)\/consume$/.exec(path);
  if (method === 'POST' && consumeMatch !== null) {
    return callGate(env, { op: 'consume', id: consumeMatch[1] ?? '' });
  }

  const failMatch = /^\/v1\/confirmations\/([^/]+)\/fail$/.exec(path);
  if (method === 'POST' && failMatch !== null) {
    const body = await readJson<{ reason?: string }>(request);
    return callGate(env, {
      op: 'fail',
      id: failMatch[1] ?? '',
      reason: body.reason ?? 'The approved action did not finish.',
    });
  }

  if (method === 'POST' && path === '/v1/idempotency/claim') {
    const body = await readJson<{ key?: string; toolName?: string }>(request);
    if (typeof body.key !== 'string') {
      return json({ error: 'invalid_request', message: 'key is required' }, 400);
    }
    return callGate(env, { op: 'idemClaim', key: body.key, toolName: body.toolName ?? 'unknown' });
  }

  if (method === 'POST' && path === '/v1/idempotency/complete') {
    const body = await readJson<{ key?: string; result?: unknown }>(request);
    if (typeof body.key !== 'string') {
      return json({ error: 'invalid_request', message: 'key is required' }, 400);
    }
    return callGate(env, { op: 'idemComplete', key: body.key, result: body.result ?? null });
  }

  return json({ error: 'not_found', message: `No route for ${method} ${path}` }, 404);
}

function memoryStore(env: Env): D1MemoryStore {
  return new D1MemoryStore(env.DB, new HashEmbedder(intVar(env.GRANOLA_EMBEDDING_DIMENSIONS, 768)));
}

/** Every gate call goes to the same named object, which serializes them. */
async function callGate(env: Env, op: unknown): Promise<Response> {
  const id = env.CONFIRMATIONS.idFromName(GATE_OBJECT_NAME);
  const stub = env.CONFIRMATIONS.get(id);
  return stub.fetch('https://confirmation-gate/op', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(op),
  });
}

function corsHeaders(env: Env): Record<string, string> {
  return {
    'access-control-allow-origin': env.GRANOLA_ALLOWED_ORIGIN ?? 'http://127.0.0.1:5173',
    'access-control-allow-headers': 'content-type, authorization',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    vary: 'origin',
  };
}

function withCors(response: Response, cors: Record<string, string>): Response {
  for (const [key, value] of Object.entries(cors)) response.headers.set(key, value);
  return response;
}

function unauthorized(): Response {
  return json(
    {
      error: 'unauthorized',
      message:
        'Sign in first. The desktop app gets a bearer token from /v1/auth/desktop/exchange and sends ' +
        'Authorization: Bearer <token>.',
    },
    401,
  );
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

function html(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

async function readJson<T>(request: Request): Promise<T> {
  const text = await request.text();
  if (text.trim() === '') return {} as T;
  return JSON.parse(text) as T;
}
