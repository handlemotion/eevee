// Workers-compatible OAuth 2.1 client for remote MCP servers.
// Supports RFC 9728 Protected Resource Metadata, RFC 8414 / OIDC discovery,
// RFC 7591 Dynamic Client Registration, PKCE S256, RFC 8707 resource indicators,
// token refresh, and token revocation.

import type { CloudMcpOAuthClientCredentials, CloudMcpOAuthTokens } from './types.js';

const DEFAULT_TOKEN_SKEW_MS = 60_000;
const OAUTH_FETCH_TIMEOUT_MS = 12_000;

export interface WwwAuthenticateChallenge {
  scheme: string;
  resourceMetadata?: string;
  scope?: string;
  error?: string;
  errorDescription?: string;
}

export class McpAuthError extends Error {
  readonly status: number;
  readonly challenge?: WwwAuthenticateChallenge;

  constructor(message: string, status = 401, challenge?: WwwAuthenticateChallenge) {
    super(message);
    this.name = 'McpAuthError';
    this.status = status;
    this.challenge = challenge;
  }
}

export interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
  bearer_methods_supported?: string[];
}

export interface AuthorizationServerMetadata {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
}

export interface DiscoveredOAuthMetadata {
  authServerUrl: string;
  resource?: string;
  scopesSupported?: string[];
  protectedResource?: ProtectedResourceMetadata;
  authServer: AuthorizationServerMetadata;
  usedFallbackEndpoints: boolean;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: 'S256';
}

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

/**
 * Allows `https:` URLs everywhere, and `http:` strictly on loopback when `allowLoopbackHttp` is true.
 */
export function isAllowedRemoteUrl(rawUrl: string, allowLoopbackHttp = false): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') return true;
    if (allowLoopbackHttp && parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** RFC 8707 canonical resource URI (strips fragment). */
export function canonicalizeResourceUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  parsed.hash = '';
  return parsed.toString();
}

/**
 * Parses an HTTP `WWW-Authenticate` header (RFC 6750 / RFC 9728), extracting
 * `Bearer` challenge parameters such as `resource_metadata`, `scope`, and `error`.
 */
export function parseWwwAuthenticate(header: string | null | undefined): WwwAuthenticateChallenge | undefined {
  if (!header || header.trim() === '') return undefined;

  const bearerMatch = header.match(/(?:^|,\s*)(Bearer)(?:\s+|$)/i);
  if (!bearerMatch || bearerMatch.index === undefined) {
    const firstWord = header.trim().match(/^([A-Za-z0-9!#$&^_.+-]+)/);
    return firstWord ? { scheme: firstWord[1]! } : undefined;
  }

  const startIdx = bearerMatch.index + bearerMatch[0].length;
  const tail = header.slice(startIdx);
  const challenge: WwwAuthenticateChallenge = { scheme: 'Bearer' };

  const paramRe = /([a-zA-Z0-9_-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^\s,]+))/g;
  let match: RegExpExecArray | null;
  while ((match = paramRe.exec(tail)) !== null) {
    const key = match[1]!.toLowerCase();
    const rawVal = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3]!;
    if (key === 'resource_metadata') challenge.resourceMetadata = rawVal;
    else if (key === 'scope') challenge.scope = rawVal;
    else if (key === 'error') challenge.error = rawVal;
    else if (key === 'error_description') challenge.errorDescription = rawVal;
  }

  return challenge;
}

export async function generatePkcePair(): Promise<PkcePair> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = b64url(new Uint8Array(digest));
  return { verifier, challenge, method: 'S256' };
}

export function generateOAuthState(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(24)));
}

export function isTokenExpiring(tokens: CloudMcpOAuthTokens | undefined, skewMs = DEFAULT_TOKEN_SKEW_MS): boolean {
  if (!tokens?.accessToken) return true;
  if (tokens.expiresAt === undefined) return false;
  return Date.now() >= tokens.expiresAt - skewMs;
}

function invokeFetch(
  fetchImpl: typeof fetch | undefined,
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<Response> {
  return fetchImpl && fetchImpl !== globalThis.fetch ? fetchImpl(input, init) : globalThis.fetch(input, init);
}

async function fetchJson<T>(
  url: string,
  fetchImpl: typeof fetch | undefined,
  allowLoopbackHttp: boolean,
): Promise<T | null> {
  if (!isAllowedRemoteUrl(url, allowLoopbackHttp)) return null;
  try {
    const res = await invokeFetch(fetchImpl, url, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'mcp-protocol-version': '2025-06-18',
      },
      signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    if (typeof data !== 'object' || data === null) return null;
    return data as T;
  } catch {
    return null;
  }
}

function buildProtectedResourceUrls(serverUrl: string, hintUrl: string | undefined, allowLoopbackHttp: boolean): string[] {
  const urls: string[] = [];
  if (hintUrl && isAllowedRemoteUrl(hintUrl, allowLoopbackHttp)) {
    urls.push(hintUrl);
  }
  const parsed = new URL(serverUrl);
  const pathSuffix = parsed.pathname.replace(/\/+$/, '');
  if (pathSuffix !== '' && pathSuffix !== '/') {
    urls.push(`${parsed.origin}/.well-known/oauth-protected-resource${pathSuffix}`);
  }
  urls.push(`${parsed.origin}/.well-known/oauth-protected-resource`);
  return [...new Set(urls)];
}

function buildAuthServerMetadataUrls(authServerUrl: string): string[] {
  const parsed = new URL(authServerUrl);
  const pathSuffix = parsed.pathname.replace(/\/+$/, '');
  const urls: string[] = [];
  if (pathSuffix !== '' && pathSuffix !== '/') {
    urls.push(`${parsed.origin}/.well-known/oauth-authorization-server${pathSuffix}`);
    urls.push(`${parsed.origin}/.well-known/openid-configuration${pathSuffix}`);
    urls.push(`${parsed.origin}${pathSuffix}/.well-known/openid-configuration`);
  } else {
    urls.push(`${parsed.origin}/.well-known/oauth-authorization-server`);
    urls.push(`${parsed.origin}/.well-known/openid-configuration`);
  }
  return [...new Set(urls)];
}

/**
 * Discovers OAuth 2.1 metadata for a remote MCP server following:
 * 1. RFC 9728 Protected Resource Metadata
 * 2. RFC 8414 OAuth Authorization Server Metadata / OpenID Connect Discovery 1.0
 * 3. MCP 2025-03-26 fallback to `<origin>/{authorize,token,register}` if well-knowns 404
 */
export async function discoverOAuthMetadata(
  serverUrl: string,
  options: {
    challenge?: WwwAuthenticateChallenge;
    fetchImpl?: typeof fetch;
    allowLoopbackHttp?: boolean;
  } = {},
): Promise<DiscoveredOAuthMetadata> {
  const fetchImpl = options.fetchImpl;
  const allowLoopbackHttp = options.allowLoopbackHttp ?? false;

  let protectedResource: ProtectedResourceMetadata | undefined;
  for (const prmUrl of buildProtectedResourceUrls(serverUrl, options.challenge?.resourceMetadata, allowLoopbackHttp)) {
    const found = await fetchJson<ProtectedResourceMetadata>(prmUrl, fetchImpl, allowLoopbackHttp);
    if (found && (Array.isArray(found.authorization_servers) || typeof found.resource === 'string')) {
      protectedResource = found;
      break;
    }
  }

  const candidateAuthServer =
    protectedResource?.authorization_servers?.find(
      (s) => typeof s === 'string' && isAllowedRemoteUrl(s, allowLoopbackHttp),
    ) ?? new URL(serverUrl).origin;

  if (!isAllowedRemoteUrl(candidateAuthServer, allowLoopbackHttp)) {
    throw new Error('Authorization server URL must use https://.');
  }

  for (const metaUrl of buildAuthServerMetadataUrls(candidateAuthServer)) {
    const meta = await fetchJson<AuthorizationServerMetadata>(metaUrl, fetchImpl, allowLoopbackHttp);
    if (
      meta &&
      typeof meta.authorization_endpoint === 'string' &&
      typeof meta.token_endpoint === 'string' &&
      isAllowedRemoteUrl(meta.authorization_endpoint, allowLoopbackHttp) &&
      isAllowedRemoteUrl(meta.token_endpoint, allowLoopbackHttp)
    ) {
      if (
        Array.isArray(meta.code_challenge_methods_supported) &&
        meta.code_challenge_methods_supported.length > 0 &&
        !meta.code_challenge_methods_supported.includes('S256')
      ) {
        throw new Error('OAuth server does not advertise PKCE S256 support.');
      }
      return {
        authServerUrl: candidateAuthServer,
        resource: protectedResource?.resource ?? (protectedResource ? canonicalizeResourceUrl(serverUrl) : undefined),
        scopesSupported: protectedResource?.scopes_supported ?? meta.scopes_supported,
        protectedResource,
        authServer: meta,
        usedFallbackEndpoints: false,
      };
    }
  }

  const origin = new URL(candidateAuthServer).origin;
  return {
    authServerUrl: origin,
    resource: protectedResource?.resource ?? (protectedResource ? canonicalizeResourceUrl(serverUrl) : undefined),
    scopesSupported: protectedResource?.scopes_supported,
    protectedResource,
    authServer: {
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
    },
    usedFallbackEndpoints: true,
  };
}

export function pickTokenEndpointAuthMethod(
  supported: string[] | undefined,
  hasClientSecret: boolean,
): 'none' | 'client_secret_post' | 'client_secret_basic' {
  if (!hasClientSecret) return 'none';
  if (!supported || supported.length === 0) return 'client_secret_post';
  if (supported.includes('client_secret_post')) return 'client_secret_post';
  if (supported.includes('client_secret_basic')) return 'client_secret_basic';
  return 'client_secret_post';
}

/**
 * RFC 7591 Dynamic Client Registration for Eevee Cloud.
 */
export async function registerOAuthClient(params: {
  registrationEndpoint: string;
  redirectUri: string;
  clientName?: string;
  scopes?: string;
  fetchImpl?: typeof fetch;
  allowLoopbackHttp?: boolean;
}): Promise<CloudMcpOAuthClientCredentials> {
  if (!isAllowedRemoteUrl(params.registrationEndpoint, params.allowLoopbackHttp ?? false)) {
    throw new Error('OAuth registration endpoint must use https://.');
  }

  const body: Record<string, unknown> = {
    client_name: params.clientName ?? 'Eevee',
    redirect_uris: [params.redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...(params.scopes ? { scope: params.scopes } : {}),
  };

  const res = await invokeFetch(params.fetchImpl, params.registrationEndpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
  });

  const rawText = await res.text();
  if (!res.ok) {
    const snippet = rawText.trim().slice(0, 220);
    throw new Error(`Dynamic client registration failed (HTTP ${res.status})${snippet ? `: ${snippet}` : ''}`);
  }

  const data = JSON.parse(rawText) as {
    client_id?: unknown;
    client_secret?: unknown;
    token_endpoint_auth_method?: unknown;
  };
  if (typeof data.client_id !== 'string' || data.client_id.trim() === '') {
    throw new Error('OAuth server registration response did not include a client_id.');
  }

  const clientSecret =
    typeof data.client_secret === 'string' && data.client_secret.trim() !== ''
      ? data.client_secret.trim()
      : undefined;
  const authMethod =
    data.token_endpoint_auth_method === 'client_secret_basic' ||
    data.token_endpoint_auth_method === 'client_secret_post' ||
    data.token_endpoint_auth_method === 'none'
      ? data.token_endpoint_auth_method
      : clientSecret
        ? 'client_secret_post'
        : 'none';

  return {
    clientId: data.client_id.trim(),
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    redirectUri: params.redirectUri,
    tokenEndpointAuthMethod: authMethod,
  };
}

function parseTokenResponse(raw: Record<string, unknown>, fallbackRefreshToken?: string): CloudMcpOAuthTokens {
  if (typeof raw.access_token !== 'string' || raw.access_token.trim() === '') {
    throw new Error('OAuth token response did not include an access_token.');
  }
  const expiresInRaw = raw.expires_in;
  const expiresInSec =
    typeof expiresInRaw === 'number'
      ? expiresInRaw
      : typeof expiresInRaw === 'string' && expiresInRaw.trim() !== ''
        ? Number(expiresInRaw)
        : undefined;
  const expiresAt =
    expiresInSec !== undefined && Number.isFinite(expiresInSec) && expiresInSec > 0
      ? Date.now() + expiresInSec * 1000
      : undefined;

  const refreshToken =
    typeof raw.refresh_token === 'string' && raw.refresh_token.trim() !== ''
      ? raw.refresh_token.trim()
      : fallbackRefreshToken;

  return {
    accessToken: raw.access_token.trim(),
    ...(refreshToken ? { refreshToken } : {}),
    ...(typeof raw.token_type === 'string' && raw.token_type.trim() !== ''
      ? { tokenType: raw.token_type.trim() }
      : { tokenType: 'Bearer' }),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(typeof raw.scope === 'string' && raw.scope.trim() !== '' ? { scope: raw.scope.trim() } : {}),
  };
}

function applyClientAuth(
  headers: Record<string, string>,
  form: URLSearchParams,
  client: CloudMcpOAuthClientCredentials,
): void {
  const method = client.tokenEndpointAuthMethod ?? (client.clientSecret ? 'client_secret_post' : 'none');
  if (client.clientSecret && method === 'client_secret_basic') {
    const basic = btoa(`${client.clientId}:${client.clientSecret}`);
    headers.Authorization = `Basic ${basic}`;
    return;
  }
  form.set('client_id', client.clientId);
  if (client.clientSecret) {
    form.set('client_secret', client.clientSecret);
  }
}

function formatOAuthTokenError(status: number, rawText: string): string {
  try {
    const parsed = JSON.parse(rawText) as { error?: string; error_description?: string };
    if (parsed.error_description) return `${parsed.error ?? `HTTP ${status}`}: ${parsed.error_description}`;
    if (parsed.error) return parsed.error;
  } catch {
    // Plain text fallback.
  }
  const snippet = rawText.trim().slice(0, 220);
  return `HTTP ${status}${snippet ? `: ${snippet}` : ''}`;
}

export async function exchangeAuthorizationCode(params: {
  tokenEndpoint: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  client: CloudMcpOAuthClientCredentials;
  resource?: string;
  fetchImpl?: typeof fetch;
  allowLoopbackHttp?: boolean;
}): Promise<CloudMcpOAuthTokens> {
  if (!isAllowedRemoteUrl(params.tokenEndpoint, params.allowLoopbackHttp ?? false)) {
    throw new Error('OAuth token endpoint must use https://.');
  }
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
  });
  if (params.resource) {
    form.set('resource', params.resource);
  }
  applyClientAuth(headers, form, params.client);

  const res = await invokeFetch(params.fetchImpl, params.tokenEndpoint, {
    method: 'POST',
    headers,
    body: form.toString(),
    signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
  });
  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`OAuth token exchange failed (${formatOAuthTokenError(res.status, rawText)}).`);
  }
  return parseTokenResponse(JSON.parse(rawText) as Record<string, unknown>);
}

export async function refreshOAuthTokens(params: {
  tokenEndpoint: string;
  refreshToken: string;
  client: CloudMcpOAuthClientCredentials;
  resource?: string;
  fetchImpl?: typeof fetch;
  allowLoopbackHttp?: boolean;
}): Promise<CloudMcpOAuthTokens> {
  if (!isAllowedRemoteUrl(params.tokenEndpoint, params.allowLoopbackHttp ?? false)) {
    throw new Error('OAuth token endpoint must use https://.');
  }
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: params.refreshToken,
  });
  if (params.resource) {
    form.set('resource', params.resource);
  }
  applyClientAuth(headers, form, params.client);

  const res = await invokeFetch(params.fetchImpl, params.tokenEndpoint, {
    method: 'POST',
    headers,
    body: form.toString(),
    signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
  });
  const rawText = await res.text();
  if (!res.ok) {
    const formatted = formatOAuthTokenError(res.status, rawText);
    // Only treat 400/401/403 as terminal OAuth rejections (e.g. invalid_grant, invalid_client).
    // Transient 429/5xx responses must throw a plain Error so saved refresh tokens are preserved.
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new McpAuthError(`OAuth token refresh failed (${formatted}). Sign in again.`, res.status);
    }
    throw new Error(`OAuth token refresh temporarily failed (${formatted}).`);
  }
  return parseTokenResponse(JSON.parse(rawText) as Record<string, unknown>, params.refreshToken);
}

export async function revokeOAuthToken(params: {
  revocationEndpoint: string;
  token: string;
  tokenTypeHint?: 'access_token' | 'refresh_token';
  client: CloudMcpOAuthClientCredentials;
  fetchImpl?: typeof fetch;
  allowLoopbackHttp?: boolean;
}): Promise<void> {
  if (!isAllowedRemoteUrl(params.revocationEndpoint, params.allowLoopbackHttp ?? false)) return;
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
  };
  const form = new URLSearchParams({ token: params.token });
  if (params.tokenTypeHint) {
    form.set('token_type_hint', params.tokenTypeHint);
  }
  applyClientAuth(headers, form, params.client);
  await invokeFetch(params.fetchImpl, params.revocationEndpoint, {
    method: 'POST',
    headers,
    body: form.toString(),
    signal: AbortSignal.timeout(8_000),
  }).catch(() => undefined);
}
