import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { D1Database } from '@cloudflare/workers-types';
import { ensureD1Columns } from '../src/db-schema.js';

function makeFakeD1(sqlite: DatabaseSync) {
  const executed: string[] = [];
  const db = {
    prepare(sql: string) {
      return {
        async all() {
          executed.push(sql);
          return { results: sqlite.prepare(sql).all() };
        },
        async run() {
          executed.push(sql);
          sqlite.prepare(sql).run();
          return { success: true };
        },
      };
    },
  } as unknown as D1Database;
  return { db, executed };
}

test('ensureD1Columns adds missing columns and skips existing ones without issuing ALTER TABLE', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('create table input_requests (id text primary key, title text not null)');
  const { db, executed } = makeFakeD1(sqlite);

  await ensureD1Columns(db, 'input_requests', [['payment_json', 'text']]);
  assert.equal(
    executed.filter((q) => q.toLowerCase().startsWith('alter table')).length,
    1,
    'should issue ALTER TABLE once when column is missing',
  );

  // Second call should see payment_json in pragma table_info and skip ALTER TABLE completely.
  executed.length = 0;
  await ensureD1Columns(db, 'input_requests', [['payment_json', 'text']]);
  assert.equal(
    executed.filter((q) => q.toLowerCase().startsWith('alter table')).length,
    0,
    'should not issue ALTER TABLE when column already exists',
  );
});
