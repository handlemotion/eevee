import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  IdempotencyClaim,
  IdempotencyRecord,
  IdempotencyStore,
} from '@granola/shared';

/**
 * File-backed idempotency store.
 *
 * One record per action key. `claim` is the only path to execution, so two
 * concurrent approvals of the same action cannot both run it.
 */
export class FileIdempotencyStore implements IdempotencyStore {
  private readonly file: string;
  private records = new Map<string, IdempotencyRecord>();
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly stateDir: string) {
    this.file = join(stateDir, 'idempotency.json');
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    await mkdir(this.stateDir, { recursive: true });
    try {
      const raw = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw) as IdempotencyRecord[];
      for (const record of parsed) this.records.set(record.key, record);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    const payload = JSON.stringify([...this.records.values()], null, 2);
    const tmp = `${this.file}.tmp`;
    this.writeChain = this.writeChain.then(async () => {
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, this.file);
    });
    await this.writeChain;
  }

  async get(key: string): Promise<IdempotencyRecord | undefined> {
    await this.load();
    return this.records.get(key);
  }

  async claim(key: string, toolName: string): Promise<IdempotencyClaim> {
    await this.load();
    const existing = this.records.get(key);
    const now = new Date().toISOString();

    if (existing !== undefined) {
      if (existing.status === 'completed') return { outcome: 'completed', record: existing };
      if (existing.status === 'in_flight') return { outcome: 'in_flight', record: existing };
      // A failed attempt may be retried, but only by taking the key again.
      const retried: IdempotencyRecord = { ...existing, status: 'in_flight', updatedAt: now };
      this.records.set(key, retried);
      await this.persist();
      return { outcome: 'claimed', record: retried };
    }

    const record: IdempotencyRecord = {
      key,
      toolName,
      status: 'in_flight',
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(key, record);
    await this.persist();
    return { outcome: 'claimed', record };
  }

  async complete(key: string, result: unknown): Promise<void> {
    await this.load();
    const existing = this.records.get(key);
    if (existing === undefined) throw new Error(`Cannot complete unknown idempotency key ${key}`);
    const resultJson = JSON.stringify(result ?? null);
    this.records.set(key, {
      ...existing,
      status: 'completed',
      resultJson,
      resultDigest: digest(resultJson),
      updatedAt: new Date().toISOString(),
    });
    await this.persist();
  }

  async fail(key: string, reason: string): Promise<void> {
    await this.load();
    const existing = this.records.get(key);
    if (existing === undefined) return;
    this.records.set(key, {
      ...existing,
      status: 'failed',
      resultJson: JSON.stringify({ error: reason }),
      resultDigest: digest(reason),
      updatedAt: new Date().toISOString(),
    });
    await this.persist();
  }
}

function digest(input: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}
