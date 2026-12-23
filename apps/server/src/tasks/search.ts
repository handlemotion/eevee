/**
 * Past-task recall and keyword search for Eevee (Chat & Voice).
 *
 * Lets Eevee inspect recent, running, paused, or historical completed/failed tasks
 * including their actual `result`, `error`, and saved deliverables/artifacts.
 */

import { parseTaskStream } from '@eevee/shared';
import type { Env } from '../env.js';
import { listTaskArtifacts } from './artifacts.js';
import { listTaskRuntimeStatesByTaskIds, resolveEffectiveTaskStatus } from './runtime-state.js';

export interface SearchTasksArgs {
  query?: unknown;
  taskId?: unknown;
  status?: unknown;
  limit?: unknown;
}

interface TaskSearchRow {
  id: string;
  title?: string | null;
  description: string;
  status: string;
  target: string;
  urgency?: string | null;
  result?: string | null;
  stdout?: string | null;
  error?: string | null;
  createdAt: number;
  finishedAt: number | null;
}

const FULL_SELECT =
  'select id, title, description, status, target, urgency, result, stdout, error, created_at as createdAt, finished_at as finishedAt from tasks';
const LEGACY_SELECT =
  'select id, description, status, target, urgency, stdout, error, created_at as createdAt, finished_at as finishedAt from tasks';

function extractTaskResult(row: Pick<TaskSearchRow, 'result' | 'stdout'>): string {
  const direct = typeof row.result === 'string' ? row.result.trim() : '';
  if (direct) return direct;
  const rawStdout = typeof row.stdout === 'string' ? row.stdout.trim() : '';
  if (!rawStdout) return '';
  const parsed = parseTaskStream(rawStdout).result.trim();
  return parsed || rawStdout;
}

function tokenizeQuery(raw: string): string[] {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  return Array.from(new Set(cleaned)).slice(0, 6);
}

function escapeLike(token: string): string {
  return token.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

async function queryTasks(
  db: D1Database,
  whereSql: string,
  binds: unknown[],
  limit: number,
  useLegacy = false,
): Promise<TaskSearchRow[]> {
  const selectSql = useLegacy ? LEGACY_SELECT : FULL_SELECT;
  try {
    const { results } = await db
      .prepare(`${selectSql} where ${whereSql} order by created_at desc limit ?`)
      .bind(...binds, limit)
      .all<TaskSearchRow>();
    return results ?? [];
  } catch (err) {
    if (!useLegacy && /no such column/i.test(err instanceof Error ? err.message : String(err))) {
      return queryTasks(db, whereSql, binds, limit, true);
    }
    throw err;
  }
}

function buildStatusClause(rawStatus: string): { clause: string; binds: unknown[] } | null {
  const s = rawStatus.trim().toLowerCase();
  if (!s || s === 'all') return null;
  if (s === 'active') {
    return { clause: "status in ('queued', 'provisioning', 'running', 'paused')", binds: [] };
  }
  if (['queued', 'provisioning', 'running', 'paused', 'completed', 'failed', 'cancelled'].includes(s)) {
    return { clause: 'status = ?', binds: [s] };
  }
  return null;
}

export async function searchUserTasks(
  env: Env,
  userId: string,
  args: SearchTasksArgs = {},
): Promise<{ items: Array<Record<string, unknown>> }> {
  const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const statusFilter = typeof args.status === 'string' ? buildStatusClause(args.status) : null;
  const limit = Math.min(Math.max(typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : 10, 1), 20);

  let rows: TaskSearchRow[] = [];

  if (taskId) {
    rows = await queryTasks(env.DB, 'user_id = ? and id = ?', [userId, taskId], 1);
  } else if (query) {
    const tokens = tokenizeQuery(query);
    if (tokens.length === 0) {
      const clauses = ['user_id = ?'];
      const binds: unknown[] = [userId];
      if (statusFilter) {
        clauses.push(statusFilter.clause);
        binds.push(...statusFilter.binds);
      }
      rows = await queryTasks(env.DB, clauses.join(' and '), binds, limit);
    } else {
      const runTokenSearch = async (joiner: 'and' | 'or', legacy = false): Promise<TaskSearchRow[]> => {
        const haystack = legacy
          ? "lower(description || ' ' || coalesce(stdout, '') || ' ' || coalesce(error, ''))"
          : "lower(coalesce(title, '') || ' ' || description || ' ' || coalesce(result, '') || ' ' || coalesce(stdout, '') || ' ' || coalesce(error, ''))";
        const tokenSql = tokens.map(() => `${haystack} like ? escape '\\'`).join(` ${joiner} `);
        const clauses = ['user_id = ?', `(${tokenSql})`];
        const binds: unknown[] = [userId, ...tokens.map((t) => `%${escapeLike(t)}%`)];
        if (statusFilter) {
          clauses.push(statusFilter.clause);
          binds.push(...statusFilter.binds);
        }
        try {
          return await queryTasks(env.DB, clauses.join(' and '), binds, limit, legacy);
        } catch (err) {
          if (!legacy && /no such column/i.test(err instanceof Error ? err.message : String(err))) {
            return runTokenSearch(joiner, true);
          }
          throw err;
        }
      };

      rows = await runTokenSearch('and');
      if (rows.length === 0 && tokens.length > 1) {
        rows = await runTokenSearch('or');
      }
    }
  } else {
    const clauses = ['user_id = ?'];
    const binds: unknown[] = [userId];
    if (statusFilter) {
      clauses.push(statusFilter.clause);
      binds.push(...statusFilter.binds);
    }
    rows = await queryTasks(env.DB, clauses.join(' and '), binds, limit);
  }

  const rtMap = await listTaskRuntimeStatesByTaskIds(
    env,
    userId,
    rows.map((r) => r.id),
  ).catch(() => new Map());

  const artifactsForSingleTask =
    taskId && rows.length === 1
      ? await listTaskArtifacts(env, userId, rows[0]!.id).catch(() => [])
      : [];

  const maxResultChars = taskId ? 8_000 : query || rows.length <= 2 ? 2_400 : 900;

  return {
    items: rows.map((r) => {
      const rt = rtMap.get(r.id);
      const rawResult = extractTaskResult(r);
      const clippedResult =
        rawResult.length > maxResultChars
          ? `${rawResult.slice(0, maxResultChars - 1).trimEnd()}…`
          : rawResult;
      return {
        id: r.id,
        ...(r.title ? { title: r.title } : {}),
        description: r.description,
        status: resolveEffectiveTaskStatus(r.status, rt),
        target: r.target,
        ...(r.urgency ? { urgency: r.urgency } : {}),
        createdAt: r.createdAt,
        finishedAt: r.finishedAt,
        ...(clippedResult ? { result: clippedResult } : {}),
        ...(r.error ? { error: r.error.slice(0, 500) } : {}),
        ...(rt?.pauseMessage ? { pauseMessage: rt.pauseMessage, pauseKind: rt.pauseKind } : {}),
        ...(taskId && artifactsForSingleTask.length > 0
          ? {
              artifacts: artifactsForSingleTask.slice(0, 6).map((a) => ({
                id: a.id,
                kind: a.kind,
                title: a.title,
                ...(a.summary ? { summary: a.summary } : {}),
              })),
            }
          : {}),
      };
    }),
  };
}
