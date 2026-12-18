import type { VectorIndex } from '@granola/shared';

/**
 * Semantic recall is not wired yet, on purpose.
 *
 * TODO(scale): Cloudflare Vectorize. Create an index, bind it as
 * `VECTORIZE` in wrangler.toml, implement this interface over
 * `index.upsert` / `index.query`, and have D1MemoryStore blend its hits with
 * the FTS5 keyword hits. Do not add Vectorize until the keyword path is proven:
 * every row would need an embedding call, and the embedding of a memory is
 * worth nothing until there is something to search it with.
 *
 * Until then this throws instead of pretending to answer, so a caller that
 * reaches for semantic search gets a clear error rather than empty results.
 */

export class VectorIndexNotConfiguredError extends Error {
  readonly code = 'vector_index_not_configured';

  constructor() {
    super(
      'Semantic memory is not configured on this Worker. Keyword search (FTS5) is what answers today; ' +
        'the vector path is a stub for Cloudflare Vectorize.',
    );
    this.name = 'VectorIndexNotConfiguredError';
  }
}

export const vectorIndexStub: VectorIndex = {
  driver: 'vectorize',
  async upsert() {
    throw new VectorIndexNotConfiguredError();
  },
  async remove() {
    throw new VectorIndexNotConfiguredError();
  },
  async query() {
    throw new VectorIndexNotConfiguredError();
  },
};
