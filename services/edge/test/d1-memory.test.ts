import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { HashEmbedder } from '@granola/shared';
import { D1MemoryStore, ftsQuery, ftsTerms } from '../src/memory/d1.js';
import { VectorIndexNotConfiguredError, vectorIndexStub } from '../src/memory/vector.js';
import { createTestD1 } from './shims/d1.js';

const read = (file: string): string =>
  readFileSync(fileURLToPath(new URL(`../migrations/${file}`, import.meta.url)), 'utf8');

const memorySql = read('0001_memory.sql');
const ftsSql = read('0003_memory_fts.sql');

function freshStore(withFts = true): { store: D1MemoryStore; db: ReturnType<typeof createTestD1> } {
  const db = createTestD1();
  db.exec(memorySql);
  if (withFts) db.exec(ftsSql);
  return { store: new D1MemoryStore(db, new HashEmbedder(64)), db };
}

test('the migrations create the memories table and its FTS5 index', async () => {
  const { db } = freshStore();
  const tables = await db
    .prepare("select name from sqlite_master where name in ('memories', 'memories_fts') order by name")
    .all<{ name: string }>();
  assert.deepEqual(
    (tables.results ?? []).map((row) => row.name),
    ['memories', 'memories_fts'],
  );
  const triggers = await db
    .prepare("select name from sqlite_master where type = 'trigger' order by name")
    .all<{ name: string }>();
  assert.equal((triggers.results ?? []).length, 3, 'insert, delete and update triggers keep the index in step');
  db.close();
});

test('save then search returns the stored memory, ranked by FTS5', async () => {
  const { store, db } = freshStore();
  await store.save({ kind: 'preference', text: 'Prefers late-night ramen, no pork' });
  await store.save({ kind: 'fact', text: 'The deploy pipeline runs on Fridays' });

  const ramen = await store.search({ text: 'ramen' });
  assert.equal(ramen.length, 1);
  assert.equal(ramen[0]?.record.text, 'Prefers late-night ramen, no pork');
  assert.ok((ramen[0]?.score ?? 0) > 0, 'bm25 becomes a positive score');

  const deploy = await store.search({ text: 'deploy pipeline' });
  assert.equal(deploy.length, 1);
  assert.equal(deploy[0]?.record.kind, 'fact');
  db.close();
});

test('a better match ranks first', async () => {
  const { store, db } = freshStore();
  await store.save({ kind: 'fact', text: 'Coffee order: oat milk flat white' });
  await store.save({ kind: 'fact', text: 'Coffee, coffee, coffee: he drinks three a day, coffee included' });

  const hits = await store.search({ text: 'coffee' });
  assert.equal(hits.length, 2);
  assert.match(hits[0]?.record.text ?? '', /three a day/, 'the row that is mostly about coffee wins');
  db.close();
});

test('kind filters, recency ordering and session context all work', async () => {
  const { store, db } = freshStore();
  await store.save({ kind: 'preference', text: 'Ramen, no pork' });
  await store.save({ kind: 'active_task', text: 'Waiting on a deploy to finish' });

  const onlyTasks = await store.search({ text: 'deploy', kind: 'active_task' });
  assert.equal(onlyTasks.length, 1);
  assert.equal(onlyTasks[0]?.record.kind, 'active_task');

  const recent = await store.recent(10);
  assert.equal(recent.length, 2);

  const context = await store.buildSessionContext('ramen deploy');
  assert.match(context, /Known context about the user:/);
  assert.match(context, /\[preference\] Ramen, no pork/);
  db.close();
});

test('a query with no searchable words returns nothing instead of erroring', async () => {
  const { store, db } = freshStore();
  await store.save({ kind: 'fact', text: 'Something memorable' });
  assert.deepEqual(await store.search({ text: '   ...   ' }), []);
  db.close();
});

test('punctuation in the query cannot break the FTS expression', async () => {
  const { store, db } = freshStore();
  await store.save({ kind: 'fact', text: 'He said "ship it" on Friday' });
  const hits = await store.search({ text: 'ship it" OR *' });
  assert.equal(hits.length, 1);
  db.close();
});

test('an updated row is reindexed, not left stale', async () => {
  const { store, db } = freshStore();
  const saved = await store.save({ kind: 'fact', text: 'Old wording about deploy' });
  db.exec(`update memories set text = 'New wording about invoices' where id = '${saved.id}'`);
  assert.equal((await store.search({ text: 'deploy' })).length, 0, 'the old text is gone from the index');
  assert.equal((await store.search({ text: 'invoices' })).length, 1, 'the new text is in it');
  db.close();
});

test('without FTS5 the same store answers from LIKE instead of failing', async () => {
  const { store, db } = freshStore(false);
  await store.save({ kind: 'preference', text: 'Prefers late-night ramen, no pork' });
  const hits = await store.search({ text: 'ramen' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.record.text, 'Prefers late-night ramen, no pork');
  db.close();
});

test('an empty memory produces an empty context, not a placeholder', async () => {
  const { store, db } = freshStore();
  assert.equal(await store.buildSessionContext('anything'), '');
  db.close();
});

test('ftsQuery quotes terms and ftsTerms drops noise', () => {
  assert.deepEqual(ftsTerms('What about the DEPLOY?'), ['what', 'about', 'the', 'deploy']);
  assert.equal(ftsQuery('deploy "now"'), '"deploy" OR "now"');
  assert.equal(ftsQuery('!?'), '');
});

test('the vector path is a stub that says so', async () => {
  await assert.rejects(
    () => vectorIndexStub.query([0.1, 0.2], 5),
    (error: unknown) => error instanceof VectorIndexNotConfiguredError,
  );
});
