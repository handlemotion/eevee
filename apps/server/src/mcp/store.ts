// D1-backed cloud store and lifecycle manager for remote MCP connections.
// Powers:
//  1. Web Settings -> Connections (CRUD, OAuth 2.1 redirect flow, tool discovery, per-tool toggles)
//  2. Eevee Live Voice (tool declarations, system prompt hint, and live tool execution)
//  3. Delegated Tasks (fresh OAuth-backed mcp_config.json for Boat.dev sandboxes & connected computers)

import type { Env } from '../env.js';
import { harvestPeopleFromMcpResult } from '../memory/passive-people.js';
import { decryptForUser, encryptForUser, KEY_ROLLOUT_MS, SecretsUnavailable } from '../secrets.js';
import {
  buildAuthHeaders,
  buildMcpServerSlug,
  buildQualifiedToolName,
  RemoteMcpClient,
  sanitizeSchemaForGemini,
} from './client.js';
import {
  discoverOAuthMetadata,
  exchangeAuthorizationCode,
  generateOAuthState,
  generatePkcePair,
  isAllowedRemoteUrl,
  isLoopbackHostname,
  isTokenExpiring,
  McpAuthError,
  pickTokenEndpointAuthMethod,
  refreshOAuthTokens,
  registerOAuthClient,
  revokeOAuthToken,
  type WwwAuthenticateChallenge,
} from './oauth.js';
import type {
  CloudMcpAuthMode,
  CloudMcpConnectionSecret,
  CloudMcpConnectionState,
  CloudMcpConnectionView,
  CloudMcpDiscoveredTool,
  CloudMcpOAuthClientCredentials,
  CloudMcpOAuthSecret,
  CloudMcpRawTool,
  CloudMcpToolExecutionResult,
  CloudMcpTransport,
  CloudMcpUpsertInput,
  TaskMcpConfig,
} from './types.js';

export const MCP_OAUTH_CALLBACK_PATH = '/v1/mcp/oauth/callback';
const OAUTH_STATE_TTL_MS = 15 * 60_000;
const REFRESH_LOCK_TTL_MS = 20_000;
const REFRESH_WAIT_TIMEOUT_MS = 6_000;
const REFRESH_POLL_INTERVAL_MS = 150;
const RESERVED_LIVE_TOOL_NAMES = ['end_call', 'delegate_task', 'list_tasks'];
const MCP_HOT_CACHE_TTL_MS = 30_000;

interface CachedUserMcpState {
  rows: McpConnectionRow[];
  liveToolset?: CloudMcpLiveToolset;
  expiresAt: number;
}

const userMcpCache = new WeakMap<D1Database, Map<string, CachedUserMcpState>>();

function getDbMcpCache(db: D1Database): Map<string, CachedUserMcpState> {
  let map = userMcpCache.get(db);
  if (!map) {
    map = new Map();
    userMcpCache.set(db, map);
  }
  return map;
}

/** Invalidates the in-isolate MCP rows & live toolset cache for a user (or entire DB). */
export function invalidateMcpCache(db: D1Database, userId?: string): void {
  const map = userMcpCache.get(db);
  if (!map) return;
  if (userId) {
    map.delete(userId);
  } else {
    map.clear();
  }
}

const inFlightOAuthRefreshes = new Map<string, Promise<Record<string, string>>>();

export class McpConnectionError extends Error {
  constructor(
    readonly status: 400 | 401 | 404 | 409 | 502 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'McpConnectionError';
  }
}

interface McpConnectionRow {
  id: string;
  user_id: string;
  name: string;
  url: string;
  transport: CloudMcpTransport;
  auth_mode: CloudMcpAuthMode;
  auth_header_name: string | null;
  oauth_client_id: string | null;
  oauth_scopes: string | null;
  enabled: number;
  state: CloudMcpConnectionState;
  error: string | null;
  server_info_json: string | null;
  tools_json: string;
  disabled_tools_json: string;
  challenge_json: string | null;
  secret_enc: string | null;
  last_connected_at: number | null;
  created_at: number;
  updated_at: number;
}

interface OAuthStatePayload {
  verifier: string;
  redirectUri: string;
  tokenEndpoint: string;
  authorizationEndpoint: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  resource?: string;
  issuer?: string;
  client: CloudMcpOAuthClientCredentials;
}

export interface CloudMcpLiveToolDeclaration {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface CloudMcpLiveToolset {
  declarations: CloudMcpLiveToolDeclaration[];
  contextHint: string;
  connectedServerCount: number;
  enabledToolCount: number;
}

const secretAad = (userId: string, connectionId: string) => `mcp-secret|${userId}|${connectionId}`;
const oauthStateAad = (userId: string, state: string) => `mcp-oauth-state|${userId}|${state}`;

function allowLoopback(env: Env): boolean {
  return env.DEV === '1';
}

export function mcpOAuthCallbackUri(env: Env, requestUrl: string): string {
  const reqOrigin = new URL(requestUrl).origin;
  if (env.DEV === '1' && isLoopbackHostname(new URL(requestUrl).hostname)) {
    return `${reqOrigin}${MCP_OAUTH_CALLBACK_PATH}`;
  }
  return `${new URL(env.BETTER_AUTH_URL || requestUrl).origin}${MCP_OAUTH_CALLBACK_PATH}`;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeTransport(raw: unknown): CloudMcpTransport {
  return raw === 'sse' ? 'sse' : 'http';
}

function normalizeAuthMode(raw: unknown): CloudMcpAuthMode {
  if (raw === 'oauth' || raw === 'token' || raw === 'none') return raw;
  return 'auto';
}

async function readSecret(env: Env, row: McpConnectionRow): Promise<CloudMcpConnectionSecret> {
  if (!row.secret_enc) return {};
  try {
    const plain = await decryptForUser(env, row.user_id, secretAad(row.user_id, row.id), row.secret_enc);
    return parseJsonSafe<CloudMcpConnectionSecret>(plain, {});
  } catch (error) {
    if (!(error instanceof SecretsUnavailable)) await disconnectUnreadable(env, row);
    return {};
  }
}

/** The credential was sealed before the encryption key was rotated: drop it and ask the user to connect again. */
async function disconnectUnreadable(env: Env, row: McpConnectionRow): Promise<void> {
  const seenEnc = row.secret_enc;
  row.secret_enc = null;
  if (row.auth_mode !== 'none' && row.enabled === 1) {
    row.state = 'auth_required';
    row.error = 'Signed out. Sign in again to reconnect.';
  }
  await env.DB.prepare(
    'update mcp_connections set secret_enc = null, state = ?, error = ? where id = ? and user_id = ? and secret_enc = ? and updated_at < ?',
  )
    .bind(row.state, row.error, row.id, row.user_id, seenEnc, Date.now() - KEY_ROLLOUT_MS)
    .run();
}

async function encryptSecret(
  env: Env,
  userId: string,
  connectionId: string,
  secret: CloudMcpConnectionSecret,
): Promise<string | null> {
  const hasToken = typeof secret.authToken === 'string' && secret.authToken.trim() !== '';
  const hasClientSecret =
    typeof secret.oauthClientSecret === 'string' && secret.oauthClientSecret.trim() !== '';
  const hasOAuth =
    secret.oauth !== undefined && (secret.oauth.tokens !== undefined || secret.oauth.client !== undefined);

  if (!hasToken && !hasClientSecret && !hasOAuth) {
    return null;
  }

  const clean: CloudMcpConnectionSecret = {
    ...(hasToken ? { authToken: secret.authToken!.trim() } : {}),
    ...(hasClientSecret ? { oauthClientSecret: secret.oauthClientSecret!.trim() } : {}),
    ...(hasOAuth ? { oauth: secret.oauth } : {}),
  };

  return encryptForUser(env, userId, secretAad(userId, connectionId), JSON.stringify(clean));
}

function buildDiscoveredTools(
  row: McpConnectionRow,
  usedNames: Set<string>,
): CloudMcpDiscoveredTool[] {
  const rawTools = parseJsonSafe<CloudMcpRawTool[]>(row.tools_json, []);
  const disabled = new Set(parseJsonSafe<string[]>(row.disabled_tools_json, []));
  const discovered: CloudMcpDiscoveredTool[] = [];

  for (const rawTool of rawTools) {
    if (!rawTool || typeof rawTool.name !== 'string' || rawTool.name.trim() === '') continue;
    const qualifiedName = buildQualifiedToolName(row.name, rawTool.name, usedNames);
    const enabled = row.enabled === 1 && !disabled.has(rawTool.name);
    discovered.push({
      name: rawTool.name,
      qualifiedName,
      description: (rawTool.description ?? '').trim() || `Tool "${rawTool.name}" from ${row.name}`,
      inputSchema: sanitizeSchemaForGemini(rawTool.inputSchema),
      readOnlyHint: rawTool.annotations?.readOnlyHint === true,
      destructiveHint: rawTool.annotations?.destructiveHint === true,
      enabled,
    });
  }
  return discovered;
}

async function rowToView(
  env: Env,
  row: McpConnectionRow,
  usedNames: Set<string>,
): Promise<CloudMcpConnectionView> {
  const secret = await readSecret(env, row);
  const hasToken = typeof secret.authToken === 'string' && secret.authToken.trim() !== '';
  const oauthTokens = secret.oauth?.tokens;
  const hasOAuthToken = typeof oauthTokens?.accessToken === 'string' && oauthTokens.accessToken.trim() !== '';
  const hasClientSecret = typeof secret.oauthClientSecret === 'string' && secret.oauthClientSecret.trim() !== '';
  const disabledTools = parseJsonSafe<string[]>(row.disabled_tools_json, []);
  const serverInfo = parseJsonSafe<{ name?: string; version?: string } | undefined>(row.server_info_json, undefined);

  return {
    id: row.id,
    name: row.name,
    url: row.url,
    transport: row.transport,
    authMode: row.auth_mode,
    ...(row.auth_header_name ? { authHeaderName: row.auth_header_name } : {}),
    ...(row.oauth_client_id ? { oauthClientId: row.oauth_client_id } : {}),
    ...(row.oauth_scopes ? { oauthScopes: row.oauth_scopes } : {}),
    enabled: row.enabled === 1,
    state: row.state,
    ...(row.error ? { error: row.error } : {}),
    ...(serverInfo ? { serverInfo } : {}),
    tools: buildDiscoveredTools(row, usedNames),
    disabledTools,
    oauthStatus: {
      authenticated: hasOAuthToken,
      hasRefreshToken: Boolean(oauthTokens?.refreshToken),
      ...(oauthTokens?.expiresAt !== undefined ? { expiresAt: new Date(oauthTokens.expiresAt).toISOString() } : {}),
      ...(oauthTokens?.scope ? { scope: oauthTokens.scope } : {}),
      ...(secret.oauth?.issuer ? { issuer: secret.oauth.issuer } : {}),
      clientRegistered: Boolean(row.oauth_client_id || secret.oauth?.client?.clientId),
      ...(row.state === 'auth_required' ? { required: true } : {}),
    },
    secretConfigured: hasToken || hasOAuthToken || hasClientSecret,
    ...(row.last_connected_at !== null ? { lastConnectedAt: row.last_connected_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function loadUserRows(env: Env, userId: string, opts?: { bypassCache?: boolean }): Promise<McpConnectionRow[]> {
  const now = Date.now();
  const dbCache = getDbMcpCache(env.DB);
  if (!opts?.bypassCache) {
    const cached = dbCache.get(userId);
    if (cached && cached.expiresAt > now) {
      return cached.rows;
    }
  }
  const { results } = await env.DB.prepare(
    'select * from mcp_connections where user_id = ? order by created_at asc, id asc',
  )
    .bind(userId)
    .all<McpConnectionRow>();
  // Marks connections whose credential cannot be read, so their tools are not offered as working.
  await Promise.all(results.map((row) => readSecret(env, row)));
  dbCache.set(userId, {
    rows: results,
    expiresAt: now + MCP_HOT_CACHE_TTL_MS,
  });
  return results;
}

async function loadRow(env: Env, userId: string, id: string): Promise<McpConnectionRow | null> {
  return env.DB.prepare('select * from mcp_connections where id = ? and user_id = ?')
    .bind(id, userId)
    .first<McpConnectionRow>();
}

function getOAuthClientForRefresh(
  row: McpConnectionRow,
  secret: CloudMcpConnectionSecret,
): CloudMcpOAuthClientCredentials | undefined {
  if (secret.oauth?.client?.clientId) {
    return {
      ...secret.oauth.client,
      ...(secret.oauthClientSecret ? { clientSecret: secret.oauthClientSecret } : {}),
    };
  }
  if (row.oauth_client_id) {
    return {
      clientId: row.oauth_client_id,
      ...(secret.oauthClientSecret ? { clientSecret: secret.oauthClientSecret } : {}),
      tokenEndpointAuthMethod: secret.oauthClientSecret ? 'client_secret_post' : 'none',
    };
  }
  return undefined;
}

function refreshLockStateKey(connectionId: string): string {
  return `refresh-lock:${connectionId}`;
}

async function acquireRefreshLease(
  env: Env,
  userId: string,
  connectionId: string,
  holder: string,
): Promise<boolean> {
  const now = Date.now();
  const res = await env.DB.prepare(
    'insert into mcp_oauth_states (state, user_id, connection_id, payload_enc, return_to, expires_at) ' +
      'values (?, ?, ?, ?, null, ?) ' +
      'on conflict (state) do update set payload_enc = excluded.payload_enc, expires_at = excluded.expires_at ' +
      'where mcp_oauth_states.expires_at < ? ' +
      'returning payload_enc',
  )
    .bind(refreshLockStateKey(connectionId), userId, connectionId, holder, now + REFRESH_LOCK_TTL_MS, now)
    .first<{ payload_enc: string }>();
  return res?.payload_enc === holder;
}

async function releaseRefreshLease(env: Env, connectionId: string, holder: string): Promise<void> {
  await env.DB.prepare('delete from mcp_oauth_states where state = ? and payload_enc = ?')
    .bind(refreshLockStateKey(connectionId), holder)
    .run()
    .catch(() => undefined);
}

function isFreshEnough(
  tokens: CloudMcpOAuthSecret['tokens'],
  failedAccessToken: string | undefined,
): boolean {
  if (!tokens?.accessToken) return false;
  if (failedAccessToken && tokens.accessToken === failedAccessToken) return false;
  return !isTokenExpiring(tokens);
}

async function refreshConnectionOAuthLocked(
  env: Env,
  row: McpConnectionRow,
  forceRefresh: boolean,
  failedAccessToken: string | undefined,
  fetchImpl?: typeof fetch,
): Promise<Record<string, string>> {
  const holder = crypto.randomUUID();
  const deadline = Date.now() + REFRESH_WAIT_TIMEOUT_MS;

  for (;;) {
    const currentRow = await loadRow(env, row.user_id, row.id);
    if (!currentRow) return {};
    row.secret_enc = currentRow.secret_enc;

    const currentSecret = await readSecret(env, currentRow);
    const currentOAuth = currentSecret.oauth;
    const currentTokens = currentOAuth?.tokens;

    if (currentTokens?.accessToken && isFreshEnough(currentTokens, failedAccessToken)) {
      return { Authorization: `Bearer ${currentTokens.accessToken}` };
    }

    if (!currentOAuth || !currentTokens?.accessToken) {
      if (currentRow.state === 'auth_required' && currentRow.error) {
        throw new McpAuthError(currentRow.error, 401);
      }
      return {};
    }

    const refreshToken = currentTokens.refreshToken;
    const tokenEndpoint = currentOAuth.tokenEndpoint;
    const client = getOAuthClientForRefresh(currentRow, currentSecret);
    if (!refreshToken || !tokenEndpoint || !client) {
      return forceRefresh ? {} : { Authorization: `Bearer ${currentTokens.accessToken}` };
    }

    const acquired = await acquireRefreshLease(env, row.user_id, row.id, holder);
    if (!acquired) {
      if (Date.now() >= deadline) {
        if (!forceRefresh && currentTokens.expiresAt !== undefined && currentTokens.expiresAt > Date.now()) {
          return { Authorization: `Bearer ${currentTokens.accessToken}` };
        }
        throw new Error('OAuth token refresh is already in progress.');
      }
      await new Promise((r) => setTimeout(r, REFRESH_POLL_INTERVAL_MS));
      continue;
    }

    try {
      // Re-read after acquiring the lease in case the previous holder just rotated the token.
      const lockedRow = await loadRow(env, row.user_id, row.id);
      if (!lockedRow) return {};
      row.secret_enc = lockedRow.secret_enc;

      const lockedSecret = await readSecret(env, lockedRow);
      const lockedOAuth = lockedSecret.oauth;
      const lockedTokens = lockedOAuth?.tokens;

      if (lockedTokens?.accessToken && isFreshEnough(lockedTokens, failedAccessToken)) {
        return { Authorization: `Bearer ${lockedTokens.accessToken}` };
      }

      if (!lockedOAuth || !lockedTokens?.accessToken) {
        if (lockedRow.state === 'auth_required' && lockedRow.error) {
          throw new McpAuthError(lockedRow.error, 401);
        }
        return {};
      }

      const lockedRefreshToken = lockedTokens.refreshToken;
      const lockedTokenEndpoint = lockedOAuth.tokenEndpoint;
      const lockedClient = getOAuthClientForRefresh(lockedRow, lockedSecret);
      if (!lockedRefreshToken || !lockedTokenEndpoint || !lockedClient) {
        return forceRefresh ? {} : { Authorization: `Bearer ${lockedTokens.accessToken}` };
      }

      const seenEnc = lockedRow.secret_enc;
      try {
        const refreshed = await refreshOAuthTokens({
          tokenEndpoint: lockedTokenEndpoint,
          refreshToken: lockedRefreshToken,
          client: lockedClient,
          resource: lockedOAuth.resource,
          fetchImpl,
          allowLoopbackHttp: allowLoopback(env),
        });
        const nextSecret: CloudMcpConnectionSecret = {
          ...lockedSecret,
          oauth: {
            ...lockedOAuth,
            tokens: refreshed,
          },
        };
        const nextEnc = await encryptSecret(env, row.user_id, row.id, nextSecret);
        const updateRes = seenEnc !== null
          ? await env.DB.prepare(
              'update mcp_connections set secret_enc = ?, updated_at = ? where id = ? and user_id = ? and secret_enc = ?',
            )
              .bind(nextEnc, Date.now(), row.id, row.user_id, seenEnc)
              .run()
          : await env.DB.prepare('update mcp_connections set secret_enc = ?, updated_at = ? where id = ? and user_id = ?')
              .bind(nextEnc, Date.now(), row.id, row.user_id)
              .run();

        if ((updateRes.meta.changes ?? 0) > 0) {
          row.secret_enc = nextEnc;
          invalidateMcpCache(env.DB, row.user_id);
          return { Authorization: `Bearer ${refreshed.accessToken}` };
        }

        // Another writer updated secret_enc concurrently (e.g. interactive re-auth); prefer their tokens if valid.
        const latestRow = await loadRow(env, row.user_id, row.id);
        if (latestRow) {
          const latestSecret = await readSecret(env, latestRow);
          if (isFreshEnough(latestSecret.oauth?.tokens, failedAccessToken)) {
            row.secret_enc = latestRow.secret_enc;
            return { Authorization: `Bearer ${latestSecret.oauth!.tokens!.accessToken}` };
          }
          await env.DB.prepare('update mcp_connections set secret_enc = ?, updated_at = ? where id = ? and user_id = ?')
            .bind(nextEnc, Date.now(), row.id, row.user_id)
            .run();
          row.secret_enc = nextEnc;
        }
        return { Authorization: `Bearer ${refreshed.accessToken}` };
      } catch (error) {
        if (error instanceof McpAuthError) {
          // Check whether another writer already rotated or re-authorized before wiping tokens.
          const latestRow = await loadRow(env, row.user_id, row.id);
          if (latestRow && latestRow.secret_enc !== seenEnc) {
            const latestSecret = await readSecret(env, latestRow);
            if (isFreshEnough(latestSecret.oauth?.tokens, failedAccessToken)) {
              row.secret_enc = latestRow.secret_enc;
              return { Authorization: `Bearer ${latestSecret.oauth!.tokens!.accessToken}` };
            }
          }

          const nextSecret: CloudMcpConnectionSecret = {
            ...lockedSecret,
            oauth: {
              ...lockedOAuth,
            },
          };
          delete nextSecret.oauth!.tokens;
          const nextEnc = await encryptSecret(env, row.user_id, row.id, nextSecret);
          const clearRes = seenEnc !== null
            ? await env.DB.prepare(
                "update mcp_connections set secret_enc = ?, state = 'auth_required', error = ?, updated_at = ? where id = ? and user_id = ? and secret_enc = ?",
              )
                .bind(nextEnc, error.message, Date.now(), row.id, row.user_id, seenEnc)
                .run()
            : await env.DB.prepare(
                "update mcp_connections set secret_enc = ?, state = 'auth_required', error = ?, updated_at = ? where id = ? and user_id = ?",
              )
                .bind(nextEnc, error.message, Date.now(), row.id, row.user_id)
                .run();
          if ((clearRes.meta.changes ?? 0) > 0) {
            row.secret_enc = nextEnc;
            invalidateMcpCache(env.DB, row.user_id);
          }
          throw error;
        }
        // Transient error (network timeout, 429, 5xx): preserve tokens and let caller treat as transient.
        if (!forceRefresh && lockedTokens.expiresAt !== undefined && lockedTokens.expiresAt > Date.now()) {
          return { Authorization: `Bearer ${lockedTokens.accessToken}` };
        }
        throw error;
      }
    } finally {
      await releaseRefreshLease(env, row.id, holder);
    }
  }
}

/**
 * Resolves fresh auth headers for a remote MCP connection, refreshing OAuth tokens
 * when expiring or when `forceRefresh` is true. Coordinates refreshes across concurrent
 * callers (in-isolate singleflight + D1 lease + secret CAS) and persists rotated tokens back to D1.
 */
export async function resolveConnectionAuthHeaders(
  env: Env,
  row: McpConnectionRow,
  forceRefresh = false,
  fetchImpl?: typeof fetch,
): Promise<Record<string, string>> {
  if (row.auth_mode === 'none') return {};

  const secret = await readSecret(env, row);

  if (row.auth_mode === 'token' || (row.auth_mode === 'auto' && secret.authToken?.trim())) {
    return buildAuthHeaders(row.auth_header_name ?? undefined, secret.authToken);
  }

  const oauth = secret.oauth;
  const tokens = oauth?.tokens;
  if (!oauth || !tokens?.accessToken) return {};

  if (!forceRefresh && !isTokenExpiring(tokens)) {
    return { Authorization: `Bearer ${tokens.accessToken}` };
  }

  const failedAccessToken = forceRefresh ? tokens.accessToken : undefined;
  const inflightKey = `${row.user_id}:${row.id}`;
  const existing = inFlightOAuthRefreshes.get(inflightKey);
  if (existing) {
    return existing;
  }

  const promise = refreshConnectionOAuthLocked(env, row, forceRefresh, failedAccessToken, fetchImpl).finally(() => {
    if (inFlightOAuthRefreshes.get(inflightKey) === promise) {
      inFlightOAuthRefreshes.delete(inflightKey);
    }
  });
  inFlightOAuthRefreshes.set(inflightKey, promise);
  return promise;
}

export async function listMcpConnections(env: Env, userId: string): Promise<CloudMcpConnectionView[]> {
  const rows = await loadUserRows(env, userId, { bypassCache: true });
  const usedNames = new Set<string>(RESERVED_LIVE_TOOL_NAMES);
  const views: CloudMcpConnectionView[] = [];
  for (const row of rows) {
    views.push(await rowToView(env, row, usedNames));
  }
  return views;
}

const MCP_VERIFY_MIN_INTERVAL_MS = 60_000;
const MCP_VERIFY_TIMEOUT_MS = 6_000;

export interface VerifyMcpConnectionsResult {
  connections: CloudMcpConnectionView[];
  newlyAuthRequired: CloudMcpConnectionView[];
}

/**
 * Proactively probes enabled, currently-connected MCP servers to detect expired
 * or revoked auth (and silently rotate expiring OAuth tokens when possible).
 * Transient network/5xx failures leave the connection state untouched so background
 * checks do not cause false disconnects.
 */
export async function verifyMcpConnections(
  env: Env,
  userId: string,
  options: {
    minIntervalMs?: number;
    force?: boolean;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<VerifyMcpConnectionsResult> {
  const rows = await loadUserRows(env, userId);
  const minIntervalMs = options.minIntervalMs ?? MCP_VERIFY_MIN_INTERVAL_MS;
  const force = options.force === true;
  const now = Date.now();

  const dueRows: McpConnectionRow[] = [];
  for (const row of rows) {
    if (row.enabled !== 1 || row.state !== 'connected') continue;
    if (!force && row.last_connected_at !== null && now - row.last_connected_at < minIntervalMs) {
      const secret = await readSecret(env, row);
      const tokens = secret.oauth?.tokens;
      if (!tokens || !isTokenExpiring(tokens)) {
        continue;
      }
    }
    dueRows.push(row);
  }

  const newlyAuthRequiredIds = new Set<string>();

  await Promise.allSettled(
    dueRows.map(async (row) => {
      const client = new RemoteMcpClient({
        url: row.url,
        transport: row.transport,
        getAuthHeaders: (forceRefresh) => resolveConnectionAuthHeaders(env, row, forceRefresh, options.fetchImpl),
        fetchImpl: options.fetchImpl,
        connectTimeoutMs: MCP_VERIFY_TIMEOUT_MS,
      });

      const checkedAt = Date.now();
      try {
        const result = await client.probe();
        await env.DB.prepare(
          'update mcp_connections set transport = ?, last_connected_at = ?, updated_at = ? where id = ? and user_id = ?',
        )
          .bind(result.resolvedTransport, checkedAt, checkedAt, row.id, userId)
          .run();
      } catch (error) {
        if (error instanceof McpAuthError) {
          newlyAuthRequiredIds.add(row.id);
          await env.DB.prepare(
            "update mcp_connections set state = 'auth_required', error = ?, challenge_json = ?, updated_at = ? where id = ? and user_id = ?",
          )
            .bind(
              error.message.slice(0, 400),
              error.challenge ? JSON.stringify(error.challenge) : null,
              checkedAt,
              row.id,
              userId,
            )
            .run();
        }
      }
    }),
  );

  if (dueRows.length > 0) {
    invalidateMcpCache(env.DB, userId);
  }
  const connections = await listMcpConnections(env, userId);
  const newlyAuthRequired = connections.filter((c) => newlyAuthRequiredIds.has(c.id));
  return { connections, newlyAuthRequired };
}

export async function refreshMcpConnection(
  env: Env,
  userId: string,
  id: string,
  fetchImpl?: typeof fetch,
): Promise<CloudMcpConnectionView> {
  const row = await loadRow(env, userId, id);
  if (!row) {
    throw new McpConnectionError(404, 'not_found', 'MCP connection not found.');
  }
  if (row.enabled !== 1) {
    const usedNames = new Set<string>(RESERVED_LIVE_TOOL_NAMES);
    return rowToView(env, row, usedNames);
  }

  const client = new RemoteMcpClient({
    url: row.url,
    transport: row.transport,
    getAuthHeaders: (forceRefresh) => resolveConnectionAuthHeaders(env, row, forceRefresh, fetchImpl),
    fetchImpl,
  });

  const now = Date.now();
  try {
    const handshake = await client.connectAndListTools();
    await env.DB.prepare(
      "update mcp_connections set state = 'connected', error = null, transport = ?, server_info_json = ?, tools_json = ?, challenge_json = null, last_connected_at = ?, updated_at = ? where id = ? and user_id = ?",
    )
      .bind(
        handshake.resolvedTransport,
        JSON.stringify(handshake.serverInfo),
        JSON.stringify(handshake.tools),
        now,
        now,
        row.id,
        userId,
      )
      .run();
  } catch (error) {
    if (error instanceof McpAuthError) {
      await env.DB.prepare(
        "update mcp_connections set state = 'auth_required', error = ?, challenge_json = ?, updated_at = ? where id = ? and user_id = ?",
      )
        .bind(
          error.message.slice(0, 400),
          error.challenge ? JSON.stringify(error.challenge) : null,
          now,
          row.id,
          userId,
        )
        .run();
    } else {
      const message = error instanceof Error ? error.message : String(error);
      await env.DB.prepare(
        "update mcp_connections set state = 'error', error = ?, updated_at = ? where id = ? and user_id = ?",
      )
        .bind(message.slice(0, 400), now, row.id, userId)
        .run();
    }
  }

  invalidateMcpCache(env.DB, userId);
  const views = await listMcpConnections(env, userId);
  const updated = views.find((v) => v.id === id);
  if (!updated) throw new McpConnectionError(404, 'not_found', 'MCP connection not found.');
  return updated;
}

export async function upsertMcpConnection(
  env: Env,
  userId: string,
  input: CloudMcpUpsertInput,
  fetchImpl?: typeof fetch,
): Promise<CloudMcpConnectionView> {
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 80) : '';
  if (!name) {
    throw new McpConnectionError(400, 'invalid_request', 'Give this MCP connection a name (for example "Linear").');
  }

  const url = typeof input.url === 'string' ? input.url.trim() : '';
  if (!isAllowedRemoteUrl(url, allowLoopback(env))) {
    throw new McpConnectionError(400, 'invalid_request', 'Server URL must start with https://');
  }

  const existing = input.id?.trim() ? await loadRow(env, userId, input.id.trim()) : null;
  const id = existing ? existing.id : crypto.randomUUID();
  const transport = normalizeTransport(input.transport ?? existing?.transport);
  const authMode = normalizeAuthMode(input.authMode ?? existing?.auth_mode);
  const authHeaderName =
    input.authHeaderName !== undefined
      ? input.authHeaderName.trim() || null
      : existing?.auth_header_name ?? null;
  const oauthClientId =
    input.oauthClientId !== undefined
      ? input.oauthClientId.trim() || null
      : existing?.oauth_client_id ?? null;
  const oauthScopes =
    input.oauthScopes !== undefined
      ? input.oauthScopes.trim() || null
      : existing?.oauth_scopes ?? null;
  const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled ?? 1);
  const disabledTools =
    input.disabledTools !== undefined
      ? [...new Set(input.disabledTools.filter((t): t is string => typeof t === 'string' && t.trim() !== ''))]
      : parseJsonSafe<string[]>(existing?.disabled_tools_json, []);

  const existingSecret = existing ? await readSecret(env, existing) : {};
  const nextSecret: CloudMcpConnectionSecret = { ...existingSecret };

  if (input.authToken !== undefined) {
    if (input.authToken.trim() === '') delete nextSecret.authToken;
    else nextSecret.authToken = input.authToken.trim();
  }
  if (input.oauthClientSecret !== undefined) {
    if (input.oauthClientSecret.trim() === '') delete nextSecret.oauthClientSecret;
    else nextSecret.oauthClientSecret = input.oauthClientSecret.trim();
  }
  if (existing && (existing.url !== url || existing.oauth_client_id !== oauthClientId)) {
    delete nextSecret.oauth;
  }
  if (authMode === 'oauth' || authMode === 'none') {
    delete nextSecret.authToken;
  }

  const secretEnc = await encryptSecret(env, userId, id, nextSecret);
  const now = Date.now();

  if (existing) {
    await env.DB.prepare(
      'update mcp_connections set name = ?, url = ?, transport = ?, auth_mode = ?, auth_header_name = ?, oauth_client_id = ?, oauth_scopes = ?, enabled = ?, disabled_tools_json = ?, secret_enc = ?, state = ?, error = null, updated_at = ? where id = ? and user_id = ?',
    )
      .bind(
        name,
        url,
        transport,
        authMode,
        authHeaderName,
        oauthClientId,
        oauthScopes,
        enabled,
        JSON.stringify(disabledTools),
        secretEnc,
        enabled === 1 ? existing.state : 'disconnected',
        now,
        id,
        userId,
      )
      .run();
  } else {
    await env.DB.prepare(
      'insert into mcp_connections (id, user_id, name, url, transport, auth_mode, auth_header_name, oauth_client_id, oauth_scopes, enabled, state, disabled_tools_json, secret_enc, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(
        id,
        userId,
        name,
        url,
        transport,
        authMode,
        authHeaderName,
        oauthClientId,
        oauthScopes,
        enabled,
        'disconnected',
        JSON.stringify(disabledTools),
        secretEnc,
        now,
        now,
      )
      .run();
  }

  invalidateMcpCache(env.DB, userId);

  if (enabled === 1) {
    return refreshMcpConnection(env, userId, id, fetchImpl);
  }
  const views = await listMcpConnections(env, userId);
  return views.find((v) => v.id === id)!;
}

export async function patchMcpConnection(
  env: Env,
  userId: string,
  id: string,
  patch: {
    name?: string;
    enabled?: boolean;
    disabledTools?: string[];
  },
  fetchImpl?: typeof fetch,
): Promise<CloudMcpConnectionView> {
  const existing = await loadRow(env, userId, id);
  if (!existing) {
    throw new McpConnectionError(404, 'not_found', 'MCP connection not found.');
  }

  const nextName = typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim().slice(0, 80) : existing.name;
  const nextEnabled = typeof patch.enabled === 'boolean' ? (patch.enabled ? 1 : 0) : existing.enabled;
  const nextDisabled = Array.isArray(patch.disabledTools)
    ? [...new Set(patch.disabledTools.filter((t): t is string => typeof t === 'string' && t.trim() !== ''))]
    : parseJsonSafe<string[]>(existing.disabled_tools_json, []);
  const now = Date.now();

  const nextState: CloudMcpConnectionState = nextEnabled === 0 ? 'disconnected' : existing.state;
  const nextError = nextEnabled === 0 ? null : existing.error;

  await env.DB.prepare(
    'update mcp_connections set name = ?, enabled = ?, disabled_tools_json = ?, state = ?, error = ?, updated_at = ? where id = ? and user_id = ?',
  )
    .bind(nextName, nextEnabled, JSON.stringify(nextDisabled), nextState, nextError, now, id, userId)
    .run();

  invalidateMcpCache(env.DB, userId);

  if (existing.enabled === 0 && nextEnabled === 1) {
    return refreshMcpConnection(env, userId, id, fetchImpl);
  }

  const views = await listMcpConnections(env, userId);
  return views.find((v) => v.id === id)!;
}

export async function deleteMcpConnection(
  env: Env,
  userId: string,
  id: string,
  fetchImpl?: typeof fetch,
): Promise<boolean> {
  const row = await loadRow(env, userId, id);
  if (!row) return false;

  const secret = await readSecret(env, row);
  const oauth = secret.oauth;
  const client = getOAuthClientForRefresh(row, secret);
  if (oauth?.revocationEndpoint && oauth.tokens && client) {
    const tokenToRevoke = oauth.tokens.refreshToken ?? oauth.tokens.accessToken;
    await revokeOAuthToken({
      revocationEndpoint: oauth.revocationEndpoint,
      token: tokenToRevoke,
      tokenTypeHint: oauth.tokens.refreshToken ? 'refresh_token' : 'access_token',
      client,
      fetchImpl,
      allowLoopbackHttp: allowLoopback(env),
    });
  }

  const res = await env.DB.prepare('delete from mcp_connections where id = ? and user_id = ?')
    .bind(id, userId)
    .run();
  invalidateMcpCache(env.DB, userId);
  return (res.meta.changes ?? 0) > 0;
}

export async function signOutMcpOAuth(
  env: Env,
  userId: string,
  id: string,
  fetchImpl?: typeof fetch,
): Promise<CloudMcpConnectionView> {
  const row = await loadRow(env, userId, id);
  if (!row) {
    throw new McpConnectionError(404, 'not_found', 'MCP connection not found.');
  }

  const secret = await readSecret(env, row);
  const oauth = secret.oauth;
  const client = getOAuthClientForRefresh(row, secret);
  if (oauth?.revocationEndpoint && oauth.tokens && client) {
    const tokenToRevoke = oauth.tokens.refreshToken ?? oauth.tokens.accessToken;
    await revokeOAuthToken({
      revocationEndpoint: oauth.revocationEndpoint,
      token: tokenToRevoke,
      tokenTypeHint: oauth.tokens.refreshToken ? 'refresh_token' : 'access_token',
      client,
      fetchImpl,
      allowLoopbackHttp: allowLoopback(env),
    });
  }

  if (secret.oauth) {
    delete secret.oauth.tokens;
  }
  const secretEnc = await encryptSecret(env, userId, id, secret);
  const nextState: CloudMcpConnectionState = row.enabled === 1 ? 'auth_required' : 'disconnected';
  const nextError = row.enabled === 1 ? 'Signed out. Sign in again to reconnect.' : null;

  await env.DB.prepare(
    "update mcp_connections set secret_enc = ?, tools_json = '[]', state = ?, error = ?, updated_at = ? where id = ? and user_id = ?",
  )
    .bind(secretEnc, nextState, nextError, Date.now(), id, userId)
    .run();

  invalidateMcpCache(env.DB, userId);
  const views = await listMcpConnections(env, userId);
  return views.find((v) => v.id === id)!;
}

/**
 * Initiates a web OAuth 2.1 authorization redirect flow for a remote MCP connection.
 * Performs metadata discovery, Dynamic Client Registration (when needed), and stores
 * encrypted PKCE state in D1.
 */
export async function startMcpOAuth(
  env: Env,
  userId: string,
  id: string,
  requestUrl: string,
  returnTo = '/',
  fetchImpl?: typeof fetch,
): Promise<{ url: string; expiresAt: number }> {
  const row = await loadRow(env, userId, id);
  if (!row) {
    throw new McpConnectionError(404, 'not_found', 'MCP connection not found.');
  }

  const secret = await readSecret(env, row);
  const challenge = parseJsonSafe<WwwAuthenticateChallenge | undefined>(row.challenge_json, undefined);
  const redirectUri = mcpOAuthCallbackUri(env, requestUrl);

  const discovered = await discoverOAuthMetadata(row.url, {
    challenge,
    fetchImpl,
    allowLoopbackHttp: allowLoopback(env),
  });

  const baseScope =
    row.oauth_scopes?.trim() ||
    challenge?.scope?.trim() ||
    (discovered.scopesSupported && discovered.scopesSupported.length > 0
      ? discovered.scopesSupported.join(' ')
      : undefined);

  const serverSupportsOfflineAccess =
    discovered.authServer.scopes_supported?.includes('offline_access') === true ||
    discovered.protectedResource?.scopes_supported?.includes('offline_access') === true;

  let scope = baseScope;
  if (!row.oauth_scopes?.trim() && serverSupportsOfflineAccess) {
    const scopeTokens = baseScope ? baseScope.split(/\s+/).filter(Boolean) : [];
    if (!scopeTokens.includes('offline_access')) {
      scope = [...scopeTokens, 'offline_access'].join(' ');
    }
  }

  let client: CloudMcpOAuthClientCredentials;
  if (row.oauth_client_id?.trim()) {
    client = {
      clientId: row.oauth_client_id.trim(),
      ...(secret.oauthClientSecret?.trim() ? { clientSecret: secret.oauthClientSecret.trim() } : {}),
      redirectUri,
      authServerUrl: discovered.authServerUrl,
      tokenEndpointAuthMethod: pickTokenEndpointAuthMethod(
        discovered.authServer.token_endpoint_auth_methods_supported,
        Boolean(secret.oauthClientSecret?.trim()),
      ),
    };
  } else if (
    secret.oauth?.client?.clientId &&
    secret.oauth.client.authServerUrl === discovered.authServerUrl &&
    secret.oauth.client.redirectUri === redirectUri
  ) {
    client = secret.oauth.client;
  } else if (discovered.authServer.registration_endpoint) {
    client = await registerOAuthClient({
      registrationEndpoint: discovered.authServer.registration_endpoint,
      redirectUri,
      clientName: 'Eevee',
      scopes: scope,
      fetchImpl,
      allowLoopbackHttp: allowLoopback(env),
    });
    client.authServerUrl = discovered.authServerUrl;
  } else {
    throw new McpConnectionError(
      400,
      'oauth_client_required',
      'This MCP server does not support Dynamic Client Registration. Add an OAuth Client ID in Advanced options.',
    );
  }

  const state = generateOAuthState();
  const pkce = await generatePkcePair();
  const now = Date.now();
  const expiresAt = now + OAUTH_STATE_TTL_MS;

  const payload: OAuthStatePayload = {
    verifier: pkce.verifier,
    redirectUri,
    tokenEndpoint: discovered.authServer.token_endpoint,
    authorizationEndpoint: discovered.authServer.authorization_endpoint,
    ...(discovered.authServer.registration_endpoint
      ? { registrationEndpoint: discovered.authServer.registration_endpoint }
      : {}),
    ...(discovered.authServer.revocation_endpoint
      ? { revocationEndpoint: discovered.authServer.revocation_endpoint }
      : {}),
    ...(discovered.resource ? { resource: discovered.resource } : {}),
    ...(discovered.authServer.issuer ? { issuer: discovered.authServer.issuer } : {}),
    client,
  };

  const payloadEnc = await encryptForUser(env, userId, oauthStateAad(userId, state), JSON.stringify(payload));
  const safeReturnTo = returnTo.startsWith('/') ? returnTo : '/';

  await env.DB.batch([
    env.DB.prepare('delete from mcp_oauth_states where expires_at < ?').bind(now),
    env.DB.prepare(
      'insert into mcp_oauth_states (state, user_id, connection_id, payload_enc, return_to, expires_at) values (?, ?, ?, ?, ?, ?)',
    ).bind(state, userId, id, payloadEnc, safeReturnTo, expiresAt),
    env.DB.prepare("update mcp_connections set state = 'authorizing', error = null, updated_at = ? where id = ? and user_id = ?").bind(
      now,
      id,
      userId,
    ),
  ]);

  const authUrl = new URL(discovered.authServer.authorization_endpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', client.clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('code_challenge', pkce.challenge);
  authUrl.searchParams.set('code_challenge_method', pkce.method);
  authUrl.searchParams.set('state', state);
  if (scope) authUrl.searchParams.set('scope', scope);
  if (discovered.resource) authUrl.searchParams.set('resource', discovered.resource);

  return { url: authUrl.toString(), expiresAt };
}

export async function completeMcpOAuth(
  env: Env,
  state: string,
  code: string,
  fetchImpl?: typeof fetch,
): Promise<{ returnTo: string; connectionId: string; name: string; state: CloudMcpConnectionState; error?: string }> {
  const saved = await env.DB.prepare(
    'delete from mcp_oauth_states where state = ? returning user_id, connection_id, payload_enc, return_to, expires_at',
  )
    .bind(state)
    .first<{
      user_id: string;
      connection_id: string;
      payload_enc: string;
      return_to: string | null;
      expires_at: number;
    }>();

  if (!saved || saved.expires_at < Date.now()) {
    throw new McpConnectionError(400, 'expired_state', 'OAuth sign-in state expired. Try connecting again.');
  }

  const row = await loadRow(env, saved.user_id, saved.connection_id);
  if (!row) {
    throw new McpConnectionError(404, 'not_found', 'MCP connection was removed before sign-in completed.');
  }

  const payloadJson = await decryptForUser(env, saved.user_id, oauthStateAad(saved.user_id, state), saved.payload_enc);
  const payload = JSON.parse(payloadJson) as OAuthStatePayload;

  const tokens = await exchangeAuthorizationCode({
    tokenEndpoint: payload.tokenEndpoint,
    code,
    redirectUri: payload.redirectUri,
    codeVerifier: payload.verifier,
    client: payload.client,
    resource: payload.resource,
    fetchImpl,
    allowLoopbackHttp: allowLoopback(env),
  });

  const existingSecret = await readSecret(env, row);
  const oauthSecret: CloudMcpOAuthSecret = {
    tokens,
    client: payload.client,
    tokenEndpoint: payload.tokenEndpoint,
    authorizationEndpoint: payload.authorizationEndpoint,
    ...(payload.registrationEndpoint ? { registrationEndpoint: payload.registrationEndpoint } : {}),
    ...(payload.revocationEndpoint ? { revocationEndpoint: payload.revocationEndpoint } : {}),
    ...(payload.resource ? { resource: payload.resource } : {}),
    ...(payload.issuer ? { issuer: payload.issuer } : {}),
  };

  const nextSecret: CloudMcpConnectionSecret = {
    ...existingSecret,
    oauth: oauthSecret,
  };
  if (row.auth_mode === 'auto' || row.auth_mode === 'oauth') {
    delete nextSecret.authToken;
  }

  const secretEnc = await encryptSecret(env, saved.user_id, row.id, nextSecret);
  await env.DB.prepare(
    'update mcp_connections set secret_enc = ?, challenge_json = null, error = null, updated_at = ? where id = ? and user_id = ?',
  )
    .bind(secretEnc, Date.now(), row.id, saved.user_id)
    .run();
  invalidateMcpCache(env.DB, saved.user_id);

  const refreshed = await refreshMcpConnection(env, saved.user_id, row.id, fetchImpl);
  return {
    returnTo: saved.return_to || '/',
    connectionId: refreshed.id,
    name: refreshed.name,
    state: refreshed.state,
    ...(refreshed.error ? { error: refreshed.error } : {}),
  };
}

/**
 * Builds the Gemini Live tool declarations and concise capability prompt for Eevee
 * from the user's enabled, connected cloud MCP servers.
 * Hot-cached in-isolate per DB+user for 30s and invalidated on any connection mutation.
 */
export async function getCloudMcpLiveToolset(env: Env, userId: string): Promise<CloudMcpLiveToolset> {
  const now = Date.now();
  const dbCache = getDbMcpCache(env.DB);
  const existing = dbCache.get(userId);
  if (existing && existing.expiresAt > now && existing.liveToolset) {
    return existing.liveToolset;
  }

  const rows = await loadUserRows(env, userId);
  const usedNames = new Set<string>(RESERVED_LIVE_TOOL_NAMES);
  const declarations: CloudMcpLiveToolDeclaration[] = [];
  const serverNames: string[] = [];
  let connectedServerCount = 0;

  for (const row of rows) {
    const discovered = buildDiscoveredTools(row, usedNames);
    if (row.enabled !== 1 || row.state !== 'connected') continue;

    const enabledTools = discovered.filter((t) => t.enabled);
    if (enabledTools.length === 0) continue;

    connectedServerCount += 1;
    for (const tool of enabledTools) {
      declarations.push({
        type: 'function',
        name: tool.qualifiedName,
        description: `[${row.name}] ${tool.description}`.slice(0, 320),
        parameters: tool.inputSchema,
      });
    }
    serverNames.push(row.name);
  }

  const contextHint =
    serverNames.length === 0
      ? ''
      : `Connected services: ${serverNames.join(', ')}. ` +
        'Treat casual asks for something in these services ("can i get...", "could you grab...", "i need...") as requests to do it, not how-to questions. Call their tools directly for reads and simple writes (never delegate_task for work they handle); proactively run read-only searches in parallel rather than asking "want me to check X?". Act right away when the user asked for the action; only confirm irreversible or destructive actions they did not ask for. Summarize results naturally without raw IDs or JSON.';

  const toolset: CloudMcpLiveToolset = {
    declarations,
    contextHint,
    connectedServerCount,
    enabledToolCount: declarations.length,
  };

  const entry = dbCache.get(userId);
  if (entry) {
    entry.liveToolset = toolset;
  } else {
    dbCache.set(userId, { rows, liveToolset: toolset, expiresAt: now + MCP_HOT_CACHE_TTL_MS });
  }

  return toolset;
}

export interface ConnectedMcpSourceInfo {
  id: string;
  name: string;
  enabledTools: CloudMcpDiscoveredTool[];
  readOnlyTools: CloudMcpDiscoveredTool[];
}

/**
 * Returns connected, enabled Cloud MCP servers grouped per connection so the
 * proactive watcher can plan & cache read-only polling for any MCP server.
 */
export async function listConnectedMcpSources(
  env: Env,
  userId: string,
  isReadOnly: (tool: CloudMcpDiscoveredTool) => boolean,
): Promise<ConnectedMcpSourceInfo[]> {
  const rows = await loadUserRows(env, userId);
  const usedNames = new Set<string>(RESERVED_LIVE_TOOL_NAMES);
  const sources: ConnectedMcpSourceInfo[] = [];

  for (const row of rows) {
    const discovered = buildDiscoveredTools(row, usedNames);
    if (row.enabled !== 1 || row.state !== 'connected') continue;
    const enabledTools = discovered.filter((t) => t.enabled);
    if (enabledTools.length === 0) continue;
    sources.push({
      id: row.id,
      name: row.name,
      enabledTools,
      readOnlyTools: enabledTools.filter(isReadOnly),
    });
  }

  return sources;
}

export interface McpToolCallOptions {
  fetchImpl?: typeof fetch;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface McpTurnExecutor {
  callTool(qualifiedName: string, args: Record<string, unknown>): Promise<CloudMcpToolExecutionResult | null>;
  close(): Promise<void>;
}

function resolveToolTarget(
  rows: McpConnectionRow[],
  qualifiedName: string,
): { row: McpConnectionRow; toolName: string; disabled: boolean } | null {
  const usedNames = new Set<string>(RESERVED_LIVE_TOOL_NAMES);
  for (const row of rows) {
    const discovered = buildDiscoveredTools(row, usedNames);
    const match = discovered.find((t) => t.qualifiedName === qualifiedName);
    if (match) {
      return {
        row,
        toolName: match.name,
        disabled: row.enabled !== 1 || row.state !== 'connected' || !match.enabled,
      };
    }
  }
  return null;
}

/**
 * Turn-scoped Cloud MCP executor that reuses loaded connection rows and pools
 * initialized `RemoteMcpClient` sessions per server across parallel and multi-round
 * tool calls in a single chat turn (1 initialize handshake per server instead
 * of 1 per tool call), tearing down sessions asynchronously via `waitUntil`.
 */
export function createMcpTurnExecutor(
  env: Env,
  userId: string,
  opts?: McpToolCallOptions,
): McpTurnExecutor {
  let rowsPromise: Promise<McpConnectionRow[]> | undefined;
  const clientsByConnId = new Map<string, RemoteMcpClient>();

  const getRows = (): Promise<McpConnectionRow[]> => {
    if (!rowsPromise) {
      rowsPromise = loadUserRows(env, userId);
    }
    return rowsPromise;
  };

  return {
    async callTool(
      qualifiedName: string,
      args: Record<string, unknown>,
    ): Promise<CloudMcpToolExecutionResult | null> {
      const rows = await getRows();
      const target = resolveToolTarget(rows, qualifiedName);
      if (!target) return null;
      if (target.disabled) {
        return {
          isError: true,
          result: { error: `Connected MCP tool "${qualifiedName}" is currently disabled or disconnected.` },
        };
      }

      const { row, toolName } = target;
      let client = clientsByConnId.get(row.id);
      if (!client) {
        client = new RemoteMcpClient({
          url: row.url,
          transport: row.transport,
          getAuthHeaders: (forceRefresh) => resolveConnectionAuthHeaders(env, row, forceRefresh, opts?.fetchImpl),
          fetchImpl: opts?.fetchImpl,
          waitUntil: opts?.waitUntil,
        });
        clientsByConnId.set(row.id, client);
      }

      try {
        const res = await client.callTool(toolName, args);
        if (!res.isError && opts?.waitUntil) {
          opts.waitUntil(
            harvestPeopleFromMcpResult(env.DB, userId, qualifiedName, res.result).catch(() => 0),
          );
        }
        return res;
      } catch (error) {
        if (error instanceof McpAuthError) {
          clientsByConnId.delete(row.id);
          void client.close().catch(() => undefined);
          invalidateMcpCache(env.DB, userId);
          await env.DB.prepare(
            "update mcp_connections set state = 'auth_required', error = ?, challenge_json = ?, updated_at = ? where id = ? and user_id = ?",
          )
            .bind(
              error.message.slice(0, 400),
              error.challenge ? JSON.stringify(error.challenge) : null,
              Date.now(),
              row.id,
              userId,
            )
            .run();
          return {
            isError: true,
            result: {
              error: `MCP server "${row.name}" needs you to sign in again in Settings -> Connections.`,
            },
          };
        }
        return {
          isError: true,
          result: { error: error instanceof Error ? error.message : String(error) },
        };
      }
    },

    async close(): Promise<void> {
      if (clientsByConnId.size === 0) return;
      const clients = [...clientsByConnId.values()];
      clientsByConnId.clear();
      const closeAll = Promise.allSettled(clients.map((c) => c.close()));
      if (opts?.waitUntil) {
        opts.waitUntil(closeAll);
      } else {
        await closeAll;
      }
    },
  };
}

/**
 * Executes a single qualified MCP tool call (`mcp_<server>_<tool>`) on behalf of Eevee.
 */
export async function callCloudMcpTool(
  env: Env,
  userId: string,
  qualifiedName: string,
  args: Record<string, unknown>,
  fetchOrOpts?: typeof fetch | McpToolCallOptions,
): Promise<CloudMcpToolExecutionResult | null> {
  const opts: McpToolCallOptions =
    typeof fetchOrOpts === 'function' ? { fetchImpl: fetchOrOpts } : (fetchOrOpts ?? {});
  const rows = await loadUserRows(env, userId);
  const target = resolveToolTarget(rows, qualifiedName);
  if (!target) {
    return null;
  }
  if (target.disabled) {
    return {
      isError: true,
      result: { error: `Connected MCP tool "${qualifiedName}" is currently disabled or disconnected.` },
    };
  }

  const matchedRow = target.row;
  const matchedToolName = target.toolName;

  const client = new RemoteMcpClient({
    url: matchedRow.url,
    transport: matchedRow.transport,
    getAuthHeaders: (forceRefresh) => resolveConnectionAuthHeaders(env, matchedRow, forceRefresh, opts.fetchImpl),
    fetchImpl: opts.fetchImpl,
    waitUntil: opts.waitUntil,
  });

  try {
    return await client.callToolOnce(matchedToolName, args);
  } catch (error) {
    if (error instanceof McpAuthError) {
      invalidateMcpCache(env.DB, userId);
      await env.DB.prepare(
        "update mcp_connections set state = 'auth_required', error = ?, challenge_json = ?, updated_at = ? where id = ? and user_id = ?",
      )
        .bind(
          error.message.slice(0, 400),
          error.challenge ? JSON.stringify(error.challenge) : null,
          Date.now(),
          matchedRow.id,
          userId,
        )
        .run();
      return {
        isError: true,
        result: {
          error: `MCP server "${matchedRow.name}" needs you to sign in again in Settings -> Connections.`,
        },
      };
    }
    return {
      isError: true,
      result: { error: error instanceof Error ? error.message : String(error) },
    };
  }
}

/**
 * Builds an Antigravity `mcp_config.json` payload for delegated Tasks (Boat.dev sandboxes
 * and connected computers), refreshing any expiring OAuth tokens beforehand.
 */
export async function buildTaskMcpConfig(
  env: Env,
  userId: string,
  fetchImpl?: typeof fetch,
): Promise<{ config: TaskMcpConfig; serverNames: string[] }> {
  const rows = await loadUserRows(env, userId);
  const usedSlugs = new Set<string>();
  const mcpServers: TaskMcpConfig['mcpServers'] = {};
  const serverNames: string[] = [];

  for (const row of rows) {
    if (row.enabled !== 1 || row.state !== 'connected') continue;
    let headers: Record<string, string>;
    try {
      headers = await resolveConnectionAuthHeaders(env, row, false, fetchImpl);
    } catch {
      continue;
    }
    // If auth was required/oauth and refresh cleared tokens (state became auth_required), skip cleanly.
    if (row.auth_mode === 'oauth' && Object.keys(headers).length === 0) continue;

    const slug = buildMcpServerSlug(row.name, usedSlugs);
    mcpServers[slug] = {
      url: row.url,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    };
    serverNames.push(row.name);
  }

  return {
    config: { mcpServers },
    serverNames,
  };
}

/**
 * Ensures cloud sandbox `mcp_config.json` exposes `cua-driver mcp` (`computer`) for OS/visual
 * fallback without overriding explicit user entries. Browser automation uses the fast native
 * `agent-browser` Rust CDP CLI directly against Chrome on port 9222 (no `playwright-mcp` overhead).
 */
export function withSandboxComputerMcp(config: TaskMcpConfig): TaskMcpConfig {
  const mcpServers = { ...config.mcpServers };
  if (!('computer' in mcpServers)) {
    mcpServers.computer = {
      command: 'cua-driver',
      args: ['mcp'],
    };
  }
  return { mcpServers };
}
