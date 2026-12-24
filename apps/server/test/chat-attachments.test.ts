import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { sentMessageText } from '@eevee/shared';
import {
  deleteChatImages,
  getChatImage,
  getChatImageRaw,
  resolveUploadedChatImages,
  saveChatImageBytes,
  saveChatImages,
  withStoredChatImages,
} from '../src/chat/attachments.js';

function makeD1(): { db: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0026_chat_attachments.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0027_chat_attachments_r2.sql', import.meta.url), 'utf8'));
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    run: async () => sqlite.prepare(sql).run(...(args as never[])),
    all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])) }),
  });
  return { db: { prepare: (sql: string) => statement(sql) } as unknown as D1Database, sqlite };
}

function makeR2() {
  const store = new Map<string, { bytes: Uint8Array; contentType?: string; etag: string }>();
  const bucket = {
    async put(key: string, value: ArrayBuffer | ArrayBufferView | string, opts?: { httpMetadata?: { contentType?: string } }) {
      const bytes =
        typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      store.set(key, {
        bytes: new Uint8Array(bytes),
        ...(opts?.httpMetadata?.contentType ? { contentType: opts.httpMetadata.contentType } : {}),
        etag: `"etag-${store.size + 1}"`,
      });
    },
    async get(key: string) {
      const item = store.get(key);
      if (!item) return null;
      return {
        size: item.bytes.byteLength,
        httpEtag: item.etag,
        httpMetadata: item.contentType ? { contentType: item.contentType } : {},
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(item.bytes);
            controller.close();
          },
        }),
        async arrayBuffer() {
          return item.bytes.buffer.slice(item.bytes.byteOffset, item.bytes.byteOffset + item.bytes.byteLength);
        },
      };
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        store.delete(key);
      }
    },
  } as unknown as R2Bucket;
  return { bucket, store };
}

async function readStream(body: ReadableStream<Uint8Array> | Uint8Array): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const photo = (dataBase64: string) => ({ name: 'bill.jpg', mimeType: 'image/jpeg', dataBase64 });

test('chat images live in the R2 bucket, never in D1 blobs, enforce ownership, and clean up on delete', async () => {
  const { db, sqlite } = makeD1();
  const { bucket, store } = makeR2();
  const env = { DB: db, ARTIFACTS: bucket };
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6]);

  const saved = await saveChatImageBytes(env, 'ana', {
    messageId: 'm1',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    bytes,
  });
  assert.ok(saved);
  assert.equal(store.size, 1);

  // D1 holds only metadata (empty `data` column) and the R2 key.
  const row = sqlite
    .prepare('select data, r2_key as r2Key, size_bytes as sizeBytes from chat_attachments where id = ?')
    .get(saved.attachmentId) as { data: string; r2Key: string; sizeBytes: number };
  assert.equal(row.data, '');
  assert.equal(row.r2Key, `chat-attachments/ana/${saved.attachmentId}`);
  assert.equal(row.sizeBytes, bytes.byteLength);

  // Raw endpoint streams exact bytes only for the owner.
  const raw = await getChatImageRaw(env, 'ana', saved.attachmentId);
  assert.ok(raw);
  assert.equal(raw.mimeType, 'image/jpeg');
  assert.deepEqual(await readStream(raw.body), bytes);
  assert.equal(await getChatImageRaw(env, 'leo', saved.attachmentId), null);

  // Legacy JSON endpoint returns base64 data for older desktop/mobile clients.
  const legacy = await getChatImage(env, 'ana', saved.attachmentId);
  assert.deepEqual(legacy, {
    mimeType: 'image/jpeg',
    dataBase64: Buffer.from(bytes).toString('base64'),
    sizeBytes: bytes.byteLength,
  });
  assert.equal(await getChatImage(env, 'leo', saved.attachmentId), null);

  // Deleting the message deletes both the R2 object and D1 row.
  await deleteChatImages(env, 'ana', 'm1');
  assert.equal(store.size, 0);
  assert.equal(await getChatImageRaw(env, 'ana', saved.attachmentId), null);
});

test('inline saveChatImages writes large photos to R2 and links them to the message', async () => {
  const { db, sqlite } = makeD1();
  const { bucket, store } = makeR2();
  const env = { DB: db, ARTIFACTS: bucket };
  const rawBytes = new Uint8Array(1_500_000).fill(42);
  const b64 = Buffer.from(rawBytes).toString('base64');

  const [saved] = await saveChatImages(env, 'ana', 'm-big', [photo(b64)]);
  assert.ok(saved);
  assert.equal(store.size, 1);
  const d1Row = sqlite.prepare('select data from chat_attachments where id = ?').get(saved.attachmentId) as { data: string };
  assert.equal(d1Row.data, '');

  const fetched = await getChatImage(env, 'ana', saved.attachmentId);
  assert.equal(fetched?.dataBase64, b64);
});

test('resolveUploadedChatImages binds pre-uploaded attachments to a message and blocks cross-user IDs', async () => {
  const { db } = makeD1();
  const { bucket } = makeR2();
  const env = { DB: db, ARTIFACTS: bucket };
  const anaImg = await saveChatImageBytes(env, 'ana', {
    name: 'desk.png',
    mimeType: 'image/png',
    bytes: new Uint8Array([137, 80, 78, 71]),
  });
  const leoImg = await saveChatImageBytes(env, 'leo', {
    name: 'secret.png',
    mimeType: 'image/png',
    bytes: new Uint8Array([137, 80, 78, 71]),
  });
  assert.ok(anaImg && leoImg);

  const resolved = await resolveUploadedChatImages(db, 'ana', 'msg-42', [
    { attachmentId: anaImg.attachmentId },
    { attachmentId: leoImg.attachmentId },
  ]);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]!.attachmentId, anaImg.attachmentId);
  assert.equal(resolved[0]!.title, 'desk.png');

  // Now Eevee can hydrate the bound image on a follow-up from another device.
  const hydrated = (await withStoredChatImages(env, 'ana', [
    { id: 'msg-42', role: 'user', text: '[attachment]' },
    { id: 'msg-43', role: 'user', text: 'what is on the desk?' },
  ])) as Array<{ attachments?: Array<{ mimeType: string; dataBase64: string }> }>;
  assert.equal(hydrated[0]!.attachments?.length, 1);
  assert.equal(hydrated[0]!.attachments![0]!.mimeType, 'image/png');
  assert.equal(hydrated[1]!.attachments, undefined);
});

test('withStoredChatImages hydrates explicit attachmentIds from R2 and legacy D1 rows', async () => {
  const { db, sqlite } = makeD1();
  const { bucket } = makeR2();
  const env = { DB: db, ARTIFACTS: bucket };
  const uploaded = await saveChatImageBytes(env, 'ana', {
    name: 'phone.jpg',
    mimeType: 'image/jpeg',
    bytes: new Uint8Array([1, 2, 3]),
  });
  assert.ok(uploaded);

  // Legacy D1-only row (pre-R2 migration) still reads cleanly.
  sqlite
    .prepare(
      'insert into chat_attachments (user_id, id, message_id, seq, mime_type, data, r2_key, created_at) values (?, ?, ?, 0, ?, ?, null, ?)',
    )
    .run('ana', 'legacy-0', 'm-legacy', 'image/jpeg', 'AAAA', Date.now());

  const hydrated = (await withStoredChatImages(env, 'ana', [
    { id: 'm-legacy', role: 'user', text: '[attachment]' },
    { id: 'm-new', role: 'user', text: 'look', attachmentIds: [uploaded.attachmentId] },
  ])) as Array<{ attachments?: Array<{ mimeType: string; dataBase64: string }> }>;
  assert.equal(hydrated[0]!.attachments?.[0]?.dataBase64, 'AAAA');
  assert.equal(hydrated[1]!.attachments?.[0]?.dataBase64, Buffer.from([1, 2, 3]).toString('base64'));
});

test('only valid images are stored', async () => {
  const { db } = makeD1();
  const { bucket } = makeR2();
  const files = [
    { name: 'x.svg', mimeType: 'image/svg+xml', dataBase64: 'AAAA' },
    { mimeType: 'text/html', dataBase64: 'AAAA' },
    null,
  ];
  assert.deepEqual(await saveChatImages({ DB: db, ARTIFACTS: bucket }, 'ana', 'm1', files), []);
});

test('the attachment placeholder is hidden only when the image is there', () => {
  assert.equal(sentMessageText('[attachment]', true), '');
  assert.equal(sentMessageText('[attachment]', false), '[attachment]');
  assert.equal(sentMessageText('my bill', true), 'my bill');
});
