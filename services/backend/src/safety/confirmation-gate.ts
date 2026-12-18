import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CONFIRMATION_CLAIM_TIMEOUT_MS,
  buildConfirmationPrompt,
  type ConfirmationDecision,
  type ConfirmationPrompt,
  type ConfirmationRecord,
  type ConfirmationRequest,
  type ConfirmationStore,
  type NewConfirmationRequest,
} from '@granola/shared';

export type { ConfirmationPrompt, NewConfirmationRequest };

/**
 * The BLOCKING confirmation gate.
 *
 * Nothing irreversible runs on the strength of the model's own intent. A tool
 * declares what it is about to do, the gate mints a request with an
 * idempotency key, a human approves or denies, and only then can the action be
 * claimed and executed.
 *
 * An Allow does not finish the request. It claims it: the record stays
 * `pending` with a `claimId` while the action runs, and only the claim that won
 * can consume it. A claim that never finishes becomes `failed` after
 * CONFIRMATION_CLAIM_TIMEOUT_MS, so a crash cannot leave a request pending
 * forever. Every state change is a conditional write: it applies only if the
 * record is still in the expected state, and reports how many records it
 * changed, so a second answer is refused rather than obeyed.
 */

export type ConfirmationErrorCode = 'not_found' | 'already_decided' | 'not_approved' | 'expired';

export class ConfirmationError extends Error {
  constructor(
    readonly code: ConfirmationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ConfirmationError';
  }
}

interface MutationResult {
  /** 1 when this caller's write is the one that landed, 0 when the guard refused it. */
  changes: 0 | 1;
  record: ConfirmationRecord | undefined;
}

export class ConfirmationGate implements ConfirmationStore {
  private readonly file: string;
  private records = new Map<string, ConfirmationRecord>();
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly stateDir: string,
    private readonly ttlSeconds: number,
    private readonly now: () => number = Date.now,
  ) {
    this.file = join(stateDir, 'confirmations.json');
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    await mkdir(this.stateDir, { recursive: true });
    try {
      const raw = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw) as ConfirmationRecord[];
      for (const record of parsed) this.records.set(record.request.id, record);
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

  /** Every mutation runs after the previous one, so guards are evaluated in order. */
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.chain.then(operation, operation);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * The conditional write. `guard` decides whether this caller may apply the
   * change; the read-back after the write is what makes "exactly one record
   * changed" observable rather than assumed.
   */
  private async mutate(
    id: string,
    guard: (record: ConfirmationRecord) => boolean,
    apply: (record: ConfirmationRecord) => ConfirmationRecord,
  ): Promise<MutationResult> {
    await this.load();
    const current = this.records.get(id);
    if (current === undefined || !guard(current)) return { changes: 0, record: current };
    const next = apply(current);
    this.records.set(id, next);
    await this.persist();
    const stored = this.records.get(id);
    return { changes: stored === next ? 1 : 0, record: stored };
  }

  /** Fails a claim that has been running too long. */
  private async sweep(id: string): Promise<void> {
    const record = this.records.get(id);
    if (record === undefined || record.status !== 'pending' || record.claimedAt === undefined) return;
    if (Date.parse(record.claimedAt) > this.now() - CONFIRMATION_CLAIM_TIMEOUT_MS) return;
    await this.mutate(
      id,
      (current) => current.status === 'pending' && current.claimId === record.claimId,
      (current) => ({
        ...current,
        status: 'failed',
        failureReason: `The approved action did not finish within ${Math.round(CONFIRMATION_CLAIM_TIMEOUT_MS / 1000)}s.`,
      }),
    );
  }

  private async sweepAll(): Promise<void> {
    for (const id of [...this.records.keys()]) await this.sweep(id);
  }

  /** Builds the request plus the words the assistant should say. */
  buildPrompt(input: NewConfirmationRequest): ConfirmationPrompt {
    return buildConfirmationPrompt(input, this.ttlSeconds, new Date(this.now()), () => `conf_${randomUUID()}`);
  }

  async create(request: ConfirmationRequest): Promise<ConfirmationRecord> {
    return this.serialize(async () => {
      await this.load();
      const record: ConfirmationRecord = { request, status: 'pending' };
      this.records.set(request.id, record);
      await this.persist();
      return record;
    });
  }

  async get(id: string): Promise<ConfirmationRecord | undefined> {
    return this.serialize(async () => {
      await this.load();
      await this.sweep(id);
      return this.records.get(id);
    });
  }

  async decide(decision: ConfirmationDecision): Promise<ConfirmationRecord> {
    return this.serialize(async () => {
      await this.load();
      await this.sweep(decision.confirmationId);

      const existing = this.records.get(decision.confirmationId);
      if (existing === undefined) {
        throw new ConfirmationError('not_found', `No confirmation with id ${decision.confirmationId}`);
      }
      if (existing.status !== 'pending' || existing.claimedAt !== undefined) {
        // The atomic refusal: whoever got here second is told, not obeyed.
        throw new ConfirmationError(
          'already_decided',
          `Confirmation ${decision.confirmationId} is already ${existing.claimedAt === undefined ? existing.status : 'claimed'}`,
        );
      }

      const decidedAt = new Date(this.now()).toISOString();

      if (Date.parse(existing.request.expiresAt) <= this.now()) {
        const expired = await this.mutate(
          decision.confirmationId,
          (current) => current.status === 'pending' && current.claimedAt === undefined,
          (current) => ({
            ...current,
            status: 'expired',
            decision: { ...decision, status: 'expired', decidedAt },
            claimedAt: decidedAt,
            claimId: randomUUID(),
          }),
        );
        if (expired.record !== undefined) return expired.record;
        throw new ConfirmationError('expired', `Confirmation ${decision.confirmationId} expired`);
      }

      const result = await this.mutate(
        decision.confirmationId,
        (current) => current.status === 'pending' && current.claimedAt === undefined,
        (current) =>
          decision.status === 'approved'
            ? // An Allow claims the request; it stays pending until it is consumed.
              { ...current, decision, claimedAt: decidedAt, claimId: randomUUID() }
            : { ...current, status: 'denied', decision, claimedAt: decidedAt, claimId: randomUUID() },
      );

      if (result.changes !== 1 || result.record === undefined) {
        throw new ConfirmationError(
          'already_decided',
          `Confirmation ${decision.confirmationId} was answered by someone else`,
        );
      }
      return result.record;
    });
  }

  async consume(id: string): Promise<boolean> {
    return this.serialize(async () => {
      await this.load();
      await this.sweep(id);
      const record = this.records.get(id);
      if (record === undefined || record.status !== 'pending' || record.claimId === undefined) return false;

      const result = await this.mutate(
        id,
        (current) => current.status === 'pending' && current.claimId === record.claimId,
        (current) => ({ ...current, status: 'consumed', consumedAt: new Date(this.now()).toISOString() }),
      );
      return result.changes === 1;
    });
  }

  async fail(id: string, reason: string): Promise<boolean> {
    return this.serialize(async () => {
      await this.load();
      // A claimed request that never ran, or one that ran and failed: both end
      // as failed with a reason, never as a silent success.
      const result = await this.mutate(
        id,
        (current) =>
          (current.status === 'pending' && current.claimedAt !== undefined) || current.status === 'consumed',
        (current) => ({ ...current, status: 'failed', failureReason: reason }),
      );
      return result.changes === 1;
    });
  }

  /** Requests a human still has to answer: claimed ones are already running. */
  async listPending(): Promise<ConfirmationRecord[]> {
    return this.serialize(async () => {
      await this.load();
      await this.sweepAll();
      return [...this.records.values()].filter(
        (record) => record.status === 'pending' && record.claimedAt === undefined,
      );
    });
  }

  async prune(now: Date = new Date(this.now())): Promise<number> {
    return this.serialize(async () => {
      await this.load();
      await this.sweepAll();
      let removed = 0;
      for (const [id, record] of [...this.records.entries()]) {
        const isStalePending =
          record.status === 'pending' && Date.parse(record.request.expiresAt) <= now.getTime();
        if (isStalePending) {
          const result = await this.mutate(
            id,
            (current) => current.status === 'pending' && current.claimedAt === undefined,
            (current) => ({ ...current, status: 'expired' }),
          );
          if (result.changes === 1) removed += 1;
          continue;
        }
        const terminal =
          record.status === 'consumed' ||
          record.status === 'denied' ||
          record.status === 'expired' ||
          record.status === 'failed';
        const ageMs = now.getTime() - Date.parse(record.request.createdAt);
        if (terminal && ageMs > 24 * 60 * 60 * 1000) {
          this.records.delete(id);
          removed += 1;
        }
      }
      if (removed > 0) await this.persist();
      return removed;
    });
  }
}
