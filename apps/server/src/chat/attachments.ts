/**
 * Images people send in chat. Stored in D1 (base64, in chunks) so every device can show them;
 * the message itself only carries a reference in `meta.images`.
 */

const CHUNK_CHARS = 1_000_000;
const MAX_IMAGES = 6;
/** 8 MB, the limit the composers enforce, as base64. */
const MAX_BASE64_CHARS = Math.ceil((8 * 1024 * 1024) / 3) * 4;
const IMAGE_TYPE_RE = /^image\/(png|jpe?g|webp|gif|heic|heif|avif)$/i;

export interface StoredChatImage {
  id: string;
  title: string;
  mimeType: string;
  attachmentId: string;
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
        created_at integer not null,
        primary key (user_id, id, seq)
      )`,
    )
    .run();
  await db
    .prepare('create index if not exists chat_attachments_message_idx on chat_attachments (user_id, message_id)')
    .run();
  ensuredDbs.add(db);
}

/** Saves a message's images and returns what goes in its `meta.images`. Saving the same message again is safe. */
export async function saveChatImages(
  db: D1Database,
  userId: string,
  messageId: string,
  attachments: unknown,
): Promise<StoredChatImage[]> {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  await ensureTable(db);
  const saved: StoredChatImage[] = [];
  for (const [index, raw] of attachments.slice(0, MAX_IMAGES).entries()) {
    const { name, mimeType, dataBase64 } = (raw ?? {}) as Record<string, unknown>;
    if (typeof mimeType !== 'string' || !IMAGE_TYPE_RE.test(mimeType)) continue;
    if (typeof dataBase64 !== 'string' || !dataBase64 || dataBase64.length > MAX_BASE64_CHARS) continue;
    const id = `${messageId}-${index}`;
    for (let seq = 0; seq * CHUNK_CHARS < dataBase64.length; seq += 1) {
      await db
        .prepare(
          'insert or replace into chat_attachments (user_id, id, message_id, seq, mime_type, data, created_at) values (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          userId,
          id,
          messageId,
          seq,
          mimeType.toLowerCase(),
          dataBase64.slice(seq * CHUNK_CHARS, (seq + 1) * CHUNK_CHARS),
          Date.now(),
        )
        .run();
    }
    const title = typeof name === 'string' && name.trim() ? name.trim().slice(0, 160) : 'Image';
    saved.push({ id, title, mimeType: mimeType.toLowerCase(), attachmentId: id });
  }
  return saved;
}

export async function getChatImage(
  db: D1Database,
  userId: string,
  id: string,
): Promise<{ mimeType: string; dataBase64: string } | null> {
  await ensureTable(db);
  const { results } = await db
    .prepare('select mime_type as mimeType, data from chat_attachments where user_id = ? and id = ? order by seq')
    .bind(userId, id)
    .all<{ mimeType: string; data: string }>();
  if (!results?.length) return null;
  return { mimeType: results[0]!.mimeType, dataBase64: results.map((r) => r.data).join('') };
}

/** Deletes one message's images, or all of the user's when no message is given. */
export async function deleteChatImages(db: D1Database, userId: string, messageId?: string): Promise<void> {
  await ensureTable(db);
  await (messageId === undefined
    ? db.prepare('delete from chat_attachments where user_id = ?').bind(userId)
    : db.prepare('delete from chat_attachments where user_id = ? and message_id = ?').bind(userId, messageId)
  ).run();
}

/**
 * Gives the model the images of recent messages that were sent from another device:
 * the device asking now only has a reference to them.
 */
export async function withStoredChatImages<
  M extends { id?: string; role: string; attachments?: Array<{ mimeType: string; dataBase64: string }> },
>(db: D1Database, userId: string, messages: M[]): Promise<M[]> {
  const recent = messages.slice(-6).filter((m) => m.role === 'user' && m.id && !m.attachments?.length);
  if (recent.length === 0) return messages;
  await ensureTable(db);
  const { results } = await db
    .prepare(
      `select message_id as messageId, id, mime_type as mimeType, data from chat_attachments
       where user_id = ? and message_id in (${recent.map(() => '?').join(', ')}) order by id, seq`,
    )
    .bind(userId, ...recent.map((m) => m.id))
    .all<{ messageId: string; id: string; mimeType: string; data: string }>();
  if (!results?.length) return messages;
  const byMessage = new Map<string, Map<string, { mimeType: string; dataBase64: string }>>();
  for (const row of results) {
    const images = byMessage.get(row.messageId) ?? new Map<string, { mimeType: string; dataBase64: string }>();
    const image = images.get(row.id) ?? { mimeType: row.mimeType, dataBase64: '' };
    image.dataBase64 += row.data;
    images.set(row.id, image);
    byMessage.set(row.messageId, images);
  }
  return messages.map((m) => {
    const images = m.id && !m.attachments?.length ? byMessage.get(m.id) : undefined;
    return images ? { ...m, attachments: [...images.values()] } : m;
  });
}
