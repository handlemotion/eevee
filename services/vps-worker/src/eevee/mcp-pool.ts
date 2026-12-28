/**
 * Warm local stdio MCP connection pool for Eevee's persistent Fly/VPS worker.
 *
 * Spawning `@playwright/mcp` + `cua-driver mcp` cold on every task or resume costs
 * ~2–4 seconds per task. Local stdio MCP servers (`browser` attached to Chrome CDP and
 * `computer` attached to DISPLAY=:99) are safe to keep warm across sequential tasks and
 * task resumes on the same worker:
 * - Checked-out entries are exclusively owned by one active task (concurrent tasks get
 *   their own fresh process automatically).
 * - If a pooled client errors on transport, it is marked unhealthy and closed instead of
 *   returned to the pool.
 * - `closeWarmMcpPool()` cleanly terminates all idle processes on worker shutdown.
 */

import type { MCPClient } from '@ai-sdk/mcp';
import type { ToolSet } from 'ai';

export interface PooledMcpEntry {
  key: string;
  client: MCPClient;
  tools: ToolSet;
  healthy: boolean;
  lastUsedAt: number;
}

export interface PooledMcpLease {
  entry: PooledMcpEntry;
  release: (healthy?: boolean) => Promise<void>;
}

const DEFAULT_IDLE_TTL_MS = 10 * 60_000;
const MAX_IDLE_PER_KEY = 2;

export class WarmMcpPool {
  private readonly idleByKey = new Map<string, PooledMcpEntry[]>();
  private readonly inflightPrewarm = new Map<string, Promise<PooledMcpEntry | null>>();
  private readonly idleTtlMs: number;

  constructor(opts: { idleTtlMs?: number } = {}) {
    this.idleTtlMs = opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  }

  get idleCount(): number {
    let total = 0;
    for (const list of this.idleByKey.values()) total += list.length;
    return total;
  }

  /**
   * Starts warming a local stdio MCP server in the background (e.g. during worker boot).
   * If a task calls `acquire()` for the same key while warming is in flight, it awaits
   * the same spawn instead of starting a duplicate process.
   */
  prewarm(
    key: string,
    factory: () => Promise<{ client: MCPClient; tools: ToolSet }>,
  ): Promise<void> {
    if ((this.idleByKey.get(key)?.length ?? 0) > 0 || this.inflightPrewarm.has(key)) {
      return Promise.resolve();
    }
    const p = factory()
      .then((created): PooledMcpEntry => ({
        key,
        client: created.client,
        tools: created.tools,
        healthy: true,
        lastUsedAt: Date.now(),
      }))
      .catch(() => null);
    this.inflightPrewarm.set(key, p);
    return p.then((entry) => {
      // Only park in idle pool if nobody claimed it directly from `inflightPrewarm`.
      if (this.inflightPrewarm.get(key) === p) {
        this.inflightPrewarm.delete(key);
        if (entry) {
          const bucket = this.idleByKey.get(key) ?? [];
          if (bucket.length < MAX_IDLE_PER_KEY) {
            bucket.push(entry);
            this.idleByKey.set(key, bucket);
          } else {
            void entry.client.close().catch(() => {});
          }
        }
      }
    });
  }

  /**
   * Acquires an idle warm MCP client for `key`, or awaits an in-flight prewarm, or invokes
   * `factory()` to connect a new one. Caller must invoke `lease.release(healthy)` when done.
   */
  async acquire(
    key: string,
    factory: () => Promise<{ client: MCPClient; tools: ToolSet }>,
  ): Promise<PooledMcpLease> {
    const now = Date.now();
    const bucket = this.idleByKey.get(key);
    if (bucket && bucket.length > 0) {
      while (bucket.length > 0) {
        const candidate = bucket.pop()!;
        if (candidate.healthy && now - candidate.lastUsedAt <= this.idleTtlMs) {
          return this.wrapLease(candidate);
        }
        await candidate.client.close().catch(() => {});
      }
      if (bucket.length === 0) this.idleByKey.delete(key);
    }

    const inflight = this.inflightPrewarm.get(key);
    if (inflight) {
      this.inflightPrewarm.delete(key);
      const warmed = await inflight;
      if (warmed && warmed.healthy) {
        return this.wrapLease(warmed);
      }
    }

    const created = await factory();
    const entry: PooledMcpEntry = {
      key,
      client: created.client,
      tools: created.tools,
      healthy: true,
      lastUsedAt: Date.now(),
    };
    return this.wrapLease(entry);
  }

  private wrapLease(entry: PooledMcpEntry): PooledMcpLease {
    let released = false;
    return {
      entry,
      release: async (healthy = entry.healthy) => {
        if (released) return;
        released = true;
        entry.healthy = healthy;
        if (!healthy) {
          await entry.client.close().catch(() => {});
          return;
        }
        entry.lastUsedAt = Date.now();
        const bucket = this.idleByKey.get(entry.key) ?? [];
        if (bucket.length >= MAX_IDLE_PER_KEY) {
          await entry.client.close().catch(() => {});
          return;
        }
        bucket.push(entry);
        this.idleByKey.set(entry.key, bucket);
      },
    };
  }

  /** Closes and removes all idle pooled MCP clients (called on worker shutdown). */
  async closeAll(): Promise<void> {
    const entries: PooledMcpEntry[] = [];
    for (const bucket of this.idleByKey.values()) {
      entries.push(...bucket);
    }
    this.idleByKey.clear();
    await Promise.allSettled(entries.map((e) => e.client.close()));
  }
}

/** Shared process-wide warm pool used by `runEeveeTask` and drained by `VpsCloudWorker.stop()`. */
export const globalWarmMcpPool = new WarmMcpPool();

export async function closeWarmMcpPool(): Promise<void> {
  await globalWarmMcpPool.closeAll();
}
