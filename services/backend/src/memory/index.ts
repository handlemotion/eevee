import type { MemoryStore } from '@granola/shared';
import type { BackendConfig } from '../config.js';
import { createEmbedder } from './embedder.js';
import { InMemoryMemoryStore } from './in-memory.js';
import { SqliteMemoryStore } from './sqlite.js';
import { SupabaseMemoryStore } from './supabase.js';

export interface MemoryStoreFactoryResult {
  store: MemoryStore;
  /** Non-fatal notes, e.g. why the SQLite driver fell back. */
  warnings: string[];
}

/**
 * One interface, two drivers. Callers only ever see `MemoryStore`.
 */
export async function createMemoryStore(config: BackendConfig): Promise<MemoryStoreFactoryResult> {
  const embedder = createEmbedder(config);
  const warnings: string[] = [];

  if (config.memory.driver === 'supabase') {
    const { supabaseUrl, supabaseKey } = config.memory;
    if (supabaseUrl === undefined || supabaseKey === undefined) {
      throw new Error(
        'GRANOLA_MEMORY_DRIVER=supabase requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. ' +
          'Set them in .env or switch back to GRANOLA_MEMORY_DRIVER=sqlite.',
      );
    }
    const store = new SupabaseMemoryStore({
      url: supabaseUrl,
      serviceRoleKey: supabaseKey,
      embedder,
    });
    await store.init();
    return { store, warnings };
  }

  const sqlite = new SqliteMemoryStore(config.memory.sqlitePath, embedder);
  try {
    await sqlite.init();
    return { store: sqlite, warnings };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warnings.push(
      `SQLite memory unavailable (${reason}). Falling back to in-memory storage, which does not persist. ` +
        'Node 22 needs --experimental-sqlite.',
    );
    const fallback = new InMemoryMemoryStore(embedder);
    await fallback.init();
    return { store: fallback, warnings };
  }
}

export { InMemoryMemoryStore, SqliteMemoryStore, SupabaseMemoryStore };
