import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildEeveeTurnContext,
  formatRecentCompletedTasksContext,
} from '../src/chat/turn-context.js';
import type { Env } from '../src/env.js';
import {
  getTaskArtifactRaw,
  listSentArtifactIds,
  saveTaskReport,
  upsertTaskArtifacts,
} from '../src/tasks/artifacts.js';
import { postEeveeChatMessage } from '../src/tasks/notify.js';
import {
  formatTaskCompletionFallback,
  reportTaskCompletionToChat,
} from '../src/tasks/completion-reply.js';
import { searchUserTasks } from '../src/tasks/search.js';

const tasksSql = readFileSync(
  fileURLToPath(new URL('../migrations/0003_tasks_and_secrets.sql', import.meta.url)),
  'utf8',
);
const taskDetailsSql = readFileSync(
  fileURLToPath(new URL('../migrations/0015_task_steps_and_artifacts.sql', import.meta.url)),
  'utf8',
);

function createTestEnv(opts?: { geminiApiKey?: string; openAiApiKey?: string }) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('create table if not exists "user" (id text primary key, email text, name text);');
  sqlite.exec("insert into \"user\" (id, email, name) values ('user-1', 'rodrigo@handlemotion.com', 'Rodrigo');");
  sqlite.exec(tasksSql);
  sqlite.exec(taskDetailsSql);
  sqlite.exec(`
    create table if not exists user_settings (
      user_id text primary key,
      settings_json text not null,
      updated_at integer not null
    );
    create table if not exists chat_messages (
      id text primary key,
      user_id text not null,
      role text not null,
      text text not null default '',
      source text not null default 'text',
      error text,
      created_at integer not null
    );
  `);

  const makeStmt = (sql: string, params: unknown[] = []): D1PreparedStatement => {
    const stmt: Partial<D1PreparedStatement> = {
      bind(...values: unknown[]) {
        return makeStmt(sql, values);
      },
      async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
        const prepared = sqlite.prepare(sql);
        const row = prepared.get(...(params as Array<string | number | null>)) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (col) return (row[col] as T) ?? null;
        return row as T;
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const prepared = sqlite.prepare(sql);
        const rows = prepared.all(...(params as Array<string | number | null>)) as T[];
        return {
          results: rows,
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const prepared = sqlite.prepare(sql);
        const info = prepared.run(...(params as Array<string | number | null>));
        return {
          results: [] as T[],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
            changed_db: Number(info.changes ?? 0) > 0,
            changes: Number(info.changes ?? 0),
          },
        };
      },
    };
    return stmt as D1PreparedStatement;
  };

  const db = {
    prepare: (sql: string) => makeStmt(sql),
    async batch<T = unknown>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const results: D1Result<T>[] = [];
      for (const s of stmts) results.push((await s.run()) as D1Result<T>);
      return results;
    },
  } as unknown as D1Database;

  const broadcasted: Array<Record<string, unknown>> = [];
  const env = {
    DB: db,
    SECRETS_KEK: randomBytes(32).toString('base64'),
    ...(opts?.geminiApiKey ? { GEMINI_API_KEY: opts.geminiApiKey } : {}),
    ...(opts?.openAiApiKey ? { OPENAI_API_KEY: opts.openAiApiKey } : {}),
    TEXT_SESSIONS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async (_url: string, init?: RequestInit) => {
            const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            broadcasted.push(payload);
            return Response.json({ ok: true, delivered: 1 });
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  } as unknown as Env;

  return { sqlite, env, broadcasted };
}

test('reportTaskCompletionToChat persists and broadcasts a synthesized Gemini reply for completed tasks', async () => {
  const { sqlite, env, broadcasted } = createTestEnv({ geminiApiKey: 'test-gemini-key' });
  const now = Date.now();
  sqlite
    .prepare(
      'insert into chat_messages (id, user_id, role, text, source, error, created_at) values (?, ?, ?, ?, ?, null, ?)',
    )
    .run('m1', 'user-1', 'user', 'can u check 8pm dune seats at manacar for 3 together?', 'text', now - 60_000);

  let seenPrompt = '';
  const fakeFetch: typeof fetch = async (_input, init) => {
    seenPrompt = String(init?.body ?? '');
    return Response.json({
      candidates: [
        {
          content: {
            parts: [
              {
                text: 'the 8:00 pm show in sala 13 is wide open (all 37 seats free), though that room only has singles and pairs with small gaps. best 3-seat setup is row D: 4+5 and 6.',
              },
            ],
          },
        },
      ],
    });
  };

  const out = await reportTaskCompletionToChat({
    env,
    userId: 'user-1',
    taskId: 'task-dune-1',
    status: 'completed',
    previousStatus: 'running',
    description: 'Check the live seat map for Dune: Part Three at Cinemex Manacar 8:00 pm',
    result:
      'The 8:00 pm show is wide open, but this room has no three seats directly side by side.\n\n| Rank | Row and seats | Position |\n| --- | --- | --- |\n| 1 | D: 4 + 5, and 6 | Most central |',
    fetchImpl: fakeFetch,
  });

  assert.equal(out.posted, true);
  assert.equal(out.mode, 'gemini');
  assert.match(seenPrompt, /can u check 8pm dune seats/);
  assert.match(seenPrompt, /D: 4 \+ 5, and 6/);

  const rows = sqlite
    .prepare("select role, text from chat_messages where user_id = 'user-1' and role = 'assistant'")
    .all() as Array<{ role: string; text: string }>;
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.text, /sala 13/i);
  assert.match(rows[0]!.text, /row D/i);

  const upserts = broadcasted.filter(
    (b) => (b.event as Record<string, unknown> | undefined)?.type === 'chat.upsert',
  );
  assert.equal(upserts.length, 1);
});

test('a reply cut off by the token limit is never sent', async () => {
  const { sqlite, env } = createTestEnv({ geminiApiKey: 'test-gemini-key' });
  const out = await reportTaskCompletionToChat({
    env,
    userId: 'user-1',
    taskId: 'task-water',
    status: 'completed',
    previousStatus: 'running',
    description: 'Check the water bill',
    result: 'You owe $265 in total: $134 overdue for 5/2026 and $131 for 6/2026.',
    fetchImpl: async () =>
      Response.json({
        candidates: [
          { finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'not fully paid, you owe $265 MXN total ($134 overdue for' }] } },
        ],
      }),
  });
  assert.equal(out.mode, 'fallback');
  const { text } = sqlite.prepare("select text from chat_messages where id = 'task-complete:task-water'").get() as { text: string };
  assert.match(text, /\$131 for 6\/2026/);
});

test('reportTaskCompletionToChat falls back cleanly without API keys and flattens markdown tables', async () => {
  const { sqlite, env, broadcasted } = createTestEnv();

  const out = await reportTaskCompletionToChat({
    env,
    userId: 'user-1',
    taskId: 'task-dune-2',
    status: 'completed',
    previousStatus: 'running',
    description: 'Check Dune seats',
    result:
      '## Best 3-seat options\n\n| Rank | Row and seats | Position |\n| --- | --- | --- |\n| 1 | **D: 4 + 5, and 6** | Most central |',
  });

  assert.equal(out.posted, true);
  assert.equal(out.mode, 'fallback');
  assert.ok(out.text);
  assert.doesNotMatch(out.text!, /^##/m);
  assert.doesNotMatch(out.text!, /\*\*/);
  assert.doesNotMatch(out.text!, /^\|.*\|$/m);
  assert.match(out.text!, /D: 4 \+ 5, and 6/);

  const rows = sqlite
    .prepare("select text from chat_messages where user_id = 'user-1' and role = 'assistant'")
    .all() as Array<{ text: string }>;
  assert.equal(rows.length, 1);
  assert.equal(broadcasted.length, 1);
});

test('completion reply prompt guides multi-link lists into the report attachment card', async () => {
  const { env } = createTestEnv({ geminiApiKey: 'test-gemini-key' });
  let seenSystem = '';
  const out = await reportTaskCompletionToChat({
    env,
    userId: 'user-1',
    taskId: 'task-amazon-links',
    status: 'completed',
    previousStatus: 'running',
    description: 'Find direct Amazon MX product links for ESP32 parts',
    result: '- ESP32-S3: https://www.amazon.com.mx/dp/B0EXAMPLE1\n- INMP441: https://www.amazon.com.mx/dp/B0EXAMPLE2',
    saveReport: async () => ({
      id: 'art-links',
      artifactId: 'art-links',
      taskId: 'task-amazon-links',
      title: 'Amazon MX links.md',
      mimeType: 'text/markdown',
      url: '/api/tasks/task-amazon-links/artifacts/art-links/raw',
    }),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        systemInstruction?: { parts?: Array<{ text?: string }> };
      };
      seenSystem = body.systemInstruction?.parts?.[0]?.text ?? '';
      return Response.json({
        candidates: [
          {
            content: {
              parts: [{ text: 'SEND: report\ngrabbed the cheapest direct links on amazon mx for all 5 parts.' }],
            },
          },
        ],
      });
    },
  });

  assert.equal(out.posted, true);
  assert.match(seenSystem, /list of multiple links or shopping picks/i);
  assert.match(seenSystem, /report attachment card/i);
});

test('reportTaskCompletionToChat skips duplicate reporting when previousStatus is already terminal', async () => {
  const { sqlite, env, broadcasted } = createTestEnv();

  const out = await reportTaskCompletionToChat({
    env,
    userId: 'user-1',
    taskId: 'task-dune-3',
    status: 'completed',
    previousStatus: 'completed',
    description: 'Check Dune seats',
    result: 'All 37 seats available.',
  });

  assert.equal(out.posted, false);
  assert.equal(out.skippedReason, 'already_terminal');
  assert.equal(broadcasted.length, 0);
  const rows = sqlite.prepare("select id from chat_messages where user_id = 'user-1'").all();
  assert.equal(rows.length, 0);
});

test('formatTaskCompletionFallback hides internal errors for failed tasks', () => {
  const text = formatTaskCompletionFallback({
    status: 'failed',
    result: null,
    stdout: 'Error: ECONNREFUSED 127.0.0.1:9222 exit code 1',
  });
  assert.doesNotMatch(text, /ECONNREFUSED|exit code|sandbox|task/i);
  assert.match(text, /try again/i);
});

test('buildEeveeTurnContext includes recently completed task results for follow-up questions', async () => {
  const { sqlite, env } = createTestEnv();
  const now = Date.now();

  sqlite
    .prepare(
      `insert into tasks (id, user_id, session_id, target, title, description, status, result, created_at, updated_at, finished_at)
       values (?, ?, ?, 'boat', ?, ?, 'completed', ?, ?, ?, ?)`,
    )
    .run(
      'task-recent',
      'user-1',
      'web:main',
      'Check Dune 8pm seats at Cinemex Manacar',
      'Check live seat map for Dune: Part Three at Cinemex Manacar',
      'The 8:00 pm show in Sala 13 is wide open (all 37 seats free). Best 3-seat option: D 4+5 and 6.',
      now - 180_000,
      now - 30_000,
      now - 30_000,
    );

  // An old task from 5 hours ago should not pollute the recent window.
  sqlite
    .prepare(
      `insert into tasks (id, user_id, session_id, target, title, description, status, result, created_at, updated_at, finished_at)
       values (?, ?, ?, 'boat', ?, ?, 'completed', ?, ?, ?, ?)`,
    )
    .run(
      'task-old',
      'user-1',
      'web:main',
      'Old completed task',
      'Something from hours ago',
      'Old result that should not appear.',
      now - 5 * 60 * 60 * 1000,
      now - 5 * 60 * 60 * 1000,
      now - 5 * 60 * 60 * 1000,
    );

  const ctx = await buildEeveeTurnContext({
    env,
    userId: 'user-1',
    channel: 'chat',
    location: null,
  });

  assert.equal(ctx.recentCompletedTasks.length, 1);
  assert.equal(ctx.recentCompletedTasks[0]!.id, 'task-recent');

  const formatted = formatRecentCompletedTasksContext(ctx.recentCompletedTasks, now);
  assert.match(formatted, /Sala 13/);
  assert.match(formatted, /D 4\+5 and 6/);
  assert.doesNotMatch(formatted, /Old result/);
});

test('searchUserTasks recalls and searches past tasks by keyword, status, and taskId with results and artifacts', async () => {
  const { sqlite, env } = createTestEnv();
  const now = Date.now();

  sqlite
    .prepare(
      `insert into tasks (id, user_id, session_id, target, title, description, status, result, created_at, updated_at, finished_at)
       values (?, ?, ?, 'boat', ?, ?, 'completed', ?, ?, ?, ?)`,
    )
    .run(
      'task-dune-past',
      'user-1',
      'web:main',
      'Dune 8pm seat map at Cinemex Manacar',
      'Check live seat availability for Dune: Part Three',
      'The 8:00 pm show in Sala 13 is wide open. Best 3-seat option: D 4+5 and 6.',
      now - 48 * 60 * 60 * 1000,
      now - 48 * 60 * 60 * 1000,
      now - 48 * 60 * 60 * 1000,
    );

  sqlite
    .prepare(
      `insert into tasks (id, user_id, session_id, target, title, description, status, result, created_at, updated_at, finished_at)
       values (?, ?, ?, 'boat', ?, ?, 'completed', ?, ?, ?, ?)`,
    )
    .run(
      'task-contract-past',
      'user-1',
      'web:main',
      'Wee Trust contract summary',
      'Pull signed contract terms from email',
      'Signed for $45,000 with Universidad Panamericana.',
      now - 72 * 60 * 60 * 1000,
      now - 72 * 60 * 60 * 1000,
      now - 72 * 60 * 60 * 1000,
    );

  sqlite
    .prepare(
      `insert into task_artifacts (id, task_id, user_id, call_key, kind, title, summary, content, created_at)
       values (?, ?, ?, 'k1', 'table', ?, ?, ?, ?)`,
    )
    .run('art-1', 'task-dune-past', 'user-1', 'Seat options', 'Best 3-seat options in Sala 13', '| Rank | Seats |\n| 1 | D 4+5, 6 |', now);

  // Keyword search finds older tasks (even 48h+ ago) by title/description/result
  const byQuery = await searchUserTasks(env, 'user-1', { query: 'sala 13 dune' });
  assert.equal(byQuery.items.length, 1);
  assert.equal(byQuery.items[0]!.id, 'task-dune-past');
  assert.match(String(byQuery.items[0]!.result), /D 4\+5 and 6/);

  // Broad list includes results
  const recent = await searchUserTasks(env, 'user-1', { status: 'completed', limit: 5 });
  assert.equal(recent.items.length, 2);
  assert.ok(recent.items.every((item) => typeof item.result === 'string' && String(item.result).length > 0));

  // Exact taskId lookup returns full result + saved artifacts
  const byId = await searchUserTasks(env, 'user-1', { taskId: 'task-dune-past' });
  assert.equal(byId.items.length, 1);
  const artifacts = byId.items[0]!.artifacts as Array<{ title: string; summary: string }> | undefined;
  assert.ok(Array.isArray(artifacts) && artifacts.length === 1);
  assert.equal(artifacts[0]!.title, 'Seat options');
  assert.match(artifacts[0]!.summary, /Sala 13/);
});

test('searchUserTasks and buildEeveeTurnContext fall back to parsing stdout when result column is null or absent', async () => {
  const { sqlite, env } = createTestEnv();
  const now = Date.now();
  const streamStdout = JSON.stringify({
    event: 'result',
    result: {
      status: 'SUCCESS',
      response: 'Sala 13 is wide open: all 37 seats free. Best 3-seat option: D 4+5 and 6.',
    },
  });

  sqlite
    .prepare(
      `insert into tasks (id, user_id, session_id, target, description, status, result, stdout, created_at, updated_at, finished_at)
       values (?, ?, ?, 'boat', ?, 'completed', '', ?, ?, ?, ?)`,
    )
    .run('task-stdout-only', 'user-1', 'web:main', 'Check Dune 8pm seats at Cinemex Manacar', streamStdout, now - 60_000, now - 10_000, now - 10_000);

  const found = await searchUserTasks(env, 'user-1', { query: 'sala 13' });
  assert.equal(found.items.length, 1);
  assert.match(String(found.items[0]!.result), /D 4\+5 and 6/);

  const ctx = await buildEeveeTurnContext({
    env,
    userId: 'user-1',
    channel: 'chat',
    location: null,
  });
  const formatted = formatRecentCompletedTasksContext(ctx.recentCompletedTasks, now);
  assert.match(formatted, /Sala 13 is wide open/);
  assert.match(formatted, /D 4\+5 and 6/);
});

test('reportTaskCompletionToChat attaches saved image artifacts to chat_messages.meta_json and chat.upsert', async () => {
  const { sqlite, env, broadcasted } = createTestEnv();

  const out = await reportTaskCompletionToChat({
    env,
    userId: 'user-1',
    taskId: 'task-dune-img',
    status: 'completed',
    previousStatus: 'running',
    description: 'Check Dune 8pm seat map',
    result: 'The 8:00 pm show in Sala 13 is wide open. Best 3-seat option: D 4+5 and 6.',
    images: [
      {
        id: 'art-seatmap-1',
        title: 'Cinemex Manacar Sala 13 Seat Map',
        mimeType: 'image/png',
        taskId: 'task-dune-img',
        artifactId: 'art-seatmap-1',
      },
    ],
  });

  assert.equal(out.posted, true);
  const row = sqlite
    .prepare("select text, meta_json as metaJson from chat_messages where user_id = 'user-1' and role = 'assistant'")
    .get() as { text: string; metaJson: string | null } | undefined;
  assert.ok(row?.metaJson);
  const meta = JSON.parse(row!.metaJson!) as { images?: Array<{ id: string; taskId: string; artifactId: string }> };
  assert.equal(meta.images?.length, 1);
  assert.equal(meta.images![0]!.artifactId, 'art-seatmap-1');

  const upsert = broadcasted.find(
    (b) => (b.event as Record<string, unknown> | undefined)?.type === 'chat.upsert',
  );
  const msgs = ((upsert?.event as Record<string, unknown> | undefined)?.messages ?? []) as Array<{
    meta?: { images?: Array<{ id: string }> };
  }>;
  assert.equal(msgs[0]?.meta?.images?.[0]?.id, 'art-seatmap-1');
});

test('reportTaskCompletionToChat is atomically idempotent via deterministic message ID even under concurrent retries', async () => {
  const { sqlite, env, broadcasted } = createTestEnv();

  const first = await reportTaskCompletionToChat({
    env,
    userId: 'user-1',
    taskId: 'task-race-1',
    status: 'completed',
    previousStatus: 'running',
    description: 'Check Dune seats',
    result: 'Sala 13 is wide open.',
  });
  const second = await reportTaskCompletionToChat({
    env,
    userId: 'user-1',
    taskId: 'task-race-1',
    status: 'completed',
    previousStatus: 'running',
    description: 'Check Dune seats',
    result: 'Sala 13 is wide open.',
  });

  assert.equal(first.posted, true);
  assert.equal(first.messageId, 'task-complete:task-race-1');
  assert.equal(second.posted, false);

  const rows = sqlite.prepare("select id from chat_messages where user_id = 'user-1'").all();
  assert.equal(rows.length, 1);
  assert.equal(broadcasted.length, 1);
});

test('upsertTaskArtifacts never corrupts oversized image artifacts by slicing base64', async () => {
  const { sqlite, env } = createTestEnv();
  const now = Date.now();
  sqlite
    .prepare(
      `insert into tasks (id, user_id, session_id, target, description, status, created_at, updated_at)
       values ('task-img-cap', 'user-1', 'web:main', 'boat', 'Screenshot test', 'completed', ?, ?)`,
    )
    .run(now, now);

  const hugeBase64 = `data:image/png;base64,${'A'.repeat(950_000)}`;
  const okBase64 = `data:image/png;base64,${'B'.repeat(200_000)}`;
  await upsertTaskArtifacts(env, 'user-1', 'task-img-cap', [
    { callKey: 'k-huge', kind: 'image', title: 'Oversized', summary: '', content: hugeBase64, mimeType: 'image/png' },
    { callKey: 'k-ok', kind: 'image', title: 'Crisp crop', summary: '', content: okBase64, mimeType: 'image/png' },
  ]);

  const rows = sqlite
    .prepare("select title, length(content) as len from task_artifacts where task_id = 'task-img-cap'")
    .all() as Array<{ title: string; len: number }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.title, 'Crisp crop');
  assert.equal(rows[0]!.len, okBase64.length);
});

test('reportTaskCompletionToChat bans em-dashes and instructs ultra-short copy when screenshots are attached', async () => {
  const { sqlite, env } = createTestEnv({ geminiApiKey: 'test-gemini-key' });
  let seenBody = '';
  const fakeFetch: typeof fetch = async (_input, init) => {
    seenBody = String(init?.body ?? '');
    return Response.json({
      candidates: [
        {
          content: {
            parts: [{ text: 'no 10pm show — closest is 9:45pm in sala 3 ($121 mxn).' }],
          },
        },
      ],
    });
  };

  const out = await reportTaskCompletionToChat({
    env,
    userId: 'user-1',
    taskId: 'task-dune-short',
    status: 'completed',
    previousStatus: 'running',
    description: 'Check 10pm Dune seats at Cinemex Manacar',
    result: '9:45 pm Sala 3 almost empty (69/71 free).',
    images: [
      {
        id: 'art-seatmap-2',
        title: 'Sala 3 Seat Map',
        mimeType: 'image/png',
        taskId: 'task-dune-short',
        artifactId: 'art-seatmap-2',
      },
    ],
    fetchImpl: fakeFetch,
  });

  assert.equal(out.posted, true);
  assert.match(seenBody, /ULTRA-SHORT WITH SCREENSHOT/);
  assert.match(seenBody, /HARD BAN on em-dashes/);
  assert.doesNotMatch(out.text!, /—/);
  assert.equal(out.text, 'no 10pm show, closest is 9:45pm in sala 3 ($121 mxn).');

  const row = sqlite
    .prepare("select text from chat_messages where user_id = 'user-1' and id = 'task-complete:task-dune-short'")
    .get() as { text: string } | undefined;
  assert.equal(row?.text, 'no 10pm show, closest is 9:45pm in sala 3 ($121 mxn).');
});

test('server index and TaskCoordinator wire reportTaskCompletionToChat, runtime artifact upload, and silent progress updates', () => {
  const indexSrc = readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8');
  const coordSrc = readFileSync(fileURLToPath(new URL('../src/do/task-coordinator.ts', import.meta.url)), 'utf8');

  assert.match(indexSrc, /import \{ reportTaskCompletionToChat \} from '\.\/tasks\/completion-reply\.js';/);
  assert.match(indexSrc, /reportTaskCompletionToChat\(\{/);
  assert.match(indexSrc, /app\.post\('\/v1\/task-runtime\/:taskId\/artifacts'/);
  const updateBlock = indexSrc.slice(
    indexSrc.indexOf("app.post('/v1/task-runtime/:taskId/update'"),
    indexSrc.indexOf("app.post('/v1/task-runtime/:taskId/artifacts'"),
  );
  assert.doesNotMatch(updateBlock, /postEeveeChatMessage/);
  assert.match(coordSrc, /import \{ reportTaskCompletionToChat \} from '\.\.\/tasks\/completion-reply\.js';/);
  assert.match(coordSrc, /reportTaskCompletionToChat\(\{/);
});

const pick = (id: string, title: string) => ({ id, title, mimeType: 'image/png', taskId: 'task-pick', artifactId: id });
const pdf = (id: string, title: string) => ({ ...pick(id, title), mimeType: 'application/pdf' });

async function replyWith(modelText: string) {
  const { sqlite, env } = createTestEnv({ geminiApiKey: 'test-gemini-key' });
  let reportsSaved = 0;
  const out = await reportTaskCompletionToChat({
    env,
    userId: 'user-1',
    taskId: 'task-pick',
    status: 'completed',
    previousStatus: 'running',
    description: 'Buy the tickets',
    result: 'Bought.',
    images: [pick('login', 'Login page'), pick('seats', 'Seat map')],
    files: [pdf('ticket', 'Tickets.pdf')],
    saveReport: async () => {
      reportsSaved += 1;
      return pdf('report', 'Report.md');
    },
    fetchImpl: async () => Response.json({ candidates: [{ content: { parts: [{ text: modelText }] } }] }),
  });
  const row = sqlite.prepare("select meta_json as meta from chat_messages where id = 'task-complete:task-pick'").get() as {
    meta: string | null;
  };
  const meta = JSON.parse(row.meta ?? '{}') as Record<'images' | 'files', { id: string }[] | undefined>;
  return { text: out.text, sent: [...(meta.images ?? []), ...(meta.files ?? [])].map((a) => a.id), reportsSaved };
}

test('Eevee picks which task files to send, and the pick never shows in her message', async () => {
  assert.deepEqual(await replyWith('SEND: 2, 3\ngot them, F5 to F7'), {
    text: 'got them, F5 to F7',
    sent: ['seats', 'ticket'],
    reportsSaved: 0,
  });
  assert.deepEqual((await replyWith('SEND: none\nall done')).sent, []);
  assert.deepEqual(await replyWith('SEND: report\nhere is the full comparison'), {
    text: 'here is the full comparison',
    sent: ['report'],
    reportsSaved: 1,
  });
});

test('files are still sent when Eevee makes no choice', async () => {
  assert.deepEqual((await replyWith('all done')).sent, ['login', 'seats', 'ticket']);
});

test('a task report is saved as a document and counts as sent once it is in the chat', async () => {
  const { sqlite, env } = createTestEnv();
  sqlite
    .prepare(
      "insert into tasks (id, user_id, session_id, target, title, description, status, result, created_at, updated_at) values ('task-report', 'user-1', 'web:main', 'boat', 'Laptop comparison', 'Compare laptops', 'completed', '# Más ligero', 1, 1)",
    )
    .run();
  const report = await saveTaskReport(env, 'user-1', 'task-report');
  assert.equal(report?.title, 'Laptop comparison.md');
  const raw = await getTaskArtifactRaw(env, 'user-1', 'task-report', report!.artifactId);
  assert.equal(raw?.mimeType, 'text/markdown; charset=utf-8');
  assert.equal(new TextDecoder().decode(raw!.bytes), '# Más ligero');

  assert.equal(await saveTaskReport(env, 'someone-else', 'task-report'), null);
  await postEeveeChatMessage(env, 'user-1', 'here', { files: [report!] });
  assert.deepEqual([...(await listSentArtifactIds(env, 'user-1', 'task-report'))], [report!.artifactId]);
});
