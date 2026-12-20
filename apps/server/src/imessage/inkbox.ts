/**
 * Inkbox iMessage webhook verification, payload parsing, and REST API client.
 *
 * Uses pure WebCrypto + fetch (Cloudflare Workers native, zero Node SDK deps).
 *
 * Webhook signing contract (inkbox.ai):
 *   Headers:
 *     - X-Inkbox-Request-ID
 *     - X-Inkbox-Timestamp  (Unix seconds)
 *     - X-Inkbox-Signature  ("sha256=<hex_digest>")
 *   Signed payload:
 *     `${requestId}.${timestamp}.${rawBody}`
 */

export const DEFAULT_INKBOX_BASE_URL = 'https://api.inkbox.ai';
export const DEFAULT_WEBHOOK_MAX_SKEW_SECONDS = 300; // 5 minutes

export const INKBOX_REACTIONS = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question'] as const;
export type InkboxReaction = (typeof INKBOX_REACTIONS)[number];

export function normalizeInkboxReaction(raw: unknown): InkboxReaction | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if ((INKBOX_REACTIONS as readonly string[]).includes(cleaned)) {
    return cleaned as InkboxReaction;
  }
  if (cleaned === 'heart' || cleaned === '❤️' || cleaned === '❤' || cleaned === '♥') return 'love';
  if (cleaned === 'thumbs_up' || cleaned === 'thumbsup' || cleaned === '👍') return 'like';
  if (cleaned === 'thumbs_down' || cleaned === 'thumbsdown' || cleaned === '👎') return 'dislike';
  if (cleaned === 'haha' || cleaned === 'lol' || cleaned === '😂' || cleaned === '🤣') return 'laugh';
  if (cleaned === 'exclamation' || cleaned === '!!' || cleaned === '!' || cleaned === '‼️') return 'emphasize';
  if (cleaned === '?' || cleaned === '❓') return 'question';
  return null;
}

export interface InkboxInboundMessage {
  eventId: string;
  eventType: 'imessage.received';
  timestamp: string;
  accountId: string | null;
  identityId: string | null;
  conversationId: string;
  messageId: string;
  text: string;
  senderNumber: string;
  remoteNumber: string;
  isGroup: boolean;
  mediaUrls: string[];
  replyToMessageId: string | null;
}

export type InkboxParseResult =
  | { kind: 'message'; message: InkboxInboundMessage }
  | { kind: 'ignored'; reason: string };

/**
 * Normalizes a phone number to strict E.164 (`+<digits>`, 8–15 digits).
 * Returns null if the input cannot be represented as a valid E.164 phone number.
 */
export function normalizeE164(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return null;
  if (!hasPlus) return null;
  return `+${digits}`;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function signInkboxPayload(
  secret: string,
  requestId: string,
  timestamp: string,
  rawBody: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${requestId}.${timestamp}.${rawBody}`));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `sha256=${hex}`;
}

export interface VerifySignatureInput {
  rawBody: string;
  requestId: string | null | undefined;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  secret: string;
  nowMs?: number;
  maxSkewSeconds?: number;
}

export type VerifySignatureResult =
  | { ok: true }
  | { ok: false; reason: 'missing_headers' | 'invalid_timestamp' | 'timestamp_skew' | 'invalid_signature' };

export async function verifyInkboxSignature(input: VerifySignatureInput): Promise<VerifySignatureResult> {
  const requestId = input.requestId?.trim();
  const timestamp = input.timestamp?.trim();
  const signature = input.signature?.trim();
  if (!requestId || !timestamp || !signature || !input.secret) {
    return { ok: false, reason: 'missing_headers' };
  }

  const tsSec = Number(timestamp);
  if (!Number.isFinite(tsSec) || tsSec <= 0) {
    return { ok: false, reason: 'invalid_timestamp' };
  }

  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const maxSkew = input.maxSkewSeconds ?? DEFAULT_WEBHOOK_MAX_SKEW_SECONDS;
  if (Math.abs(nowSec - tsSec) > maxSkew) {
    return { ok: false, reason: 'timestamp_skew' };
  }

  const rawHex = signature.startsWith('sha256=') ? signature.slice('sha256='.length) : signature;
  const providedBytes = hexToBytes(rawHex);
  if (!providedBytes) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const expected = await signInkboxPayload(input.secret, requestId, timestamp, input.rawBody);
  const expectedBytes = hexToBytes(expected.slice('sha256='.length))!;
  if (!constantTimeEqual(providedBytes, expectedBytes)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  return { ok: true };
}

/**
 * Parses an Inkbox webhook payload into a validated inbound iMessage or an explicit ignore reason.
 */
export function parseInkboxWebhook(raw: unknown): InkboxParseResult {
  if (typeof raw !== 'object' || raw === null) {
    return { kind: 'ignored', reason: 'invalid_payload' };
  }
  const obj = raw as Record<string, unknown>;
  const eventType = typeof obj.event_type === 'string' ? obj.event_type : typeof obj.type === 'string' ? obj.type : '';
  if (eventType !== 'imessage.received') {
    return { kind: 'ignored', reason: `unsupported_event:${eventType || 'unknown'}` };
  }

  const eventId = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
  if (!eventId) {
    return { kind: 'ignored', reason: 'missing_event_id' };
  }

  const data = typeof obj.data === 'object' && obj.data !== null ? (obj.data as Record<string, unknown>) : null;
  if (!data) {
    return { kind: 'ignored', reason: 'missing_data' };
  }

  const msg = typeof data.message === 'object' && data.message !== null ? (data.message as Record<string, unknown>) : null;
  if (!msg) {
    return { kind: 'ignored', reason: 'missing_message' };
  }

  if (msg.is_group === true) {
    return { kind: 'ignored', reason: 'group_chat_ignored' };
  }

  if (msg.from_me === true || msg.direction === 'outbound') {
    return { kind: 'ignored', reason: 'outbound_echo' };
  }

  const conversationId =
    (typeof data.conversation_id === 'string' && data.conversation_id.trim()) ||
    (typeof msg.conversation_id === 'string' && msg.conversation_id.trim()) ||
    '';
  const senderNumber = normalizeE164(
    typeof msg.sender_number === 'string'
      ? msg.sender_number
      : typeof msg.remote_number === 'string'
        ? msg.remote_number
        : typeof msg.from === 'string'
          ? msg.from
          : null,
  );
  const remoteNumber = normalizeE164(typeof msg.remote_number === 'string' ? msg.remote_number : senderNumber);
  if (!conversationId || !senderNumber) {
    return { kind: 'ignored', reason: 'missing_sender_or_conversation' };
  }

  const text =
    typeof msg.text === 'string'
      ? msg.text.trim()
      : typeof msg.content === 'string'
        ? msg.content.trim()
        : '';
  const rawMedia = Array.isArray(msg.media_urls)
    ? msg.media_urls
    : Array.isArray(msg.media)
      ? msg.media.map((m) =>
          typeof m === 'string' ? m : typeof m === 'object' && m !== null && typeof (m as { url?: unknown }).url === 'string' ? (m as { url: string }).url : '',
        )
      : [];
  const mediaUrls = rawMedia
    .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
    .slice(0, 8);

  if (!text && mediaUrls.length === 0) {
    return { kind: 'ignored', reason: 'empty_message' };
  }

  let identityId: string | null = null;
  if (typeof data.identity_id === 'string' && data.identity_id.trim()) {
    identityId = data.identity_id.trim();
  } else if (Array.isArray(data.agent_identities) && data.agent_identities.length > 0) {
    const first = data.agent_identities[0];
    if (typeof first === 'string' && first.trim()) {
      identityId = first.trim();
    } else if (typeof first === 'object' && first !== null && typeof (first as { id?: unknown }).id === 'string') {
      identityId = (first as { id: string }).id.trim();
    }
  }

  return {
    kind: 'message',
    message: {
      eventId,
      eventType: 'imessage.received',
      timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : new Date().toISOString(),
      accountId: typeof data.account_id === 'string' ? data.account_id : null,
      identityId,
      conversationId,
      messageId: typeof msg.id === 'string' ? msg.id : eventId,
      text,
      senderNumber,
      remoteNumber: remoteNumber ?? senderNumber,
      isGroup: false,
      mediaUrls,
      replyToMessageId: typeof msg.reply_to_message_id === 'string' ? msg.reply_to_message_id : null,
    },
  };
}

/**
 * Strips heavy Markdown formatting into clean iMessage-friendly plain text.
 * Keeps replies short, readable, and free of raw code fences or markdown tables.
 */
export function formatPlainTextReply(raw: string, maxChars = 1_500): string {
  let out = raw.replace(/\r\n/g, '\n').trim();
  // Unwrap fenced code blocks while keeping inner content readable.
  out = out.replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_, code: string) => code.trim());
  // Convert markdown links [label](url) -> label (url)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)');
  // Strip heading prefixes and bold/italic markers.
  out = out.replace(/^#{1,6}\s+/gm, '');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  out = out.replace(/__([^_\n]+)__/g, '$1');
  out = out.replace(/`([^`\n]+)`/g, '$1');
  // Collapse excessive blank lines.
  out = out.replace(/\n{3,}/g, '\n\n').trim();
  if (out.length > maxChars) {
    out = `${out.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return out;
}

export class InkboxApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'InkboxApiError';
  }
}

export class InkboxClient {
  private readonly baseUrl: string;

  constructor(
    private readonly apiKey: string,
    private readonly identityId: string,
    baseUrl = DEFAULT_INKBOX_BASE_URL,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async post(
    path: string,
    body: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        ...(extraHeaders ?? {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { raw: text.slice(0, 300) };
      }
    }
    if (!res.ok) {
      const msg =
        typeof parsed.message === 'string'
          ? parsed.message
          : typeof parsed.error === 'string'
            ? parsed.error
            : `Inkbox API POST ${path} failed (${res.status})`;
      throw new InkboxApiError(res.status, msg);
    }
    return parsed;
  }

  /** Sends a plain-text iMessage into an existing conversation thread. */
  async sendMessage(conversationId: string, text: string): Promise<{ messageId?: string }> {
    const clean = formatPlainTextReply(text);
    if (!clean) return {};
    const qs = this.identityId ? `?agent_identity_id=${encodeURIComponent(this.identityId)}` : '';
    const res = await this.post(`/api/v1/imessage/messages${qs}`, {
      conversation_id: conversationId,
      text: clean,
    });
    return {
      ...(typeof res.id === 'string' ? { messageId: res.id } : {}),
    };
  }

  /** Sends an iMessage tapback reaction to a received message. */
  async sendReaction(
    messageId: string,
    reaction: InkboxReaction,
    idempotencyKey?: string,
  ): Promise<{ reactionId?: string }> {
    const targetId = messageId.trim();
    if (!targetId) throw new InkboxApiError(400, 'messageId is required');
    const qs = this.identityId ? `?agent_identity_id=${encodeURIComponent(this.identityId)}` : '';
    const key = idempotencyKey?.trim() || `react-${targetId}-${reaction}`;
    const res = await this.post(
      `/api/v1/imessage/reactions${qs}`,
      {
        message_id: targetId,
        reaction,
      },
      { 'Idempotency-Key': key },
    );
    return {
      ...(typeof res.id === 'string' ? { reactionId: res.id } : {}),
    };
  }

  /** Triggers an iMessage typing indicator (best-effort; never throws on transient errors). */
  async sendTyping(conversationId: string): Promise<void> {
    try {
      const qs = this.identityId ? `?agent_identity_id=${encodeURIComponent(this.identityId)}` : '';
      await this.post(`/api/v1/imessage/typing${qs}`, {
        conversation_id: conversationId,
      });
    } catch {
      // Typing indicators are best-effort; never fail a message turn over one.
    }
  }
}
