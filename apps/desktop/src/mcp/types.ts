export type McpTransportType = 'http' | 'sse' | 'stdio';

export type McpAuthMode = 'auto' | 'oauth' | 'token' | 'none';

export type McpConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'auth_required'
  | 'authorizing'
  | 'connected'
  | 'error';

/**
 * Non-secret configuration for a user-connected MCP server.
 * Persisted in `mcp-servers.json` inside Electron's `userData` directory.
 * Credentials (bearer tokens, API keys, OAuth tokens, client secrets, stdio env vars)
 * live separately in `mcp-secrets.enc.json`, encrypted via macOS Keychain (`safeStorage`).
 */
export interface McpServerConfig {
  id: string;
  name: string;
  transport: McpTransportType;
  enabled: boolean;
  /** HTTP/Streamable-HTTP or legacy SSE MCP endpoint (e.g. https://mcp.example.com/mcp). */
  url?: string;
  /** Authentication mode for remote servers (`auto` detects OAuth via 401 / uses token if saved). */
  authMode?: McpAuthMode;
  /** Optional custom HTTP header name for static token auth (defaults to "Authorization"). */
  authHeaderName?: string;
  /** Optional pre-registered OAuth client ID (used when a server does not support DCR). */
  oauthClientId?: string;
  /** Optional space-separated OAuth scopes override. */
  oauthScopes?: string;
  /** Optional fixed loopback port for pre-registered OAuth redirect URIs. */
  oauthCallbackPort?: number;
  /** Local executable for stdio transport (e.g. "npx", "node", "/path/to/bin"). */
  command?: string;
  /** Arguments passed to the stdio command. */
  args?: string[];
  /** Optional working directory for stdio transport. */
  cwd?: string;
  /** Tool names (raw MCP names) that the user explicitly turned off. */
  disabledTools?: string[];
}

export interface McpOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  /** Epoch ms when the access token expires (omitted if server didn't specify). */
  expiresAt?: number;
  scope?: string;
}

export interface McpOAuthClientCredentials {
  clientId: string;
  clientSecret?: string;
  redirectUri?: string;
  authServerUrl?: string;
  tokenEndpointAuthMethod?: 'none' | 'client_secret_post' | 'client_secret_basic';
}

export interface McpOAuthSecret {
  tokens?: McpOAuthTokens;
  client?: McpOAuthClientCredentials;
  tokenEndpoint?: string;
  authorizationEndpoint?: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  resource?: string;
  issuer?: string;
}

/** Secret material stored exclusively in the main process (encrypted via Keychain). */
export interface McpServerSecret {
  /** Secret header value for static token auth (sent as Bearer token when header is Authorization). */
  authToken?: string;
  /** Optional user-supplied pre-registered OAuth client secret. */
  oauthClientSecret?: string;
  /** OAuth 2.1 tokens and dynamically registered client credentials. */
  oauth?: McpOAuthSecret;
  /** Secret environment variables injected into stdio subprocesses. */
  env?: Record<string, string>;
}

/** Input payload from the renderer when adding or editing a server. */
export interface McpServerUpsertInput {
  id?: string;
  name: string;
  transport: McpTransportType;
  enabled?: boolean;
  url?: string;
  authMode?: McpAuthMode;
  authHeaderName?: string;
  oauthClientId?: string;
  /** Optional secret update: `undefined` keeps saved, `""` clears. */
  oauthClientSecret?: string;
  oauthScopes?: string;
  oauthCallbackPort?: number;
  command?: string;
  args?: string[];
  cwd?: string;
  disabledTools?: string[];
  /**
   * Optional secret updates.
   * - `undefined`: keep existing saved secret untouched.
   * - `""` (empty string): clear the saved auth token.
   */
  authToken?: string;
  /** Optional env var updates for stdio servers (KEY=VALUE map). `undefined` keeps existing. */
  env?: Record<string, string>;
  /** Explicit flag to clear saved env secrets on a stdio server. */
  clearEnv?: boolean;
}

export interface McpRawTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface McpDiscoveredTool {
  name: string;
  qualifiedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  enabled: boolean;
}

/** Renderer-safe OAuth status (never contains access/refresh tokens or secrets). */
export interface McpOAuthStatus {
  authenticated: boolean;
  hasRefreshToken: boolean;
  expiresAt?: string;
  scope?: string;
  issuer?: string;
  clientRegistered: boolean;
  required?: boolean;
}

/** Renderer-safe snapshot of an MCP server (never includes plaintext secrets). */
export interface McpServerStatus {
  config: McpServerConfig;
  state: McpConnectionState;
  error?: string;
  serverInfo?: {
    name?: string;
    version?: string;
  };
  tools: McpDiscoveredTool[];
  lastConnectedAt?: string;
  authMode: McpAuthMode;
  oauthStatus?: McpOAuthStatus;
  secretConfigured: boolean;
  maskedSecret: string | null;
  envKeys: string[];
}

export interface McpToolExecutionResult {
  isError: boolean;
  result: unknown;
}

export function isRemoteTransport(transport: McpTransportType): boolean {
  return transport === 'http' || transport === 'sse';
}
