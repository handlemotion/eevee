import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { McpOAuthClientCredentials, McpOAuthSecret, McpOAuthTokens } from './types.js';

const DEFAULT_CALLBACK_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_TOKEN_SKEW_MS = 60_000;
const CALLBACK_PATH = '/oauth/callback';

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
  client_id_metadata_document_supported?: boolean;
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

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

/**
 * Allows `https:` URLs everywhere and `http:` strictly for loopback hosts
 * (`localhost`, `127.0.0.1`, `::1`). Prevents unsafe schemes like `file:` or `javascript:`.
 */
export function isAllowedOAuthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) return true;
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

export function generatePkcePair(): PkcePair {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge, method: 'S256' };
}

export function generateState(): string {
  return randomBytes(24).toString('base64url');
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function isTokenExpiring(tokens: McpOAuthTokens | undefined, skewMs = DEFAULT_TOKEN_SKEW_MS): boolean {
  if (!tokens?.accessToken) return true;
  if (tokens.expiresAt === undefined) return false;
  return Date.now() >= tokens.expiresAt - skewMs;
}

async function fetchJson<T>(url: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<T | null> {
  if (!isAllowedOAuthUrl(url)) return null;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'mcp-protocol-version': '2025-06-18',
      },
      signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    if (typeof data !== 'object' || data === null) return null;
    return data as T;
  } catch {
    return null;
  }
}

function buildProtectedResourceUrls(serverUrl: string, hintUrl?: string): string[] {
  const urls: string[] = [];
  if (hintUrl && isAllowedOAuthUrl(hintUrl)) {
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
  challenge?: WwwAuthenticateChallenge,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<DiscoveredOAuthMetadata> {
  let protectedResource: ProtectedResourceMetadata | undefined;
  for (const prmUrl of buildProtectedResourceUrls(serverUrl, challenge?.resourceMetadata)) {
    const found = await fetchJson<ProtectedResourceMetadata>(prmUrl, fetchImpl, signal);
    if (found && (Array.isArray(found.authorization_servers) || typeof found.resource === 'string')) {
      protectedResource = found;
      break;
    }
  }

  const candidateAuthServer =
    protectedResource?.authorization_servers?.find((s) => typeof s === 'string' && isAllowedOAuthUrl(s)) ??
    new URL(serverUrl).origin;

  if (!isAllowedOAuthUrl(candidateAuthServer)) {
    throw new Error('Authorization server URL must use https:// (or http:// on localhost).');
  }

  for (const metaUrl of buildAuthServerMetadataUrls(candidateAuthServer)) {
    const meta = await fetchJson<AuthorizationServerMetadata>(metaUrl, fetchImpl, signal);
    if (
      meta &&
      typeof meta.authorization_endpoint === 'string' &&
      typeof meta.token_endpoint === 'string' &&
      isAllowedOAuthUrl(meta.authorization_endpoint) &&
      isAllowedOAuthUrl(meta.token_endpoint)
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

  // MCP 2025-03-26 backwards compatibility fallback when discovery endpoints are absent.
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

function pickTokenEndpointAuthMethod(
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
 * RFC 7591 Dynamic Client Registration for a public desktop MCP client.
 */
export async function registerOAuthClient(params: {
  registrationEndpoint: string;
  redirectUri: string;
  clientName?: string;
  scopes?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<McpOAuthClientCredentials> {
  if (!isAllowedOAuthUrl(params.registrationEndpoint)) {
    throw new Error('OAuth registration endpoint must use https:// (or http:// on localhost).');
  }

  const fetchImpl = params.fetchImpl ?? fetch;
  const body: Record<string, unknown> = {
    client_name: params.clientName ?? 'Granola Desktop',
    redirect_uris: [params.redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...(params.scopes ? { scope: params.scopes } : {}),
  };

  const res = await fetchImpl(params.registrationEndpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: params.signal,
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

function renderCallbackHtml(ok: boolean, title: string, detail: string): string {
  const accent = ok ? '#10b981' : '#ef4444';
  const escapeHtml = (str: string) =>
    str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)} · Granola</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
      background: Canvas; color: CanvasText;
    }
    .card {
      max-width: 420px; padding: 28px 32px; border-radius: 14px;
      border: 1px solid color-mix(in srgb, CanvasText 12%, transparent);
      text-align: center;
    }
    .dot {
      width: 12px; height: 12px; border-radius: 999px; background: ${accent};
      display: inline-block; margin-bottom: 12px;
    }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 13.5px; opacity: 0.72; margin: 0; line-height: 1.45; }
  </style>
</head>
<body>
  <div class="card">
    <span class="dot" aria-hidden="true"></span>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </div>
</body>
</html>`;
}

export interface LoopbackCallbackServer {
  redirectUri: string;
  port: number;
  waitForCode: () => Promise<{ code: string }>;
  close: () => void;
}

/**
 * Starts a temporary loopback HTTP server bound strictly to `127.0.0.1` to
 * receive the OAuth 2.1 authorization code redirect.
 */
export async function startOAuthCallbackServer(options: {
  expectedState: string;
  preferredPort?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<LoopbackCallbackServer> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS;
  let closed = false;
  let resolved = false;
  let timer: NodeJS.Timeout | undefined;
  let server: Server;

  let resolveWait!: (value: { code: string }) => void;
  let rejectWait!: (err: Error) => void;
  const codePromise = new Promise<{ code: string }>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });

  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!closed) {
      closed = true;
      try {
        server.close();
      } catch {
        // Already closed.
      }
    }
  };

  const fail = (err: Error): void => {
    if (resolved) return;
    resolved = true;
    cleanup();
    rejectWait(err);
  };

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const oauthError = reqUrl.searchParams.get('error');
    const oauthErrorDesc = reqUrl.searchParams.get('error_description');
    const code = reqUrl.searchParams.get('code');
    const state = reqUrl.searchParams.get('state');

    if (oauthError) {
      const msg = oauthErrorDesc ? `${oauthError}: ${oauthErrorDesc}` : oauthError;
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderCallbackHtml(false, 'Authorization failed', msg));
      fail(new Error(`OAuth sign-in declined: ${msg}`));
      return;
    }

    if (!state || !safeEqualString(state, options.expectedState)) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        renderCallbackHtml(
          false,
          'Invalid sign-in state',
          'This callback did not match your pending Granola sign-in. Please try again.',
        ),
      );
      return;
    }

    if (!code || code.trim() === '') {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderCallbackHtml(false, 'Missing authorization code', 'The provider did not return an auth code.'));
      fail(new Error('OAuth callback did not include an authorization code.'));
      return;
    }

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      renderCallbackHtml(
        true,
        'Connected to Granola',
        'You are signed in and can safely close this browser tab.',
      ),
    );
    if (!resolved) {
      resolved = true;
      cleanup();
      resolveWait({ code: code.trim() });
    }
  };

  server = createServer(handleRequest);

  const listenOn = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          resolve(addr.port);
        } else {
          reject(new Error('Failed to bind loopback OAuth callback server.'));
        }
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });

  let boundPort: number;
  if (options.preferredPort !== undefined && options.preferredPort > 0 && options.preferredPort <= 65535) {
    try {
      boundPort = await listenOn(options.preferredPort);
    } catch {
      throw new Error(
        `OAuth callback port ${options.preferredPort} is already in use. Close the app using it or clear the fixed port.`,
      );
    }
  } else {
    boundPort = await listenOn(0);
  }

  timer = setTimeout(() => {
    fail(new Error('OAuth sign-in timed out. Please try again.'));
  }, timeoutMs);
  timer.unref();

  const onAbort = (): void => {
    fail(new Error('OAuth sign-in was cancelled.'));
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  const redirectUri = `http://127.0.0.1:${boundPort}${CALLBACK_PATH}`;
  return {
    redirectUri,
    port: boundPort,
    waitForCode: () => codePromise,
    close: () => {
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
      if (!resolved) {
        fail(new Error('OAuth sign-in was cancelled.'));
      } else {
        cleanup();
      }
    },
  };
}

function parseTokenResponse(raw: Record<string, unknown>, fallbackRefreshToken?: string): McpOAuthTokens {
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
  client: McpOAuthClientCredentials,
): void {
  const method = client.tokenEndpointAuthMethod ?? (client.clientSecret ? 'client_secret_post' : 'none');
  if (client.clientSecret && method === 'client_secret_basic') {
    const basic = Buffer.from(`${client.clientId}:${client.clientSecret}`, 'utf8').toString('base64');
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
  client: McpOAuthClientCredentials;
  resource?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<McpOAuthTokens> {
  if (!isAllowedOAuthUrl(params.tokenEndpoint)) {
    throw new Error('OAuth token endpoint must use https:// (or http:// on localhost).');
  }
  const fetchImpl = params.fetchImpl ?? fetch;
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

  const res = await fetchImpl(params.tokenEndpoint, {
    method: 'POST',
    headers,
    body: form.toString(),
    signal: params.signal,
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
  client: McpOAuthClientCredentials;
  resource?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<McpOAuthTokens> {
  if (!isAllowedOAuthUrl(params.tokenEndpoint)) {
    throw new Error('OAuth token endpoint must use https:// (or http:// on localhost).');
  }
  const fetchImpl = params.fetchImpl ?? fetch;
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

  const res = await fetchImpl(params.tokenEndpoint, {
    method: 'POST',
    headers,
    body: form.toString(),
    signal: params.signal,
  });
  const rawText = await res.text();
  if (!res.ok) {
    const formatted = formatOAuthTokenError(res.status, rawText);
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
  client: McpOAuthClientCredentials;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  if (!isAllowedOAuthUrl(params.revocationEndpoint)) return;
  const fetchImpl = params.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
  };
  const form = new URLSearchParams({ token: params.token });
  if (params.tokenTypeHint) {
    form.set('token_type_hint', params.tokenTypeHint);
  }
  applyClientAuth(headers, form, params.client);
  await fetchImpl(params.revocationEndpoint, {
    method: 'POST',
    headers,
    body: form.toString(),
  }).catch(() => undefined);
}

export interface PerformOAuthFlowOptions {
  serverUrl: string;
  serverName?: string;
  challenge?: WwwAuthenticateChallenge;
  configuredClientId?: string;
  configuredClientSecret?: string;
  configuredScopes?: string;
  preferredPort?: number;
  existingOAuth?: McpOAuthSecret;
  openBrowser: (url: string) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Runs the full MCP OAuth 2.1 browser sign-in flow:
 * metadata discovery → loopback callback → DCR (if no clientId) → PKCE S256 → token exchange.
 */
export async function performOAuthFlow(options: PerformOAuthFlowOptions): Promise<McpOAuthSecret> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const discovered = await discoverOAuthMetadata(
    options.serverUrl,
    options.challenge,
    fetchImpl,
    options.signal,
  );

  const scope =
    options.configuredScopes?.trim() ||
    options.challenge?.scope?.trim() ||
    (discovered.scopesSupported && discovered.scopesSupported.length > 0
      ? discovered.scopesSupported.join(' ')
      : undefined);

  const state = generateState();
  const pkce = generatePkcePair();

  const existingClient =
    !options.configuredClientId &&
    options.existingOAuth?.client?.authServerUrl === discovered.authServerUrl &&
    options.existingOAuth?.client?.redirectUri
      ? options.existingOAuth.client
      : undefined;

  let preferredPort = options.preferredPort;
  if (preferredPort === undefined && existingClient?.redirectUri) {
    try {
      const parsed = new URL(existingClient.redirectUri);
      const p = Number(parsed.port);
      if (Number.isInteger(p) && p > 0) preferredPort = p;
    } catch {
      // Ignore malformed stored redirect URI.
    }
  }

  let callback: LoopbackCallbackServer;
  try {
    callback = await startOAuthCallbackServer({
      expectedState: state,
      preferredPort,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  } catch (err) {
    // If the cached DCR port was taken (and user didn't pin a port), bind any free port and re-register.
    if (options.preferredPort === undefined && preferredPort !== undefined) {
      callback = await startOAuthCallbackServer({
        expectedState: state,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      });
    } else {
      throw err;
    }
  }

  try {
    let client: McpOAuthClientCredentials;
    if (options.configuredClientId?.trim()) {
      const clientSecret = options.configuredClientSecret?.trim() || undefined;
      client = {
        clientId: options.configuredClientId.trim(),
        ...(clientSecret ? { clientSecret } : {}),
        redirectUri: callback.redirectUri,
        authServerUrl: discovered.authServerUrl,
        tokenEndpointAuthMethod: pickTokenEndpointAuthMethod(
          discovered.authServer.token_endpoint_auth_methods_supported,
          Boolean(clientSecret),
        ),
      };
    } else if (existingClient && existingClient.redirectUri === callback.redirectUri) {
      client = existingClient;
    } else if (discovered.authServer.registration_endpoint) {
      const registered = await registerOAuthClient({
        registrationEndpoint: discovered.authServer.registration_endpoint,
        redirectUri: callback.redirectUri,
        clientName: options.serverName ? `Granola (${options.serverName})` : 'Granola Desktop',
        scopes: scope,
        fetchImpl,
        signal: options.signal,
      });
      client = {
        ...registered,
        authServerUrl: discovered.authServerUrl,
      };
    } else {
      throw new Error(
        'This MCP server requires a pre-registered OAuth Client ID (dynamic client registration is not available). Add one under Advanced OAuth in the server settings.',
      );
    }

    const authUrl = new URL(discovered.authServer.authorization_endpoint);
    if (!isAllowedOAuthUrl(authUrl.toString())) {
      throw new Error('OAuth authorization endpoint must use https:// (or http:// on localhost).');
    }
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', client.clientId);
    authUrl.searchParams.set('redirect_uri', callback.redirectUri);
    authUrl.searchParams.set('code_challenge', pkce.challenge);
    authUrl.searchParams.set('code_challenge_method', pkce.method);
    authUrl.searchParams.set('state', state);
    if (scope) {
      authUrl.searchParams.set('scope', scope);
    }
    if (discovered.resource) {
      authUrl.searchParams.set('resource', discovered.resource);
    }

    await options.openBrowser(authUrl.toString());

    const { code } = await callback.waitForCode();
    const tokens = await exchangeAuthorizationCode({
      tokenEndpoint: discovered.authServer.token_endpoint,
      code,
      redirectUri: callback.redirectUri,
      codeVerifier: pkce.verifier,
      client,
      resource: discovered.resource,
      fetchImpl,
      signal: options.signal,
    });

    return {
      tokens,
      client,
      tokenEndpoint: discovered.authServer.token_endpoint,
      authorizationEndpoint: discovered.authServer.authorization_endpoint,
      ...(discovered.authServer.registration_endpoint
        ? { registrationEndpoint: discovered.authServer.registration_endpoint }
        : {}),
      ...(discovered.authServer.revocation_endpoint
        ? { revocationEndpoint: discovered.authServer.revocation_endpoint }
        : {}),
      ...(discovered.resource ? { resource: discovered.resource } : {}),
      ...(discovered.authServer.issuer ? { issuer: discovered.authServer.issuer } : { issuer: discovered.authServerUrl }),
    };
  } finally {
    callback.close();
  }
}
