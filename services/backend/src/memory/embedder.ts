import { HashEmbedder, cosineSimilarity, normalize, type Embedder } from '@granola/shared';
import type { BackendConfig } from '../config.js';

/**
 * Embedding factory for the local drivers. The implementation lives in
 * @granola/shared so the Worker uses exactly the same vectors.
 */
export { cosineSimilarity, normalize };

export function createEmbedder(config: BackendConfig): Embedder {
  // TODO(credentials): swap in a hosted embedding model when a key is present.
  return new HashEmbedder(config.memory.embeddingDimensions);
}
