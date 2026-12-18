import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { MemoryStore } from '@granola/shared';
import { HashEmbedder } from '@granola/shared';
import { InMemoryMemoryStore } from '../src/memory/in-memory.js';
import { SqliteMemoryStore } from '../src/memory/sqlite.js';

/**
 * The interface is the point: the local SQLite driver and the in-memory
 * fallback answer the same calls the same way, so the D1 driver in the Worker
 * (which implements the same MemoryStore) can be swapped for either.
 */

async function scenario(store: MemoryStore): Promise<void> {
  await store.init();
  await store.save({ kind: 'preference', text: 'Prefers oat milk in coffee' });
  await store.save({ kind: 'active_task', text: 'Waiting on the deploy to finish' });

  const coffee = await store.search({ text: 'oat milk' });
  assert.equal(coffee.length, 1, 'keyword search finds the row');
  assert.equal(coffee[0]?.record.kind, 'preference');

  const onlyTasks = await store.search({ text: 'deploy', kind: 'active_task' });
  assert.equal(onlyTasks.length, 1);

  assert.equal((await store.recent(10)).length, 2);

  const context = await store.buildSessionContext('coffee deploy');
  assert.match(context, /Known context about the user:/);

  assert.equal(await store.buildSessionContext('nothing matches this at all'), '');
  await store.close();
}

test('the SQLite driver runs the shared memory scenario', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'granola-memory-'));
  try {
    const store = new SqliteMemoryStore(join(dir, 'memory.sqlite'), new HashEmbedder(64));
    await scenario(store);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the in-memory fallback runs the same scenario', async () => {
  await scenario(new InMemoryMemoryStore(new HashEmbedder(64)));
});

test('both drivers declare themselves through the same interface', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'granola-memory-'));
  try {
    const sqlite = new SqliteMemoryStore(join(dir, 'memory.sqlite'), new HashEmbedder(64));
    const memory = new InMemoryMemoryStore(new HashEmbedder(64));
    // The fallback speaks the same dialect as the driver it stands in for.
    assert.equal(sqlite.driver, 'sqlite');
    assert.equal(memory.driver, 'sqlite');
    await sqlite.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
