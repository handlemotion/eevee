import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Env } from '../src/env.js';
import {
  classifyRecoverableBlocker,
  handleComputerTaskProgress,
  resolveAutoPauseDecision,
} from '../src/tasks/computer-progress.js';
import { getTaskRuntimeState, listTaskUpdates } from '../src/tasks/runtime-state.js';

const tasksSql = readFileSync(
  fileURLToPath(new URL('../migrations/0003_tasks_and_secrets.sql', import.meta.url)),
  'utf8',
);
const runtimeSql = readFileSync(
  fileURLToPath(new URL('../migrations/0018_secure_inputs_and_task_pause.sql', import.meta.url)),
  'utf8',
);

function createTestEnv(): { env: Env; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('create table if not exists "user" (id text primary key, email text, name text);');
  sqlite.exec("insert into \"user\" (id, email, name) values ('user-1', 'test@example.com', 'Test User');");
  sqlite.exec(
    'create table if not exists computers (id text primary key, user_id text not null, name text not null, last_seen_at integer not null);',
  );
  sqlite.exec(
    "insert into computers (id, user_id, name, last_seen_at) values ('comp-1', 'user-1', 'MacBook', 1000);",
  );
  sqlite.exec(tasksSql);
  sqlite.exec(runtimeSql);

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
  } as unknown as D1Database;

  return {
    env: { DB: db } as unknown as Env,
    sqlite,
  };
}

test('classifyRecoverableBlocker detects 2FA, CAPTCHA, and login walls', () => {
  assert.deepEqual(classifyRecoverableBlocker('Please enter the 6-digit verification code from your authenticator app.'), {
    kind: 'auth',
    message: 'Needs your 2FA / verification step to continue.',
  });
  assert.deepEqual(classifyRecoverableBlocker('Google prompt: tap Yes on your phone to continue'), {
    kind: 'auth',
    message: 'Needs your 2FA / verification step to continue.',
  });
  assert.deepEqual(classifyRecoverableBlocker('OTP required before checkout'), {
    kind: 'auth',
    message: 'Needs your 2FA / verification step to continue.',
  });

  assert.deepEqual(classifyRecoverableBlocker('Blocked by Cloudflare Turnstile challenge'), {
    kind: 'user',
    message: 'Hit a human verification check — complete it and let me know to continue.',
  });
  assert.deepEqual(classifyRecoverableBlocker('Please verify you are human (reCAPTCHA)'), {
    kind: 'user',
    message: 'Hit a human verification check — complete it and let me know to continue.',
  });
  assert.deepEqual(classifyRecoverableBlocker('hCaptcha widget detected on page'), {
    kind: 'user',
    message: 'Hit a human verification check — complete it and let me know to continue.',
  });

  assert.deepEqual(classifyRecoverableBlocker('Your session expired. Please sign in to continue.'), {
    kind: 'input',
    message: 'Needs sign-in credentials to continue.',
  });
  assert.deepEqual(classifyRecoverableBlocker('Error: password required for this account'), {
    kind: 'input',
    message: 'Needs sign-in credentials to continue.',
  });
});

test('classifyRecoverableBlocker returns null for ordinary code/network/runtime errors', () => {
  assert.equal(classifyRecoverableBlocker('TypeError: Cannot read properties of undefined (reading "map")'), null);
  assert.equal(classifyRecoverableBlocker('Error: connect ECONNREFUSED 127.0.0.1:5432'), null);
  assert.equal(classifyRecoverableBlocker('HTTP 500 Internal Server Error'), null);
  assert.equal(classifyRecoverableBlocker('SyntaxError: Unexpected token } in JSON at position 12'), null);
  assert.equal(classifyRecoverableBlocker('Command exited with code 1'), null);
  assert.equal(classifyRecoverableBlocker(''), null);
});

test('handleComputerTaskProgress updates running tasks, records logs/sessionId, and signals cancellation', async () => {
  const { env, sqlite } = createTestEnv();
  try {
    const initialTs = 1_700_000_000_000;
    sqlite
      .prepare(
        "insert into tasks (id, user_id, session_id, description, status, target, computer_id, runner, created_at, started_at, updated_at) values ('task-run', 'user-1', 'web-chat', 'Run local check', 'running', 'computer', 'comp-1', 'claude', ?, ?, ?)",
      )
      .run(initialTs, initialTs, initialTs);

    const runningRes = await handleComputerTaskProgress(env, 'user-1', 'comp-1', 'task-run', {
      stdoutDelta: 'Checking files...\n',
      detail: 'Inspecting workspace',
      sessionId: 'sess-local-42',
    });
    assert.deepEqual(runningRes, { ok: true, cancelled: false });

    const updatedRow = sqlite
      .prepare('select stdout, updated_at from tasks where id = ?')
      .get('task-run') as { stdout: string; updated_at: number };
    assert.equal(updatedRow.stdout, 'Checking files...\n');
    assert.ok(updatedRow.updated_at > initialTs);

    const runtime = await getTaskRuntimeState(env, 'user-1', 'task-run');
    assert.equal(runtime?.runnerSessionId, 'sess-local-42');

    const updates = await listTaskUpdates(env, 'user-1', 'task-run');
    assert.equal(updates.length, 1);
    assert.equal(updates[0]!.message, 'Inspecting workspace');

    // Mismatched computerId is rejected as notFound.
    const wrongComp = await handleComputerTaskProgress(env, 'user-1', 'comp-other', 'task-run', {});
    assert.equal(wrongComp.ok, false);
    assert.equal(wrongComp.notFound, true);

    // Cancelled task returns { ok: true, cancelled: true } immediately.
    sqlite.prepare("update tasks set status = 'cancelled' where id = 'task-run'").run();
    const cancelledRes = await handleComputerTaskProgress(env, 'user-1', 'comp-1', 'task-run', {
      stdoutDelta: 'should not be appended',
    });
    assert.deepEqual(cancelledRes, { ok: true, cancelled: true });

    const afterCancelRow = sqlite
      .prepare('select stdout from tasks where id = ?')
      .get('task-run') as { stdout: string };
    assert.equal(afterCancelRow.stdout, 'Checking files...\n');
  } finally {
    sqlite.close();
  }
});

test('resolveAutoPauseDecision auto-pauses on recoverable blockers only when sessionId exists, and honors explicit paused: true', () => {
  // Explicit pause from worker
  const explicit = resolveAutoPauseDecision({
    status: 'completed',
    paused: true,
    pauseMessage: 'Waiting on your approval in browser',
    sessionId: 'sess-1',
  });
  assert.equal(explicit.shouldPause, true);
  assert.equal(explicit.autoPaused, false);
  assert.equal(explicit.pauseMessage, 'Waiting on your approval in browser');
  assert.equal(explicit.runnerSessionId, 'sess-1');

  // Recoverable blocker WITH sessionId -> auto-pause
  const auto2fa = resolveAutoPauseDecision({
    status: 'failed',
    error: 'Login stopped: tap Yes on your phone to approve sign-in',
    sessionId: 'sess-2fa',
  });
  assert.equal(auto2fa.shouldPause, true);
  assert.equal(auto2fa.autoPaused, true);
  assert.equal(auto2fa.blockerKind, 'auth');
  assert.equal(auto2fa.pauseKind, 'action');
  assert.equal(auto2fa.runnerSessionId, 'sess-2fa');

  // Recoverable blocker WITHOUT sessionId -> do NOT auto-pause (cannot resume)
  const noSession = resolveAutoPauseDecision({
    status: 'failed',
    error: 'Please verify you are human (reCAPTCHA)',
  });
  assert.equal(noSession.shouldPause, false);

  // Hard runtime error WITH sessionId -> do NOT auto-pause
  const hardErr = resolveAutoPauseDecision({
    status: 'failed',
    error: 'TypeError: Cannot read properties of null',
    sessionId: 'sess-err',
  });
  assert.equal(hardErr.shouldPause, false);
});
