/**
 * D1 + optional R2 store for task artifacts (docs, tables, images, PDFs, files) saved during a task run.
 * Mirrors handlemotion/dorks's `brain_artifacts` pattern and supports binary/PDF delivery into chat.
 */

import {
  deriveTaskTitle,
  FINAL_SCREEN_KEY,
  normalizeArtifactKind,
  summaryOfArtifact,
  type ChatFileAttachment,
  type ParsedTaskArtifactInput,
  type TaskArtifact,
  type TaskArtifactSummary,
} from '@eevee/shared';
import type { Env } from '../env.js';

export const MAX_ARTIFACT_CONTENT_BYTES = 512_000;
export const MAX_IMAGE_ARTIFACT_BYTES = 920_000;
export const MAX_D1_BINARY_BYTES = 1_500_000; // 1.5 MB raw binary (~2 MB base64)
export const MAX_R2_BINARY_BYTES = 10 * 1024 * 1024; // 10 MB when R2 ARTIFACTS bucket is bound

interface ArtifactRow {
  id: string;
  task_id: string;
  kind: string;
  title: string;
  summary: string;
  mime_type: string | null;
  size_bytes?: number | null;
  r2_key?: string | null;
  content: string;
  created_at: number;
}

interface ArtifactSummaryRow {
  id: string;
  call_key?: string;
  task_id: string;
  kind: string;
  title: string;
  summary: string;
  mime_type: string | null;
  size_bytes?: number | null;
  created_at: number;
}

const ensuredArtifactDbs = new WeakSet<D1Database>();

async function ensureArtifactColumns(db: D1Database): Promise<void> {
  if (ensuredArtifactDbs.has(db)) return;
  await db.prepare('alter table task_artifacts add column size_bytes integer').run().catch(() => {});
  await db.prepare('alter table task_artifacts add column r2_key text').run().catch(() => {});
  ensuredArtifactDbs.add(db);
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function parseDataUrl(raw: string): { mimeType: string; bytes: Uint8Array } | null {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(raw);
  if (!match) return null;
  try {
    return { mimeType: match[1]!.trim(), bytes: decodeBase64ToBytes(match[2]!) };
  } catch {
    return null;
  }
}

export interface SaveSingleArtifactInput extends ParsedTaskArtifactInput {
  sizeBytes?: number;
  rawBytes?: Uint8Array;
}

/**
 * Saves a single task artifact (text, image, PDF, or binary file up to 10 MB with R2 or 1.5 MB in D1)
 * and returns its persisted summary including `id` and `sizeBytes`.
 */
export async function saveTaskArtifact(
  env: Env,
  userId: string,
  taskId: string,
  artifact: SaveSingleArtifactInput,
): Promise<TaskArtifactSummary | null> {
  await ensureArtifactColumns(env.DB);
  const now = Date.now();
  const kind = normalizeArtifactKind(artifact.kind);
  const title = artifact.title.trim().slice(0, 160);
  if (!title || (!artifact.content && !artifact.rawBytes)) return null;

  let mimeType = artifact.mimeType?.trim() || null;
  if (!mimeType && title.toLowerCase().endsWith('.pdf')) {
    mimeType = 'application/pdf';
  }

  let content = artifact.content;
  let r2Key: string | null = null;
  let sizeBytes: number | null = typeof artifact.sizeBytes === 'number' && artifact.sizeBytes > 0 ? Math.round(artifact.sizeBytes) : null;

  const isImage = kind === 'image' || content.startsWith('data:image/') || Boolean(mimeType?.startsWith('image/'));
  const parsedData = artifact.rawBytes
    ? { mimeType: mimeType || 'application/octet-stream', bytes: artifact.rawBytes }
    : content.startsWith('data:')
      ? parseDataUrl(content)
      : null;

  if (parsedData) {
    if (!mimeType) mimeType = parsedData.mimeType;
    sizeBytes = parsedData.bytes.byteLength;

    if (isImage) {
      if (parsedData.bytes.byteLength > MAX_R2_BINARY_BYTES) {
        throw new Error('Image artifact exceeds 10 MB limit.');
      }
      if (!content.startsWith('data:')) {
        content = `data:${mimeType};base64,${encodeBytesToBase64(parsedData.bytes)}`;
      }
      if (content.length > MAX_IMAGE_ARTIFACT_BYTES) {
        if (env.ARTIFACTS) {
          r2Key = `artifacts/${userId}/${taskId}/${artifact.callKey}`;
          await env.ARTIFACTS.put(r2Key, parsedData.bytes, {
            httpMetadata: { contentType: mimeType },
          });
          content = `r2://${r2Key}`;
        } else {
          return null;
        }
      }
    } else {
      const maxAllowed = env.ARTIFACTS ? MAX_R2_BINARY_BYTES : MAX_D1_BINARY_BYTES;
      if (parsedData.bytes.byteLength > maxAllowed) {
        throw new Error(
          env.ARTIFACTS
            ? 'File artifact exceeds 10 MB limit.'
            : 'File artifact exceeds 1.5 MB D1 limit (configure R2 ARTIFACTS bucket for up to 10 MB).',
        );
      }
      if (env.ARTIFACTS && parsedData.bytes.byteLength > 256_000) {
        r2Key = `artifacts/${userId}/${taskId}/${artifact.callKey}`;
        await env.ARTIFACTS.put(r2Key, parsedData.bytes, {
          httpMetadata: { contentType: mimeType || 'application/octet-stream' },
        });
        content = `r2://${r2Key}`;
      } else if (!content.startsWith('data:')) {
        content = `data:${mimeType || 'application/octet-stream'};base64,${encodeBytesToBase64(parsedData.bytes)}`;
      }
    }
  } else {
    if (content.length > MAX_ARTIFACT_CONTENT_BYTES) {
      content = content.slice(0, MAX_ARTIFACT_CONTENT_BYTES);
    }
    if (!sizeBytes) {
      sizeBytes = new TextEncoder().encode(content).byteLength;
    }
  }

  const summary = (
    artifact.summary?.trim() ||
    (mimeType === 'application/pdf' ? 'PDF document' : summaryOfArtifact(content, kind))
  ).slice(0, 240);
  const id = crypto.randomUUID().replaceAll('-', '');

  await env.DB.prepare(
    'insert into task_artifacts (id, task_id, user_id, call_key, kind, title, summary, mime_type, size_bytes, r2_key, content, created_at) ' +
      'values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
      'on conflict (task_id, call_key) do update set kind = excluded.kind, title = excluded.title, summary = excluded.summary, mime_type = excluded.mime_type, size_bytes = excluded.size_bytes, r2_key = excluded.r2_key, content = excluded.content',
  )
    .bind(id, taskId, userId, artifact.callKey, kind, title, summary, mimeType, sizeBytes, r2Key, content, now)
    .run();

  const saved = await env.DB.prepare(
    'select id, task_id, kind, title, summary, mime_type, size_bytes, created_at from task_artifacts where task_id = ? and call_key = ? and user_id = ?',
  )
    .bind(taskId, artifact.callKey, userId)
    .first<ArtifactSummaryRow>();

  return {
    id: saved?.id ?? id,
    taskId,
    kind: normalizeArtifactKind(saved?.kind ?? kind),
    title: saved?.title ?? title,
    summary: saved?.summary ?? summary,
    mimeType: saved?.mime_type ?? mimeType,
    sizeBytes: saved?.size_bytes ?? sizeBytes,
    createdAt: saved?.created_at ?? now,
  };
}

export async function upsertTaskArtifacts(
  env: Env,
  userId: string,
  taskId: string,
  artifacts: readonly ParsedTaskArtifactInput[],
): Promise<void> {
  if (artifacts.length === 0) return;
  for (const artifact of artifacts) {
    try {
      await saveTaskArtifact(env, userId, taskId, artifact);
    } catch {
      // Skip oversized/invalid stream artifacts without failing the batch.
    }
  }
}

/** Saves the machine's screen as the task left it. A new id each time, so no client keeps an older run's frame. */
export async function saveFinalScreen(env: Env, userId: string, taskId: string, frame: unknown): Promise<void> {
  if (typeof frame !== 'string' || !frame.startsWith('data:image/') || frame.length > MAX_IMAGE_ARTIFACT_BYTES) return;
  await env.DB.prepare('delete from task_artifacts where task_id = ? and call_key = ? and user_id = ?')
    .bind(taskId, FINAL_SCREEN_KEY, userId)
    .run();
  await saveTaskArtifact(env, userId, taskId, {
    callKey: FINAL_SCREEN_KEY,
    kind: 'image',
    title: 'final-screen.jpg',
    summary: 'Final screen capture',
    mimeType: frame.startsWith('data:image/png') ? 'image/png' : 'image/jpeg',
    content: frame,
  });
}

export async function listTaskArtifacts(
  env: Env,
  userId: string,
  taskId: string,
): Promise<TaskArtifactSummary[]> {
  await ensureArtifactColumns(env.DB);
  const { results } = await env.DB.prepare(
    'select id, task_id, call_key, kind, title, summary, mime_type, size_bytes, created_at from task_artifacts where task_id = ? and user_id = ? order by created_at asc limit 50',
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
    sizeBytes: r.size_bytes ?? null,
    ...(r.call_key === FINAL_SCREEN_KEY ? { screen: true } : {}),
    createdAt: r.created_at,
  }));
}

export async function listArtifactCountsByTask(
  env: Env,
  userId: string,
  taskIds: readonly string[],
): Promise<Map<string, TaskArtifactSummary[]>> {
  await ensureArtifactColumns(env.DB);
  const out = new Map<string, TaskArtifactSummary[]>();
  if (taskIds.length === 0) return out;
  const placeholders = taskIds.map(() => '?').join(', ');
  const { results } = await env.DB.prepare(
    `select id, task_id, call_key, kind, title, summary, mime_type, size_bytes, created_at from task_artifacts where user_id = ? and task_id in (${placeholders}) order by created_at asc`,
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
      sizeBytes: r.size_bytes ?? null,
      ...(r.call_key === FINAL_SCREEN_KEY ? { screen: true } : {}),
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
  await ensureArtifactColumns(env.DB);
  const row = await env.DB.prepare(
    'select id, task_id, kind, title, summary, mime_type, size_bytes, r2_key, content, created_at from task_artifacts where id = ? and task_id = ? and user_id = ?',
  )
    .bind(artifactId, taskId, userId)
    .first<ArtifactRow>();

  if (!row) return null;
  let content = row.content;
  if (row.r2_key && env.ARTIFACTS && content.startsWith('r2://')) {
    const obj = await env.ARTIFACTS.get(row.r2_key);
    if (obj) {
      const buf = new Uint8Array(await obj.arrayBuffer());
      const mime = row.mime_type || obj.httpMetadata?.contentType || 'application/octet-stream';
      content = `data:${mime};base64,${encodeBytesToBase64(buf)}`;
    }
  }
  return {
    id: row.id,
    taskId: row.task_id,
    kind: normalizeArtifactKind(row.kind),
    title: row.title,
    summary: row.summary,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes ?? null,
    content,
    createdAt: row.created_at,
  };
}

export interface RawTaskArtifact {
  bytes: Uint8Array;
  mimeType: string;
  filename: string;
  sizeBytes: number;
}

function sanitizeFilename(title: string, mimeType: string): string {
  const cleaned = title.replace(/[\r\n"\\/]+/g, '_').trim() || 'attachment';
  if (/\.[a-z0-9]{1,8}$/i.test(cleaned)) return cleaned;
  if (mimeType === 'application/pdf') return `${cleaned}.pdf`;
  if (mimeType === 'image/png') return `${cleaned}.png`;
  if (mimeType === 'image/jpeg') return `${cleaned}.jpg`;
  if (mimeType === 'image/webp') return `${cleaned}.webp`;
  if (mimeType === 'text/csv') return `${cleaned}.csv`;
  if (mimeType === 'text/plain' || mimeType === 'text/markdown') return `${cleaned}.txt`;
  return cleaned;
}

/** The chat card for a saved file. */
export function artifactChatFile(artifact: TaskArtifactSummary): ChatFileAttachment {
  return {
    id: artifact.id,
    title: artifact.title,
    mimeType:
      artifact.mimeType ||
      (artifact.kind === 'table' ? 'text/csv' : artifact.kind === 'doc' ? 'text/markdown' : 'application/octet-stream'),
    ...(typeof artifact.sizeBytes === 'number' ? { sizeBytes: artifact.sizeBytes } : {}),
    taskId: artifact.taskId,
    artifactId: artifact.id,
  };
}

/** Saves a task's whole written result as a document, so Eevee can send it instead of a long message. */
export async function saveTaskReport(env: Env, userId: string, taskId: string): Promise<ChatFileAttachment | null> {
  const task = await env.DB.prepare('select title, description, result from tasks where id = ? and user_id = ?')
    .bind(taskId, userId)
    .first<{ title: string | null; description: string; result: string | null }>();
  const content = task?.result?.trim();
  if (!task || !content) return null;
  const saved = await saveTaskArtifact(env, userId, taskId, {
    callKey: `full-report-${Date.now()}`,
    kind: 'doc',
    title: `${deriveTaskTitle(task.description, task.title)}.md`,
    summary: 'The full write-up',
    mimeType: 'text/markdown',
    content,
  });
  return saved ? artifactChatFile(saved) : null;
}

/** Ids of the files from this task that are already in the chat. */
export async function listSentArtifactIds(env: Env, userId: string, taskId: string): Promise<Set<string>> {
  const { results } = await env.DB.prepare(
    'select meta_json as meta from chat_messages where user_id = ? and instr(meta_json, ?) > 0',
  )
    .bind(userId, taskId)
    .all<{ meta: string }>();
  const sent = new Set<string>();
  for (const { meta } of results) {
    const { images = [], files = [] } = JSON.parse(meta) as Record<'images' | 'files', { artifactId?: string }[] | undefined>;
    for (const { artifactId } of [...images, ...files]) if (artifactId) sent.add(artifactId);
  }
  return sent;
}

/** Returns raw binary bytes + Content-Type + safe filename for `GET /v1/tasks/:id/artifacts/:artifactId/raw`. */
export async function getTaskArtifactRaw(
  env: Env,
  userId: string,
  taskId: string,
  artifactId: string,
): Promise<RawTaskArtifact | null> {
  await ensureArtifactColumns(env.DB);
  const row = await env.DB.prepare(
    'select id, task_id, kind, title, summary, mime_type, size_bytes, r2_key, content, created_at from task_artifacts where id = ? and task_id = ? and user_id = ?',
  )
    .bind(artifactId, taskId, userId)
    .first<ArtifactRow>();

  if (!row) return null;

  if (row.r2_key && env.ARTIFACTS) {
    const obj = await env.ARTIFACTS.get(row.r2_key);
    if (!obj) return null;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const mimeType = row.mime_type || obj.httpMetadata?.contentType || 'application/octet-stream';
    return {
      bytes,
      mimeType,
      filename: sanitizeFilename(row.title, mimeType),
      sizeBytes: bytes.byteLength,
    };
  }

  const parsed = row.content.startsWith('data:') ? parseDataUrl(row.content) : null;
  if (parsed) {
    const mimeType = row.mime_type || parsed.mimeType || 'application/octet-stream';
    return {
      bytes: parsed.bytes,
      mimeType,
      filename: sanitizeFilename(row.title, mimeType),
      sizeBytes: parsed.bytes.byteLength,
    };
  }

  const textMime = row.mime_type || (row.kind === 'table' ? 'text/csv' : 'text/plain');
  const mimeType = textMime.startsWith('text/') && !/charset=/i.test(textMime) ? `${textMime}; charset=utf-8` : textMime;
  const bytes = new TextEncoder().encode(row.content);
  return {
    bytes,
    mimeType,
    filename: sanitizeFilename(row.title, mimeType),
    sizeBytes: bytes.byteLength,
  };
}
