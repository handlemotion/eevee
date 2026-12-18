import { randomUUID } from 'node:crypto';
import type {
  Embedder,
  MemoryKind,
  MemoryQuery,
  MemoryRecord,
  MemorySearchHit,
  MemoryStore,
  NewMemoryRecord,
} from '@granola/shared';

/**
 * Hosted driver: Supabase Postgres with pgvector.
 *
 * Talks to the Supabase REST API with fetch, so there is no `pg` dependency
 * and no connection pool to manage. Requires the schema in `sql/001_memory.sql`.
 *
 * TODO(credentials): SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set.
 * The service role key bypasses row-level security, so it belongs only on the
 * backend and never in the desktop client.
 */

interface SupabaseOptions {
  url: string;
  serviceRoleKey: string;
  embedder: Embedder;
  fetchImpl?: typeof fetch;
}

interface SupabaseMemoryRow {
  id: string;
  kind: string;
  text: string;
  metadata: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

export class SupabaseMemoryStore implements MemoryStore {
  readonly driver = 'supabase' as const;

  private readonly url: string;
  private readonly key: string;
  private readonly embedder: Embedder;
  private readonly fetchImpl: typeof fetch;

  constructor(options: SupabaseOptions) {
    this.url = options.url.replace(/\/+$/, '');
    this.key = options.serviceRoleKey;
    this.embedder = options.embedder;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async init(): Promise<void> {
    // Fail fast on bad credentials rather than at the first user turn.
    const response = await this.fetchImpl(`${this.url}/rest/v1/memories?select=id&limit=1`, {
      headers: this.headers(),
    });
    if (!response.ok) {
      throw new Error(
        `Supabase memory check failed (${response.status}). ` +
          'Confirm SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and that sql/001_memory.sql has been applied.',
      );
    }
  }

  private headers(): Record<string, string> {
    return {
      apikey: this.key,
      authorization: `Bearer ${this.key}`,
      'content-type': 'application/json',
    };
  }

  async save(input: NewMemoryRecord): Promise<MemoryRecord> {
    const [embedding] = await this.embedder.embed([input.text]);
    const now = new Date().toISOString();
    const row = {
      id: randomUUID(),
      kind: input.kind,
      text: input.text,
      embedding: embedding ?? [],
      metadata: input.metadata ?? {},
      created_at: now,
      updated_at: now,
    };

    const response = await this.fetchImpl(`${this.url}/rest/v1/memories`, {
      method: 'POST',
      headers: { ...this.headers(), prefer: 'return=representation' },
      body: JSON.stringify(row),
    });
    if (!response.ok) {
      throw new Error(`Supabase insert failed (${response.status}): ${await response.text()}`);
    }
    const [inserted] = (await response.json()) as SupabaseMemoryRow[];
    return toRecord(inserted ?? row);
  }

  async search(query: MemoryQuery): Promise<MemorySearchHit[]> {
    const [embedding] = await this.embedder.embed([query.text]);
    const response = await this.fetchImpl(`${this.url}/rest/v1/rpc/match_memories`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        query_embedding: embedding ?? [],
        match_count: query.limit ?? 8,
        min_similarity: query.minScore ?? 0.15,
        filter_kind: query.kind ?? null,
      }),
    });
    if (!response.ok) {
      throw new Error(`Supabase match_memories failed (${response.status}): ${await response.text()}`);
    }
    const rows = (await response.json()) as Array<SupabaseMemoryRow & { similarity: number }>;
    return rows.map((row) => ({ record: toRecord(row), score: row.similarity }));
  }

  async recent(limit: number): Promise<MemoryRecord[]> {
    const response = await this.fetchImpl(
      `${this.url}/rest/v1/memories?select=*&order=updated_at.desc&limit=${limit}`,
      { headers: this.headers() },
    );
    if (!response.ok) {
      throw new Error(`Supabase select failed (${response.status}): ${await response.text()}`);
    }
    const rows = (await response.json()) as SupabaseMemoryRow[];
    return rows.map(toRecord);
  }

  async buildSessionContext(query: string, limit = 8): Promise<string> {
    const hits = await this.search({ text: query, limit });
    if (hits.length === 0) return '';
    return ['Known context about the user:', ...hits.map((hit) => `- [${hit.record.kind}] ${hit.record.text}`)].join(
      '\n',
    );
  }

  async close(): Promise<void> {
    // fetch has nothing to release.
  }
}

function toRecord(row: SupabaseMemoryRow): MemoryRecord {
  return {
    id: row.id,
    kind: row.kind as MemoryKind,
    text: row.text,
    metadata: row.metadata ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
