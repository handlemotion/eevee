import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  parseTaskStream,
  scrubSecrets,
  secretMasks,
  secretVariants,
  TASK_PAUSE_MARKER,
  TASK_UPDATE_MARKER,
  validateInputFields,
  validateInputLink,
} from '@eevee/shared';
import { runUnifiedChatTurn } from '../src/chat/agent.js';
import type { Env } from '../src/env.js';
import {
  answerInputRequest,
  attachChatInputsToTask,
  createInputRequest,
  deleteTaskInputValues,
  InputError,
  listAvailableInputNames,
  listInputRequests,
  openSecureInputsForTask,
} from '../src/inputs/store.js';
import { authenticateTaskRuntimeRequest, mintTaskRuntimeToken } from '../src/tasks/runtime-auth.js';
import {
  appendTaskUpdate,
  getTaskRuntimeState,
  listTaskUpdates,
  resolveEffectiveTaskStatus,
  trySetTaskPausedStatus,
  upsertTaskRuntimeState,
} from '../src/tasks/runtime-state.js';
import { listVault } from '../src/vault/store.js';
import { vaultFromInput } from '../src/vault/types.js';

const vaultSql = readFileSync(
  fileURLToPath(new URL('../migrations/0011_vault.sql', import.meta.url)),
  'utf8',
);
const tasksSql = readFileSync(
  fileURLToPath(new URL('../migrations/0003_tasks_and_secrets.sql', import.meta.url)),
  'utf8',
);
const newMigrationSql = readFileSync(
  fileURLToPath(new URL('../migrations/0018_secure_inputs_and_task_pause.sql', import.meta.url)),
  'utf8',
);

function createTestEnv(opts?: {
  onTaskCoordinator?: (pathname: string, payload: Record<string, unknown>) => { status: number; body: Record<string, unknown> };
}): { env: Env; sqlite: DatabaseSync; broadcasted: Array<Record<string, unknown>> } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('create table if not exists "user" (id text primary key, email text, name text);');
  sqlite.exec("insert into \"user\" (id, email, name) values ('user-1', 'test@example.com', 'Test User');");
  sqlite.exec(tasksSql);
  sqlite.exec(vaultSql);
  sqlite.exec(newMigrationSql);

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
    TASKS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async (url: string, init?: RequestInit) => {
            const pathname = new URL(url).pathname;
            const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            const res = opts?.onTaskCoordinator
              ? opts.onTaskCoordinator(pathname, payload)
              : { status: 202, body: { taskId: 'task-1', status: 'running' } };
            return Response.json(res.body, { status: res.status });
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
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
    CONFIRMATIONS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ({ fetch: async () => Response.json({ ok: true }) }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  } as unknown as Env;

  return { env, sqlite, broadcasted };
}

test('secretVariants, secretMasks, and scrubSecrets redact plain, base64, URL, Basic auth, and card formats', () => {
  const vals = new Map<string, string>([
    ['google_username', 'jimenezzr.05@gmail.com'],
    ['google_password', 'S3cr3t!Pass#99'],
    ['billing_card', '4111 2222 3333 4444'],
  ]);
  const masks = secretMasks(vals);
  const b64Pass = Buffer.from('S3cr3t!Pass#99', 'utf8').toString('base64');
  const basicAuth = Buffer.from('jimenezzr.05@gmail.com:S3cr3t!Pass#99', 'utf8').toString('base64');

  const rawLog = `pw=S3cr3t!Pass#99 b64=${b64Pass} auth=Basic ${basicAuth} card=4111-2222-3333-4444 digits=4111222233334444`;
  const scrubbed = scrubSecrets(rawLog, masks);
  assert.equal(scrubbed.includes('S3cr3t!Pass#99'), false);
  assert.equal(scrubbed.includes(b64Pass), false);
  assert.equal(scrubbed.includes(basicAuth), false);
  assert.equal(scrubbed.includes('4111-2222-3333-4444'), false);
  assert.equal(scrubbed.includes('4111222233334444'), false);
  assert.ok(scrubbed.includes('[redacted]'));
  assert.equal(secretVariants('abc').length, 0);
});

test('validateInputFields, validateInputLink, and vaultFromInput match dorks rules', () => {
  const valid = validateInputFields([
    { name: 'google_email', label: 'Google email', kind: 'email' },
    { name: 'google_password', label: 'Google password', kind: 'secret', url: 'https://accounts.google.com' },
    { name: 'otp_code', label: 'Verification code', kind: 'otp', optional: true },
  ]);
  assert.equal(valid.ok, true);

  const badUrl = validateInputFields([{ name: 'k', label: 'Key', kind: 'secret', url: 'http://insecure.example.com' }]);
  assert.equal(badUrl.ok, false);

  const badLink = validateInputLink({ label: 'Sign in', url: 'javascript:alert(1)' });
  assert.equal(badLink.ok, false);

  // OTP is never kept in Vault; email + secret maps to a login item.
  const loginItem = vaultFromInput(valid.ok ? valid.fields : [], new Set(['google_email', 'google_password', 'otp_code']));
  assert.equal(loginItem?.kind, 'login');
  assert.deepEqual(
    loginItem?.fields.map((f) => [f.key, f.from]),
    [
      ['username', 'google_email'],
      ['password', 'google_password'],
    ],
  );

  // Lone OTP produces null (never saved to Vault).
  const otpOnly = vaultFromInput([{ name: 'code', label: '2FA code', kind: 'otp' }], new Set(['code']));
  assert.equal(otpOnly, null);
});

test('secure input store seals values, saves to Vault, passes chat inputs to tasks, and never leaks values in listings', async () => {
  const { env, sqlite } = createTestEnv();
  try {
    const req = await createInputRequest(env, 'user-1', {
      title: 'Google sign-in',
      description: 'Used to sign into Claude Code on your behalf',
      fields: [
        { name: 'google_email', label: 'Email', kind: 'email' },
        { name: 'google_password', label: 'Password', kind: 'secret' },
      ],
      sessionId: 'web-chat',
    });
    assert.equal(req.status, 'pending');

    const answered = await answerInputRequest(env, 'user-1', req.id, {
      values: { google_email: 'jimenezzr.05@gmail.com', google_password: '  keep-spaces-pw  ' },
      saveToVault: true,
    });
    assert.equal(answered.status, 'provided');
    assert.deepEqual(answered.names, ['google_email', 'google_password']);
    assert.equal(answered.saved, 'google_sign_in');

    // Listing requests never exposes raw secret values.
    const listed = await listInputRequests(env, 'user-1');
    assert.equal(JSON.stringify(listed).includes('keep-spaces-pw'), false);

    // Vault item was created cleanly.
    const vaultItems = await listVault(env, 'user-1');
    assert.equal(vaultItems.length, 1);
    assert.equal(vaultItems[0]!.kind, 'login');

    // Double answering is rejected with 409 conflict.
    await assert.rejects(
      () => answerInputRequest(env, 'user-1', req.id, { dismiss: true }),
      (err: unknown) => err instanceof InputError && err.status === 409,
    );

    // Chat-scoped inputs are passed on to a delegated task and preserved verbatim.
    const attached = await attachChatInputsToTask(env, 'user-1', 'task-sub-1', ['google_email', 'google_password']);
    assert.deepEqual(attached, ['google_email', 'google_password']);

    const opened = await openSecureInputsForTask(env, 'user-1', 'task-sub-1');
    assert.equal(opened.get('google_email'), 'jimenezzr.05@gmail.com');
    assert.equal(opened.get('google_password'), '  keep-spaces-pw  ');

    const names = await listAvailableInputNames(env, 'user-1', 'task-sub-1');
    assert.equal(names.length, 2);

    // Deleting task-scoped values removes task scope without crashing.
    await deleteTaskInputValues(env, 'user-1', 'task-sub-1');
  } finally {
    sqlite.close();
  }
});

test('task runtime tokens authenticate active tasks and reject completed or mismatched tasks', async () => {
  const { env, sqlite } = createTestEnv();
  try {
    const now = Date.now();
    sqlite
      .prepare(
        "insert into tasks (id, user_id, session_id, description, status, target, runner, created_at, updated_at) values ('task-live', 'user-1', 'web-chat', 'Sub to Claude Code', 'running', 'boat', 'claude', ?, ?)",
      )
      .run(now, now);

    const token = await mintTaskRuntimeToken(env, 'user-1', 'task-live');
    assert.ok(token?.startsWith('task_v1.user-1.task-live.'));

    const okAuth = await authenticateTaskRuntimeRequest(env, `Bearer ${token}`, 'task-live');
    assert.deepEqual(okAuth, { userId: 'user-1', taskId: 'task-live' });

    // Wrong taskId rejected.
    const wrongTask = await authenticateTaskRuntimeRequest(env, `Bearer ${token}`, 'task-other');
    assert.equal(wrongTask, null);

    // Tampered signature rejected.
    const tampered = await authenticateTaskRuntimeRequest(env, `Bearer ${token}0`, 'task-live');
    assert.equal(tampered, null);

    // Completed task invalidates the token.
    sqlite.prepare("update tasks set status = 'completed' where id = 'task-live'").run();
    const afterDone = await authenticateTaskRuntimeRequest(env, `Bearer ${token}`, 'task-live');
    assert.equal(afterDone, null);
  } finally {
    sqlite.close();
  }
});

test('task runtime state preserves pause reason, checkpoint, session ID, and works even under legacy tasks CHECK constraint', async () => {
  const { env, sqlite } = createTestEnv();
  try {
    const now = Date.now();
    sqlite
      .prepare(
        "insert into tasks (id, user_id, session_id, description, status, target, runner, created_at, updated_at) values ('task-p1', 'user-1', 'web-chat', 'Subscribe to Claude Code', 'running', 'boat', 'claude', ?, ?)",
      )
      .run(now, now);

    await upsertTaskRuntimeState(env, 'user-1', 'task-p1', {
      state: 'paused',
      pauseKind: 'action',
      pauseMessage: 'I need you to click Yes on Gmail (tap 42)',
      runnerSessionId: 'claude-sess-xyz',
      checkpoint: { summary: 'Entered Google email and password, waiting for phone tap 42', savedAt: now },
      pausedAt: now,
    });
    // Even though 0003 CHECK constraint rejects status='paused', trySetTaskPausedStatus degrades gracefully
    // and resolveEffectiveTaskStatus reports 'paused'.
    await trySetTaskPausedStatus(env, 'task-p1', now);

    const rt = await getTaskRuntimeState(env, 'user-1', 'task-p1');
    assert.equal(rt?.state, 'paused');
    assert.equal(rt?.runnerSessionId, 'claude-sess-xyz');
    assert.equal(rt?.pauseMessage, 'I need you to click Yes on Gmail (tap 42)');
    assert.equal(resolveEffectiveTaskStatus('running', rt), 'paused');

    await appendTaskUpdate(env, 'user-1', 'task-p1', {
      kind: 'pause',
      message: 'I need you to click Yes on Gmail (tap 42)',
    });
    const updates = await listTaskUpdates(env, 'user-1', 'task-p1');
    assert.equal(updates.length, 1);
    assert.equal(updates[0]!.message, 'I need you to click Yes on Gmail (tap 42)');
  } finally {
    sqlite.close();
  }
});

test('parseTaskStream extracts session IDs for claude/codex/agy and pause/update markers', () => {
  const claudeOut = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sid-123' }),
    JSON.stringify({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            content: `${TASK_UPDATE_MARKER}${JSON.stringify({ message: 'Signed into Google, awaiting 2FA' })}\n${TASK_PAUSE_MARKER}${JSON.stringify({ message: 'Click Yes on Gmail', kind: 'action', checkpoint: 'At Google 2FA screen' })}`,
          },
        ],
      },
    }),
  ].join('\n');

  const parsedClaude = parseTaskStream(claudeOut);
  assert.equal(parsedClaude.sessionId, 'claude-sid-123');
  assert.equal(parsedClaude.pauseRequest?.message, 'Click Yes on Gmail');
  assert.equal(parsedClaude.pauseRequest?.checkpoint, 'At Google 2FA screen');
  assert.equal(parsedClaude.updates?.length, 1);

  const codexOut = JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-99' });
  assert.equal(parseTaskStream(codexOut).sessionId, 'codex-thread-99');

  const agyOut = JSON.stringify({ event: 'init', conversation_id: 'agy-conv-77' });
  assert.equal(parseTaskStream(agyOut).sessionId, 'agy-conv-77');
});

test('runUnifiedChatTurn supports request_secure_input, passing inputNames to delegate_task, and resume_task', async () => {
  const coordinatorCalls: Array<{ pathname: string; payload: Record<string, unknown> }> = [];
  const { env, sqlite, broadcasted } = createTestEnv({
    onTaskCoordinator: (pathname, payload) => {
      coordinatorCalls.push({ pathname, payload });
      if (pathname === '/resume') return { status: 200, body: { taskId: payload.taskId, status: 'running' } };
      return { status: 202, body: { taskId: 'task-sub-42', status: 'running', inputNames: payload.inputNames ?? [] } };
    },
  });

  try {
    let call = 0;
    const mockFetch: typeof fetch = async () => {
      call += 1;
      if (call === 1) {
        return Response.json({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'request_secure_input',
                      args: {
                        title: 'Google sign-in',
                        description: 'Needed to sign into Claude and pick the $20 plan',
                        fields: [{ name: 'google_password', label: 'Google password', kind: 'secret' }],
                      },
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'Drop your Google password in the secure box below and I will get you subscribed.' }],
            },
          },
        ],
      });
    };

    const res1 = await runUnifiedChatTurn({
      env,
      userId: 'user-1',
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'can u help me sub to claude code, 20 buck plan? jimenezzr.05@gmail.com' }],
      fetchImpl: mockFetch,
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.inputRequests.length, 1);
    assert.equal(res1.inputRequests[0]!.title, 'Google sign-in');
    assert.ok(broadcasted.some((b) => (b.event as { type?: string })?.type === 'input.updated'));

    // Now test resume_task when user says they clicked yes on Gmail.
    const now = Date.now();
    sqlite
      .prepare(
        "insert into tasks (id, user_id, session_id, description, status, target, runner, created_at, updated_at) values ('task-sub-42', 'user-1', 'web-chat', 'Sub to Claude Code $20', 'running', 'boat', 'claude', ?, ?)",
      )
      .run(now, now);
    await upsertTaskRuntimeState(env, 'user-1', 'task-sub-42', {
      state: 'paused',
      pauseKind: 'action',
      pauseMessage: 'I need you to click Yes on Gmail',
      pausedAt: now,
    });

    let call2 = 0;
    const mockFetch2: typeof fetch = async () => {
      call2 += 1;
      if (call2 === 1) {
        return Response.json({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'resume_task',
                      args: { taskId: 'task-sub-42', message: 'User clicked Yes on Gmail' },
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'Awesome, picking up right where I left off!' }],
            },
          },
        ],
      });
    };

    const res2 = await runUnifiedChatTurn({
      env,
      userId: 'user-1',
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'done, clicked yes on gmail' }],
      fetchImpl: mockFetch2,
    });

    assert.equal(res2.ok, true);
    assert.equal(coordinatorCalls.length, 1);
    assert.equal(coordinatorCalls[0]!.pathname, '/resume');
    assert.equal(coordinatorCalls[0]!.payload.taskId, 'task-sub-42');
    assert.equal(coordinatorCalls[0]!.payload.message, 'User clicked Yes on Gmail');
  } finally {
    sqlite.close();
  }
});

test('runUnifiedChatTurn supports request_mcp_connection for both presets and custom MCP servers', async () => {
  const { env, sqlite, broadcasted } = createTestEnv();
  try {
    let call = 0;
    const mockFetch: typeof fetch = async () => {
      call += 1;
      if (call === 1) {
        return Response.json({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'request_mcp_connection',
                      args: { presetId: 'cloudflare' },
                    },
                  },
                  {
                    functionCall: {
                      name: 'request_mcp_connection',
                      args: {
                        name: 'Internal Metrics',
                        url: 'https://mcp.internal.example.com/mcp',
                        description: 'Query production dashboards and metrics',
                        authMode: 'token',
                      },
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'Connect Cloudflare or Internal Metrics below and I will continue.' }],
            },
          },
        ],
      });
    };

    const res = await runUnifiedChatTurn({
      env,
      userId: 'user-1',
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'check my cloudflare worker secrets and metrics' }],
      fetchImpl: mockFetch,
    });

    assert.equal(res.ok, true);
    assert.equal(res.mcpRequests?.length, 2);
    assert.equal(res.mcpRequests?.[0]?.presetId, 'cloudflare');
    assert.equal(res.mcpRequests?.[0]?.name, 'Cloudflare');
    assert.equal(res.mcpRequests?.[0]?.url, 'https://mcp.cloudflare.com/mcp');
    assert.equal(res.mcpRequests?.[0]?.faviconUrl, 'https://cloudflare.com');
    assert.equal(res.mcpRequests?.[1]?.name, 'Internal Metrics');
    assert.equal(res.mcpRequests?.[1]?.authMode, 'token');
    assert.ok(
      broadcasted.some((b) => {
        const ev = b.event as { type?: string; messages?: Array<{ meta?: { mcpRequest?: { name?: string } } }> };
        return ev?.type === 'chat.upsert' && ev.messages?.[0]?.meta?.mcpRequest?.name === 'Cloudflare';
      }),
    );
  } finally {
    sqlite.close();
  }
});
