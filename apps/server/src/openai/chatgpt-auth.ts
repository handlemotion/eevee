/**
 * Sign in with ChatGPT (OAuth 2.0 + PKCE + Dynamic Client Registration).
 *
 * Allows users to power Eevee's chat, iMessage, and memory consolidation directly
 * from their ChatGPT Plus/Pro subscription quota via `POST https://api.openai.com/v1/responses`
 * (`store: false`, `stream: true`) with zero API keys.
 *
 * Uses OpenAI's official OIDC/OAuth endpoints:
 * - Authorize: `https://auth.openai.com/api/accounts/authorize`
 * - Token:     `https://auth.openai.com/api/accounts/oauth/token`
 * - Models:    `GET https://api.openai.com/v1/models` (filtering `visibility === 'list'`)
 *
 * Supports both:
 * 1. Dynamic client registration (`client_id=dynamic_agent_client` + `ext_agent_host_id` +
 *    `agent_name_hint=Eevee`) using a loopback redirect URI (`http://127.0.0.1:1455/callback`)
 *    with a paste-callback UX (no pre-registered OAuth app required).
 * 2. Pre-registered web OAuth client when `OPENAI_OAUTH_CLIENT_ID` is configured in env.
 */

import type { Env } from '../env.js';
import { deleteSecret, getSecret, setSecret } from '../secrets.js';

export const CHATGPT_OAUTH_SECRET = 'CHATGPT_OAUTH';
export const OPENAI_AUTH_AUTHORIZE = 'https://auth.openai.com/api/accounts/authorize';
export const OPENAI_AUTH_TOKEN = 'https://auth.openai.com/api/accounts/oauth/token';
export const OPENAI_API_BASE = 'https://api.openai.com/v1';
export const DYNAMIC_AGENT_CLIENT_ID = 'dynamic_agent_client';
export const CHATGPT_LOOPBACK_REDIRECT_URI = 'http://127.0.0.1:1455/callback';
export const CHATGPT_CALLBACK_PATH = '/v1/chatgpt/callback';

export const CHATGPT_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'resource.invoke',
  'chatgpt.tokens.use.direct',
] as const;

const STATE_TTL_MS = 15 * 60_000;
const REFRESH_EARLY_MS = 5 * 60_000;
const DEFAULT_TOKEN_TTL_SEC = 3600;

export interface ChatGptModelInfo {
  id: string;
  name: string;
}

export interface ChatGptOAuthToken {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  clientId: string;
  hostId: string;
  redirectUri: string;
  expiresAt: number;
  scope: string;
  accountEmail?: string;
  accountName?: string;
}

export interface ChatGptStatusView {
  connected: boolean;
  email?: string;
  name?: string;
  scope?: string;
  expiresAt?: number;
  models: ChatGptModelInfo[];
  webCallbackConfigured: boolean;
}

export interface ChatGptSignInStartResult {
  url: string;
  state: string;
  mode: 'paste' | 'redirect';
  redirectUri: string;
  expiresAt: number;
}

export class ChatGptAuthError extends Error {
  readonly status: 400 | 401 | 409 | 502 | 503;
  readonly code: string;

  constructor(status: 400 | 401 | 409 | 502 | 503, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface OAuthStateRow {
  state: string;
  user_id: string;
  verifier: string;
  host_id: string;
  client_id: string;
  redirect_uri: string;
  expires_at: number;
}

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256B64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return b64url(new Uint8Array(digest));
}

function decodeJwtPayload(jwt: string | undefined): Record<string, unknown> | null {
  if (!jwt) return null;
  const parts = jwt.split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const decoded = atob(b64 + pad);
    const parsed: unknown = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function formatModelLabel(id: string): string {
  return id
    .replace(/^gpt-/, 'GPT-')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export async function listChatGptModels(env: Env, userId: string): Promise<ChatGptModelInfo[]> {
  const row = await env.DB.prepare('select models from chatgpt_models where user_id = ?')
    .bind(userId)
    .first<{ models: string }>()
    .catch(() => null);
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.models) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((m): m is ChatGptModelInfo => Boolean(m && typeof (m as ChatGptModelInfo).id === 'string'))
      .slice(0, 100);
  } catch {
    return [];
  }
}

async function rememberChatGptModels(env: Env, userId: string, models: ChatGptModelInfo[]): Promise<void> {
  if (models.length === 0) return;
  await env.DB.prepare(
    'insert into chatgpt_models (user_id, models, updated_at) values (?1, ?2, ?3) ' +
      'on conflict (user_id) do update set models = ?2, updated_at = ?3',
  )
    .bind(userId, JSON.stringify(models.slice(0, 100)), Date.now())
    .run()
    .catch(() => {});
}

export async function fetchChatGptModels(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ChatGptModelInfo[]> {
  const res = await fetchImpl(`${OPENAI_API_BASE}/models`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  });
  if (!res.ok) return [];
  const data = (await res.json().catch(() => ({}))) as {
    data?: Array<{ id?: string; visibility?: string; display_name?: string }>;
  };
  const items = Array.isArray(data.data) ? data.data : [];
  const listed = items.filter((m) => m.visibility === 'list');
  const source = listed.length > 0 ? listed : items;
  const seen = new Set<string>();
  const out: ChatGptModelInfo[] = [];
  for (const item of source) {
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: typeof item.display_name === 'string' && item.display_name.trim() ? item.display_name.trim() : formatModelLabel(id),
    });
    if (out.length >= 60) break;
  }
  return out;
}

async function readStoredToken(env: Env, userId: string): Promise<ChatGptOAuthToken | null> {
  const raw = await getSecret(env, userId, CHATGPT_OAUTH_SECRET).catch(() => undefined);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ChatGptOAuthToken>;
    if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) return null;
    if (typeof parsed.clientId !== 'string' || !parsed.clientId) return null;
    return {
      accessToken: parsed.accessToken,
      refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : '',
      ...(typeof parsed.idToken === 'string' ? { idToken: parsed.idToken } : {}),
      clientId: parsed.clientId,
      hostId: typeof parsed.hostId === 'string' ? parsed.hostId : `urn:uuid:${crypto.randomUUID()}`,
      redirectUri: typeof parsed.redirectUri === 'string' ? parsed.redirectUri : CHATGPT_LOOPBACK_REDIRECT_URI,
      expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : 0,
      scope: typeof parsed.scope === 'string' ? parsed.scope : CHATGPT_SCOPES.join(' '),
      ...(typeof parsed.accountEmail === 'string' ? { accountEmail: parsed.accountEmail } : {}),
      ...(typeof parsed.accountName === 'string' ? { accountName: parsed.accountName } : {}),
    };
  } catch {
    return null;
  }
}

export async function getChatGptStatus(env: Env, userId: string): Promise<ChatGptStatusView> {
  const [token, models] = await Promise.all([
    readStoredToken(env, userId),
    listChatGptModels(env, userId),
  ]);
  const webCallbackConfigured = Boolean(env.OPENAI_OAUTH_CLIENT_ID?.trim());
  if (!token) {
    return {
      connected: false,
      models,
      webCallbackConfigured,
    };
  }
  return {
    connected: true,
    ...(token.accountEmail ? { email: token.accountEmail } : {}),
    ...(token.accountName ? { name: token.accountName } : {}),
    scope: token.scope,
    expiresAt: token.expiresAt,
    models,
    webCallbackConfigured,
  };
}

export function chatGptWebCallbackUri(env: Env, requestUrl: string): string {
  return `${new URL(env.BETTER_AUTH_URL || requestUrl).origin}${CHATGPT_CALLBACK_PATH}`;
}

export async function startChatGptSignIn(
  env: Env,
  userId: string,
  requestUrl?: string,
): Promise<ChatGptSignInStartResult> {
  const existing = await readStoredToken(env, userId);
  const configuredClientId = env.OPENAI_OAUTH_CLIENT_ID?.trim();
  const useWebRedirect = Boolean(configuredClientId && requestUrl);
  const clientId = configuredClientId || existing?.clientId || DYNAMIC_AGENT_CLIENT_ID;
  const hostId = existing?.hostId || `urn:uuid:${crypto.randomUUID()}`;
  const redirectUri = useWebRedirect && requestUrl
    ? chatGptWebCallbackUri(env, requestUrl)
    : CHATGPT_LOOPBACK_REDIRECT_URI;

  const state = randomToken(32);
  const nonce = randomToken(24);
  const verifier = randomToken(48);
  const challenge = await sha256B64Url(verifier);
  const now = Date.now();
  const expiresAt = now + STATE_TTL_MS;

  await env.DB.batch([
    env.DB.prepare('delete from chatgpt_oauth_states where expires_at < ?').bind(now),
    env.DB.prepare(
      'insert into chatgpt_oauth_states (state, user_id, verifier, host_id, client_id, redirect_uri, expires_at) ' +
        'values (?, ?, ?, ?, ?, ?, ?)',
    ).bind(state, userId, verifier, hostId, clientId, redirectUri, expiresAt),
  ]);

  const url = new URL(OPENAI_AUTH_AUTHORIZE);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', CHATGPT_SCOPES.join(' '));
  url.searchParams.set('resource', OPENAI_API_BASE);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('ext_agent_host_id', hostId);
  if (clientId === DYNAMIC_AGENT_CLIENT_ID) {
    url.searchParams.set('agent_name_hint', 'Eevee');
  }

  return {
    url: url.href,
    state,
    mode: useWebRedirect ? 'redirect' : 'paste',
    redirectUri,
    expiresAt,
  };
}

export interface ParsedChatGptCallback {
  code: string;
  state: string;
  clientId?: string;
}

export function parseChatGptCallbackInput(pasted: string): ParsedChatGptCallback {
  const trimmed = pasted.trim();
  if (!trimmed || trimmed.length > 8192) {
    throw new ChatGptAuthError(400, 'invalid_callback', 'Paste the full callback URL from your browser address bar.');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
  } catch {
    throw new ChatGptAuthError(400, 'invalid_callback', 'Paste the full callback URL from your browser address bar.');
  }
  const error = parsedUrl.searchParams.get('error');
  if (error) {
    const desc = parsedUrl.searchParams.get('error_description');
    throw new ChatGptAuthError(
      400,
      'oauth_denied',
      desc ? `ChatGPT sign-in was not approved: ${desc}` : `ChatGPT sign-in was not approved (${error}).`,
    );
  }
  const code = parsedUrl.searchParams.get('code')?.trim() ?? '';
  const state = parsedUrl.searchParams.get('state')?.trim() ?? '';
  const clientId = parsedUrl.searchParams.get('client_id')?.trim() || undefined;
  if (!code || !state) {
    throw new ChatGptAuthError(
      400,
      'invalid_callback',
      'That URL is missing the authorization code or state parameter. Copy the full URL after signing in.',
    );
  }
  return { code, state, ...(clientId ? { clientId } : {}) };
}

export async function completeChatGptSignIn(
  env: Env,
  userId: string,
  params: ParsedChatGptCallback,
  fetchImpl: typeof fetch = fetch,
): Promise<ChatGptStatusView> {
  const row = await env.DB.prepare(
    'delete from chatgpt_oauth_states where state = ? and user_id = ? returning state, user_id, verifier, host_id, client_id, redirect_uri, expires_at',
  )
    .bind(params.state, userId)
    .first<OAuthStateRow>();

  if (!row || row.expires_at < Date.now()) {
    throw new ChatGptAuthError(409, 'state_expired', 'ChatGPT sign-in session expired. Press Sign in again.');
  }

  const effectiveClientId = params.clientId || row.client_id;
  const form = new URLSearchParams();
  form.set('grant_type', 'authorization_code');
  form.set('code', params.code);
  form.set('redirect_uri', row.redirect_uri);
  form.set('client_id', effectiveClientId);
  form.set('code_verifier', row.verifier);
  if (
    env.OPENAI_OAUTH_CLIENT_ID?.trim() &&
    env.OPENAI_OAUTH_CLIENT_SECRET?.trim() &&
    effectiveClientId === env.OPENAI_OAUTH_CLIENT_ID.trim()
  ) {
    form.set('client_secret', env.OPENAI_OAUTH_CLIENT_SECRET.trim());
  }

  const tokenRes = await fetchImpl(OPENAI_AUTH_TOKEN, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: form.toString(),
  });

  const payload = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
    scope?: string;
    client_id?: string;
    error?: string;
    error_description?: string;
  };

  if (!tokenRes.ok || !payload.access_token) {
    const detail = payload.error_description || payload.error || `HTTP ${tokenRes.status}`;
    throw new ChatGptAuthError(502, 'token_exchange_failed', `ChatGPT token exchange failed: ${detail}`);
  }

  const idClaims = decodeJwtPayload(payload.id_token);
  const issuedClientId =
    (typeof payload.client_id === 'string' && payload.client_id.trim()) || effectiveClientId;
  const expiresInSec =
    typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? payload.expires_in
      : DEFAULT_TOKEN_TTL_SEC;

  const token: ChatGptOAuthToken = {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token ?? '',
    ...(payload.id_token ? { idToken: payload.id_token } : {}),
    clientId: issuedClientId,
    hostId: row.host_id,
    redirectUri: row.redirect_uri,
    expiresAt: Date.now() + expiresInSec * 1000,
    scope: payload.scope ?? CHATGPT_SCOPES.join(' '),
    ...(typeof idClaims?.email === 'string' ? { accountEmail: idClaims.email } : {}),
    ...(typeof idClaims?.name === 'string' ? { accountName: idClaims.name } : {}),
  };

  await setSecret(env, userId, CHATGPT_OAUTH_SECRET, JSON.stringify(token));

  const models = await fetchChatGptModels(token.accessToken, fetchImpl).catch(() => []);
  if (models.length > 0) {
    await rememberChatGptModels(env, userId, models);
  }

  return getChatGptStatus(env, userId);
}

/**
 * Returns a fresh ChatGPT OAuth access token for the user, refreshing and
 * rotating the refresh token automatically when close to expiry.
 * Returns `undefined` if the user has not connected Sign in with ChatGPT.
 */
export async function userChatGptAccessToken(
  env: Env,
  userId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const token = await readStoredToken(env, userId);
  if (!token) return undefined;

  if (token.expiresAt - Date.now() > REFRESH_EARLY_MS) {
    return token.accessToken;
  }

  if (!token.refreshToken) {
    return token.expiresAt > Date.now() ? token.accessToken : undefined;
  }

  const form = new URLSearchParams();
  form.set('grant_type', 'refresh_token');
  form.set('refresh_token', token.refreshToken);
  form.set('client_id', token.clientId);
  if (
    env.OPENAI_OAUTH_CLIENT_ID?.trim() &&
    env.OPENAI_OAUTH_CLIENT_SECRET?.trim() &&
    token.clientId === env.OPENAI_OAUTH_CLIENT_ID.trim()
  ) {
    form.set('client_secret', env.OPENAI_OAUTH_CLIENT_SECRET.trim());
  }

  const res = await fetchImpl(OPENAI_AUTH_TOKEN, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: form.toString(),
  }).catch(() => null);

  if (!res) {
    return token.expiresAt > Date.now() ? token.accessToken : undefined;
  }

  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
  };

  if (!res.ok || !data.access_token) {
    if (data.error === 'invalid_grant' || res.status === 400 || res.status === 401) {
      await deleteSecret(env, userId, CHATGPT_OAUTH_SECRET).catch(() => {});
      return undefined;
    }
    return token.expiresAt > Date.now() ? token.accessToken : undefined;
  }

  const expiresInSec =
    typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? data.expires_in
      : DEFAULT_TOKEN_TTL_SEC;

  const updated: ChatGptOAuthToken = {
    ...token,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || token.refreshToken,
    ...(data.id_token ? { idToken: data.id_token } : {}),
    expiresAt: Date.now() + expiresInSec * 1000,
    ...(data.scope ? { scope: data.scope } : {}),
  };

  await setSecret(env, userId, CHATGPT_OAUTH_SECRET, JSON.stringify(updated)).catch(() => {});
  return updated.accessToken;
}

export async function disconnectChatGpt(env: Env, userId: string): Promise<void> {
  await deleteSecret(env, userId, CHATGPT_OAUTH_SECRET);
  await env.DB.prepare('delete from chatgpt_oauth_states where user_id = ?').bind(userId).run();
  await env.DB.prepare('delete from chatgpt_models where user_id = ?').bind(userId).run();
}
