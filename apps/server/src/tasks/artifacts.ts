/**
 * D1 store for task artifacts (docs, tables, images, files) saved during a task run.
 * Mirrors handlemotion/dorks's `brain_artifacts` pattern.
 */

import {
  normalizeArtifactKind,
  summaryOfArtifact,
  type ParsedTaskArtifactInput,
  type TaskArtifact,
  type TaskArtifactSummary,
} from '@eevee/shared';
import type { Env } from '../env.js';

const MAX_ARTIFACT_CONTENT_BYTES = 512_000;
const MAX_IMAGE_ARTIFACT_BYTES = 920_000;

interface ArtifactRow {
  id: string;
  task_id: string;
  kind: string;
  title: string;
  summary: string;
  mime_type: string | null;
  content: string;
  created_at: number;
}

interface ArtifactSummaryRow {
  id: string;
  task_id: string;
  kind: string;
  title: string;
  summary: string;
  mime_type: string | null;
  created_at: number;
}

export async function upsertTaskArtifacts(
  env: Env,
  userId: string,
  taskId: string,
  artifacts: readonly ParsedTaskArtifactInput[],
): Promise<void> {
  if (artifacts.length === 0) return;
  const now = Date.now();
  for (const artifact of artifacts) {
    const kind = normalizeArtifactKind(artifact.kind);
    const title = artifact.title.trim().slice(0, 160);
    if (!title || !artifact.content) continue;
    const isImage = kind === 'image' || artifact.content.startsWith('data:image/');
    if (isImage && artifact.content.length > MAX_IMAGE_ARTIFACT_BYTES) {
      // Never slice a base64 image mid-stream; skip oversized uncompacted images instead of corrupting them.
      continue;
    }
    const content =
      !isImage && artifact.content.length > MAX_ARTIFACT_CONTENT_BYTES
        ? artifact.content.slice(0, MAX_ARTIFACT_CONTENT_BYTES)
        : artifact.content;
    const summary = (artifact.summary?.trim() || summaryOfArtifact(content, kind)).slice(0, 240);
    const id = crypto.randomUUID().replaceAll('-', '');

    await env.DB.prepare(
      'insert into task_artifacts (id, task_id, user_id, call_key, kind, title, summary, mime_type, content, created_at) ' +
        'values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
        'on conflict (task_id, call_key) do update set kind = excluded.kind, title = excluded.title, summary = excluded.summary, mime_type = excluded.mime_type, content = excluded.content',
    )
      .bind(id, taskId, userId, artifact.callKey, kind, title, summary, artifact.mimeType ?? null, content, now)
      .run();
  }
}

export async function listTaskArtifacts(
  env: Env,
  userId: string,
  taskId: string,
): Promise<TaskArtifactSummary[]> {
  const { results } = await env.DB.prepare(
    'select id, task_id, kind, title, summary, mime_type, created_at from task_artifacts where task_id = ? and user_id = ? order by created_at asc limit 50',
  )
    .bind(taskId, userId)
    .all<ArtifactSummaryRow>();

  return results.map((r) => ({
    id: r.id,
    taskId: r.task_id,
    kind: normalizeArtifactKind(r.kind),
    title: r.title,
    summary: r.summary,
    mimeType: r.mime_type,
    createdAt: r.created_at,
  }));
}

export async function listArtifactCountsByTask(
  env: Env,
  userId: string,
  taskIds: readonly string[],
): Promise<Map<string, TaskArtifactSummary[]>> {
  const out = new Map<string, TaskArtifactSummary[]>();
  if (taskIds.length === 0) return out;
  const placeholders = taskIds.map(() => '?').join(', ');
  const { results } = await env.DB.prepare(
    `select id, task_id, kind, title, summary, mime_type, created_at from task_artifacts where user_id = ? and task_id in (${placeholders}) order by created_at asc`,
  )
    .bind(userId, ...taskIds)
    .all<ArtifactSummaryRow>();

  for (const r of results) {
    const list = out.get(r.task_id) ?? [];
    list.push({
      id: r.id,
      taskId: r.task_id,
      kind: normalizeArtifactKind(r.kind),
      title: r.title,
      summary: r.summary,
      mimeType: r.mime_type,
      createdAt: r.created_at,
    });
    out.set(r.task_id, list);
  }
  return out;
}

export async function getTaskArtifact(
  env: Env,
  userId: string,
  taskId: string,
  artifactId: string,
): Promise<TaskArtifact | null> {
  const row = await env.DB.prepare(
    'select id, task_id, kind, title, summary, mime_type, content, created_at from task_artifacts where id = ? and task_id = ? and user_id = ?',
  )
    .bind(artifactId, taskId, userId)
    .first<ArtifactRow>();

  if (!row) return null;
  return {
    id: row.id,
    taskId: row.task_id,
    kind: normalizeArtifactKind(row.kind),
    title: row.title,
    summary: row.summary,
    mimeType: row.mime_type,
    content: row.content,
    createdAt: row.created_at,
  };
}
