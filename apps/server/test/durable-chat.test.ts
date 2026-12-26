import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  durableTurnRetryDelayMs,
  executeDurableChatTurn,
  isRetryableTurnError,
  loadDurableChatHistory,
} from '../src/chat/durable-turn.js';
import { executeSendChatFromVoice } from '../src/live/send-chat.js';
import type { Env } from '../src/env.js';

function createFakeD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    create table chat_messages (
      id text primary key,
      user_id text not null,
      role text not null,
      text text not null default '',
      source text not null default 'text',
      error text,
      meta_json text,
      created_at integer not null
    );
    create table user_settings (
      user_id text primary key,
      settings_json text not null
    );
    create table chat_attachments (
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
    );
  `);

  const wrapStatement = (sql: string, binds: unknown[] = []): D1PreparedStatement =>
    ({
      bind(...args: unknown[]) {
        return wrapStatement(sql, args);
      },
      async first<T = unknown>() {
        const stmt = raw.prepare(sql);
        const row = stmt.get(...(binds as never[])) as T | undefined;
        return row ?? null;
      },
      async all<T = unknown>() {
        const stmt = raw.prepare(sql);
        const results = stmt.all(...(binds as never[])) as T[];
        return { results, success: true, meta: {} };
      },
      async run() {
        const stmt = raw.prepare(sql);
        const info = stmt.run(...(binds as never[]));
        return { success: true, meta: { changes: Number(info.changes ?? 0) } };
      },
    }) as unknown as D1PreparedStatement;

  const db = {
    prepare(sql: string) {
      return wrapStatement(sql);
    },
    async batch(stmts: D1PreparedStatement[]) {
      return Promise.all(stmts.map((s) => s.run()));
    },
  } as unknown as D1Database;

  return { db, raw };
}

test('executeDurableChatTurn loads history from D1, persists Eevee reply to D1, and returns pushText', async () => {
  const { db, raw } = createFakeD1();
  const env = { DB: db, GEMINI_API_KEY: 'test-key' } as unknown as Env;

  raw
    .prepare(
      `insert into chat_messages (id, user_id, role, text, source, error, meta_json, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('u1', 'user-1', 'user', 'Check my flight', 'text', null, null, 1_000);
  raw
    .prepare(
      `insert into chat_messages (id, user_id, role, text, source, error, meta_json, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('a1', 'user-1', 'assistant', 'Gate B14 at 8:05 AM.', 'text', null, null, 2_000);
  raw
    .prepare(
      `insert into chat_messages (id, user_id, role, text, source, error, meta_json, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('u2', 'user-1', 'user', 'Thanks, is it on time?', 'text', null, null, 3_000);

  let seenMessages: Array<{ role: string; text: string }> = [];
  const outcome = await executeDurableChatTurn({
    env,
    userId: 'user-1',
    userMessageId: 'u2',
    replyId: 'a2',
    resolveApiKeyImpl: async () => 'test-key',
    runChatTurnImpl: async (input) => {
      seenMessages = input.messages.map((m) => ({ role: m.role, text: m.text }));
      return {
        ok: true,
        reply: 'Yep, right on schedule.',
        modelUsed: 'gemini-helium',
        thinkingLevel: 'low',
        searchQueries: [],
        startedTasks: [],
        inputRequests: [],
        mcpRequests: [],
        roundsUsed: 1,
        toolCallsUsed: 0,
      };
    },
  });

  assert.equal(outcome.ok, true);
  assert.deepEqual(seenMessages, [
    { role: 'user', text: 'Check my flight' },
    { role: 'model', text: 'Gate B14 at 8:05 AM.' },
    { role: 'user', text: 'Thanks, is it on time?' },
  ]);
  if (outcome.ok) {
    assert.equal(outcome.assistantMessage?.id, 'a2');
    assert.equal(outcome.assistantMessage?.text, 'Yep, right on schedule.');
    assert.equal(outcome.pushText, 'Yep, right on schedule.');
  }

  const stored = raw
    .prepare('select id, role, text, error from chat_messages where id = ?')
    .get('a2') as { id: string; role: string; text: string; error: string | null } | undefined;
  assert.deepEqual(stored ? { ...stored } : undefined, {
    id: 'a2',
    role: 'assistant',
    text: 'Yep, right on schedule.',
    error: null,
  });
});

test('executeDurableChatTurn persists each message from send_message as its own chat_messages row', async () => {
  const { db, raw } = createFakeD1();
  const env = { DB: db, GEMINI_API_KEY: 'test-key' } as unknown as Env;

  raw
    .prepare(
      `insert into chat_messages (id, user_id, role, text, source, error, meta_json, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('u1', 'user-1', 'user', 'we finally shipped the redesign!!', 'text', null, null, 1_000);

  const outcome = await executeDurableChatTurn({
    env,
    userId: 'user-1',
    userMessageId: 'u1',
    replyId: 'a1',
    resolveApiKeyImpl: async () => 'test-key',
    runChatTurnImpl: async () => ({
      ok: true,
      reply: "how's it holding up out there so far",
      messages: [
        { text: 'huge, congrats' },
        { text: "how's it holding up out there so far" },
      ],
      links: [{ id: 'link-1', url: 'https://example.com', title: 'Example' }],
      modelUsed: 'gemini-helium',
      thinkingLevel: 'low',
      searchQueries: [],
      startedTasks: [],
      inputRequests: [],
      mcpRequests: [],
      roundsUsed: 2,
      toolCallsUsed: 1,
    }),
  });

  assert.equal(outcome.ok, true);
  if (outcome.ok) {
    assert.equal(outcome.assistantMessages.length, 2);
    assert.equal(outcome.assistantMessages[0]?.id, 'a1');
    assert.equal(outcome.assistantMessages[0]?.text, 'huge, congrats');
    assert.equal(outcome.assistantMessages[0]?.meta, undefined);
    assert.equal(outcome.assistantMessages[1]?.id, 'a1:2');
    assert.equal(outcome.assistantMessages[1]?.text, "how's it holding up out there so far");
    assert.equal(outcome.assistantMessages[1]?.meta?.links?.[0]?.url, 'https://example.com');
    assert.equal(outcome.assistantMessages[1]!.at, outcome.assistantMessages[0]!.at + 1);
    assert.equal(outcome.pushText, "huge, congrats\nhow's it holding up out there so far");
  }

  const rows = raw
    .prepare('select id, role, text from chat_messages where role = ? order by created_at asc, id asc')
    .all('assistant') as Array<{ id: string; role: string; text: string }>;
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      { id: 'a1', role: 'assistant', text: 'huge, congrats' },
      { id: 'a1:2', role: 'assistant', text: "how's it holding up out there so far" },
    ],
  );
});

test('executeDurableChatTurn marks transient upstream failures retryable and never writes an error bubble to D1', async () => {
  const { db, raw } = createFakeD1();
  const env = { DB: db, GEMINI_API_KEY: 'test-key' } as unknown as Env;

  raw
    .prepare(
      `insert into chat_messages (id, user_id, role, text, source, error, meta_json, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('u1', 'user-1', 'user', 'Hello', 'text', null, null, 1_000);

  const outcome = await executeDurableChatTurn({
    env,
    userId: 'user-1',
    userMessageId: 'u1',
    replyId: 'a1',
    resolveApiKeyImpl: async () => 'test-key',
    runChatTurnImpl: async () => {
      throw new Error('fetch failed: The network connection was lost.');
    },
  });

  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.retryable, true);
  }
  const rows = raw.prepare("select id from chat_messages where role = 'assistant'").all();
  assert.equal(rows.length, 0);

  assert.equal(isRetryableTurnError('HTTP 503 Service Unavailable'), true);
  assert.equal(isRetryableTurnError('Hosted chat is not configured'), false);
  assert.equal(durableTurnRetryDelayMs(1), 2_000);
  assert.equal(durableTurnRetryDelayMs(2), 4_000);
  assert.equal(durableTurnRetryDelayMs(5), 15_000);
});

test('loadDurableChatHistory ignores errored assistant bubbles', async () => {
  const { db, raw } = createFakeD1();
  const env = { DB: db } as unknown as Env;

  raw
    .prepare(
      `insert into chat_messages (id, user_id, role, text, source, error, meta_json, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('u1', 'user-1', 'user', 'Hi', 'text', null, null, 1_000);
  raw
    .prepare(
      `insert into chat_messages (id, user_id, role, text, source, error, meta_json, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('bad', 'user-1', 'assistant', '', 'text', 'fetch failed', null, 2_000);

  const history = await loadDurableChatHistory(env, 'user-1');
  assert.equal(history.length, 1);
  assert.equal(history[0]?.id, 'u1');
});

test('executeSendChatFromVoice uses callId as an idempotent message id so retried voice tool calls do not duplicate', async () => {
  const { db, raw } = createFakeD1();
  const env = { DB: db } as unknown as Env;

  const first = await executeSendChatFromVoice({
    env,
    userId: 'user-1',
    callId: 'call_abc123',
    input: { content: 'Here is the link https://eevee.work', verbatim: true },
  });
  const second = await executeSendChatFromVoice({
    env,
    userId: 'user-1',
    callId: 'call_abc123',
    input: { content: 'Here is the link https://eevee.work', verbatim: true },
  });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.messageId, 'voice-chat:call_abc123');
  assert.equal(second.messageId, 'voice-chat:call_abc123');

  const rows = raw.prepare('select id, text from chat_messages where user_id = ?').all('user-1') as Array<{
    id: string;
    text: string;
  }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, 'voice-chat:call_abc123');
});
