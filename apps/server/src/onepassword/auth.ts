// 1Password for Agents (Agentic Autofill) OAuth 2.0 + PKCE and Service Account support.
// Spec: https://www.1password.dev/agentic-autofill/partners/connect
//       https://www.1password.dev/agentic-autofill/partners/disconnect
//
// Supports two connection modes per user:
// 1. `agentic_autofill`: Official 1Password for Agents OAuth 2.0 with PKCE + integration_key
//    (captured from the callback URL fragment), HTTP Basic auth token exchange, 15m access tokens
//    with serialized refresh-token rotation under a D1 lease, and `self:revoke` on disconnect.
// 2. `service_account`: Vault-scoped 1Password Service Account token (`OP_SERVICE_ACCOUNT_TOKEN`)
//    for immediate headless `op` CLI / SDK login access in Boat sandboxes without waiting for
//    OAuth partner onboarding.
import { waitUntil } from 'cloudflare:workers';
import type { Env } from '../env.js';
import { deleteSecret, getSecret, getSecretRow, replaceSecret, setSecret } from '../secrets.js';
import {
  normalizeApiOrigin,
  ONEPASSWORD_CALLBACK_PATH,
  ONEPASSWORD_DEFAULT_API_ORIGIN,
  ONEPASSWORD_DEFAULT_WEB_ORIGIN,
  ONEPASSWORD_INTEGRATION_KEY,
  ONEPASSWORD_OAUTH,
  ONEPASSWORD_SCOPES,
  OnePasswordAuthError,
  OP_SERVICE_ACCOUNT_TOKEN,
  validateServiceAccountToken,
  type OnePasswordCredentials,
  type OnePasswordMode,
} from './helpers.js';

export {
  normalizeApiOrigin,
  ONEPASSWORD_CALLBACK_PATH,
  ONEPASSWORD_DEFAULT_API_ORIGIN,
  ONEPASSWORD_DEFAULT_WEB_ORIGIN,
  ONEPASSWORD_INTEGRATION_KEY,
  ONEPASSWORD_OAUTH,
  ONEPASSWORD_SCOPES,
  OnePasswordAuthError,
  OP_SERVICE_ACCOUNT_TOKEN,
  validateServiceAccountToken,
  type OnePasswordCredentials,
  type OnePasswordMode,
};

const STATE_TTL_MS = 15 * 60_000;
const EARLY_MS = 3 * 60_000; // Access tokens expire in 15m; refresh 3m early.
const LEASE_MS = 20_000;
const WAIT_MS = 30_000;
const CALL_MS = 8_000;
const GRACE_MS = 45_000;
const BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 10 * 60_000;
const TRIES = 4;

export interface OnePasswordToken {
  access: string;
  refresh: string;
  expiresAt: number;
  scope: string;
  apiOrigin?: string;
}

export const onePasswordOAuthConfigured = (env: Env): boolean =>
  Boolean(env.ONEPASSWORD_OAUTH_CLIENT_ID?.trim() && env.ONEPASSWORD_OAUTH_CLIENT_SECRET?.trim());

const webOrigin = (env: Env): string =>
  (env.ONEPASSWORD_WEB_ORIGIN?.trim() || ONEPASSWORD_DEFAULT_WEB_ORIGIN).replace(/\/$/, '');

const defaultApiOrigin = (env: Env): string =>
  (env.ONEPASSWORD_API_ORIGIN?.trim() || ONEPASSWORD_DEFAULT_API_ORIGIN).replace(/\/$/, '');

export const onePasswordCallbackUri = (env: Env, requestUrl: string): string =>
  `${new URL(env.BETTER_AUTH_URL || requestUrl).origin}${ONEPASSWORD_CALLBACK_PATH}`;

const b64url = (bytes: Uint8Array): string => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const random = (n = 32): string => b64url(crypto.getRandomValues(new Uint8Array(n)));

const sha256 = async (s: string): Promise<string> =>
  b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));

function basicAuthHeader(env: Env): string {
  const id = env.ONEPASSWORD_OAUTH_CLIENT_ID!.trim();
  const secret = env.ONEPASSWORD_OAUTH_CLIENT_SECRET!.trim();
  return `Basic ${btoa(`${id}:${secret}`)}`;
}

export async function createOnePasswordAuthorizeUrl(
  env: Env,
  userId: string,
  requestUrl: string,
  returnTo: string | null = '/',
): Promise<{ url: string; expiresAt: number }> {
  if (!onePasswordOAuthConfigured(env)) {
    throw new OnePasswordAuthError(
      503,
      'onepassword_oauth_not_configured',
      '1Password for Agents OAuth is not configured on this server yet (set ONEPASSWORD_OAUTH_CLIENT_ID and ONEPASSWORD_OAUTH_CLIENT_SECRET).',
    );
  }

  const state = random();
  const verifier = random(48);
  const challenge = await sha256(verifier);
  const now = Date.now();
  const expiresAt = now + STATE_TTL_MS;

  await env.DB.batch([
    env.DB.prepare('delete from onepassword_oauth_states where expires_at < ?').bind(now),
    env.DB.prepare(
      'insert into onepassword_oauth_states (state, user_id, verifier, return_to, expires_at) values (?, ?, ?, ?, ?)',
    ).bind(state, userId, verifier, returnTo, expiresAt),
  ]);

  // Note: 1Password requires `/oauth/authorize` (no `/v1`) and `%20`-encoded scopes.
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: env.ONEPASSWORD_OAUTH_CLIENT_ID!.trim(),
    redirect_uri: onePasswordCallbackUri(env, requestUrl),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  const scopeParam = ONEPASSWORD_SCOPES.map(encodeURIComponent).join('%20');
  const url = `${webOrigin(env)}/oauth/authorize?${params.toString()}&scope=${scopeParam}`;
  return { url, expiresAt };
}

async function takeOnePasswordState(env: Env, state: string, userId: string) {
  const row = await env.DB.prepare(
    'delete from onepassword_oauth_states where state = ? and user_id = ? returning user_id, verifier, return_to, expires_at',
  )
    .bind(state, userId)
    .first<{ user_id: string; verifier: string; return_to: string | null; expires_at: number }>();
  return row && row.expires_at > Date.now() ? row : null;
}

async function tokenCall(
  env: Env,
  apiOriginUrl: string,
  body: Record<string, string>,
): Promise<OnePasswordToken> {
  let res: Response;
  try {
    // 1Password requires HTTP Basic auth ONLY (never client_id in form body).
    res = await fetch(`${apiOriginUrl}/v1/oauth/token`, {
      method: 'POST',
      signal: AbortSignal.timeout(CALL_MS),
      headers: {
        authorization: basicAuthHeader(env),
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams(body),
    });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new OnePasswordAuthError(
      502,
      'onepassword_error',
      timedOut
        ? `1Password did not answer within ${CALL_MS / 1000}s`
        : `1Password unreachable (${e instanceof Error ? e.message : String(e)})`,
      true,
    );
  }

  const text = await res.text().catch(() => '');
  type OpTokenResponse = {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
    error_description?: string;
  };
  let j: OpTokenResponse | null = null;
  try {
    j = JSON.parse(text) as OpTokenResponse;
  } catch {
    // non-json
  }

  if (res.ok && j?.access_token && j.refresh_token) {
    return {
      access: j.access_token,
      refresh: j.refresh_token,
      expiresAt: Date.now() + (j.expires_in ?? 900) * 1000,
      scope: j.scope ?? ONEPASSWORD_SCOPES.join(' '),
      apiOrigin: apiOriginUrl,
    };
  }

  const why = [
    `HTTP ${res.status}`,
    j?.error,
    j?.error_description ?? (j ? null : text.slice(0, 200) || null),
  ]
    .filter(Boolean)
    .join(': ');

  if (res.status === 429 || j?.error === 'slow_down') {
    const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
    throw new OnePasswordAuthError(
      429,
      'slow_down',
      `1Password rate limit reached (${why})`,
      false,
      Number.isFinite(retryAfter) ? retryAfter : 60,
    );
  }

  if (j?.error === 'invalid_grant') {
    throw new OnePasswordAuthError(
      401,
      'onepassword_revoked',
      `1Password refused Eevee's sign-in (${why}): connect 1Password again`,
    );
  }

  throw new OnePasswordAuthError(
    res.status >= 500 ? 503 : 502,
    'onepassword_error',
    `1Password sign-in: ${why}`,
    res.status >= 500 && !j?.error,
  );
}

const clearStatus = (env: Env, userId: string) =>
  env.DB.prepare(
    'update onepassword_oauth_refresh set attempt_hash = null, attempt_at = null, failures = 0, retry_at = null, last_error = null, last_error_at = null, revoked_reason = null, revoked_at = null where user_id = ?',
  ).bind(userId);

export interface OnePasswordCallbackInput {
  code: string;
  state: string;
  integrationKey?: string;
  baseUrl?: string;
  requestUrl: string;
}

/**
 * Completes the 1Password for Agents OAuth callback from the browser SPA page.
 * Per 1Password's spec, stores `integration_key` BEFORE exchanging the code,
 * and preserves an existing key on reconnects when the fragment is omitted.
 */
export async function completeOnePasswordCallback(
  env: Env,
  userId: string,
  input: OnePasswordCallbackInput,
): Promise<{ returnTo: string }> {
  if (!onePasswordOAuthConfigured(env)) {
    throw new OnePasswordAuthError(
      503,
      'onepassword_oauth_not_configured',
      '1Password for Agents OAuth is not configured on this server.',
    );
  }

  const code = input.code?.trim() ?? '';
  const state = input.state?.trim() ?? '';
  if (!code || !state) {
    throw new OnePasswordAuthError(400, 'missing_code', 'Missing authorization code or state.');
  }

  const saved = await takeOnePasswordState(env, state, userId);
  if (!saved) {
    throw new OnePasswordAuthError(400, 'expired_state', '1Password authorization state expired or did not match. Try connecting again.');
  }

  // Persist integration_key FIRST (before exchanging the code), and never overwrite with empty.
  const incomingKey = input.integrationKey?.trim();
  if (incomingKey) {
    await setSecret(env, userId, ONEPASSWORD_INTEGRATION_KEY, incomingKey);
  } else {
    const existingKey = await getSecret(env, userId, ONEPASSWORD_INTEGRATION_KEY).catch(() => undefined);
    if (!existingKey) {
      throw new OnePasswordAuthError(
        400,
        'missing_integration_key',
        '1Password did not return an integration key. Disconnect and try connecting again.',
      );
    }
  }

  const apiOriginUrl = normalizeApiOrigin(input.baseUrl, defaultApiOrigin(env));
  const token = await tokenCall(env, apiOriginUrl, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: onePasswordCallbackUri(env, input.requestUrl),
    code_verifier: saved.verifier,
  });

  await setSecret(env, userId, ONEPASSWORD_OAUTH, JSON.stringify(token));
  await env.DB.batch([
    env.DB.prepare('delete from onepassword_oauth_states where user_id = ?').bind(userId),
    clearStatus(env, userId),
  ]);

  const returnTo = saved.return_to && saved.return_to.startsWith('/') ? saved.return_to : '/';
  return { returnTo };
}

export async function connectOnePasswordServiceAccount(
  env: Env,
  userId: string,
  rawToken: string,
): Promise<void> {
  const token = validateServiceAccountToken(rawToken);
  await setSecret(env, userId, OP_SERVICE_ACCOUNT_TOKEN, token);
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
  env.DB.prepare('select * from onepassword_oauth_refresh where user_id = ?')
    .bind(userId)
    .first<RefreshRow>();

export async function getOnePasswordStatus(env: Env, userId: string) {
  const [oauthRow, keyRow, saRow, r] = await Promise.all([
    getSecretRow(env, userId, ONEPASSWORD_OAUTH).catch(() => undefined),
    getSecretRow(env, userId, ONEPASSWORD_INTEGRATION_KEY).catch(() => undefined),
    getSecretRow(env, userId, OP_SERVICE_ACCOUNT_TOKEN).catch(() => undefined),
    refreshRow(env, userId).catch(() => null),
  ]);

  const hasOAuth = Boolean(oauthRow && keyRow);
  const hasServiceAccount = Boolean(saRow);
  const mode: OnePasswordMode | null = hasOAuth
    ? 'agentic_autofill'
    : hasServiceAccount
      ? 'service_account'
      : null;

  return {
    oauthConfigured: onePasswordOAuthConfigured(env),
    connected: hasOAuth || hasServiceAccount,
    mode,
    hasIntegrationKey: Boolean(keyRow),
    lastFailure: r?.last_error && r.last_error_at ? { at: r.last_error_at, reason: r.last_error } : null,
    revoked: r?.revoked_reason && r.revoked_at ? { at: r.revoked_at, reason: r.revoked_reason } : null,
  };
}

async function takeLease(env: Env, userId: string, holder: string): Promise<'taken' | 'held' | 'backoff'> {
  const now = Date.now();
  const r = await env.DB.prepare(
    'insert into onepassword_oauth_refresh (user_id, holder, until) values (?, ?, ?) ' +
      'on conflict (user_id) do update set holder = excluded.holder, until = excluded.until ' +
      'where onepassword_oauth_refresh.until < ? and (onepassword_oauth_refresh.retry_at is null or onepassword_oauth_refresh.retry_at <= ? or onepassword_oauth_refresh.attempt_hash is not null) ' +
      'returning holder',
  )
    .bind(userId, holder, now + LEASE_MS, now, now)
    .first<{ holder: string }>();
  if (r?.holder === holder) return 'taken';
  const cur = await refreshRow(env, userId);
  return cur && cur.until < now && cur.retry_at && cur.retry_at > now && !cur.attempt_hash ? 'backoff' : 'held';
}

async function storeRefreshed(
  env: Env,
  userId: string,
  row: { enc: string },
  prev: OnePasswordToken,
  next: OnePasswordToken,
) {
  const value = JSON.stringify(next);
  if (await replaceSecret(env, userId, ONEPASSWORD_OAUTH, value, row.enc)) return;
  const cur = await getSecretRow(env, userId, ONEPASSWORD_OAUTH);
  if (cur && (JSON.parse(cur.value) as OnePasswordToken).refresh === prev.refresh) {
    await replaceSecret(env, userId, ONEPASSWORD_OAUTH, value, cur.enc);
  }
}

async function refresh(
  env: Env,
  userId: string,
  seenEnc: string,
  holder: string,
): Promise<OnePasswordToken | undefined> {
  const row = await getSecretRow(env, userId, ONEPASSWORD_OAUTH);
  if (!row) return undefined;
  const t = JSON.parse(row.value) as OnePasswordToken;
  if (row.enc !== seenEnc && t.expiresAt > Date.now() + EARLY_MS) return t;

  const hash = await sha256(t.refresh);
  const prev = await refreshRow(env, userId);
  let first = Date.now();
  if (prev?.attempt_hash === hash && prev.attempt_at) {
    first = prev.attempt_at;
  } else {
    await env.DB.prepare(
      'update onepassword_oauth_refresh set attempt_hash = ?, attempt_at = ? where user_id = ? and holder = ?',
    )
      .bind(hash, first, userId, holder)
      .run();
  }

  const apiOriginUrl = normalizeApiOrigin(t.apiOrigin, defaultApiOrigin(env));
  let next: OnePasswordToken | undefined;
  let failure: OnePasswordAuthError | undefined;

  for (let i = 0; ; i++) {
    try {
      next = await tokenCall(env, apiOriginUrl, {
        grant_type: 'refresh_token',
        refresh_token: t.refresh,
        scope: ONEPASSWORD_SCOPES.join(' '),
      });
      break;
    } catch (e) {
      failure =
        e instanceof OnePasswordAuthError
          ? e
          : new OnePasswordAuthError(502, 'onepassword_error', String(e), true);
      if (failure.code === 'onepassword_revoked' || failure.code === 'slow_down') break;
      if (!failure.unanswered && failure.status !== 503) break;
      const pause = 1000 * 2 ** i;
      if (i + 1 >= TRIES || Date.now() + pause + CALL_MS - first > GRACE_MS) break;
      await new Promise((r) => setTimeout(r, pause));
      const { meta } = await env.DB.prepare(
        'update onepassword_oauth_refresh set until = ? where user_id = ? and holder = ?',
      )
        .bind(Date.now() + LEASE_MS, userId, holder)
        .run();
      if (!meta.changes) break;
    }
  }

  if (next) {
    await storeRefreshed(env, userId, row, t, next);
    await env.DB.prepare(
      'update onepassword_oauth_refresh set attempt_hash = null, attempt_at = null, failures = 0, retry_at = null, last_error = null, last_error_at = null where user_id = ?',
    )
      .bind(userId)
      .run();
    return next;
  }

  const e = failure!;
  const now = Date.now();
  if (e.code === 'onepassword_revoked') {
    const { meta } = await env.DB.prepare(
      'delete from user_secrets where user_id = ? and name = ? and value_enc = ?',
    )
      .bind(userId, ONEPASSWORD_OAUTH, row.enc)
      .run();
    if (!meta.changes) {
      const cur = await getSecretRow(env, userId, ONEPASSWORD_OAUTH);
      return cur ? (JSON.parse(cur.value) as OnePasswordToken) : undefined;
    }
    await deleteSecret(env, userId, ONEPASSWORD_INTEGRATION_KEY).catch(() => {});
    await env.DB.prepare(
      'update onepassword_oauth_refresh set attempt_hash = null, attempt_at = null, failures = 0, retry_at = null, last_error = ?, last_error_at = ?, revoked_reason = ?, revoked_at = ? where user_id = ?',
    )
      .bind(e.message, now, e.message, now, userId)
      .run();
    return undefined;
  }

  const failures = (prev?.failures ?? 0) + 1;
  const wait = e.retryAfterSeconds
    ? Math.max(e.retryAfterSeconds * 1000, BACKOFF_MS)
    : Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** (failures - 1));
  const lost = !e.unanswered || now - first > GRACE_MS;
  await env.DB.prepare(
    `update onepassword_oauth_refresh set failures = ?, retry_at = ?, last_error = ?, last_error_at = ?${lost ? ', attempt_hash = null, attempt_at = null' : ''} where user_id = ?`,
  )
    .bind(failures, now + wait, e.message, now, userId)
    .run();

  if (t.expiresAt > Date.now()) return t;
  throw new OnePasswordAuthError(
    503,
    'onepassword_unavailable',
    `1Password sign-in could not be renewed (${e.message})`,
  );
}

async function getValidOAuthToken(env: Env, userId: string): Promise<OnePasswordToken | undefined> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const row = await getSecretRow(env, userId, ONEPASSWORD_OAUTH);
    if (!row) return undefined;
    const t = JSON.parse(row.value) as OnePasswordToken;
    if (t.expiresAt > Date.now() + EARLY_MS) return t;
    if (!onePasswordOAuthConfigured(env)) return t.expiresAt > Date.now() ? t : undefined;

    const holder = crypto.randomUUID();
    const lease = await takeLease(env, userId, holder);
    if (lease === 'backoff') {
      if (t.expiresAt > Date.now()) return t;
      const r = await refreshRow(env, userId);
      throw new OnePasswordAuthError(
        503,
        'onepassword_unavailable',
        `1Password sign-in could not be renewed (${r?.last_error ?? 'unknown'})`,
      );
    }
    if (lease === 'taken') {
      const job = (async () => {
        try {
          return await refresh(env, userId, row.enc, holder);
        } finally {
          await env.DB.prepare(
            'update onepassword_oauth_refresh set until = 0 where user_id = ? and holder = ?',
          )
            .bind(userId, holder)
            .run();
        }
      })();
      waitUntil(job.catch(() => {}));
      return await job;
    }
    if (Date.now() > deadline) {
      throw new OnePasswordAuthError(
        503,
        'onepassword_busy',
        '1Password sign-in is being renewed; try again in a moment.',
      );
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}

/**
 * Returns active 1Password credentials for a delegated task (preferring Agentic Autofill OAuth
 * if connected, otherwise falling back to a vault-scoped Service Account token).
 */
export async function userOnePasswordCredentials(
  env: Env,
  userId: string,
): Promise<OnePasswordCredentials | undefined> {
  const [oauthToken, integrationKey] = await Promise.all([
    getValidOAuthToken(env, userId).catch(() => undefined),
    getSecret(env, userId, ONEPASSWORD_INTEGRATION_KEY).catch(() => undefined),
  ]);

  if (oauthToken && integrationKey) {
    return {
      mode: 'agentic_autofill',
      accessToken: oauthToken.access,
      integrationKey,
      apiOrigin: normalizeApiOrigin(oauthToken.apiOrigin, defaultApiOrigin(env)),
    };
  }

  const serviceAccountToken = await getSecret(env, userId, OP_SERVICE_ACCOUNT_TOKEN).catch(
    () => undefined,
  );
  if (serviceAccountToken) {
    return {
      mode: 'service_account',
      serviceAccountToken,
    };
  }

  return undefined;
}

/**
 * Disconnects 1Password for this user.
 * For Agentic Autofill OAuth, follows 1Password's `/disconnect` spec: refreshes the token if
 * needed, calls `POST {apiOrigin}/v1alpha1/oauth-integrations/self:revoke`, and only deletes
 * stored OAuth credentials after a successful revocation (or if already revoked).
 */
export async function disconnectOnePassword(env: Env, userId: string): Promise<void> {
  const oauthRow = await getSecretRow(env, userId, ONEPASSWORD_OAUTH).catch(() => undefined);

  if (oauthRow && onePasswordOAuthConfigured(env)) {
    const valid = await getValidOAuthToken(env, userId);
    if (valid) {
      const apiOriginUrl = normalizeApiOrigin(valid.apiOrigin, defaultApiOrigin(env));
      let res: Response;
      try {
        res = await fetch(`${apiOriginUrl}/v1alpha1/oauth-integrations/self:revoke`, {
          method: 'POST',
          signal: AbortSignal.timeout(CALL_MS),
          headers: {
            authorization: `Bearer ${valid.access}`,
            'content-type': 'application/json',
          },
          body: '{}',
        });
      } catch (e) {
        throw new OnePasswordAuthError(
          502,
          'onepassword_revoke_failed',
          `Could not reach 1Password to revoke access (${e instanceof Error ? e.message : String(e)}). Try again.`,
        );
      }
      // 200 OK = revoked; 401/403 = already revoked or invalid; anything else keeps state per spec.
      if (!res.ok && res.status !== 401 && res.status !== 403) {
        throw new OnePasswordAuthError(
          res.status >= 500 ? 503 : 502,
          'onepassword_revoke_failed',
          `1Password revocation failed (HTTP ${res.status}). Try disconnecting again.`,
        );
      }
    }
  }

  await Promise.all([
    deleteSecret(env, userId, ONEPASSWORD_OAUTH).catch(() => {}),
    deleteSecret(env, userId, ONEPASSWORD_INTEGRATION_KEY).catch(() => {}),
    deleteSecret(env, userId, OP_SERVICE_ACCOUNT_TOKEN).catch(() => {}),
  ]);
  await env.DB.batch([
    env.DB.prepare('delete from onepassword_oauth_states where user_id = ?').bind(userId),
    clearStatus(env, userId),
  ]);
}
