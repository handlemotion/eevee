/**
 * Scoped HMAC-SHA256 bearer tokens for in-sandbox task helpers (`eevee-task`, `eevee-input`, `eevee-secret`).
 *
 * Format: `task_v1.<userId>.<taskId>.<hex>`
 * Strictly scoped to one user + one task while that task is active (`provisioning`, `running`, or `paused`).
 * Automatically invalid once the task finishes, fails, or is cancelled.
 */

import type { Env } from '../env.js';

const TOKEN_PREFIX = 'task_v1';

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const computeMac = (secret: string, userId: string, taskId: string) =>
  hmacHex(secret, `eevee-task-runtime-v1|${userId}|${taskId}`);

const SCREEN_TICKET_TTL_MS = 60_000;
const screenTicketMac = (secret: string, userId: string, taskId: string, expiresAt: string) =>
  hmacHex(secret, `eevee-task-screen-v1|${userId}|${taskId}|${expiresAt}`);

/**
 * A one-minute pass to open one task's live screen. Browsers cannot put a bearer token on a WebSocket and the
 * desktop app has no session cookie, so signed-in clients trade their session for this and put it in the URL.
 */
export async function mintScreenTicket(env: Env, userId: string, taskId: string, now = Date.now()): Promise<string | null> {
  const secret = resolveTaskTokenSecret(env);
  if (!secret) return null;
  const expiresAt = String(now + SCREEN_TICKET_TTL_MS);
  return [userId, taskId, expiresAt, await screenTicketMac(secret, userId, taskId, expiresAt)].join('.');
}

export async function verifyScreenTicket(env: Env, ticket: string, now = Date.now()): Promise<VerifiedTaskToken | null> {
  const secret = resolveTaskTokenSecret(env);
  const [userId, taskId, expiresAt, mac, ...extra] = ticket.split('.');
  if (!secret || !userId || !taskId || !expiresAt || !mac || extra.length > 0) return null;
  if (!constantTimeHexEqual(mac, await screenTicketMac(secret, userId, taskId, expiresAt))) return null;
  return Number(expiresAt) > now ? { userId, taskId } : null;
}

export function resolveTaskTokenSecret(env: Env): string | null {
  return env.SECRETS_KEK?.trim() || env.BETTER_AUTH_SECRET?.trim() || null;
}

export async function mintTaskRuntimeToken(env: Env, userId: string, taskId: string): Promise<string | null> {
  const secret = resolveTaskTokenSecret(env);
  if (!secret) return null;
  const mac = await computeMac(secret, userId, taskId);
  return `${TOKEN_PREFIX}.${userId}.${taskId}.${mac}`;
}

export interface VerifiedTaskToken {
  userId: string;
  taskId: string;
}

export async function verifyTaskRuntimeTokenFormat(
  secret: string,
  rawToken: string,
): Promise<VerifiedTaskToken | null> {
  const parts = rawToken.trim().split('.');
  if (parts.length !== 4 || parts[0] !== TOKEN_PREFIX) return null;
  const [, userId, taskId, providedMac] = parts;
  if (!userId || !taskId || !providedMac || !/^[0-9a-f]{64}$/.test(providedMac)) return null;
  const expectedMac = await computeMac(secret, userId, taskId);
  if (!constantTimeHexEqual(providedMac, expectedMac)) return null;
  return { userId, taskId };
}

/**
 * Authenticates `Authorization: Bearer task_v1.<userId>.<taskId>.<mac>` and verifies that the
 * task belongs to `userId`, matches `expectedTaskId` (when provided), and is not terminal.
 */
export async function authenticateTaskRuntimeRequest(
  env: Env,
  authHeader: string | null | undefined,
  expectedTaskId?: string,
): Promise<VerifiedTaskToken | null> {
  const secret = resolveTaskTokenSecret(env);
  if (!secret || !authHeader) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!m?.[1]) return null;

  const verified = await verifyTaskRuntimeTokenFormat(secret, m[1]);
  if (!verified) return null;
  if (expectedTaskId && verified.taskId !== expectedTaskId) return null;

  const row = await env.DB.prepare('select status from tasks where id = ? and user_id = ?')
    .bind(verified.taskId, verified.userId)
    .first<{ status: string }>();
  if (!row) return null;
  if (row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') {
    return null;
  }
  return verified;
}
