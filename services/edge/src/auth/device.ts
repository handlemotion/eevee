import { and, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type { Env } from '../env.js';
import * as schema from './schema.js';

/**
 * The desktop device flow: the system browser signs in, the app gets a token.
 *
 * 1. The app opens the browser at `/v1/auth/desktop/start` with its loopback
 *    (or `granola://`) redirect and a PKCE challenge.
 * 2. That endpoint needs a browser session. Without one it sends the browser to
 *    `/signin?next=...`, which posts to Better Auth and comes back.
 * 3. With a session, it mints a one-time code (stored hashed, five minutes,
 *    single use) and redirects to the app with `?code=...&state=...`.
 * 4. The app posts the code and its PKCE verifier to
 *    `/v1/auth/desktop/exchange`, and gets a bearer session token back.
 *
 * No cookie ever reaches the desktop app, and no long-lived key is copied into
 * it: the token is a Better Auth session, revocable from the server side.
 */

export const DEVICE_CODE_TTL_MS = 5 * 60_000;
export const DEVICE_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

export type DeviceErrorCode =
  | 'invalid_redirect'
  | 'invalid_request'
  | 'invalid_code'
  | 'code_used'
  | 'code_expired'
  | 'invalid_verifier';

export class DeviceFlowError extends Error {
  constructor(
    readonly code: DeviceErrorCode,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'DeviceFlowError';
  }
}

/**
 * Only a loopback callback or the app's own scheme. A desktop flow that accepts
 * an arbitrary redirect is an open redirect with a token on the end of it.
 */
export function isAllowedRedirect(uri: string): boolean {
  try {
    const url = new URL(uri);
    if (url.protocol === 'granola:') return true;
    if (url.protocol !== 'http:') return false;
    return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1';
  } catch {
    return false;
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** PKCE S256, base64url with no padding, as every OAuth client sends it. */
export async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(digest);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function newCode(): string {
  return base64url(randomBytes(32));
}

export function newSessionToken(): string {
  return base64url(randomBytes(32));
}

export interface StartInput {
  userId: string;
  redirectUri: string;
  codeChallenge?: string | undefined;
  now?: number;
}

/** Stores a hashed one-time code and returns the code itself, once. */
export async function createDeviceCode(env: Env, input: StartInput): Promise<string> {
  if (!isAllowedRedirect(input.redirectUri)) {
    throw new DeviceFlowError(
      'invalid_redirect',
      'redirect_uri must be a loopback http URL (127.0.0.1 or localhost) or a granola:// URL',
    );
  }
  const code = newCode();
  const now = input.now ?? Date.now();
  const db = drizzle(env.DB, { schema });
  await db.insert(schema.deviceCodes).values({
    codeHash: await sha256Hex(code),
    userId: input.userId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge ?? null,
    expiresAt: new Date(now + DEVICE_CODE_TTL_MS),
    usedAt: null,
    createdAt: new Date(now),
  });
  return code;
}

export interface ExchangeInput {
  code: string;
  codeVerifier?: string | undefined;
  userAgent?: string | undefined;
  ipAddress?: string | undefined;
  now?: number;
}

export interface ExchangeResult {
  token: string;
  expiresAt: string;
  user: { id: string; email: string; name: string };
}

/**
 * Trades a one-time code for a bearer session token.
 *
 * The session is a real Better Auth session row, so `getSession` resolves it
 * from the Authorization header and a revoke on the server ends it everywhere.
 */
export async function exchangeDeviceCode(env: Env, input: ExchangeInput): Promise<ExchangeResult> {
  if (typeof input.code !== 'string' || input.code.trim() === '') {
    throw new DeviceFlowError('invalid_request', 'code is required');
  }
  const now = input.now ?? Date.now();
  const db = drizzle(env.DB, { schema });
  const codeHash = await sha256Hex(input.code);

  const [row] = await db.select().from(schema.deviceCodes).where(eq(schema.deviceCodes.codeHash, codeHash)).limit(1);
  if (row === undefined) throw new DeviceFlowError('invalid_code', 'That code is not valid.', 400);
  if (row.usedAt !== null) throw new DeviceFlowError('code_used', 'That code has already been used.', 400);
  if (row.expiresAt.getTime() <= now) throw new DeviceFlowError('code_expired', 'That code has expired.', 400);

  if (row.codeChallenge !== null) {
    if (typeof input.codeVerifier !== 'string' || input.codeVerifier === '') {
      throw new DeviceFlowError('invalid_verifier', 'code_verifier is required for this code.');
    }
    if ((await s256(input.codeVerifier)) !== row.codeChallenge) {
      throw new DeviceFlowError('invalid_verifier', 'The code verifier does not match the challenge.');
    }
  }

  // Single use: the update is conditional on the row still being unused.
  const claimed = await db
    .update(schema.deviceCodes)
    .set({ usedAt: new Date(now) })
    .where(and(eq(schema.deviceCodes.codeHash, codeHash), isNull(schema.deviceCodes.usedAt)))
    .returning({ codeHash: schema.deviceCodes.codeHash });
  if (claimed.length === 0) throw new DeviceFlowError('code_used', 'That code has already been used.', 400);

  const [account] = await db.select().from(schema.user).where(eq(schema.user.id, row.userId)).limit(1);
  if (account === undefined) throw new DeviceFlowError('invalid_code', 'That code belongs to no account.', 400);

  const token = newSessionToken();
  const expiresAt = new Date(now + DEVICE_SESSION_TTL_MS);
  await db.insert(schema.session).values({
    id: crypto.randomUUID(),
    token,
    userId: account.id,
    expiresAt,
    createdAt: new Date(now),
    updatedAt: new Date(now),
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? 'granola-desktop',
  });

  return {
    token,
    expiresAt: expiresAt.toISOString(),
    user: { id: account.id, email: account.email, name: account.name },
  };
}
