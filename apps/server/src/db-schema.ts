import type { D1Database } from '@cloudflare/workers-types';

/**
 * Ensures each `[column, definition]` exists on `table` in D1 without running
 * `ALTER TABLE ... ADD COLUMN` when the column is already present.
 *
 * Blindly running `ALTER TABLE ... ADD COLUMN` and swallowing the resulting
 * `duplicate column name` error in JS still emits an ERROR `d1_run` span in
 * Cloudflare Workers Observability on every cold start.
 */
export async function ensureD1Columns(
  db: D1Database,
  table: string,
  columns: ReadonlyArray<readonly [name: string, definition: string]>,
): Promise<void> {
  const { results } = await db.prepare(`pragma table_info(${table})`).all<{ name: string }>();
  const existing = new Set((results ?? []).map((row) => row.name));
  for (const [name, definition] of columns) {
    if (existing.has(name)) continue;
    await db
      .prepare(`alter table ${table} add column ${name} ${definition}`)
      .run()
      .catch(() => {});
  }
}
