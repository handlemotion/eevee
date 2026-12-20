export type CloudMcpTransport = 'http' | 'sse';

export type CloudMcpAuthMode = 'auto' | 'oauth' | 'token' | 'none';

export type CloudMcpConnectionState =
  | 'disconnected'
  | 'connected'
  | 'auth_required'
  | 'authorizing'
  | 'error';

export interface CloudMcpOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  /** Epoch ms when the access token expires. */
  expiresAt?: number;
  scope?: string;
}

export interface CloudMcpOAuthClientCredentials {
  clientId: string;
  clientSecret?: string;
  redirectUri?: string;
  authServerUrl?: string;
  tokenEndpointAuthMethod?: 'none' | 'client_secret_post' | 'client_secret_basic';
}

export interface CloudMcpOAuthSecret {
  tokens?: CloudMcpOAuthTokens;
  client?: CloudMcpOAuthClientCredentials;
  tokenEndpoint?: string;
  authorizationEndpoint?: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  resource?: string;
  issuer?: string;
}

/** Per-connection secret material stored encrypted in D1 (never sent to clients). */
export interface CloudMcpConnectionSecret {
  authToken?: string;
  oauthClientSecret?: string;
  oauth?: CloudMcpOAuthSecret;
}

export interface CloudMcpRawTool {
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

export interface CloudMcpDiscoveredTool {
  name: string;
  qualifiedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  enabled: boolean;
}

export interface CloudMcpOAuthStatus {
  authenticated: boolean;
  hasRefreshToken: boolean;
  expiresAt?: string;
  scope?: string;
  issuer?: string;
  clientRegistered: boolean;
  required?: boolean;
}

/** Client-safe view of a remote MCP connection (never contains tokens or secrets). */
export interface CloudMcpConnectionView {
  id: string;
  name: string;
  url: string;
  transport: CloudMcpTransport;
  authMode: CloudMcpAuthMode;
  authHeaderName?: string;
  oauthClientId?: string;
  oauthScopes?: string;
  enabled: boolean;
  state: CloudMcpConnectionState;
  error?: string;
  serverInfo?: {
    name?: string;
    version?: string;
  };
  tools: CloudMcpDiscoveredTool[];
  disabledTools: string[];
  oauthStatus: CloudMcpOAuthStatus;
  secretConfigured: boolean;
  lastConnectedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface CloudMcpUpsertInput {
  id?: string;
  name: string;
  url: string;
  transport?: CloudMcpTransport;
  authMode?: CloudMcpAuthMode;
  authHeaderName?: string;
  oauthClientId?: string;
  /** `undefined` keeps saved secret; `""` clears it. */
  oauthClientSecret?: string;
  oauthScopes?: string;
  /** `undefined` keeps saved token; `""` clears it. */
  authToken?: string;
  enabled?: boolean;
  disabledTools?: string[];
}

export interface CloudMcpToolExecutionResult {
  isError: boolean;
  result: unknown;
}

export type TaskMcpServerEntry =
  | {
      url: string;
      headers?: Record<string, string>;
    }
  | {
      command: string;
      args?: string[];
      env?: Record<string, string>;
    };

export interface TaskMcpConfig {
  mcpServers: Record<string, TaskMcpServerEntry>;
}
