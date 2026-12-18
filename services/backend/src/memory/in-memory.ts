import { randomUUID } from 'node:crypto';
import type {
  Embedder,
  MemoryQuery,
  MemoryRecord,
  MemorySearchHit,
  MemoryStore,
  NewMemoryRecord,
} from '@granola/shared';
import { cosineSimilarity } from './embedder.js';

/**
 * Fallback driver. Keeps the service usable when `node:sqlite` is missing
 * (Node < 22.5) or a local database file cannot be opened. Nothing persists.
 */
export class InMemoryMemoryStore implements MemoryStore {
  readonly driver = 'sqlite' as const;

  private readonly records: Array<MemoryRecord & { embedding: number[] }> = [];

  constructor(private readonly embedder: Embedder) {}

  async init(): Promise<void> {}

  async save(input: NewMemoryRecord): Promise<MemoryRecord> {
    const [embedding] = await this.embedder.embed([input.text]);
    const now = new Date().toISOString();
    const record: MemoryRecord = {
      id: randomUUID(),
      kind: input.kind,
      text: input.text,
      metadata: input.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };
    this.records.push({ ...record, embedding: embedding ?? [] });
    return record;
  }

  async search(query: MemoryQuery): Promise<MemorySearchHit[]> {
    const [queryVector] = await this.embedder.embed([query.text]);
    const minScore = query.minScore ?? 0.15;
    return this.records
      .filter((record) => query.kind === undefined || record.kind === query.kind)
      .map((record) => ({
        record: stripEmbedding(record),
        score: cosineSimilarity(queryVector ?? [], record.embedding),
      }))
      .filter((hit) => hit.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, query.limit ?? 8);
  }

  async recent(limit: number): Promise<MemoryRecord[]> {
    return [...this.records]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map(stripEmbedding);
  }

  async buildSessionContext(query: string, limit = 8): Promise<string> {
    const hits = await this.search({ text: query, limit });
    if (hits.length === 0) return '';
    return ['Known context about the user:', ...hits.map((hit) => `- [${hit.record.kind}] ${hit.record.text}`)].join(
      '\n',
    );
  }

  async close(): Promise<void> {
    this.records.length = 0;
  }
}

function stripEmbedding(record: MemoryRecord & { embedding: number[] }): MemoryRecord {
  const { embedding: _embedding, ...rest } = record;
  return rest;
}
