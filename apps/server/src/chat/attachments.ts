/**
 * Images people send in chat. Raw bytes live in the R2 `ARTIFACTS` bucket under
 * `chat-attachments/<userId>/<id>` so every signed-in device (web, desktop, iPhone)
 * can fetch them directly; D1 only holds lightweight ownership/message metadata and
 * the message row itself carries references in `meta.images`.
 */

import { ensureD1Columns } from '../db-schema.js';
import { encodeBytesToBase64 } from '../tasks/artifacts.js';

export const MAX_CHAT_IMAGES = 6;
/** 10 MB raw binary limit server-side (composers cap picks at 8 MB). */
export const MAX_CHAT_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_BASE64_CHARS = Math.ceil(MAX_CHAT_IMAGE_BYTES / 3) * 4 + 4;
/** Safe D1 fallback chunk size (well under D1's 1 MB statement/param cap) when R2 is unbound in unit tests. */
const D1_FALLBACK_CHUNK_CHARS = 250_000;
const IMAGE_TYPE_RE = /^image\/(png|jpe?g|webp|gif|heic|heif|avif)$/i;
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export interface ChatAttachmentEnv {
  DB: D1Database;
  ARTIFACTS?: R2Bucket;
}

export interface StoredChatImage {
  id: string;
  title: string;
  mimeType: string;
  attachmentId: string;
  sizeBytes?: number;
}

export interface RawChatImage {
  mimeType: string;
  title: string;
  sizeBytes: number;
  etag?: string;
  body: ReadableStream<Uint8Array> | Uint8Array;
}

const ensuredDbs = new WeakSet<D1Database>();

async function ensureTable(db: D1Database): Promise<void> {
  if (ensuredDbs.has(db)) return;
  await db
    .prepare(
      `create table if not exists chat_attachments (
        user_id text not null,
        id text not null,
        message_id text not null,
        seq integer not null,
        mime_type text not null,
        data text not null,
        r2_key text,
        title text,
        size_bytes integer,
        created_at integer not null,
        primary key (user_id, id, seq)
      )`,
    )
    .run();
  await ensureD1Columns(db, 'chat_attachments', [
    ['r2_key', 'text'],
    ['title', 'text'],
    ['size_bytes', 'integer'],
  ]);
  await db
    .prepare('create index if not exists chat_attachments_message_idx on chat_attachments (user_id, message_id)')
    .run();
  ensuredDbs.add(db);
}

export function isValidChatImageMimeType(mimeType: unknown): mimeType is string {
  return typeof mimeType === 'string' && IMAGE_TYPE_RE.test(mimeType.split(';')[0]!.trim());
}

export function normalizeChatImageMimeType(mimeType: string): string {
  return mimeType.split(';')[0]!.trim().toLowerCase();
}

export function decodeBase64ToBytes(b64: string): Uint8Array | null {
  const clean = b64.replace(/\s+/g, '');
  if (!clean || clean.length > MAX_BASE64_CHARS) return null;
  try {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function sanitizeAttachmentId(raw: unknown): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (SAFE_ID_RE.test(trimmed)) return trimmed;
  }
  return crypto.randomUUID();
}

function sanitizeTitle(raw: unknown): string {
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 160) : 'Image';
}

function r2KeyFor(userId: string, id: string): string {
  return `chat-attachments/${userId}/${id}`;
}

/** Safe non-image file MIME allowlist for inbound email / chat document attachments. */
const ALLOWED_CHAT_FILE_MIME_RE =
  /^(application\/(pdf|json|zip|x-zip-compressed|gzip|rtf|msword|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)|vnd\.ms-(excel|powerpoint))|text\/(plain|csv|markdown|calendar|rtf))$/i;

export function isValidChatFileMimeType(mimeType: unknown): mimeType is string {
  return typeof mimeType === 'string' && ALLOWED_CHAT_FILE_MIME_RE.test(mimeType.split(';')[0]!.trim());
}

/**
 * Stores an arbitrary allowed chat file attachment (PDF, Office doc, CSV, ICS, ZIP, etc.)
 * in the same R2 `ARTIFACTS` bucket + `chat_attachments` D1 metadata table as chat images,
 * served through `/v1/chat/attachments/:id/raw`.
 */
export async function saveChatFileBytes(
  env: ChatAttachmentEnv,
  userId: string,
  input: {
    id?: string;
    messageId?: string;
    name?: string;
    mimeType: string;
    bytes: Uint8Array;
  },
): Promise<StoredChatImage | null> {
  if (!isValidChatFileMimeType(input.mimeType) && !isValidChatImageMimeType(input.mimeType)) return null;
  if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_CHAT_IMAGE_BYTES) return null;

  await ensureTable(env.DB);
  const id = sanitizeAttachmentId(input.id);
  const messageId = typeof input.messageId === 'string' ? input.messageId.trim().slice(0, 128) : '';
  const mimeType = normalizeChatImageMimeType(input.mimeType);
  const title = sanitizeTitle(input.name);
  const sizeBytes = input.bytes.byteLength;
  const now = Date.now();

  if (env.ARTIFACTS) {
    const r2Key = r2KeyFor(userId, id);
    await env.ARTIFACTS.put(r2Key, input.bytes, {
      httpMetadata: { contentType: mimeType },
    });
    await env.DB.prepare('delete from chat_attachments where user_id = ? and id = ? and seq > 0')
      .bind(userId, id)
      .run();
    await env.DB.prepare(
      `insert into chat_attachments (user_id, id, message_id, seq, mime_type, data, r2_key, title, size_bytes, created_at)
       values (?, ?, ?, 0, ?, '', ?, ?, ?, ?)
       on conflict(user_id, id, seq) do update set
         message_id = case when excluded.message_id != '' then excluded.message_id else chat_attachments.message_id end,
         mime_type = excluded.mime_type,
         data = '',
         r2_key = excluded.r2_key,
         title = excluded.title,
         size_bytes = excluded.size_bytes`,
    )
      .bind(userId, id, messageId, mimeType, r2Key, title, sizeBytes, now)
      .run();
  } else {
    const dataBase64 = encodeBytesToBase64(input.bytes);
    await env.DB.prepare('delete from chat_attachments where user_id = ? and id = ?')
      .bind(userId, id)
      .run();
    for (let seq = 0; seq * D1_FALLBACK_CHUNK_CHARS < dataBase64.length; seq += 1) {
      await env.DB.prepare(
        `insert or replace into chat_attachments (user_id, id, message_id, seq, mime_type, data, r2_key, title, size_bytes, created_at)
         values (?, ?, ?, ?, ?, ?, null, ?, ?, ?)`,
      )
        .bind(
          userId,
          id,
          messageId,
          seq,
          mimeType,
          dataBase64.slice(seq * D1_FALLBACK_CHUNK_CHARS, (seq + 1) * D1_FALLBACK_CHUNK_CHARS),
          title,
          sizeBytes,
          now,
        )
        .run();
    }
  }

  return { id, title, mimeType, attachmentId: id, sizeBytes };
}

/**
 * Stores one chat image's raw bytes in R2 (`ARTIFACTS` bucket) and records a lightweight
 * metadata row in D1. Safe to call again with the same `id`.
 */
export async function saveChatImageBytes(
  env: ChatAttachmentEnv,
  userId: string,
  input: {
    id?: string;
    messageId?: string;
    name?: string;
    mimeType: string;
    bytes: Uint8Array;
  },
): Promise<StoredChatImage | null> {
  if (!isValidChatImageMimeType(input.mimeType)) return null;
  if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_CHAT_IMAGE_BYTES) return null;

  await ensureTable(env.DB);
  const id = sanitizeAttachmentId(input.id);
  const messageId = typeof input.messageId === 'string' ? input.messageId.trim().slice(0, 128) : '';
  const mimeType = normalizeChatImageMimeType(input.mimeType);
  const title = sanitizeTitle(input.name);
  const sizeBytes = input.bytes.byteLength;
  const now = Date.now();

  if (env.ARTIFACTS) {
    const r2Key = r2KeyFor(userId, id);
    await env.ARTIFACTS.put(r2Key, input.bytes, {
      httpMetadata: { contentType: mimeType },
    });
    await env.DB.prepare('delete from chat_attachments where user_id = ? and id = ? and seq > 0')
      .bind(userId, id)
      .run();
    await env.DB.prepare(
      `insert into chat_attachments (user_id, id, message_id, seq, mime_type, data, r2_key, title, size_bytes, created_at)
       values (?, ?, ?, 0, ?, '', ?, ?, ?, ?)
       on conflict(user_id, id, seq) do update set
         message_id = case when excluded.message_id != '' then excluded.message_id else chat_attachments.message_id end,
         mime_type = excluded.mime_type,
         data = '',
         r2_key = excluded.r2_key,
         title = excluded.title,
         size_bytes = excluded.size_bytes`,
    )
      .bind(userId, id, messageId, mimeType, r2Key, title, sizeBytes, now)
      .run();
  } else {
    const dataBase64 = encodeBytesToBase64(input.bytes);
    await env.DB.prepare('delete from chat_attachments where user_id = ? and id = ?')
      .bind(userId, id)
      .run();
    for (let seq = 0; seq * D1_FALLBACK_CHUNK_CHARS < dataBase64.length; seq += 1) {
      await env.DB.prepare(
        `insert or replace into chat_attachments (user_id, id, message_id, seq, mime_type, data, r2_key, title, size_bytes, created_at)
         values (?, ?, ?, ?, ?, ?, null, ?, ?, ?)`,
      )
        .bind(
          userId,
          id,
          messageId,
          seq,
          mimeType,
          dataBase64.slice(seq * D1_FALLBACK_CHUNK_CHARS, (seq + 1) * D1_FALLBACK_CHUNK_CHARS),
          title,
          sizeBytes,
          now,
        )
        .run();
    }
  }

  return { id, title, mimeType, attachmentId: id, sizeBytes };
}

/**
 * Saves inline base64 images sent inside `POST /v1/chat/messages` (legacy clients & fallback)
 * into R2 and returns what goes in `meta.images`. Saving the same message again is safe.
 */
export async function saveChatImages(
  env: ChatAttachmentEnv,
  userId: string,
  messageId: string,
  attachments: unknown,
): Promise<StoredChatImage[]> {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const saved: StoredChatImage[] = [];
  for (const [index, raw] of attachments.slice(0, MAX_CHAT_IMAGES).entries()) {
    const { name, mimeType, dataBase64 } = (raw ?? {}) as Record<string, unknown>;
    if (!isValidChatImageMimeType(mimeType)) continue;
    if (typeof dataBase64 !== 'string' || !dataBase64) continue;
    const bytes = decodeBase64ToBytes(dataBase64);
    if (!bytes) continue;
    const stored = await saveChatImageBytes(env, userId, {
      id: `${messageId}-${index}`,
      messageId,
      ...(typeof name === 'string' ? { name } : {}),
      mimeType,
      bytes,
    });
    if (stored) saved.push(stored);
  }
  return saved;
}

/**
 * Verifies pre-uploaded `attachmentId` references belong to `userId`, links them to `messageId`,
 * and returns the canonical `StoredChatImage` metadata to store in `meta.images`.
 */
export async function resolveUploadedChatImages(
  db: D1Database,
  userId: string,
  messageId: string,
  rawImages: unknown,
): Promise<StoredChatImage[]> {
  if (!Array.isArray(rawImages) || rawImages.length === 0) return [];
  const requested: Array<{ attachmentId: string; title?: string }> = [];
  const seen = new Set<string>();
  for (const raw of rawImages.slice(0, MAX_CHAT_IMAGES)) {
    const obj = (raw ?? {}) as Record<string, unknown>;
    const attachmentId = typeof obj.attachmentId === 'string' ? obj.attachmentId.trim() : '';
    if (!attachmentId || !SAFE_ID_RE.test(attachmentId) || seen.has(attachmentId)) continue;
    seen.add(attachmentId);
    requested.push({
      attachmentId,
      ...(typeof obj.title === 'string' && obj.title.trim() ? { title: obj.title.trim().slice(0, 160) } : {}),
    });
  }
  if (requested.length === 0) return [];

  await ensureTable(db);
  const { results } = await db
    .prepare(
      `select id, mime_type as mimeType, title, size_bytes as sizeBytes
       from chat_attachments
       where user_id = ? and seq = 0 and id in (${requested.map(() => '?').join(', ')})`,
    )
    .bind(userId, ...requested.map((r) => r.attachmentId))
    .all<{ id: string; mimeType: string; title: string | null; sizeBytes: number | null }>();

  const byId = new Map((results ?? []).map((row) => [row.id, row]));
  const resolved: StoredChatImage[] = [];
  const toBind: string[] = [];

  for (const req of requested) {
    const row = byId.get(req.attachmentId);
    if (!row) continue;
    toBind.push(row.id);
    resolved.push({
      id: row.id,
      title: req.title ?? sanitizeTitle(row.title),
      mimeType: row.mimeType,
      attachmentId: row.id,
      ...(typeof row.sizeBytes === 'number' && row.sizeBytes > 0 ? { sizeBytes: row.sizeBytes } : {}),
    });
  }

  if (toBind.length > 0 && messageId) {
    await db
      .prepare(
        `update chat_attachments
         set message_id = ?
         where user_id = ? and id in (${toBind.map(() => '?').join(', ')}) and (message_id = '' or message_id = ?)`,
      )
      .bind(messageId, userId, ...toBind, messageId)
      .run();
  }

  return resolved;
}

/** Streams raw binary bytes for `GET /v1/chat/attachments/:id/raw` from R2 (or legacy D1 rows). */
export async function getChatImageRaw(
  env: ChatAttachmentEnv,
  userId: string,
  id: string,
): Promise<RawChatImage | null> {
  await ensureTable(env.DB);
  const { results } = await env.DB.prepare(
    'select mime_type as mimeType, data, r2_key as r2Key, title, size_bytes as sizeBytes from chat_attachments where user_id = ? and id = ? order by seq',
  )
    .bind(userId, id)
    .all<{ mimeType: string; data: string; r2Key: string | null; title: string | null; sizeBytes: number | null }>();
  if (!results?.length) return null;

  const first = results[0]!;
  if (first.r2Key && env.ARTIFACTS) {
    const obj = await env.ARTIFACTS.get(first.r2Key);
    if (!obj) return null;
    const mimeType = first.mimeType || obj.httpMetadata?.contentType || 'application/octet-stream';
    return {
      mimeType,
      title: sanitizeTitle(first.title),
      sizeBytes: obj.size || first.sizeBytes || 0,
      ...(obj.httpEtag ? { etag: obj.httpEtag } : {}),
      body: obj.body,
    };
  }

  const base64 = results.map((r) => r.data).join('');
  if (!base64) return null;
  const bytes = decodeBase64ToBytes(base64);
  if (!bytes) return null;
  return {
    mimeType: first.mimeType,
    title: sanitizeTitle(first.title),
    sizeBytes: bytes.byteLength,
    body: bytes,
  };
}

/** Returns base64 image data for legacy JSON clients (`GET /v1/chat/attachments/:id`) and desktop IPC. */
export async function getChatImage(
  env: ChatAttachmentEnv,
  userId: string,
  id: string,
): Promise<{ mimeType: string; dataBase64: string; sizeBytes?: number } | null> {
  await ensureTable(env.DB);
  const { results } = await env.DB.prepare(
    'select mime_type as mimeType, data, r2_key as r2Key, size_bytes as sizeBytes from chat_attachments where user_id = ? and id = ? order by seq',
  )
    .bind(userId, id)
    .all<{ mimeType: string; data: string; r2Key: string | null; sizeBytes: number | null }>();
  if (!results?.length) return null;

  const first = results[0]!;
  if (first.r2Key && env.ARTIFACTS) {
    const obj = await env.ARTIFACTS.get(first.r2Key);
    if (!obj) return null;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    return {
      mimeType: first.mimeType || obj.httpMetadata?.contentType || 'application/octet-stream',
      dataBase64: encodeBytesToBase64(bytes),
      sizeBytes: bytes.byteLength,
    };
  }

  const dataBase64 = results.map((r) => r.data).join('');
  if (!dataBase64) return null;
  return {
    mimeType: first.mimeType,
    dataBase64,
    ...(typeof first.sizeBytes === 'number' && first.sizeBytes > 0 ? { sizeBytes: first.sizeBytes } : {}),
  };
}

/** Deletes one message's images (both R2 objects and D1 metadata), or all of the user's when no message is given. */
export async function deleteChatImages(
  env: ChatAttachmentEnv,
  userId: string,
  messageId?: string,
): Promise<void> {
  await ensureTable(env.DB);
  if (env.ARTIFACTS) {
    const { results } = await (messageId === undefined
      ? env.DB.prepare('select distinct r2_key as r2Key from chat_attachments where user_id = ? and r2_key is not null').bind(userId)
      : env.DB.prepare(
          'select distinct r2_key as r2Key from chat_attachments where user_id = ? and message_id = ? and r2_key is not null',
        ).bind(userId, messageId)
    ).all<{ r2Key: string }>();
    const keys = (results ?? []).map((r) => r.r2Key).filter(Boolean);
    for (let i = 0; i < keys.length; i += 500) {
      await env.ARTIFACTS.delete(keys.slice(i, i + 500)).catch(() => undefined);
    }
  }
  await (messageId === undefined
    ? env.DB.prepare('delete from chat_attachments where user_id = ?').bind(userId)
    : env.DB.prepare('delete from chat_attachments where user_id = ? and message_id = ?').bind(userId, messageId)
  ).run();
}

/**
 * Gives the model the images of recent user messages that were uploaded to R2 or sent
 * from another device: the device asking now only sends references (`id` / `attachmentIds`).
 */
export async function withStoredChatImages<
  M extends {
    id?: string;
    role: string;
    attachmentIds?: string[];
    attachments?: Array<{ mimeType: string; dataBase64: string }>;
  },
>(env: ChatAttachmentEnv, userId: string, messages: M[]): Promise<M[]> {
  const recent = messages
    .slice(-6)
    .filter((m) => m.role === 'user' && !m.attachments?.length && (Boolean(m.id) || Boolean(m.attachmentIds?.length)));
  if (recent.length === 0) return messages;

  await ensureTable(env.DB);
  const messageIds = [...new Set(recent.flatMap((m) => (m.id ? [m.id] : [])))];
  const explicitIds = [
    ...new Set(recent.flatMap((m) => (Array.isArray(m.attachmentIds) ? m.attachmentIds.filter((id) => typeof id === 'string' && SAFE_ID_RE.test(id)) : []))),
  ];

  type Row = { messageId: string; id: string; mimeType: string; data: string; r2Key: string | null };
  const conditions: string[] = [];
  const bindings: unknown[] = [userId];
  if (messageIds.length > 0) {
    conditions.push(`message_id in (${messageIds.map(() => '?').join(', ')})`);
    bindings.push(...messageIds);
  }
  if (explicitIds.length > 0) {
    conditions.push(`id in (${explicitIds.map(() => '?').join(', ')})`);
    bindings.push(...explicitIds);
  }
  if (conditions.length === 0) return messages;

  const { results } = await env.DB.prepare(
    `select message_id as messageId, id, mime_type as mimeType, data, r2_key as r2Key
     from chat_attachments
     where user_id = ? and (${conditions.join(' or ')})
     order by created_at asc, id asc, seq asc`,
  )
    .bind(...bindings)
    .all<Row>();
  if (!results?.length) return messages;

  const grouped = new Map<string, { messageId: string; mimeType: string; r2Key: string | null; data: string }>();
  for (const row of results) {
    const existing = grouped.get(row.id) ?? {
      messageId: row.messageId,
      mimeType: row.mimeType,
      r2Key: row.r2Key,
      data: '',
    };
    if (!existing.r2Key && row.r2Key) existing.r2Key = row.r2Key;
    if (!existing.messageId && row.messageId) existing.messageId = row.messageId;
    existing.data += row.data;
    grouped.set(row.id, existing);
  }

  const resolvedById = new Map<string, { mimeType: string; dataBase64: string }>();
  await Promise.all(
    [...grouped.entries()].map(async ([id, entry]) => {
      if (entry.r2Key && env.ARTIFACTS) {
        const obj = await env.ARTIFACTS.get(entry.r2Key).catch(() => null);
        if (!obj) return;
        const bytes = new Uint8Array(await obj.arrayBuffer());
        resolvedById.set(id, {
          mimeType: entry.mimeType || obj.httpMetadata?.contentType || 'image/jpeg',
          dataBase64: encodeBytesToBase64(bytes),
        });
      } else if (entry.data) {
        resolvedById.set(id, { mimeType: entry.mimeType, dataBase64: entry.data });
      }
    }),
  );

  const byMessageId = new Map<string, Array<{ mimeType: string; dataBase64: string }>>();
  for (const [id, entry] of grouped.entries()) {
    const resolved = resolvedById.get(id);
    if (!resolved || !entry.messageId) continue;
    const list = byMessageId.get(entry.messageId) ?? [];
    list.push(resolved);
    byMessageId.set(entry.messageId, list);
  }

  return messages.map((m) => {
    if (m.role !== 'user' || m.attachments?.length) return m;
    if (m.attachmentIds?.length) {
      const fromIds = m.attachmentIds
        .map((id) => resolvedById.get(id))
        .filter((item): item is { mimeType: string; dataBase64: string } => item !== undefined);
      if (fromIds.length > 0) return { ...m, attachments: fromIds };
    }
    const fromMsg = m.id ? byMessageId.get(m.id) : undefined;
    return fromMsg?.length ? { ...m, attachments: fromMsg } : m;
  });
}
