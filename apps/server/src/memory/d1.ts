import { HashEmbedder, type MemoryKind, type MemoryRecord } from '@eevee/shared';

export class D1MemoryStore {
  constructor(
    private readonly db: D1Database,
    private readonly userId: string,
    private readonly embedder: HashEmbedder,
  ) {}

  async save(input: { text: string; kind: MemoryKind; metadata?: Record<string, unknown> }): Promise<MemoryRecord> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const [embedding] = await this.embedder.embed([input.text]);
    const metadata = input.metadata ?? {};

    await this.db
      .prepare(
        'insert into memories (id, user_id, kind, text, embedding, metadata, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, this.userId, input.kind, input.text, JSON.stringify(embedding), JSON.stringify(metadata), now, now)
      .run();

    return {
      id,
      kind: input.kind,
      text: input.text,
      metadata,
      createdAt: now,
      updatedAt: now,
    };
  }

  async search(input: { text: string; kind?: MemoryKind; limit?: number }): Promise<Array<{ record: MemoryRecord; score: number }>> {
    const limit = Math.min(Math.max(input.limit ?? 8, 1), 50);
    const ftsQuery = input.text
      .trim()
      .split(/\s+/)
      .map((term) => term.replace(/[^a-zA-Z0-9_-]/g, ''))
      .filter(Boolean)
      .map((term) => `"${term}"*`)
      .join(' OR ');

    type Row = {
      id: string;
      kind: MemoryKind;
      text: string;
      metadata: string;
      created_at: string;
      updated_at: string;
      rank?: number;
    };

    let rows: Row[] = [];
    if (ftsQuery) {
      const sql = input.kind
        ? 'select m.id, m.kind, m.text, m.metadata, m.created_at, m.updated_at, bm25(memories_fts) as rank from memories_fts join memories m on m.rowid = memories_fts.rowid where memories_fts match ? and m.user_id = ? and m.kind = ? order by rank limit ?'
        : 'select m.id, m.kind, m.text, m.metadata, m.created_at, m.updated_at, bm25(memories_fts) as rank from memories_fts join memories m on m.rowid = memories_fts.rowid where memories_fts match ? and m.user_id = ? order by rank limit ?';
      const stmt = input.kind
        ? this.db.prepare(sql).bind(ftsQuery, this.userId, input.kind, limit)
        : this.db.prepare(sql).bind(ftsQuery, this.userId, limit);
      const res = await stmt.all<Row>().catch(() => ({ results: [] as Row[] }));
      rows = res.results;
    }

    if (rows.length === 0) {
      const sql = input.kind
        ? 'select id, kind, text, metadata, created_at, updated_at from memories where user_id = ? and kind = ? order by updated_at desc limit ?'
        : 'select id, kind, text, metadata, created_at, updated_at from memories where user_id = ? order by updated_at desc limit ?';
      const stmt = input.kind
        ? this.db.prepare(sql).bind(this.userId, input.kind, limit)
        : this.db.prepare(sql).bind(this.userId, limit);
      rows = (await stmt.all<Row>()).results;
    }

    return rows.map((r, i) => ({
      record: {
        id: r.id,
        kind: r.kind,
        text: r.text,
        metadata: JSON.parse(r.metadata || '{}') as Record<string, unknown>,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      },
      // SQLite FTS5 bm25() returns negative values where more negative = stronger match.
      score:
        r.rank !== undefined
          ? Math.max(0.1, Math.abs(r.rank) / (1 + Math.abs(r.rank)))
          : Math.max(0.1, 1 - i * 0.08),
    }));
  }

  async buildSessionContext(query: string, limit = 8): Promise<string> {
    const hits = await this.search({ text: query, limit });
    if (hits.length === 0) return '';
    return hits.map((h) => `[${h.record.kind}] ${h.record.text}`).join('\n');
  }
}
