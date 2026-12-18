import type { StorageLike } from '../../src/safety/confirmation-state.js';

/** In-memory stand-in for a Durable Object's storage. */
export function createMemoryStorage(): StorageLike & { size(): number } {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string): Promise<T | undefined> {
      return map.get(key) as T | undefined;
    },
    async put<T>(key: string, value: T): Promise<void> {
      map.set(key, value);
    },
    async delete(key: string): Promise<boolean> {
      return map.delete(key);
    },
    async list<T>(options?: { prefix?: string }): Promise<Map<string, T>> {
      const out = new Map<string, T>();
      for (const [key, value] of map) {
        if (options?.prefix === undefined || key.startsWith(options.prefix)) out.set(key, value as T);
      }
      return out;
    },
    size(): number {
      return map.size;
    },
  };
}
