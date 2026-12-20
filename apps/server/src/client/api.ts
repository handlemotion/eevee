import type { DiscoveredTv } from '@eevee/shared';

export type { DiscoveredTv };

export interface SessionUser {
  id?: string;
  email: string;
  name: string;
}

export interface AntigravityStatus {
  connected: boolean;
  state?: 'signing_in' | 'connected' | 'error' | string;
  url?: string;
  error?: string;
  models?: Array<{ model: string; name?: string }>;
}

export interface BoatStatus {
  connected: boolean;
  oauthConfigured: boolean;
  lastFailure?: { reason: string } | null;
  revoked?: { reason: string } | null;
}

export interface OnePasswordStatus {
  connected: boolean;
  oauthConfigured: boolean;
  mode: 'agentic_autofill' | 'service_account' | null;
  hasIntegrationKey?: boolean;
  lastFailure?: { at: number; reason: string } | null;
  revoked?: { at: number; reason: string } | null;
}

export interface AudioOutputOption {
  id: string;
  label: string;
}

export interface DeviceSettings {
  wakeWordEnabled: boolean;
  wakeSensitivity: number;
  soundEffects: boolean;
  audioOutputId?: string;
  audioOutputLabel?: string;
  availableOutputs?: AudioOutputOption[];
  audioAlias?: string;
  tvIp?: string;
  tvMac?: string;
  tvUdn?: string;
  discoveredTvs?: DiscoveredTv[];
  localBridgePort?: number;
}

export interface AccountSettings {
  model: 'gemini-live-duplex-1' | 'gemini-live-1';
  voice: string;
  thinkingLevel: 'low' | 'medium' | 'high';
  idleTimeoutMs: number;
}

export interface Computer {
  id: string;
  name: string;
  platform?: string;
  lastSeenAt: number;
  kind?: 'computer' | 'tv';
  settings?: DeviceSettings;
}

export interface SecretItem {
  name: string;
}

export type MemoryItemKind = 'fact' | 'habit' | 'episode' | 'preference' | 'thread';

export interface MemoryProfile {
  userId: string;
  enabled: boolean;
  summary: string;
  revision: number;
  lastConsolidatedAt: number | null;
  updatedAt: number;
}

export interface MemoryItem {
  id: string;
  userId: string;
  kind: MemoryItemKind;
  text: string;
  salience: number;
  mentionCount: number;
  status: 'active' | 'superseded' | 'archived';
  supersededBy: string | null;
  source: 'auto' | 'explicit' | 'user_edit';
  sourceDeviceId: string | null;
  lastReinforcedAt: number;
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type McpAuthMode = 'auto' | 'oauth' | 'token' | 'none';
export type McpConnectionState =
  | 'disconnected'
  | 'connected'
  | 'auth_required'
  | 'authorizing'
  | 'error';

export interface McpDiscoveredTool {
  name: string;
  qualifiedName: string;
  description: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  enabled: boolean;
}

export interface McpOAuthStatus {
  authenticated: boolean;
  hasRefreshToken: boolean;
  expiresAt?: string;
  scope?: string;
  issuer?: string;
  clientRegistered: boolean;
  required?: boolean;
}

export interface McpConnection {
  id: string;
  name: string;
  url: string;
  transport: 'http' | 'sse';
  authMode: McpAuthMode;
  authHeaderName?: string;
  oauthClientId?: string;
  oauthScopes?: string;
  enabled: boolean;
  state: McpConnectionState;
  error?: string;
  serverInfo?: { name?: string; version?: string };
  tools: McpDiscoveredTool[];
  disabledTools: string[];
  oauthStatus: McpOAuthStatus;
  secretConfigured: boolean;
  lastConnectedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export async function api<T = Record<string, unknown>>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    credentials: 'include',
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message =
      (typeof data.message === 'string' && data.message) ||
      (typeof data.error === 'string' && data.error) ||
      `Request failed (${res.status})`;
    throw new Error(message);
  }
  return data as T;
}
