import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { sentMessageText } from '@eevee/shared';
import { deleteChatImages, getChatImage, saveChatImages, withStoredChatImages } from '../src/chat/attachments.js';

function d1(): D1Database {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0026_chat_attachments.sql', import.meta.url), 'utf8'));
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    run: async () => sqlite.prepare(sql).run(...(args as never[])),
    all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])) }),
  });
  return { prepare: (sql: string) => statement(sql) } as unknown as D1Database;
}

const photo = (dataBase64: string) => ({ name: 'bill.jpg', mimeType: 'image/jpeg', dataBase64 });

test('a large photo comes back whole, only for its owner, and goes away with its message', async () => {
  const db = d1();
  const data = 'abcd'.repeat(600_000);
  const [saved] = await saveChatImages(db, 'ana', 'm1', [photo(data)]);
  assert.deepEqual(await getChatImage(db, 'ana', saved!.attachmentId), { mimeType: 'image/jpeg', dataBase64: data });
  assert.equal(await getChatImage(db, 'leo', saved!.attachmentId), null);
  await deleteChatImages(db, 'ana', 'm1');
  assert.equal(await getChatImage(db, 'ana', saved!.attachmentId), null);
});

test('only images are stored', async () => {
  const files = [{ name: 'x.svg', mimeType: 'image/svg+xml', dataBase64: 'AAAA' }, { mimeType: 'text/html', dataBase64: 'AAAA' }, null];
  assert.deepEqual(await saveChatImages(d1(), 'ana', 'm1', files), []);
});

test('Eevee sees a photo sent from another device', async () => {
  const db = d1();
  await saveChatImages(db, 'ana', 'm1', [photo('AAAA'), photo('BBBB')]);
  const messages = [{ id: 'm1', role: 'user', text: '[attachment]' }, { id: 'm2', role: 'user', text: 'is it paid?' }];
  const [first, second] = (await withStoredChatImages(db, 'ana', messages)) as Array<{ attachments?: unknown[] }>;
  assert.equal(first!.attachments?.length, 2);
  assert.equal(second!.attachments, undefined);
});

test('the attachment placeholder is hidden only when the image is there', () => {
  assert.equal(sentMessageText('[attachment]', true), '');
  assert.equal(sentMessageText('[attachment]', false), '[attachment]');
  assert.equal(sentMessageText('my bill', true), 'my bill');
});
