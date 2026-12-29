import { fetch } from 'expo/fetch';

export const API_URL = (process.env.EXPO_PUBLIC_API_URL ?? 'https://eevee.work').replace(/\/+$/, '');

let token: string | null = null;
let onUnauthorized: (() => void) | null = null;

export function setAuthToken(next: string | null) {
  token = next;
}

export function getAuthToken(): string | null {
  return token;
}

export function setUnauthorizedHandler(handler: (() => void) | null) {
  onUnauthorized = handler;
}

export function authHeaders(): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** Better Auth error codes, e.g. `INVALID_OTP`, are on `code`; `message` is safe to show. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export interface ApiInit {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** The session is the bearer token alone; cookies would trip Better Auth's browser origin check. */
export async function request(path: string, init: ApiInit = {}) {
  const sentToken = token;
  const res = await fetch(`${API_URL}${path}`, {
    method: init.method ?? 'GET',
    credentials: 'omit',
    headers: {
      'content-type': 'application/json',
      origin: API_URL,
      ...authHeaders(),
      ...init.headers,
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
  });
  if (res.ok) return res;

  const text = await res.text().catch(() => '');
  let data: { message?: unknown; error?: unknown; code?: unknown } = {};
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    // Not JSON (a proxy error page, for example): fall through to the status message.
  }
  if (res.status === 401 && sentToken && sentToken === token) onUnauthorized?.();
  const message =
    (typeof data.message === 'string' && data.message) ||
    (typeof data.error === 'string' && data.error) ||
    `Request failed (${res.status})`;
  throw new ApiError(message, res.status, typeof data.code === 'string' ? data.code : undefined);
}

export async function api<T = unknown>(path: string, init?: ApiInit): Promise<T> {
  const res = await request(path, init);
  return (await res.json().catch(() => ({}))) as T;
}

function decodeBase64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Uploads one chat image directly to the server bucket and returns its attachment reference. */
export async function uploadChatAttachment(
  attachment: { name?: string; mimeType: string; dataBase64: string },
  messageId?: string,
): Promise<{ id: string; title: string; mimeType: string; attachmentId: string; sizeBytes?: number }> {
  const sentToken = token;
  const params = new URLSearchParams();
  if (attachment.name) params.set('name', attachment.name);
  if (messageId) params.set('messageId', messageId);
  const bytes = decodeBase64ToBytes(attachment.dataBase64);
  const res = await fetch(`${API_URL}/v1/chat/attachments?${params.toString()}`, {
    method: 'POST',
    credentials: 'omit',
    headers: {
      'content-type': attachment.mimeType || 'image/jpeg',
      origin: API_URL,
      ...authHeaders(),
    },
    body: bytes.buffer,
  });
  const text = await res.text().catch(() => '');
  let data: {
    attachment?: { id: string; title: string; mimeType: string; attachmentId: string; sizeBytes?: number };
    message?: unknown;
    error?: unknown;
    code?: unknown;
  } = {};
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    // Non-JSON error body.
  }
  if (!res.ok || !data.attachment?.attachmentId) {
    if (res.status === 401 && sentToken && sentToken === token) onUnauthorized?.();
    const message =
      (typeof data.message === 'string' && data.message) ||
      (typeof data.error === 'string' && data.error) ||
      `Upload failed (${res.status})`;
    throw new ApiError(message, res.status, typeof data.code === 'string' ? data.code : undefined);
  }
  return data.attachment;
}

export function errorMessage(err: unknown, fallback = 'Something went wrong. Try again.'): string {
  return err instanceof Error && err.message ? err.message : fallback;
}
