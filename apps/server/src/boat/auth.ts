// Adapted from handlemotion/dorks apps/cloud/src/runtime/boatAuth.ts.
// Sign in with Boat (https://docs.boat.dev/oauth-apps): confidential OAuth 2.0 client with PKCE,
// per-user refresh-token rotation lease, and grace-minute retry safety.
import { waitUntil } from 'cloudflare:workers';
import type { Env } from '../env.js';
import { deleteSecret, getSecretRow, replaceSecret, setSecret } from '../secrets.js';

export const BOAT_OAUTH = 'BOAT_OAUTH';
export const BOAT_OAUTH_ISSUER = 'https://boat.dev/api/boat/oauth2';
export const BOAT_CALLBACK_PATH = '/v1/boat/callback';

export const BOAT_SCOPES = [
  'account.read',
  'sandbox.read',
  'sandbox.create',
  'sandbox.resume',
  'sandbox.fork',
  'sandbox.update',
  'sandbox.stop',
  'sandbox.delete',
  'exec',
  'file.read',
  'file.write',
  'snapshot.read',
  'snapshot.write',
];

const STATE_TTL_MS = 15 * 60_000;
const EARLY_MS = 5 * 60_000;
const LEASE_MS = 20_000;
const WAIT_MS = 30_000;
const CALL_MS = 8_000;
const GRACE_MS = 45_000;
const BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 10 * 60_000;
const TRIES = 4;

export interface BoatToken {
  access: string;
  refresh: string;
  expiresAt: number;
  scope: string;
}

export class BoatAuthError extends Error {
  constructor(
    readonly status: 400 | 401 | 502 | 503,
    readonly code: string,
    message: string,
    readonly unanswered = false,
  ) {
    super(message);
  }
}

export const boatOAuthConfigured = (env: Env) =>
  Boolean(env.BOAT_OAUTH_CLIENT_ID?.trim() && env.BOAT_OAUTH_CLIENT_SECRET?.trim());

const issuer = (env: Env) => ((env.DEV === '1' && env.BOAT_OAUTH_URL) || BOAT_OAUTH_ISSUER).replace(/\/$/, '');

export const boatCallbackUri = (env: Env, requestUrl: string) =>
  `${new URL(env.BETTER_AUTH_URL || requestUrl).origin}${BOAT_CALLBACK_PATH}`;

const b64url = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s: string) => b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));

export async function createBoatAuthorizeUrl(
  env: Env,
  userId: string,
  requestUrl: string,
  returnTo: string | null = '/',
): Promise<{ url: string; expiresAt: number }> {
  if (!boatOAuthConfigured(env)) {
    throw new BoatAuthError(
      503,
      'boat_oauth_not_configured',
      'Boat OAuth is not configured on this server yet (set BOAT_OAUTH_CLIENT_ID and BOAT_OAUTH_CLIENT_SECRET).',
    );
  }
  const state = random();
  const verifier = random(48);
  const challenge = await sha256(verifier);
  const now = Date.now();
  const expiresAt = now + STATE_TTL_MS;

  await env.DB.batch([
    env.DB.prepare('delete from boat_oauth_states where expires_at < ?').bind(now),
    env.DB.prepare(
      'insert into boat_oauth_states (state, user_id, verifier, return_to, expires_at) values (?, ?, ?, ?, ?)',
    ).bind(state, userId, verifier, returnTo, expiresAt),
  ]);

  const u = new URL(`${issuer(env)}/authorize`);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', env.BOAT_OAUTH_CLIENT_ID!.trim());
  u.searchParams.set('redirect_uri', boatCallbackUri(env, requestUrl));
  u.searchParams.set('scope', BOAT_SCOPES.join(' '));
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return { url: u.href, expiresAt };
}

export async function takeBoatState(env: Env, state: string) {
  const row = await env.DB.prepare(
    'delete from boat_oauth_states where state = ? returning user_id, verifier, return_to, expires_at',
  )
    .bind(state)
    .first<{ user_id: string; verifier: string; return_to: string | null; expires_at: number }>();
  return row && row.expires_at > Date.now() ? row : null;
}

async function tokenCall(env: Env, body: Record<string, string>): Promise<BoatToken> {
  let res: Response;
  try {
    res = await fetch(`${issuer(env)}/token`, {
      method: 'POST',
      signal: AbortSignal.timeout(CALL_MS),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({
        ...body,
        client_id: env.BOAT_OAUTH_CLIENT_ID!.trim(),
        client_secret: env.BOAT_OAUTH_CLIENT_SECRET!.trim(),
      }),
    });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new BoatAuthError(
      502,
      'boat_error',
      timedOut ? `Boat did not answer within ${CALL_MS / 1000}s` : `Boat unreachable (${e instanceof Error ? e.message : String(e)})`,
      true,
    );
  }

  const text = await res.text().catch(() => '');
  type BoatTokenResponse = {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
    error_description?: string;
  };
  let j: BoatTokenResponse | null = null;
  try {
    j = JSON.parse(text) as BoatTokenResponse;
  } catch {
    // non-json
  }

  if (res.ok && j?.access_token && j.refresh_token) {
    return {
      access: j.access_token,
      refresh: j.refresh_token,
      expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000,
      scope: j.scope ?? '',
    };
  }
  const why = [`HTTP ${res.status}`, j?.error, j?.error_description ?? (j ? null : text.slice(0, 200) || null)].filter(Boolean).join(': ');
  if (j?.error === 'invalid_grant') {
    throw new BoatAuthError(401, 'boat_revoked', `Boat refused Eevee's sign-in (${why}): connect Boat again`);
  }
  throw new BoatAuthError(res.status === 429 || res.status >= 500 ? 503 : 502, 'boat_error', `Boat sign-in: ${why}`, res.status >= 500 && !j?.error);
}

const clearStatus = (env: Env, userId: string) =>
  env.DB.prepare(
    'update boat_oauth_refresh set attempt_hash = null, attempt_at = null, failures = 0, retry_at = null, last_error = null, last_error_at = null, revoked_reason = null, revoked_at = null where user_id = ?',
  ).bind(userId);

export async function connectBoatWithCode(
  env: Env,
  userId: string,
  code: string,
  verifier: string,
  requestUrl: string,
): Promise<void> {
  const token = await tokenCall(env, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: boatCallbackUri(env, requestUrl),
    code_verifier: verifier,
  });
  await setSecret(env, userId, BOAT_OAUTH, JSON.stringify(token));
  await env.DB.batch([
    env.DB.prepare('delete from boat_oauth_states where user_id = ?').bind(userId),
    clearStatus(env, userId),
  ]);
}

interface RefreshRow {
  holder: string;
  until: number;
  attempt_hash: string | null;
  attempt_at: number | null;
  failures: number;
  retry_at: number | null;
  last_error: string | null;
  last_error_at: number | null;
  revoked_reason: string | null;
  revoked_at: number | null;
}

const refreshRow = (env: Env, userId: string) =>
  env.DB.prepare('select * from boat_oauth_refresh where user_id = ?').bind(userId).first<RefreshRow>();

export async function getBoatAuthStatus(env: Env, userId: string) {
  const [oauthRow, r] = await Promise.all([
    getSecretRow(env, userId, BOAT_OAUTH).catch(() => undefined),
    refreshRow(env, userId).catch(() => null),
  ]);
  return {
    oauthConfigured: boatOAuthConfigured(env),
    connected: Boolean(oauthRow),
    lastFailure: r?.last_error && r.last_error_at ? { at: r.last_error_at, reason: r.last_error } : null,
    revoked: r?.revoked_reason && r.revoked_at ? { at: r.revoked_at, reason: r.revoked_reason } : null,
  };
}

async function takeLease(env: Env, userId: string, holder: string): Promise<'taken' | 'held' | 'backoff'> {
  const now = Date.now();
  const r = await env.DB.prepare(
    'insert into boat_oauth_refresh (user_id, holder, until) values (?, ?, ?) ' +
      'on conflict (user_id) do update set holder = excluded.holder, until = excluded.until ' +
      'where boat_oauth_refresh.until < ? and (boat_oauth_refresh.retry_at is null or boat_oauth_refresh.retry_at <= ? or boat_oauth_refresh.attempt_hash is not null) ' +
      'returning holder',
  )
    .bind(userId, holder, now + LEASE_MS, now, now)
    .first<{ holder: string }>();
  if (r?.holder === holder) return 'taken';
  const cur = await refreshRow(env, userId);
  return cur && cur.until < now && cur.retry_at && cur.retry_at > now && !cur.attempt_hash ? 'backoff' : 'held';
}

async function storeRefreshed(env: Env, userId: string, row: { enc: string }, prev: BoatToken, next: BoatToken) {
  const value = JSON.stringify(next);
  if (await replaceSecret(env, userId, BOAT_OAUTH, value, row.enc)) return;
  const cur = await getSecretRow(env, userId, BOAT_OAUTH);
  if (cur && (JSON.parse(cur.value) as BoatToken).refresh === prev.refresh) {
    await replaceSecret(env, userId, BOAT_OAUTH, value, cur.enc);
  }
}

async function refresh(env: Env, userId: string, seenEnc: string, holder: string): Promise<string | undefined> {
  const row = await getSecretRow(env, userId, BOAT_OAUTH);
  if (!row) return undefined;
  const t = JSON.parse(row.value) as BoatToken;
  if (row.enc !== seenEnc && t.expiresAt > Date.now() + EARLY_MS) return t.access;

  const hash = await sha256(t.refresh);
  const prev = await refreshRow(env, userId);
  let first = Date.now();
  if (prev?.attempt_hash === hash && prev.attempt_at) {
    first = prev.attempt_at;
  } else {
    await env.DB.prepare('update boat_oauth_refresh set attempt_hash = ?, attempt_at = ? where user_id = ? and holder = ?')
      .bind(hash, first, userId, holder)
      .run();
  }

  let next: BoatToken | undefined;
  let failure: BoatAuthError | undefined;
  for (let i = 0; ; i++) {
    try {
      next = await tokenCall(env, { grant_type: 'refresh_token', refresh_token: t.refresh });
      break;
    } catch (e) {
      failure = e instanceof BoatAuthError ? e : new BoatAuthError(502, 'boat_error', String(e), true);
      if (failure.code === 'boat_revoked') break;
      if (!failure.unanswered && failure.status !== 503) break;
      const pause = 1000 * 2 ** i;
      if (i + 1 >= TRIES || Date.now() + pause + CALL_MS - first > GRACE_MS) break;
      await new Promise((r) => setTimeout(r, pause));
      const { meta } = await env.DB.prepare('update boat_oauth_refresh set until = ? where user_id = ? and holder = ?')
        .bind(Date.now() + LEASE_MS, userId, holder)
        .run();
      if (!meta.changes) break;
    }
  }

  if (next) {
    await storeRefreshed(env, userId, row, t, next);
    await env.DB.prepare(
      'update boat_oauth_refresh set attempt_hash = null, attempt_at = null, failures = 0, retry_at = null, last_error = null, last_error_at = null where user_id = ?',
    )
      .bind(userId)
      .run();
    return next.access;
  }

  const e = failure!;
  const now = Date.now();
  if (e.code === 'boat_revoked') {
    const { meta } = await env.DB.prepare('delete from user_secrets where user_id = ? and name = ? and value_enc = ?')
      .bind(userId, BOAT_OAUTH, row.enc)
      .run();
    if (!meta.changes) {
      const cur = await getSecretRow(env, userId, BOAT_OAUTH);
      return cur ? (JSON.parse(cur.value) as BoatToken).access : undefined;
    }
    await env.DB.prepare(
      'update boat_oauth_refresh set attempt_hash = null, attempt_at = null, failures = 0, retry_at = null, last_error = ?, last_error_at = ?, revoked_reason = ?, revoked_at = ? where user_id = ?',
    )
      .bind(e.message, now, e.message, now, userId)
      .run();
    return undefined;
  }

  const failures = (prev?.failures ?? 0) + 1;
  const wait = Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** (failures - 1));
  const lost = !e.unanswered || now - first > GRACE_MS;
  await env.DB.prepare(
    `update boat_oauth_refresh set failures = ?, retry_at = ?, last_error = ?, last_error_at = ?${lost ? ', attempt_hash = null, attempt_at = null' : ''} where user_id = ?`,
  )
    .bind(failures, now + wait, e.message, now, userId)
    .run();
  if (t.expiresAt > Date.now()) return t.access;
  throw new BoatAuthError(503, 'boat_unavailable', `Boat's sign-in could not be renewed (${e.message})`);
}

/** Returns a valid Boat OAuth access token for this user (refreshing under a D1 lease if needed). */
export async function userBoatKey(env: Env, userId: string): Promise<string | undefined> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const row = await getSecretRow(env, userId, BOAT_OAUTH);
    if (!row) return undefined;
    const t = JSON.parse(row.value) as BoatToken;
    if (t.expiresAt > Date.now() + EARLY_MS) return t.access;
    if (!boatOAuthConfigured(env)) return t.expiresAt > Date.now() ? t.access : undefined;

    const holder = crypto.randomUUID();
    const lease = await takeLease(env, userId, holder);
    if (lease === 'backoff') {
      if (t.expiresAt > Date.now()) return t.access;
      const r = await refreshRow(env, userId);
      throw new BoatAuthError(503, 'boat_unavailable', `Boat's sign-in could not be renewed (${r?.last_error ?? 'unknown'})`);
    }
    if (lease === 'taken') {
      const job = (async () => {
        try {
          return await refresh(env, userId, row.enc, holder);
        } finally {
          await env.DB.prepare('update boat_oauth_refresh set until = 0 where user_id = ? and holder = ?')
            .bind(userId, holder)
            .run();
        }
      })();
      waitUntil(job.catch(() => {}));
      return await job;
    }
    if (Date.now() > deadline) {
      throw new BoatAuthError(503, 'boat_busy', 'Boat sign-in is being renewed; try again in a moment.');
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}

export async function disconnectBoat(env: Env, userId: string): Promise<void> {
  const row = await getSecretRow(env, userId, BOAT_OAUTH).catch(() => undefined);
  await env.DB.batch([
    env.DB.prepare('delete from boat_oauth_states where user_id = ?').bind(userId),
    clearStatus(env, userId),
  ]);
  if (!row) return;
  await deleteSecret(env, userId, BOAT_OAUTH);
  if (!boatOAuthConfigured(env)) return;
  const t = JSON.parse(row.value) as BoatToken;
  await fetch(`${issuer(env)}/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      token: t.refresh,
      token_type_hint: 'refresh_token',
      client_id: env.BOAT_OAUTH_CLIENT_ID!.trim(),
      client_secret: env.BOAT_OAUTH_CLIENT_SECRET!.trim(),
    }),
  }).catch(() => {});
}
