import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  Embedder,
  MemoryKind,
  MemoryQuery,
  MemoryRecord,
  MemorySearchHit,
  MemoryStore,
  NewMemoryRecord,
} from '@granola/shared';
import { cosineSimilarity } from './embedder.js';

/**
 * Local SQLite driver.
 *
 * Uses the built-in `node:sqlite` module, so there is no native build step.
 * Node 22 needs --experimental-sqlite; Node 23+ does not. `createMemoryStore`
 * falls back to the in-memory driver when the module is unavailable.
 *
 * TODO(scale): similarity is computed in JS over candidate rows. For a large
 * memory, load the sqlite-vec extension and do the search in SQL.
 */

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  embedding TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memories_kind_idx ON memories (kind);
CREATE INDEX IF NOT EXISTS memories_updated_idx ON memories (updated_at DESC);
`;

export class SqliteMemoryStore implements MemoryStore {
  readonly driver = 'sqlite' as const;

  constructor(
    private readonly path: string,
    private readonly embedder: Embedder,
  ) {}

  private db: SqliteDatabase | undefined;

  async init(): Promise<void> {
    const moduleName = 'node:sqlite';
    const sqlite = (await import(moduleName)) as {
      DatabaseSync: new (path: string) => SqliteDatabase;
    };
    if (this.path !== ':memory:') {
      await mkdir(dirname(this.path), { recursive: true });
    }
    this.db = new sqlite.DatabaseSync(this.path);
    this.db.exec(SCHEMA);
  }

  private handle(): SqliteDatabase {
    if (this.db === undefined) throw new Error('SqliteMemoryStore.init() was not called');
    return this.db;
  }

  async save(input: NewMemoryRecord): Promise<MemoryRecord> {
    const now = new Date().toISOString();
    const [embedding] = await this.embedder.embed([input.text]);
    const record: MemoryRecord = {
      id: randomUUID(),
      kind: input.kind,
      text: input.text,
      metadata: input.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };
    this.handle()
      .prepare(
        `INSERT INTO memories (id, kind, text, embedding, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.kind,
        record.text,
        JSON.stringify(embedding ?? []),
        JSON.stringify(record.metadata),
        record.createdAt,
        record.updatedAt,
      );
    return record;
  }

  async search(query: MemoryQuery): Promise<MemorySearchHit[]> {
    const limit = query.limit ?? 8;
    const minScore = query.minScore ?? 0.15;
    const [queryVector] = await this.embedder.embed([query.text]);
    const rows = (
      query.kind === undefined
        ? this.handle().prepare('SELECT * FROM memories ORDER BY updated_at DESC LIMIT 500').all()
        : this.handle()
            .prepare('SELECT * FROM memories WHERE kind = ? ORDER BY updated_at DESC LIMIT 500')
            .all(query.kind)
    ) as MemoryRow[];

    const hits: MemorySearchHit[] = rows.map((row) => ({
      record: toRecord(row),
      score: cosineSimilarity(queryVector ?? [], parseVector(row.embedding)),
    }));

    return hits
      .filter((hit) => hit.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  async recent(limit: number): Promise<MemoryRecord[]> {
    const rows = this.handle()
      .prepare('SELECT * FROM memories ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as MemoryRow[];
    return rows.map(toRecord);
  }

  async buildSessionContext(query: string, limit = 8): Promise<string> {
    const hits = await this.search({ text: query, limit });
    if (hits.length === 0) return '';
    const lines = hits.map((hit) => `- [${hit.record.kind}] ${hit.record.text}`);
    return ['Known context about the user:', ...lines].join('\n');
  }

  async close(): Promise<void> {
    this.db?.close();
    this.db = undefined;
  }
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
