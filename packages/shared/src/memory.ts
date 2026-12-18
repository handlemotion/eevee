/**
 * The one memory interface every driver implements.
 *
 * SQLite is the local default. Supabase with pgvector is the hosted option.
 * Callers never branch on the driver.
 */

export type MemoryKind = 'preference' | 'active_task' | 'conversation_summary' | 'fact';

export interface MemoryRecord {
  id: string;
  kind: MemoryKind;
  text: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface NewMemoryRecord {
  kind: MemoryKind;
  text: string;
  metadata?: Record<string, unknown>;
}

export interface MemoryQuery {
  text: string;
  kind?: MemoryKind;
  limit?: number;
  minScore?: number;
}

export interface MemorySearchHit {
  record: MemoryRecord;
  score: number;
}

export interface MemoryStore {
  readonly driver: 'sqlite' | 'supabase' | 'd1';
  init(): Promise<void>;
  save(input: NewMemoryRecord): Promise<MemoryRecord>;
  search(query: MemoryQuery): Promise<MemorySearchHit[]>;
  recent(limit: number): Promise<MemoryRecord[]>;
  /**
   * Renders context for a session start. Fed to the live session with
   * input_mode: "silent" so it is absorbed rather than announced.
   */
  buildSessionContext(query: string, limit?: number): Promise<string>;
  close(): Promise<void>;
}

/**
 * Semantic recall, behind an interface so the driver can change.
 *
 * TODO(scale): Cloudflare Vectorize is the intended implementation on the
 * cloud side. Nothing implements this yet: the D1 store answers from FTS5
 * keyword search, and a Worker cannot do vector search over a D1 table at any
 * real size. When Vectorize is wired, the D1 store takes a VectorIndex and
 * blends its hits with the keyword ones; the rows stay in D1 either way.
 */
export interface VectorIndex {
  readonly driver: 'vectorize';
  upsert(records: Array<{ id: string; vector: number[]; metadata?: Record<string, unknown> }>): Promise<void>;
  remove(ids: string[]): Promise<void>;
  query(vector: number[], limit: number): Promise<Array<{ id: string; score: number }>>;
}

export interface Embedder {
  readonly model: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
}
