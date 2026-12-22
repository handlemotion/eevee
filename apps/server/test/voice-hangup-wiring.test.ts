import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Env } from '../src/env.js';
import {
  POST_HANGUP_FOLLOW_THROUGH_GUIDANCE,
  createCloudLiveInteraction,
  createVoiceCallFollowThroughHandler,
  persistPostHangupConfirmationToChat,
} from '../src/live/interactions.js';

function createMemoryD1(opts?: { createChatTable?: boolean }): { db: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  if (opts?.createChatTable !== false) {
    sqlite.exec(`
      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'text',
        error TEXT,
        created_at INTEGER NOT NULL
      );
    `);
  }

  const makeStmt = (sql: string, params: unknown[] = []) => ({
    bind: (...next: unknown[]) => makeStmt(sql, next),
    async all<T = Record<string, unknown>>() {
      const rows = sqlite.prepare(sql).all(...(params as never[])) as T[];
      return { results: rows, success: true, meta: { changes: 0 } };
    },
    async first<T = Record<string, unknown>>() {
      const row = sqlite.prepare(sql).get(...(params as never[])) as T | undefined;
      return row ?? null;
    },
    async run() {
      const info = sqlite.prepare(sql).run(...(params as never[]));
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
  });

  const db = {
    prepare: (sql: string) => makeStmt(sql),
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      const results = [];
      for (const s of stmts) results.push(await s.run());
      return results;
    },
  } as unknown as D1Database;

  return { db, sqlite };
}

test('createVoiceCallFollowThroughHandler executes task + watch after hangup via waitUntil, persists one clean chat row, and is idempotent', async () => {
  const { db, sqlite } = createMemoryD1();
  const waitUntilPromises: Array<Promise<unknown>> = [];
  const executed: string[] = [];
  const fixedNow = Date.parse('2026-12-22T18:00:00Z');

  const handler = createVoiceCallFollowThroughHandler({
    db,
    userId: 'user-1',
    waitUntil: (p) => waitUntilPromises.push(p),
    now: () => fixedNow,
  });

  handler.enqueue({
    kind: 'task',
    summary: 'emailing Alex the updated timeline',
    taskId: 'task-alex-1',
    execute: async () => {
      await new Promise((r) => setTimeout(r, 15));
      executed.push('task:email-alex');
    },
  });

  handler.enqueue({
    kind: 'watch',
    summary: 'Alex replying to the email',
    execute: async () => {
      await new Promise((r) => setTimeout(r, 10));
      executed.push('watch:alex-reply');
    },
  });

  assert.equal(handler.size, 2);

  // Trigger hangup twice (concurrently + after completion) to verify strict idempotency.
  const firstPromise = handler.onHangup();
  const concurrentSecond = await handler.onHangup();
  assert.deepEqual(concurrentSecond, { completed: 0, failed: 0, confirmationText: null });
  assert.equal(handler.size, 0);
  assert.equal(waitUntilPromises.length, 1, 'waitUntil should be called once for the combined flush + persist work');

  await waitUntilPromises[0];
  const firstResult = await firstPromise;

  assert.equal(firstResult.completed, 2);
  assert.equal(firstResult.failed, 0);
  assert.deepEqual(executed.sort(), ['task:email-alex', 'watch:alex-reply']);
  assert.equal(
    firstResult.confirmationText,
    'got it from our call: emailing Alex the updated timeline and keeping an eye on Alex replying to the email.',
  );

  // Verify a single clean row was inserted into chat_messages.
  const rows = sqlite
    .prepare('SELECT id, user_id, role, text, source, error, created_at FROM chat_messages')
    .all() as Array<{
    id: string;
    user_id: string;
    role: string;
    text: string;
    source: string;
    error: string | null;
    created_at: number;
  }>;

  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.user_id, 'user-1');
  assert.equal(row.role, 'model');
  assert.equal(row.source, 'voice');
  assert.equal(row.error, null);
  assert.equal(row.created_at, fixedNow);
  assert.equal(row.text, firstResult.confirmationText);
  assert.equal(row.text.includes('\n'), false);
  assert.equal(row.text.includes('—'), false);
  assert.doesNotMatch(row.text, /\b(delegate_task|schedule_check_in|sandbox|webhook|taskId|queue)\b/i);

  // Subsequent onHangup() after completion is also a no-op.
  const sequentialSecond = await handler.onHangup();
  assert.deepEqual(sequentialSecond, { completed: 0, failed: 0, confirmationText: null });
  assert.equal(waitUntilPromises.length, 1);

  const countAfter = sqlite.prepare('SELECT COUNT(*) as n FROM chat_messages').get() as { n: number };
  assert.equal(countAfter.n, 1);

  sqlite.close();
});

test('persistPostHangupConfirmationToChat returns null gracefully when items are empty or chat_messages table is missing', async () => {
  const { db: withTable, sqlite: sqliteWithTable } = createMemoryD1({ createChatTable: true });
  const emptyRes = await persistPostHangupConfirmationToChat(withTable, 'user-1', []);
  assert.equal(emptyRes, null);
  const count = sqliteWithTable.prepare('SELECT COUNT(*) as n FROM chat_messages').get() as { n: number };
  assert.equal(count.n, 0);
  sqliteWithTable.close();

  const { db: withoutTable, sqlite: sqliteWithoutTable } = createMemoryD1({ createChatTable: false });
  const missingTableRes = await persistPostHangupConfirmationToChat(withoutTable, 'user-1', [
    { kind: 'task', summary: 'sending the invoice' },
  ]);
  assert.equal(missingTableRes, null);
  sqliteWithoutTable.close();
});

test('createCloudLiveInteraction includes post-hangup follow-through guidance in voice system instructions', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url, body });
    if (url.endsWith('/interactions')) {
      return Response.json({ id: 'int-hangup-1' });
    }
    return Response.json({ auth_token: 'tok-hangup-1', expires_at: '2026-12-22T19:00:00Z' });
  };

  const emptyStmt = {
    bind: () => emptyStmt,
    all: async () => ({ results: [] }),
    first: async () => null,
    run: async () => ({ success: true }),
  };
  const fakeEnv = {
    DB: { prepare: () => emptyStmt },
    GEMINI_API_KEY: 'test-gemini-key',
  } as unknown as Env;

  await createCloudLiveInteraction(fakeEnv, 'user-1', { fetchImpl: fakeFetch });

  const systemInstruction = String(calls[0]?.body.system_instruction ?? '');
  assert.equal(systemInstruction.includes(POST_HANGUP_FOLLOW_THROUGH_GUIDANCE), true);
  assert.match(systemInstruction, /end_call/);
});
