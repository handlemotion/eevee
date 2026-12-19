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

export interface DeviceSettings {
  wakeWordEnabled: boolean;
  wakeSensitivity: number;
  soundEffects: boolean;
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
  kind?: 'computer' | 'session';
  settings?: DeviceSettings;
}

export interface SecretItem {
  name: string;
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
