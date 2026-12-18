import { DatabaseSync } from 'node:sqlite';
import type { D1DatabaseLike, D1PreparedStatementLike, D1ResultLike } from '../../src/memory/d1.js';

/**
 * A D1 stand-in for tests: the real SQL, run on Node's built-in SQLite.
 *
 * This is why the adapter test is worth having. It executes the same statements
 * the Worker sends, so a typo in the migration or a bad column name fails the
 * test instead of failing in production.
 */

interface StatementSync {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number };
  columns(): Array<{ name: string }>;
}

export interface TestD1 extends D1DatabaseLike {
  exec(sql: string): void;
  close(): void;
}

export function createTestD1(): TestD1 {
  const db = new DatabaseSync(':memory:');
  return {
    prepare(query: string): D1PreparedStatementLike {
      return wrap(db.prepare(query) as unknown as StatementSync, []);
    },
    exec(sql: string): void {
      db.exec(sql);
    },
    close(): void {
      db.close();
    },
  };
}

function wrap(statement: StatementSync, params: unknown[]): D1PreparedStatementLike {
  return {
    bind(...values: unknown[]): D1PreparedStatementLike {
      return wrap(statement, values);
    },
    async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
      return { results: statement.all(...params) as T[] };
    },
    async first<T = Record<string, unknown>>(): Promise<T | null> {
      const row = statement.get(...params);
      return (row as T | undefined) ?? null;
    },
    async run(): Promise<{ success: boolean; meta: { changes: number } }> {
      const result = statement.run(...params);
      return { success: true, meta: { changes: result.changes } };
    },
    /**
     * D1's `raw()`: rows as arrays of values, in column order. Drizzle's D1
     * session reads through this, so the shim has to provide it.
     */
    async raw(): Promise<unknown[][]> {
      const names = statement.columns().map((column) => column.name);
      const rows = statement.all(...params) as Array<Record<string, unknown>>;
      return rows.map((row) => names.map((name) => row[name]));
    },
  };
}
