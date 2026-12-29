// Durable D1 store for pausable/resumable task runtime state and task-to-Eevee status updates.
//
// Keeps pause reason, checkpoint snapshot, and runner conversation/session IDs (`claude` session_id,
// `codex` thread_id, `agy` conversation_id) cleanly persisted in D1 so tasks can pause, let the
// Boat sandbox sleep/stop, and resume seamlessly without losing progress when the machine re-wakes.

import type { TaskPauseKind, TaskUpdateItem } from '@eevee/shared';
import type { Env } from '../env.js';
import type { HostedTaskRouteHint } from './llm-proxy.js';

export interface TaskCheckpoint {
  summary: string;
  nextStep?: string;
  savedAt: number;
}

export interface TaskRuntimeState {
  taskId: string;
  userId: string;
  state: 'active' | 'paused' | 'completed';
  pauseKind: TaskPauseKind | null;
  pauseMessage: string | null;
  pauseInputRequestId: string | null;
  checkpoint: TaskCheckpoint | null;
  runnerSessionId: string | null;
  resumeCount: number;
  lastResumeMessage: string | null;
  pausedAt: number | null;
  resumedAt: number | null;
  updatedAt: number;
}

interface RawRuntimeRow {
  task_id: string;
  user_id: string;
  state: 'active' | 'paused' | 'completed';
  pause_kind: TaskPauseKind | null;
  pause_message: string | null;
  pause_input_request_id: string | null;
  checkpoint_json: string | null;
  runner_session_id: string | null;
  resume_count: number;
  last_resume_message: string | null;
  paused_at: number | null;
  resumed_at: number | null;
  updated_at: number;
}

interface RawUpdateRow {
  id: string;
  task_id: string;
  kind: TaskUpdateItem['kind'];
  message: string;
  created_at: number;
}

const ensuredDbs = new WeakSet<D1Database>();

export async function ensureTaskRuntimeTables(db: D1Database): Promise<void> {
  if (ensuredDbs.has(db)) return;
  await db
    .prepare(
      `create table if not exists task_runtime_state (
        task_id text primary key,
        user_id text not null,
        state text not null default 'active',
        pause_kind text,
        pause_message text,
        pause_input_request_id text,
        checkpoint_json text,
        runner_session_id text,
        resume_count integer not null default 0,
        last_resume_message text,
        paused_at integer,
        resumed_at integer,
        updated_at integer not null
      )`,
    )
    .run();
  await db
    .prepare(
      `create table if not exists task_updates (
        id text primary key,
        task_id text not null,
        user_id text not null,
        kind text not null,
        message text not null,
        metadata_json text,
        created_at integer not null
      )`,
    )
    .run();
  await db
    .prepare(
      'create index if not exists task_runtime_state_user_idx on task_runtime_state (user_id, state, updated_at desc)',
    )
    .run();
  await db
    .prepare(
      `create table if not exists task_route_hints (
        task_id text primary key,
        user_id text not null,
        route_json text not null,
        created_at integer not null
      )`,
    )
    .run();
  await db
    .prepare('create index if not exists task_updates_task_idx on task_updates (task_id, created_at asc)')
    .run();
  ensuredDbs.add(db);
}

/** Saves the pre-computed `gemini-decision-2` task route hint so the Fly worker claim picks it up cleanly. */
export async function saveTaskRouteHint(
  env: Env,
  userId: string,
  taskId: string,
  hint: HostedTaskRouteHint,
): Promise<void> {
  try {
    await ensureTaskRuntimeTables(env.DB);
    await env.DB.prepare(
      'insert or replace into task_route_hints (task_id, user_id, route_json, created_at) values (?, ?, ?, ?)',
    )
      .bind(taskId, userId, JSON.stringify(hint), Date.now())
      .run();
  } catch {
    // Non-fatal: VM falls back cleanly to heuristic skill/model selection.
  }
}

/** Loads a previously saved task route hint (or null if unavailable). */
export async function getTaskRouteHint(
  env: Env,
  userId: string,
  taskId: string,
): Promise<HostedTaskRouteHint | null> {
  try {
    await ensureTaskRuntimeTables(env.DB);
    const row = await env.DB.prepare(
      'select route_json from task_route_hints where task_id = ? and user_id = ?',
    )
      .bind(taskId, userId)
      .first<{ route_json: string | null }>();
    if (!row?.route_json) return null;
    const parsed = JSON.parse(row.route_json) as HostedTaskRouteHint;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function parseCheckpoint(raw: string | null): TaskCheckpoint | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<TaskCheckpoint>;
    if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
      return {
        summary: parsed.summary.trim(),
        ...(typeof parsed.nextStep === 'string' && parsed.nextStep.trim()
          ? { nextStep: parsed.nextStep.trim() }
          : {}),
        savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now(),
      };
    }
  } catch {
    // Plain-text fallback
    if (raw.trim()) return { summary: raw.trim(), savedAt: Date.now() };
  }
  return null;
}

function toRuntimeState(r: RawRuntimeRow): TaskRuntimeState {
  return {
    taskId: r.task_id,
    userId: r.user_id,
    state: r.state,
    pauseKind: r.pause_kind,
    pauseMessage: r.pause_message,
    pauseInputRequestId: r.pause_input_request_id,
    checkpoint: parseCheckpoint(r.checkpoint_json),
    runnerSessionId: r.runner_session_id,
    resumeCount: r.resume_count ?? 0,
    lastResumeMessage: r.last_resume_message,
    pausedAt: r.paused_at,
    resumedAt: r.resumed_at,
    updatedAt: r.updated_at,
  };
}

export async function getTaskRuntimeState(
  env: Env,
  userId: string,
  taskId: string,
): Promise<TaskRuntimeState | null> {
  await ensureTaskRuntimeTables(env.DB);
  const row = await env.DB.prepare(
    'select task_id, user_id, state, pause_kind, pause_message, pause_input_request_id, checkpoint_json, runner_session_id, resume_count, last_resume_message, paused_at, resumed_at, updated_at from task_runtime_state where task_id = ? and user_id = ?',
  )
    .bind(taskId, userId)
    .first<RawRuntimeRow>();
  return row ? toRuntimeState(row) : null;
}

export async function listTaskRuntimeStatesByTaskIds(
  env: Env,
  userId: string,
  taskIds: string[],
): Promise<Map<string, TaskRuntimeState>> {
  const out = new Map<string, TaskRuntimeState>();
  if (taskIds.length === 0) return out;
  await ensureTaskRuntimeTables(env.DB);
  const placeholders = taskIds.map(() => '?').join(', ');
  const { results } = await env.DB.prepare(
    `select task_id, user_id, state, pause_kind, pause_message, pause_input_request_id, checkpoint_json, runner_session_id, resume_count, last_resume_message, paused_at, resumed_at, updated_at from task_runtime_state where user_id = ? and task_id in (${placeholders})`,
  )
    .bind(userId, ...taskIds)
    .all<RawRuntimeRow>();
  for (const row of results ?? []) {
    out.set(row.task_id, toRuntimeState(row));
  }
  return out;
}

export interface UpsertRuntimeStatePatch {
  state?: 'active' | 'paused' | 'completed';
  pauseKind?: TaskPauseKind | null;
  pauseMessage?: string | null;
  pauseInputRequestId?: string | null;
  checkpoint?: TaskCheckpoint | null;
  runnerSessionId?: string | null;
  resumeCount?: number;
  lastResumeMessage?: string | null;
  pausedAt?: number | null;
  resumedAt?: number | null;
}

export async function upsertTaskRuntimeState(
  env: Env,
  userId: string,
  taskId: string,
  patch: UpsertRuntimeStatePatch,
): Promise<TaskRuntimeState> {
  await ensureTaskRuntimeTables(env.DB);
  const existing = await getTaskRuntimeState(env, userId, taskId);
  const now = Date.now();
  const next: TaskRuntimeState = {
    taskId,
    userId,
    state: patch.state ?? existing?.state ?? 'active',
    pauseKind: patch.pauseKind !== undefined ? patch.pauseKind : (existing?.pauseKind ?? null),
    pauseMessage: patch.pauseMessage !== undefined ? patch.pauseMessage : (existing?.pauseMessage ?? null),
    pauseInputRequestId:
      patch.pauseInputRequestId !== undefined
        ? patch.pauseInputRequestId
        : (existing?.pauseInputRequestId ?? null),
    checkpoint: patch.checkpoint !== undefined ? patch.checkpoint : (existing?.checkpoint ?? null),
    runnerSessionId:
      patch.runnerSessionId !== undefined ? patch.runnerSessionId : (existing?.runnerSessionId ?? null),
    resumeCount: patch.resumeCount !== undefined ? patch.resumeCount : (existing?.resumeCount ?? 0),
    lastResumeMessage:
      patch.lastResumeMessage !== undefined ? patch.lastResumeMessage : (existing?.lastResumeMessage ?? null),
    pausedAt: patch.pausedAt !== undefined ? patch.pausedAt : (existing?.pausedAt ?? null),
    resumedAt: patch.resumedAt !== undefined ? patch.resumedAt : (existing?.resumedAt ?? null),
    updatedAt: now,
  };

  await env.DB.prepare(
    `insert into task_runtime_state
      (task_id, user_id, state, pause_kind, pause_message, pause_input_request_id, checkpoint_json, runner_session_id, resume_count, last_resume_message, paused_at, resumed_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict(task_id) do update set
       state = excluded.state,
       pause_kind = excluded.pause_kind,
       pause_message = excluded.pause_message,
       pause_input_request_id = excluded.pause_input_request_id,
       checkpoint_json = excluded.checkpoint_json,
       runner_session_id = excluded.runner_session_id,
       resume_count = excluded.resume_count,
       last_resume_message = excluded.last_resume_message,
       paused_at = excluded.paused_at,
       resumed_at = excluded.resumed_at,
       updated_at = excluded.updated_at`,
  )
    .bind(
      next.taskId,
      next.userId,
      next.state,
      next.pauseKind,
      next.pauseMessage,
      next.pauseInputRequestId,
      next.checkpoint ? JSON.stringify(next.checkpoint) : null,
      next.runnerSessionId,
      next.resumeCount,
      next.lastResumeMessage,
      next.pausedAt,
      next.resumedAt,
      next.updatedAt,
    )
    .run();

  return next;
}

export async function appendTaskUpdate(
  env: Env,
  userId: string,
  taskId: string,
  input: {
    kind: TaskUpdateItem['kind'];
    message: string;
    metadata?: Record<string, unknown>;
  },
): Promise<TaskUpdateItem> {
  await ensureTaskRuntimeTables(env.DB);
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  const message = input.message.trim().slice(0, 1200);
  await env.DB.prepare(
    'insert into task_updates (id, task_id, user_id, kind, message, metadata_json, created_at) values (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      id,
      taskId,
      userId,
      input.kind,
      message,
      input.metadata ? JSON.stringify(input.metadata) : null,
      createdAt,
    )
    .run();
  return { id, taskId, kind: input.kind, message, createdAt };
}

export async function listTaskUpdates(
  env: Env,
  userId: string,
  taskId: string,
  limit = 40,
): Promise<TaskUpdateItem[]> {
  await ensureTaskRuntimeTables(env.DB);
  const { results } = await env.DB.prepare(
    'select id, task_id, kind, message, created_at from task_updates where user_id = ? and task_id = ? order by created_at asc limit ?',
  )
    .bind(userId, taskId, Math.min(Math.max(limit, 1), 100))
    .all<RawUpdateRow>();
  return (results ?? []).map((r) => ({
    id: r.id,
    taskId: r.task_id,
    kind: r.kind,
    message: r.message,
    createdAt: r.created_at,
  }));
}

/**
 * Safely tries to set `tasks.status = 'paused'`. If the database still carries the legacy
 * `0003_tasks_and_secrets.sql` CHECK constraint (before `0017` is applied manually), keeps
 * `tasks.status` as `'running'` while `task_runtime_state.state = 'paused'` serves as the
 * authoritative paused overlay so serialization and UI always see `status: 'paused'`.
 */
export async function trySetTaskPausedStatus(env: Env, taskId: string, now: number): Promise<void> {
  try {
    await env.DB.prepare("update tasks set status = 'paused', updated_at = ? where id = ?")
      .bind(now, taskId)
      .run();
  } catch {
    await env.DB.prepare('update tasks set updated_at = ? where id = ?')
      .bind(now, taskId)
      .run()
      .catch(() => {});
  }
}

/** Effective status of a task combining `tasks.status` and `task_runtime_state.state`. */
export function resolveEffectiveTaskStatus(
  rawStatus: string,
  runtimeState?: Pick<TaskRuntimeState, 'state'> | null,
): string {
  if (
    runtimeState?.state === 'paused' &&
    rawStatus !== 'completed' &&
    rawStatus !== 'failed' &&
    rawStatus !== 'cancelled'
  ) {
    return 'paused';
  }
  return rawStatus;
}
