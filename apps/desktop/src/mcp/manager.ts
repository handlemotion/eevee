import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LiveInteractionTool } from '../live/interactions.js';
import { maskApiKey, type SecretCipher } from '../secrets.js';
import { buildQualifiedToolName, McpClient, sanitizeSchemaForGemini } from './client.js';
import {
  isTokenExpiring,
  McpAuthError,
  performOAuthFlow,
  refreshOAuthTokens,
  revokeOAuthToken,
  type WwwAuthenticateChallenge,
} from './oauth.js';
import {
  isRemoteTransport,
  type McpAuthMode,
  type McpDiscoveredTool,
  type McpOAuthClientCredentials,
  type McpOAuthStatus,
  type McpOAuthTokens,
  type McpRawTool,
  type McpServerConfig,
  type McpServerSecret,
  type McpServerStatus,
  type McpServerUpsertInput,
  type McpToolExecutionResult,
  type McpTransportType,
} from './types.js';

interface StoredSecretsEnvelope {
  version: 1;
  mode: 'safeStorage' | 'plain';
  payload: string;
}

interface RuntimeServerEntry {
  config: McpServerConfig;
  state: McpServerStatus['state'];
  error?: string;
  serverInfo?: { name?: string; version?: string };
  rawTools: McpRawTool[];
  discoveredTools: McpDiscoveredTool[];
  lastConnectedAt?: string;
  lastChallenge?: WwwAuthenticateChallenge;
  client?: McpClient;
}

interface ToolRoute {
  serverId: string;
  toolName: string;
  qualifiedName: string;
}

export interface McpGeminiToolset {
  declarations: LiveInteractionTool[];
  contextHint: string;
  connectedServerCount: number;
  enabledToolCount: number;
}

export interface McpManagerOptions {
  userDataDir: string;
  cipher: SecretCipher;
  fetchImpl?: typeof fetch;
  /** Opens the system browser to complete OAuth 2.1 authorization. */
  openExternal?: (url: string) => Promise<void> | void;
  oauthTimeoutMs?: number;
  onChange?: (statuses: McpServerStatus[]) => void;
}

function normalizeTransport(raw: unknown): McpTransportType {
  if (raw === 'stdio') return 'stdio';
  if (raw === 'sse') return 'sse';
  return 'http';
}

function normalizeAuthMode(raw: unknown): McpAuthMode {
  if (raw === 'oauth' || raw === 'token' || raw === 'none') return raw;
  return 'auto';
}

function formatOAuthMaskedLabel(tokens: McpOAuthTokens): string {
  if (tokens.expiresAt === undefined) return 'OAuth (Keychain)';
  const remainingMs = tokens.expiresAt - Date.now();
  if (remainingMs <= 0) return 'OAuth · expired';
  const remainingMin = Math.round(remainingMs / 60_000);
  if (remainingMin < 60) return `OAuth · ${Math.max(1, remainingMin)}m left`;
  const remainingHours = Math.round(remainingMin / 60);
  if (remainingHours < 48) return `OAuth · ${remainingHours}h left`;
  const remainingDays = Math.round(remainingHours / 24);
  return `OAuth · ${remainingDays}d left`;
}

function generateServerId(name: string, existingIds: Set<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'mcp-server';
  let id = base;
  let counter = 2;
  while (existingIds.has(id)) {
    id = `${base}-${counter}`;
    counter += 1;
  }
  return id;
}

/**
 * Manages user-configured MCP servers in the Electron main process:
 * - Persists server configs in `mcp-servers.json` (0600)
 * - Encrypts bearer tokens, API keys, OAuth tokens, and stdio env vars in `mcp-secrets.enc.json` (0600)
 * - Connects enabled servers (Streamable HTTP, legacy SSE, or stdio), handles OAuth 2.1
 *   browser sign-in and token refresh, discovers tools, and routes Gemini Live function calls
 */
export class McpManager {
  private readonly serversPath: string;
  private readonly secretsPath: string;
  private readonly entries = new Map<string, RuntimeServerEntry>();
  private readonly secrets = new Map<string, McpServerSecret>();
  private readonly routeMap = new Map<string, ToolRoute>();
  private readonly pendingOAuthFlows = new Map<string, AbortController>();
  private readonly inFlightRefreshes = new Map<string, Promise<string | undefined>>();

  constructor(private readonly options: McpManagerOptions) {
    mkdirSync(options.userDataDir, { recursive: true });
    this.serversPath = join(options.userDataDir, 'mcp-servers.json');
    this.secretsPath = join(options.userDataDir, 'mcp-secrets.enc.json');
    this.loadFromDisk();
    this.rebuildToolRoutes();
  }

  private loadFromDisk(): void {
    if (existsSync(this.serversPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.serversPath, 'utf8')) as unknown;
        if (Array.isArray(parsed)) {
          for (const raw of parsed) {
            const cfg = this.sanitizeConfig(raw as McpServerConfig);
            if (cfg === null) continue;
            this.entries.set(cfg.id, {
              config: cfg,
              state: 'disconnected',
              rawTools: [],
              discoveredTools: [],
            });
          }
        }
      } catch {
        // Ignore corrupt config file and start clean.
      }
    }

    if (existsSync(this.secretsPath)) {
      try {
        const envelope = JSON.parse(readFileSync(this.secretsPath, 'utf8')) as StoredSecretsEnvelope;
        const buf = Buffer.from(envelope.payload, 'base64');
        const json =
          envelope.mode === 'safeStorage'
            ? this.options.cipher.isEncryptionAvailable()
              ? this.options.cipher.decryptString(buf)
              : ''
            : buf.toString('utf8');
        if (json.trim() !== '') {
          const parsed = JSON.parse(json) as Record<string, McpServerSecret>;
          for (const [id, secret] of Object.entries(parsed)) {
            if (secret && typeof secret === 'object') {
              this.secrets.set(id, secret);
            }
          }
        }
      } catch {
        // Undecryptable or corrupt secrets file; user can re-enter credentials.
      }
    }
  }

  private persistConfigs(): void {
    const list = [...this.entries.values()].map((e) => e.config);
    writeFileSync(this.serversPath, `${JSON.stringify(list, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(this.serversPath, 0o600);
    } catch {
      // Best-effort.
    }
  }

  private persistSecrets(): void {
    const obj: Record<string, McpServerSecret> = {};
    for (const [id, secret] of this.secrets.entries()) {
      const hasToken = typeof secret.authToken === 'string' && secret.authToken.trim() !== '';
      const hasClientSecret =
        typeof secret.oauthClientSecret === 'string' && secret.oauthClientSecret.trim() !== '';
      const hasOAuth = secret.oauth !== undefined && (secret.oauth.tokens !== undefined || secret.oauth.client !== undefined);
      const hasEnv = secret.env !== undefined && Object.keys(secret.env).length > 0;
      if (hasToken || hasClientSecret || hasOAuth || hasEnv) {
        obj[id] = {
          ...(hasToken ? { authToken: secret.authToken!.trim() } : {}),
          ...(hasClientSecret ? { oauthClientSecret: secret.oauthClientSecret!.trim() } : {}),
          ...(hasOAuth ? { oauth: structuredClone(secret.oauth) } : {}),
          ...(hasEnv ? { env: { ...secret.env } } : {}),
        };
      }
    }
    const plain = JSON.stringify(obj);
    const useSafeStorage = this.options.cipher.isEncryptionAvailable();
    const payload = useSafeStorage
      ? this.options.cipher.encryptString(plain).toString('base64')
      : Buffer.from(plain, 'utf8').toString('base64');

    const envelope: StoredSecretsEnvelope = {
      version: 1,
      mode: useSafeStorage ? 'safeStorage' : 'plain',
      payload,
    };

    writeFileSync(this.secretsPath, `${JSON.stringify(envelope, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(this.secretsPath, 0o600);
    } catch {
      // Best-effort.
    }
  }

  private sanitizeConfig(raw: Partial<McpServerConfig>): McpServerConfig | null {
    if (!raw || typeof raw.id !== 'string' || raw.id.trim() === '') return null;
    const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : raw.id.trim();
    const transport = normalizeTransport(raw.transport);
    const disabledTools = Array.isArray(raw.disabledTools)
      ? [...new Set(raw.disabledTools.filter((t): t is string => typeof t === 'string' && t.trim() !== ''))]
      : [];

    if (isRemoteTransport(transport)) {
      const url = typeof raw.url === 'string' ? raw.url.trim() : '';
      const authMode = normalizeAuthMode(raw.authMode);
      const oauthCallbackPort =
        typeof raw.oauthCallbackPort === 'number' &&
        Number.isInteger(raw.oauthCallbackPort) &&
        raw.oauthCallbackPort > 0 &&
        raw.oauthCallbackPort <= 65535
          ? raw.oauthCallbackPort
          : undefined;
      return {
        id: raw.id.trim(),
        name,
        transport,
        enabled: raw.enabled !== false,
        url,
        ...(authMode !== 'auto' ? { authMode } : {}),
        ...(typeof raw.authHeaderName === 'string' && raw.authHeaderName.trim() !== ''
          ? { authHeaderName: raw.authHeaderName.trim() }
          : {}),
        ...(typeof raw.oauthClientId === 'string' && raw.oauthClientId.trim() !== ''
          ? { oauthClientId: raw.oauthClientId.trim() }
          : {}),
        ...(typeof raw.oauthScopes === 'string' && raw.oauthScopes.trim() !== ''
          ? { oauthScopes: raw.oauthScopes.trim() }
          : {}),
        ...(oauthCallbackPort !== undefined ? { oauthCallbackPort } : {}),
        ...(disabledTools.length > 0 ? { disabledTools } : {}),
      };
    }

    const command = typeof raw.command === 'string' ? raw.command.trim() : '';
    const args = Array.isArray(raw.args)
      ? raw.args.filter((a): a is string => typeof a === 'string')
      : [];
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() !== '' ? raw.cwd.trim() : undefined;
    return {
      id: raw.id.trim(),
      name,
      transport,
      enabled: raw.enabled !== false,
      command,
      args,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(disabledTools.length > 0 ? { disabledTools } : {}),
    };
  }

  private rebuildToolRoutes(): void {
    this.routeMap.clear();
    const usedNames = new Set<string>(['end_call']);

    for (const entry of this.entries.values()) {
      const disabled = new Set(entry.config.disabledTools ?? []);
      const discovered: McpDiscoveredTool[] = [];

      for (const rawTool of entry.rawTools) {
        const qualifiedName = buildQualifiedToolName(entry.config.name, rawTool.name, usedNames);
        const enabled = entry.config.enabled && !disabled.has(rawTool.name);
        const readOnlyHint = rawTool.annotations?.readOnlyHint === true;
        const destructiveHint = rawTool.annotations?.destructiveHint === true;
        const schema = sanitizeSchemaForGemini(rawTool.inputSchema);

        discovered.push({
          name: rawTool.name,
          qualifiedName,
          description: (rawTool.description ?? '').trim() || `Tool "${rawTool.name}" from ${entry.config.name}`,
          inputSchema: schema,
          readOnlyHint,
          destructiveHint,
          enabled,
        });

        if (entry.state === 'connected' && enabled) {
          this.routeMap.set(qualifiedName, {
            serverId: entry.config.id,
            toolName: rawTool.name,
            qualifiedName,
          });
        }
      }

      entry.discoveredTools = discovered;
    }
  }

  private toStatus(entry: RuntimeServerEntry): McpServerStatus {
    const secret = this.secrets.get(entry.config.id);
    const hasToken = typeof secret?.authToken === 'string' && secret.authToken.trim() !== '';
    const oauthTokens = secret?.oauth?.tokens;
    const hasOAuthToken = typeof oauthTokens?.accessToken === 'string' && oauthTokens.accessToken.trim() !== '';
    const hasClientSecret =
      typeof secret?.oauthClientSecret === 'string' && secret.oauthClientSecret.trim() !== '';
    const envKeys = secret?.env ? Object.keys(secret.env).sort() : [];
    const authMode = entry.config.authMode ?? 'auto';
    const secretConfigured = hasToken || hasOAuthToken || hasClientSecret || envKeys.length > 0;

    const oauthStatus: McpOAuthStatus | undefined = isRemoteTransport(entry.config.transport)
      ? {
          authenticated: hasOAuthToken,
          hasRefreshToken: Boolean(oauthTokens?.refreshToken),
          ...(oauthTokens?.expiresAt !== undefined
            ? { expiresAt: new Date(oauthTokens.expiresAt).toISOString() }
            : {}),
          ...(oauthTokens?.scope ? { scope: oauthTokens.scope } : {}),
          ...(secret?.oauth?.issuer ? { issuer: secret.oauth.issuer } : {}),
          clientRegistered: Boolean(entry.config.oauthClientId || secret?.oauth?.client?.clientId),
          ...(entry.state === 'auth_required' ? { required: true } : {}),
        }
      : undefined;

    let maskedSecret: string | null = null;
    if (hasToken && (authMode === 'token' || authMode === 'auto')) {
      maskedSecret = maskApiKey(secret!.authToken!);
    } else if (hasOAuthToken) {
      maskedSecret = formatOAuthMaskedLabel(oauthTokens!);
    } else if (envKeys.length > 0) {
      maskedSecret = `${envKeys.length} env var${envKeys.length === 1 ? '' : 's'}`;
    } else if (hasClientSecret) {
      maskedSecret = 'OAuth client secret saved';
    }

    return {
      config: { ...entry.config, ...(entry.config.args ? { args: [...entry.config.args] } : {}) },
      state: entry.state,
      ...(entry.error !== undefined ? { error: entry.error } : {}),
      ...(entry.serverInfo !== undefined ? { serverInfo: { ...entry.serverInfo } } : {}),
      tools: entry.discoveredTools.map((t) => ({ ...t })),
      ...(entry.lastConnectedAt !== undefined ? { lastConnectedAt: entry.lastConnectedAt } : {}),
      authMode,
      ...(oauthStatus !== undefined ? { oauthStatus } : {}),
      secretConfigured,
      maskedSecret,
      envKeys,
    };
  }

  private emitChange(): void {
    this.options.onChange?.(this.listStatuses());
  }

  listStatuses(): McpServerStatus[] {
    return [...this.entries.values()].map((entry) => this.toStatus(entry));
  }

  getSummaryCounts(): { serverCount: number; connectedCount: number; enabledToolCount: number } {
    let connectedCount = 0;
    for (const entry of this.entries.values()) {
      if (entry.config.enabled && entry.state === 'connected') {
        connectedCount += 1;
      }
    }
    return {
      serverCount: this.entries.size,
      connectedCount,
      enabledToolCount: this.routeMap.size,
    };
  }

  async connectEnabled(): Promise<void> {
    const tasks: Promise<McpServerStatus | undefined>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.config.enabled) {
        tasks.push(this.connectServer(entry.config.id));
      }
    }
    await Promise.allSettled(tasks);
  }

  async upsertServer(input: McpServerUpsertInput): Promise<McpServerStatus> {
    const existingIds = new Set(this.entries.keys());
    const name = input.name.trim();
    if (name === '') {
      throw new Error('Give this MCP connection a name (for example "My Email").');
    }

    const id = input.id && input.id.trim() !== '' ? input.id.trim() : generateServerId(name, existingIds);
    const previous = this.entries.get(id);

    if (isRemoteTransport(input.transport)) {
      const url = input.url?.trim() ?? '';
      if (!/^https?:\/\//i.test(url)) {
        throw new Error('Server URL must start with http:// or https://');
      }
    } else if ((input.command?.trim() ?? '') === '') {
      throw new Error('Enter a command to launch the local MCP server (for example npx or node).');
    }

    const remoteAuthMode = isRemoteTransport(input.transport)
      ? normalizeAuthMode(input.authMode ?? previous?.config.authMode)
      : 'none';
    const cleanCallbackPort =
      typeof input.oauthCallbackPort === 'number' &&
      Number.isInteger(input.oauthCallbackPort) &&
      input.oauthCallbackPort > 0 &&
      input.oauthCallbackPort <= 65535
        ? input.oauthCallbackPort
        : undefined;

    const config: McpServerConfig = isRemoteTransport(input.transport)
      ? {
          id,
          name,
          transport: input.transport,
          enabled: input.enabled ?? previous?.config.enabled ?? true,
          url: input.url!.trim(),
          ...(remoteAuthMode !== 'auto' ? { authMode: remoteAuthMode } : {}),
          ...(input.authHeaderName?.trim()
            ? { authHeaderName: input.authHeaderName.trim() }
            : {}),
          ...(input.oauthClientId?.trim()
            ? { oauthClientId: input.oauthClientId.trim() }
            : {}),
          ...(input.oauthScopes?.trim()
            ? { oauthScopes: input.oauthScopes.trim() }
            : {}),
          ...(cleanCallbackPort !== undefined ? { oauthCallbackPort: cleanCallbackPort } : {}),
          ...(input.disabledTools !== undefined
            ? { disabledTools: [...new Set(input.disabledTools)] }
            : previous?.config.disabledTools !== undefined
              ? { disabledTools: [...previous.config.disabledTools] }
              : {}),
        }
      : {
          id,
          name,
          transport: 'stdio',
          enabled: input.enabled ?? previous?.config.enabled ?? true,
          command: input.command!.trim(),
          args: Array.isArray(input.args) ? input.args.map((a) => String(a)) : [],
          ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
          ...(input.disabledTools !== undefined
            ? { disabledTools: [...new Set(input.disabledTools)] }
            : previous?.config.disabledTools !== undefined
              ? { disabledTools: [...previous.config.disabledTools] }
              : {}),
        };

    // Merge secrets cleanly: undefined keeps existing value, empty string clears token.
    const existingSecret = this.secrets.get(id) ?? {};
    const nextSecret: McpServerSecret = { ...existingSecret };
    if (input.authToken !== undefined) {
      if (input.authToken.trim() === '') {
        delete nextSecret.authToken;
      } else {
        nextSecret.authToken = input.authToken.trim();
      }
    }
    if (input.oauthClientSecret !== undefined) {
      if (input.oauthClientSecret.trim() === '') {
        delete nextSecret.oauthClientSecret;
      } else {
        nextSecret.oauthClientSecret = input.oauthClientSecret.trim();
      }
    }
    // Clear cached OAuth tokens/DCR client if endpoint URL or pre-registered clientId changed.
    if (
      previous &&
      isRemoteTransport(previous.config.transport) &&
      isRemoteTransport(config.transport) &&
      (previous.config.url !== config.url || previous.config.oauthClientId !== config.oauthClientId)
    ) {
      delete nextSecret.oauth;
    }
    // Clear static token when user explicitly switches to OAuth or None.
    if (isRemoteTransport(config.transport) && (remoteAuthMode === 'oauth' || remoteAuthMode === 'none')) {
      delete nextSecret.authToken;
    }
    if (input.clearEnv) {
      delete nextSecret.env;
    } else if (input.env !== undefined) {
      const cleanedEnv: Record<string, string> = {};
      for (const [key, val] of Object.entries(input.env)) {
        const cleanKey = key.trim();
        if (cleanKey !== '') cleanedEnv[cleanKey] = val;
      }
      if (Object.keys(cleanedEnv).length > 0) {
        nextSecret.env = cleanedEnv;
      }
    }
    this.secrets.set(id, nextSecret);
    this.persistSecrets();

    this.cancelOAuth(id);
    if (previous?.client !== undefined) {
      await previous.client.close();
    }

    const entry: RuntimeServerEntry = {
      config,
      state: 'disconnected',
      rawTools: [],
      discoveredTools: [],
    };
    this.entries.set(id, entry);
    this.persistConfigs();
    this.rebuildToolRoutes();
    this.emitChange();

    if (config.enabled) {
      return (await this.connectServer(id)) ?? this.toStatus(entry);
    }
    return this.toStatus(entry);
  }

  async removeServer(id: string): Promise<McpServerStatus[]> {
    this.cancelOAuth(id);
    const entry = this.entries.get(id);
    if (entry?.client !== undefined) {
      await entry.client.close();
    }
    this.entries.delete(id);
    this.secrets.delete(id);
    this.persistConfigs();
    this.persistSecrets();
    this.rebuildToolRoutes();
    this.emitChange();
    return this.listStatuses();
  }

  async setServerEnabled(id: string, enabled: boolean): Promise<McpServerStatus[]> {
    const entry = this.entries.get(id);
    if (entry === undefined) return this.listStatuses();

    entry.config.enabled = enabled;
    this.persistConfigs();

    if (!enabled) {
      this.cancelOAuth(id);
      if (entry.client !== undefined) {
        await entry.client.close();
        entry.client = undefined;
      }
      entry.state = 'disconnected';
      delete entry.error;
      this.rebuildToolRoutes();
      this.emitChange();
      return this.listStatuses();
    }

    await this.connectServer(id);
    return this.listStatuses();
  }

  toggleTool(serverId: string, toolName: string, enabled: boolean): McpServerStatus[] {
    const entry = this.entries.get(serverId);
    if (entry === undefined) return this.listStatuses();

    const disabled = new Set(entry.config.disabledTools ?? []);
    if (enabled) {
      disabled.delete(toolName);
    } else {
      disabled.add(toolName);
    }
    if (disabled.size > 0) {
      entry.config.disabledTools = [...disabled];
    } else {
      delete entry.config.disabledTools;
    }

    this.persistConfigs();
    this.rebuildToolRoutes();
    this.emitChange();
    return this.listStatuses();
  }

  private getOAuthClientForRefresh(id: string): McpOAuthClientCredentials | undefined {
    const entry = this.entries.get(id);
    const secret = this.secrets.get(id);
    if (!entry || !secret?.oauth) return undefined;
    if (secret.oauth.client?.clientId) {
      return {
        ...secret.oauth.client,
        ...(secret.oauthClientSecret ? { clientSecret: secret.oauthClientSecret } : {}),
      };
    }
    if (entry.config.oauthClientId) {
      return {
        clientId: entry.config.oauthClientId,
        ...(secret.oauthClientSecret ? { clientSecret: secret.oauthClientSecret } : {}),
        tokenEndpointAuthMethod: secret.oauthClientSecret ? 'client_secret_post' : 'none',
      };
    }
    return undefined;
  }

  /**
   * Returns a valid OAuth access token for a remote server, refreshing via
   * `refresh_token` if expiring (or when `forceRefresh` is true after a 401).
   * Concurrent calls for the same server share one in-flight refresh promise.
   */
  private async resolveAccessToken(id: string, forceRefresh: boolean): Promise<string | undefined> {
    const secret = this.secrets.get(id);
    const oauth = secret?.oauth;
    const tokens = oauth?.tokens;
    if (!oauth || !tokens?.accessToken) return undefined;

    if (!forceRefresh && !isTokenExpiring(tokens)) {
      return tokens.accessToken;
    }

    const existing = this.inFlightRefreshes.get(id);
    if (existing) return existing;

    const refreshToken = tokens.refreshToken;
    const tokenEndpoint = oauth.tokenEndpoint;
    const client = this.getOAuthClientForRefresh(id);
    if (!refreshToken || !tokenEndpoint || !client) {
      return forceRefresh ? undefined : tokens.accessToken;
    }

    const task = (async () => {
      try {
        const refreshed = await refreshOAuthTokens({
          tokenEndpoint,
          refreshToken,
          client,
          resource: oauth.resource,
          fetchImpl: this.options.fetchImpl,
        });
        const latestSecret = this.secrets.get(id) ?? {};
        latestSecret.oauth = {
          ...(latestSecret.oauth ?? {}),
          tokens: refreshed,
        };
        this.secrets.set(id, latestSecret);
        this.persistSecrets();
        this.emitChange();
        return refreshed.accessToken;
      } catch (error) {
        if (error instanceof McpAuthError) {
          const latestSecret = this.secrets.get(id);
          if (latestSecret?.oauth) {
            delete latestSecret.oauth.tokens;
            this.secrets.set(id, latestSecret);
            this.persistSecrets();
          }
          const entry = this.entries.get(id);
          if (entry) {
            entry.state = 'auth_required';
            entry.error = error.message;
            this.rebuildToolRoutes();
            this.emitChange();
          }
          return undefined;
        }
        return forceRefresh ? undefined : tokens.accessToken;
      } finally {
        this.inFlightRefreshes.delete(id);
      }
    })();

    this.inFlightRefreshes.set(id, task);
    return task;
  }

  /**
   * Starts an interactive OAuth 2.1 browser authorization flow for a remote MCP server.
   */
  async startOAuth(id: string): Promise<McpServerStatus | undefined> {
    const entry = this.entries.get(id);
    if (entry === undefined || !isRemoteTransport(entry.config.transport) || !entry.config.url) {
      return entry ? this.toStatus(entry) : undefined;
    }
    if (!this.options.openExternal) {
      entry.state = 'auth_required';
      entry.error = 'Browser sign-in is not available in this environment.';
      this.emitChange();
      return this.toStatus(entry);
    }

    this.cancelOAuth(id);
    if (entry.client !== undefined) {
      await entry.client.close();
      entry.client = undefined;
    }

    const abortController = new AbortController();
    this.pendingOAuthFlows.set(id, abortController);
    entry.state = 'authorizing';
    delete entry.error;
    this.rebuildToolRoutes();
    this.emitChange();

    const secret = this.secrets.get(id);
    try {
      const oauthResult = await performOAuthFlow({
        serverUrl: entry.config.url,
        serverName: entry.config.name,
        challenge: entry.lastChallenge,
        configuredClientId: entry.config.oauthClientId,
        configuredClientSecret: secret?.oauthClientSecret,
        configuredScopes: entry.config.oauthScopes,
        preferredPort: entry.config.oauthCallbackPort,
        existingOAuth: secret?.oauth,
        openBrowser: this.options.openExternal,
        fetchImpl: this.options.fetchImpl,
        timeoutMs: this.options.oauthTimeoutMs,
        signal: abortController.signal,
      });

      const nextSecret: McpServerSecret = {
        ...(this.secrets.get(id) ?? {}),
        oauth: oauthResult,
      };
      // If user explicitly signed in via OAuth, prefer OAuth over any stale static token.
      if (entry.config.authMode === 'auto' || entry.config.authMode === 'oauth') {
        delete nextSecret.authToken;
      }
      this.secrets.set(id, nextSecret);
      this.persistSecrets();
      delete entry.lastChallenge;
      this.pendingOAuthFlows.delete(id);

      return await this.connectServer(id);
    } catch (error) {
      const wasCancelled = abortController.signal.aborted;
      this.pendingOAuthFlows.delete(id);
      if (this.entries.get(id) !== entry) return undefined;
      if (wasCancelled) {
        entry.state = entry.config.enabled ? 'auth_required' : 'disconnected';
        entry.error = 'Sign-in cancelled.';
      } else {
        entry.state = 'auth_required';
        entry.error = error instanceof Error ? error.message : String(error);
      }
      this.rebuildToolRoutes();
      this.emitChange();
      return this.toStatus(entry);
    }
  }

  cancelOAuth(id: string): void {
    const controller = this.pendingOAuthFlows.get(id);
    if (!controller) return;
    this.pendingOAuthFlows.delete(id);
    controller.abort();
  }

  async signOutOAuth(id: string): Promise<McpServerStatus[]> {
    this.cancelOAuth(id);
    const entry = this.entries.get(id);
    if (entry === undefined) return this.listStatuses();

    if (entry.client !== undefined) {
      await entry.client.close();
      entry.client = undefined;
    }

    const secret = this.secrets.get(id);
    const oauth = secret?.oauth;
    const client = this.getOAuthClientForRefresh(id);
    if (oauth?.revocationEndpoint && oauth.tokens && client) {
      const tokenToRevoke = oauth.tokens.refreshToken ?? oauth.tokens.accessToken;
      await revokeOAuthToken({
        revocationEndpoint: oauth.revocationEndpoint,
        token: tokenToRevoke,
        tokenTypeHint: oauth.tokens.refreshToken ? 'refresh_token' : 'access_token',
        client,
        fetchImpl: this.options.fetchImpl,
      });
    }

    if (secret?.oauth) {
      delete secret.oauth.tokens;
      this.secrets.set(id, secret);
      this.persistSecrets();
    }

    entry.rawTools = [];
    entry.state = entry.config.enabled ? 'auth_required' : 'disconnected';
    entry.error = entry.config.enabled ? 'Signed out. Sign in again to reconnect.' : undefined;
    this.rebuildToolRoutes();
    this.emitChange();
    return this.listStatuses();
  }

  async connectServer(id: string): Promise<McpServerStatus | undefined> {
    const entry = this.entries.get(id);
    if (entry === undefined) return undefined;

    if (entry.client !== undefined) {
      await entry.client.close();
      entry.client = undefined;
    }

    entry.state = 'connecting';
    delete entry.error;
    this.rebuildToolRoutes();
    this.emitChange();

    const secret = this.secrets.get(id);
    const client = new McpClient({
      config: entry.config,
      ...(secret !== undefined ? { secret } : {}),
      ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
      ...(isRemoteTransport(entry.config.transport)
        ? { resolveAccessToken: (force: boolean) => this.resolveAccessToken(id, force) }
        : {}),
    });

    try {
      const handshake = await client.connectAndListTools();
      entry.client = client;
      entry.state = 'connected';
      entry.serverInfo = handshake.serverInfo;
      entry.rawTools = handshake.tools;
      entry.lastConnectedAt = new Date().toISOString();
      delete entry.lastChallenge;
      delete entry.error;
    } catch (error) {
      await client.close().catch(() => undefined);
      if (error instanceof McpAuthError) {
        entry.state = 'auth_required';
        entry.lastChallenge = error.challenge;
        entry.error = error.message;
      } else {
        entry.state = 'error';
        entry.error = error instanceof Error ? error.message : String(error);
      }
    }

    this.rebuildToolRoutes();
    this.emitChange();
    return this.toStatus(entry);
  }

  /** Returns Gemini Live function tool declarations and a concise capability hint. */
  getGeminiFunctionTools(): McpGeminiToolset {
    const declarations: LiveInteractionTool[] = [];
    const serverLines: string[] = [];
    let connectedServerCount = 0;

    for (const entry of this.entries.values()) {
      if (!entry.config.enabled || entry.state !== 'connected') continue;
      const enabledTools = entry.discoveredTools.filter((t) => t.enabled);
      if (enabledTools.length === 0) continue;

      connectedServerCount += 1;
      const toolNames: string[] = [];
      for (const tool of enabledTools) {
        declarations.push({
          type: 'function',
          name: tool.qualifiedName,
          description: `[${entry.config.name}] ${tool.description}`.slice(0, 1000),
          parameters: tool.inputSchema,
        });
        toolNames.push(`${tool.qualifiedName} (${tool.readOnlyHint ? 'read-only' : 'action'})`);
      }
      serverLines.push(`${entry.config.name}: ${toolNames.join(', ')}`);
    }

    const contextHint =
      serverLines.length === 0
        ? ''
        : `You have live connected MCP tools: ${serverLines.join('; ')}. ` +
          'Call these tools directly when the user asks about their data or wants an action done. ' +
          'Summarize tool results naturally in 1 to 2 short spoken sentences (never read raw IDs or JSON). ' +
          'For irreversible actions (such as sending, deleting, or purchasing), briefly confirm the target and action with the user aloud before calling the tool.';

    return {
      declarations,
      contextHint,
      connectedServerCount,
      enabledToolCount: declarations.length,
    };
  }

  hasQualifiedTool(qualifiedName: string): boolean {
    return this.routeMap.has(qualifiedName);
  }

  async callQualifiedTool(
    qualifiedName: string,
    args: Record<string, unknown>,
  ): Promise<McpToolExecutionResult> {
    const route = this.routeMap.get(qualifiedName);
    if (route === undefined) {
      return {
        isError: true,
        result: { error: `Connected MCP tool "${qualifiedName}" is not available.` },
      };
    }
    const entry = this.entries.get(route.serverId);
    if (entry === undefined || entry.client === undefined || entry.state !== 'connected') {
      return {
        isError: true,
        result: { error: `MCP server "${entry?.config.name ?? route.serverId}" is not connected.` },
      };
    }

    try {
      return await entry.client.callTool(route.toolName, args);
    } catch (error) {
      if (error instanceof McpAuthError) {
        entry.state = 'auth_required';
        entry.lastChallenge = error.challenge;
        entry.error = error.message;
        this.rebuildToolRoutes();
        this.emitChange();
        return {
          isError: true,
          result: {
            error: `MCP server "${entry.config.name}" needs you to sign in again in Settings → Connections.`,
          },
        };
      }
      const msg = error instanceof Error ? error.message : String(error);
      return { isError: true, result: { error: msg } };
    }
  }

  async dispose(): Promise<void> {
    for (const id of [...this.pendingOAuthFlows.keys()]) {
      this.cancelOAuth(id);
    }
    const tasks: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.client !== undefined) {
        tasks.push(entry.client.close());
        entry.client = undefined;
      }
    }
    await Promise.allSettled(tasks);
  }
}
