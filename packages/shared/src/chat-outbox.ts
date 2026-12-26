import type { ReplyTo } from './chat-reply.js';

/**
 * Persistent client outbox items for iMessage/WhatsApp-grade message & call durability.
 * Every surface (Web, Desktop, iPhone) writes outgoing messages and voice call records here
 * before attempting delivery, and retries automatically across offline periods and restarts.
 */

export interface OutboxAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
  kind?: 'image' | 'screen';
}

export interface OutboxUploadedImage {
  id: string;
  title: string;
  mimeType?: string;
  attachmentId: string;
  sizeBytes?: number;
}

export interface OutboxChatMessage {
  kind: 'message';
  id: string;
  text: string;
  at: number;
  replyTo?: ReplyTo;
  /** Populated once uploaded to R2 so subsequent retries never re-upload the same image bytes. */
  images?: OutboxUploadedImage[];
  /** Inline image payloads kept until uploaded to R2 or accepted by `/v1/chat/send`. */
  attachments?: OutboxAttachment[];
  mode?: 'auto' | 'fast' | 'deep';
  attempts: number;
  nextAttemptAt: number;
}

export interface OutboxCallRecord {
  kind: 'call';
  id: string;
  startedAt: number;
  endedAt: number;
  summary?: string;
  turns: Array<{ source: 'user' | 'model'; text: string; at: number }>;
  attempts: number;
  nextAttemptAt: number;
}

export type OutboxItem = OutboxChatMessage | OutboxCallRecord;

/** Exponential backoff for client outbox retries: 1s, 2s, 4s, 8s, 15s, capped at 30s. */
export function outboxRetryDelayMs(attempts: number): number {
  const n = Math.max(0, Math.floor(attempts));
  return Math.min(1_000 * 2 ** n, 30_000);
}

/**
 * HTTP statuses that will never succeed by retrying the exact same payload
 * (validation error, auth required, subscription/entitlement limit, payload too large).
 */
export function isPermanentHttpStatus(status: number | undefined): boolean {
  if (typeof status !== 'number' || !Number.isFinite(status)) return false;
  return status === 400 || status === 401 || status === 402 || status === 403 || status === 404 || status === 413 || status === 422;
}

/**
 * Returns true when an error from a client send/tool call is transient (network drop, offline,
 * timeout, 408, 429, 5xx) and should be retried automatically rather than surfacing an error bubble.
 */
export function isRetryableTransportError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && Number.isFinite(status)) {
      return !isPermanentHttpStatus(status);
    }
    const name = (err as { name?: unknown }).name;
    if (name === 'AbortError') return false;
  }
  return true;
}

declare const setTimeout: (run: () => void, ms: number) => unknown;

/**
 * Retries a short, idempotent transport call (such as voice `/v1/tools/call` or `/v1/live/interactions`)
 * across transient network blips and 5xx responses without hanging the call.
 */
export async function withTransientRetry<T>(
  fn: () => Promise<T>,
  opts?: { maxAttempts?: number; baseDelayMs?: number; sleep?: (ms: number) => Promise<void> },
): Promise<T> {
  const maxAttempts = Math.max(1, Math.min(opts?.maxAttempts ?? 3, 5));
  const baseDelayMs = Math.max(50, opts?.baseDelayMs ?? 350);
  const sleep =
    opts?.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));

  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt + 1 >= maxAttempts || !isRetryableTransportError(err)) {
        throw err;
      }
      await sleep(baseDelayMs * 2 ** attempt);
    }
  }
  throw lastError;
}
