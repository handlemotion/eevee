export type McpTransportType = 'http' | 'stdio';

export type McpConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error';

/**
 * Non-secret configuration for a user-connected MCP server.
 * Persisted in `mcp-servers.json` inside Electron's `userData` directory.
 * Credentials (bearer tokens, API keys, stdio env vars) live separately in
 * `mcp-secrets.enc.json`, encrypted via macOS Keychain (`safeStorage`).
 */
export interface McpServerConfig {
  id: string;
  name: string;
  transport: McpTransportType;
  enabled: boolean;
  /** HTTP/Streamable-HTTP MCP endpoint (e.g. http://127.0.0.1:3000/mcp). */
  url?: string;
  /** Optional custom HTTP header name for auth (defaults to "Authorization"). */
  authHeaderName?: string;
  /** Local executable for stdio transport (e.g. "npx", "node", "/path/to/bin"). */
  command?: string;
  /** Arguments passed to the stdio command. */
  args?: string[];
  /** Optional working directory for stdio transport. */
  cwd?: string;
  /** Tool names (raw MCP names) that the user explicitly turned off. */
  disabledTools?: string[];
}

/** Secret material stored exclusively in the main process (encrypted via Keychain). */
export interface McpServerSecret {
  /** Secret header value for HTTP transport (sent as Bearer token when header is Authorization). */
  authToken?: string;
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
  authHeaderName?: string;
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
  secretConfigured: boolean;
  maskedSecret: string | null;
  envKeys: string[];
}

export interface McpToolExecutionResult {
  isError: boolean;
  result: unknown;
}
