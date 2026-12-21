// Desktop device flow: one-time PKCE-checked code traded for a Better Auth bearer session token.
import type { Env } from '../env.js';

const CODE_TTL_MS = 5 * 60_000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class DeviceFlowError extends Error {
  constructor(
    readonly status: 400 | 401,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function isAllowedRedirectUri(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol === 'eevee:') return true;
  if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return true;
  }
  return false;
}

async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  let s = '';
  for (const byte of new Uint8Array(digest)) s += String.fromCharCode(byte);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomToken(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  let s = '';
  for (const byte of buf) s += String.fromCharCode(byte);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function createDeviceCode(
  env: Env,
  input: { userId: string; redirectUri: string; codeChallenge?: string },
): Promise<string> {
  if (!isAllowedRedirectUri(input.redirectUri)) {
    throw new DeviceFlowError(400, 'invalid_redirect_uri', 'redirect_uri must be a loopback http://127.0.0.1 URL or eevee:// deep link');
  }
  const code = randomToken(32);
  const codeHash = await sha256Base64Url(code);
  const now = Date.now();
  await env.DB.prepare(
    'insert into device_codes (code_hash, user_id, redirect_uri, code_challenge, expires_at, created_at) values (?, ?, ?, ?, ?, ?)',
  )
    .bind(codeHash, input.userId, input.redirectUri, input.codeChallenge ?? null, now + CODE_TTL_MS, now)
    .run();
  return code;
}

export async function exchangeDeviceCode(
  env: Env,
  input: { code: string; codeVerifier?: string; userAgent?: string },
): Promise<{ token: string; expiresAt: string; user: { id: string; email: string; name: string; image: string | null } }> {
  if (!input.code.trim()) {
    throw new DeviceFlowError(400, 'invalid_code', 'code is required');
  }
  const codeHash = await sha256Base64Url(input.code.trim());
  const row = await env.DB.prepare(
    'select code_hash, user_id, code_challenge, expires_at, used_at from device_codes where code_hash = ?',
  )
    .bind(codeHash)
    .first<{
      code_hash: string;
      user_id: string;
      code_challenge: string | null;
      expires_at: number;
      used_at: number | null;
    }>();

  if (!row || row.used_at !== null || row.expires_at < Date.now()) {
    throw new DeviceFlowError(401, 'invalid_code', 'Code is invalid or expired');
  }
  if (row.code_challenge) {
    if (!input.codeVerifier) {
      throw new DeviceFlowError(400, 'invalid_verifier', 'code_verifier is required');
    }
    const derived = await sha256Base64Url(input.codeVerifier);
    if (derived !== row.code_challenge) {
      throw new DeviceFlowError(401, 'invalid_verifier', 'PKCE verification failed');
    }
  }

  const now = Date.now();
  const claimed = await env.DB.prepare('update device_codes set used_at = ? where code_hash = ? and used_at is null')
    .bind(now, codeHash)
    .run();
  if ((claimed.meta.changes ?? 0) !== 1) {
    throw new DeviceFlowError(401, 'invalid_code', 'Code has already been used');
  }

  const user = await env.DB.prepare('select id, email, name, image from "user" where id = ?')
    .bind(row.user_id)
    .first<{ id: string; email: string; name: string; image: string | null }>();
  if (!user) throw new DeviceFlowError(401, 'user_not_found', 'User account no longer exists');

  const sessionId = crypto.randomUUID();
  const token = randomToken(32);
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + SESSION_TTL_MS).toISOString();

  await env.DB.prepare(
    'insert into "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userAgent", "userId") values (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(sessionId, expiresIso, token, nowIso, nowIso, input.userAgent ?? 'Eevee Desktop', user.id)
    .run();

  return {
    token,
    expiresAt: expiresIso,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      image: user.image ?? null,
    },
  };
}
