import {
  HashEmbedder,
  cosineSimilarity,
  type Embedder,
  type MemoryKind,
  type MemoryQuery,
  type MemoryRecord,
  type MemorySearchHit,
  type MemoryStore,
  type NewMemoryRecord,
} from '@granola/shared';

/**
 * D1-backed memory, implementing the same MemoryStore interface as the SQLite
 * and Supabase/pgvector drivers, so callers never branch on the backend.
 *
 * Search is FTS5 keyword search over the memories text, kept in step by the
 * triggers in migrations/0003_memory_fts.sql. A local SQLite build without FTS5
 * degrades to LIKE rather than failing.
 *
 * Schema: migrations/0001_memory.sql, migrations/0003_memory_fts.sql.
 * TODO(scale): semantic recall goes to Cloudflare Vectorize behind the
 * VectorIndex interface; nothing here does vector search yet.
 */

export interface D1ResultLike<T> {
  results?: T[];
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ success?: boolean; meta?: { changes?: number } }>;
  /** D1's raw read, which the Drizzle adapter uses. */
  raw?(): Promise<unknown[][]>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

interface MemoryRow {
  id: string;
  kind: string;
  text: string;
  embedding: string;
  metadata: string;
  created_at: string;
  updated_at: string;
}

export class D1MemoryStore implements MemoryStore {
  readonly driver = 'd1' as const;

  constructor(
    private readonly db: D1DatabaseLike,
    private readonly embedder: Embedder = new HashEmbedder(768),
  ) {}

  async init(): Promise<void> {
    // Migrations are applied by `wrangler d1 migrations apply`, not at runtime.
    await this.db.prepare('select 1').first();
  }

  async save(input: NewMemoryRecord): Promise<MemoryRecord> {
    const now = new Date().toISOString();
    const [embedding] = await this.embedder.embed([input.text]);
    const record: MemoryRecord = {
      id: crypto.randomUUID(),
      kind: input.kind,
      text: input.text,
      metadata: input.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };
    await this.db
      .prepare(
        `insert into memories (id, kind, text, embedding, metadata, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        record.id,
        record.kind,
        record.text,
        JSON.stringify(embedding ?? []),
        JSON.stringify(record.metadata),
        record.createdAt,
        record.updatedAt,
      )
      .run();
    return record;
  }

  /**
   * Keyword search, ranked by FTS5's bm25.
   *
   * The embedding is still stored on save, so the rows are ready for Vectorize,
   * but no similarity is computed here: a Worker cannot score every row of a D1
   * table, and the previous version only ever looked at the newest 500.
   */
  async search(query: MemoryQuery): Promise<MemorySearchHit[]> {
    const limit = query.limit ?? 8;
    const minScore = query.minScore ?? 0;
    const match = ftsQuery(query.text);
    if (match === '') return [];

    let rows: Array<MemoryRow & { rank: number }>;
    try {
      const statement =
        query.kind === undefined
          ? this.db
              .prepare(
                `select m.*, bm25(memories_fts) as rank from memories_fts
                 join memories m on m.rowid = memories_fts.rowid
                 where memories_fts match ? order by rank limit ?`,
              )
              .bind(match, limit)
          : this.db
              .prepare(
                `select m.*, bm25(memories_fts) as rank from memories_fts
                 join memories m on m.rowid = memories_fts.rowid
                 where memories_fts match ? and m.kind = ? order by rank limit ?`,
              )
              .bind(match, query.kind, limit);
      const { results } = await statement.all<MemoryRow & { rank: number }>();
      rows = results ?? [];
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A SQLite build without FTS5, not a real failure: fall back to LIKE.
      if (!/no such table|no such module|unable to use function/i.test(message)) throw error;
      return this.likeSearch(query, limit, minScore);
    }

    return rows
      .map((row) => ({
        record: toRecord(row),
        // bm25 is negative and better when more negative; map it into (0, 1].
        score: 1 / (1 + Math.abs(row.rank)),
      }))
      .filter((hit) => hit.score >= minScore)
      .slice(0, limit);
  }

  /** The fallback when FTS5 is not compiled in. Substring match, no ranking. */
  private async likeSearch(query: MemoryQuery, limit: number, minScore: number): Promise<MemorySearchHit[]> {
    const terms = ftsTerms(query.text);
    if (terms.length === 0) return [];
    const where = terms.map(() => 'lower(text) like ?').join(' or ');
    const params = terms.map((term) => `%${term.toLowerCase()}%`);
    const statement =
      query.kind === undefined
        ? this.db.prepare(`select * from memories where ${where} order by updated_at desc limit ?`).bind(...params, limit)
        : this.db
            .prepare(`select * from memories where (${where}) and kind = ? order by updated_at desc limit ?`)
            .bind(...params, query.kind, limit);
    const { results } = await statement.all<MemoryRow>();
    return (results ?? [])
      .map((row) => ({ record: toRecord(row), score: minScore > 0 ? minScore : 0.5 }))
      .slice(0, limit);
  }

  async recent(limit: number): Promise<MemoryRecord[]> {
    const { results } = await this.db
      .prepare('select * from memories order by updated_at desc limit ?')
      .bind(limit)
      .all<MemoryRow>();
    return (results ?? []).map(toRecord);
  }

  async buildSessionContext(query: string, limit = 8): Promise<string> {
    const hits = await this.search({ text: query, limit });
    if (hits.length === 0) return '';
    return ['Known context about the user:', ...hits.map((hit) => `- [${hit.record.kind}] ${hit.record.text}`)].join(
      '\n',
    );
  }

  async close(): Promise<void> {
    // D1 has nothing to release.
  }
}

/** The words worth searching for, longest first, capped so a sentence stays cheap. */
export function ftsTerms(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((term) => term.length > 1)
    .slice(0, 12);
}

/** An FTS5 MATCH expression: quoted terms, OR-joined, so punctuation cannot break it. */
export function ftsQuery(text: string): string {
  const terms = ftsTerms(text);
  if (terms.length === 0) return '';
  return terms.map((term) => `"${term.replace(/"/g, '')}"`).join(' OR ');
}

function toRecord(row: MemoryRow): MemoryRecord {
  return {
    id: row.id,
    kind: row.kind as MemoryKind,
    text: row.text,
    metadata: safeParseObject(row.metadata),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseVector(raw: string): number[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((value): value is number => typeof value === 'number') : [];
  } catch {
    return [];
  }
}

function safeParseObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
