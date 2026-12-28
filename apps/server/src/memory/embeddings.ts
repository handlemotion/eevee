/**
 * Lightweight, zero-external-infra vector embeddings for MemoryEngine v2.
 *
 * Stores compact 256-dim normalized vectors directly in D1 (`memory_item_embeddings`)
 * and runs exact cosine similarity in memory (<2 ms for hundreds of personal memories).
 * Supports Gemini (`gemini-embedding-001`) and OpenAI (`text-embedding-3-small`),
 * with graceful fallback to lexical-only FTS5 when no embedding key is configured.
 */

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const OPENAI_API_BASE = 'https://api.openai.com/v1';

export const DEFAULT_GEMINI_EMBEDDING_MODEL = 'gemini-embedding-001';
export const DEFAULT_OPENAI_EMBEDDING_MODEL = 'text-embedding-3-small';
export const DEFAULT_EMBEDDING_DIMENSIONS = 256;
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 2_500;

export type EmbeddingTaskType = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';

export interface EmbedTextOptions {
  taskType?: EmbeddingTaskType;
  timeoutMs?: number;
  preferredModel?: string;
}

export interface EmbeddingConfig {
  geminiApiKey?: string;
  openaiApiKey?: string;
  dimensions?: number;
  fetchImpl?: typeof fetch;
  /** Optional deterministic embedder for unit tests. */
  embedFn?: (text: string) => Promise<{ model: string; vector: number[] } | null>;
}

interface CachedEmbeddingEntry {
  model: string;
  vector: number[];
  expiresAt: number;
}

const EMBEDDING_CACHE_TTL_MS = 10 * 60_000;
const MAX_EMBEDDING_CACHE_ENTRIES = 128;
const embeddingCache = new Map<string, CachedEmbeddingEntry>();

export function clearEmbeddingCache(): void {
  embeddingCache.clear();
}

function getCachedEmbedding(key: string): { model: string; vector: number[] } | null {
  const hit = embeddingCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    embeddingCache.delete(key);
    return null;
  }
  // Refresh LRU order.
  embeddingCache.delete(key);
  embeddingCache.set(key, hit);
  return { model: hit.model, vector: hit.vector };
}

function setCachedEmbedding(key: string, value: { model: string; vector: number[] }): void {
  if (embeddingCache.size >= MAX_EMBEDDING_CACHE_ENTRIES) {
    const oldest = embeddingCache.keys().next().value;
    if (oldest !== undefined) embeddingCache.delete(oldest);
  }
  embeddingCache.set(key, {
    model: value.model,
    vector: value.vector,
    expiresAt: Date.now() + EMBEDDING_CACHE_TTL_MS,
  });
}

export interface StoredEmbeddingRow {
  item_id: string;
  model: string;
  vector_json: string;
}

const ensuredEmbeddingDbs = new WeakSet<D1Database>();

export async function ensureMemoryEmbeddingsTable(db: D1Database): Promise<void> {
  if (ensuredEmbeddingDbs.has(db)) return;
  await db
    .prepare(
      `create table if not exists memory_item_embeddings (
        item_id text primary key,
        user_id text not null,
        model text not null,
        vector_json text not null,
        updated_at integer not null
      )`,
    )
    .run();
  await db
    .prepare(
      'create index if not exists memory_item_embeddings_user_idx on memory_item_embeddings (user_id, updated_at desc)',
    )
    .run();
  ensuredEmbeddingDbs.add(db);
}

export function normalizeVector(raw: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i] ?? 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 1e-12) return raw.map(() => 0);
  // Round to 5 decimals to keep D1 JSON compact without losing cosine accuracy.
  return raw.map((v) => Math.round((v / norm) * 100_000) / 100_000);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom <= 1e-12) return 0;
  return Math.max(-1, Math.min(1, dot / denom));
}

export function hasEmbeddingProvider(config?: EmbeddingConfig): boolean {
  if (!config) return false;
  return Boolean(config.embedFn || config.geminiApiKey?.trim() || config.openaiApiKey?.trim());
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fetchImpl(url, init);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function embedText(
  text: string,
  config?: EmbeddingConfig,
  opts?: EmbedTextOptions,
): Promise<{ model: string; vector: number[] } | null> {
  const cleaned = text.trim();
  if (!cleaned || !config) return null;

  if (config.embedFn) {
    try {
      const res = await config.embedFn(cleaned);
      if (!res || !Array.isArray(res.vector) || res.vector.length === 0) return null;
      return { model: res.model, vector: normalizeVector(res.vector) };
    } catch {
      return null;
    }
  }

  const fetchImpl = config.fetchImpl ?? fetch;
  const dims = config.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  const taskType = opts?.taskType ?? 'RETRIEVAL_DOCUMENT';
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS;
  const wantGeminiFirst = opts?.preferredModel === DEFAULT_GEMINI_EMBEDDING_MODEL;
  const providerTag = wantGeminiFirst
    ? config.geminiApiKey?.trim()
      ? 'gemini'
      : config.openaiApiKey?.trim()
        ? 'openai'
        : ''
    : config.openaiApiKey?.trim()
      ? 'openai'
      : config.geminiApiKey?.trim()
        ? 'gemini'
        : '';
  const cacheKey = `${providerTag}:${dims}:${taskType}:${cleaned.slice(0, 1000)}`;
  if (!config.fetchImpl) {
    const cached = getCachedEmbedding(cacheKey);
    if (cached) return cached;
  }

  const tryOpenAi = async (): Promise<{ model: string; vector: number[] } | null> => {
    if (!config.openaiApiKey?.trim()) return null;
    try {
      const model = DEFAULT_OPENAI_EMBEDDING_MODEL;
      const res = await fetchWithTimeout(
        fetchImpl,
        `${OPENAI_API_BASE}/embeddings`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${config.openaiApiKey.trim()}`,
          },
          body: JSON.stringify({
            model,
            input: cleaned.slice(0, 1000),
            dimensions: dims,
          }),
        },
        timeoutMs,
      );
      if (res.ok) {
        const payload = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
        const values = payload.data?.[0]?.embedding;
        if (Array.isArray(values) && values.length > 0) {
          const result = { model, vector: normalizeVector(values) };
          if (!config.fetchImpl) setCachedEmbedding(cacheKey, result);
          return result;
        }
      }
    } catch {
      // Fall through to alternate provider or lexical-only.
    }
    return null;
  };

  const tryGemini = async (): Promise<{ model: string; vector: number[] } | null> => {
    if (!config.geminiApiKey?.trim()) return null;
    try {
      const model = DEFAULT_GEMINI_EMBEDDING_MODEL;
      const res = await fetchWithTimeout(
        fetchImpl,
        `${GEMINI_API_BASE}/models/${encodeURIComponent(model)}:embedContent`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': config.geminiApiKey.trim(),
          },
          body: JSON.stringify({
            model: `models/${model}`,
            content: { parts: [{ text: cleaned.slice(0, 1000) }] },
            taskType,
            outputDimensionality: dims,
          }),
        },
        timeoutMs,
      );
      if (res.ok) {
        const payload = (await res.json()) as { embedding?: { values?: number[] } };
        const values = payload.embedding?.values;
        if (Array.isArray(values) && values.length > 0) {
          const result = { model, vector: normalizeVector(values) };
          if (!config.fetchImpl) setCachedEmbedding(cacheKey, result);
          return result;
        }
      }
    } catch {
      // Fall through to alternate provider or lexical-only.
    }
    return null;
  };

  // Prefer OpenAI text-embedding-3-small ($0.02/1M vs Gemini $0.15/1M, 7.5x cheaper)
  // unless caller specifically asks to match legacy Gemini vectors.
  if (wantGeminiFirst) {
    return (await tryGemini()) ?? (await tryOpenAi());
  }
  return (await tryOpenAi()) ?? (await tryGemini());
}

export async function pruneOrphanedMemoryEmbeddings(db: D1Database, userId: string): Promise<number> {
  try {
    await ensureMemoryEmbeddingsTable(db);
    const res = await db
      .prepare(
        "delete from memory_item_embeddings where user_id = ? and item_id not in (select id from memory_items where user_id = ? and status = 'active')",
      )
      .bind(userId, userId)
      .run();
    return res.meta.changes ?? 0;
  } catch {
    return 0;
  }
}

export async function upsertMemoryEmbedding(
  db: D1Database,
  userId: string,
  itemId: string,
  model: string,
  vector: number[],
  now: number,
): Promise<void> {
  await ensureMemoryEmbeddingsTable(db);
  await db
    .prepare(
      'insert into memory_item_embeddings (item_id, user_id, model, vector_json, updated_at) ' +
        'values (?, ?, ?, ?, ?) ' +
        'on conflict (item_id) do update set model = excluded.model, vector_json = excluded.vector_json, updated_at = excluded.updated_at',
    )
    .bind(itemId, userId, model, JSON.stringify(vector), now)
    .run();
}

export async function deleteMemoryEmbedding(db: D1Database, userId: string, itemId: string): Promise<void> {
  try {
    await ensureMemoryEmbeddingsTable(db);
    await db
      .prepare('delete from memory_item_embeddings where item_id = ? and user_id = ?')
      .bind(itemId, userId)
      .run();
  } catch {
    // Non-fatal
  }
}

export async function loadActiveMemoryEmbeddings(
  db: D1Database,
  userId: string,
  limit = 250,
): Promise<Map<string, { model: string; vector: number[] }>> {
  const out = new Map<string, { model: string; vector: number[] }>();
  try {
    await ensureMemoryEmbeddingsTable(db);
    const { results } = await db
      .prepare(
        'select item_id, model, vector_json from memory_item_embeddings where user_id = ? order by updated_at desc limit ?',
      )
      .bind(userId, limit)
      .all<StoredEmbeddingRow>();
    for (const row of results ?? []) {
      try {
        const parsed = JSON.parse(row.vector_json) as unknown;
        if (Array.isArray(parsed) && parsed.length > 0) {
          out.set(row.item_id, { model: row.model, vector: parsed as number[] });
        }
      } catch {
        // Skip malformed vector
      }
    }
  } catch {
    // Graceful lexical fallback
  }
  return out;
}
