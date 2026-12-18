import {
  CONFIRMATION_CLAIM_TIMEOUT_MS,
  buildConfirmationPrompt,
  type ConfirmationDecision,
  type ConfirmationPrompt,
  type ConfirmationRecord,
  type ConfirmationRequest,
  type ConfirmationStore,
  type IdempotencyClaim,
  type IdempotencyRecord,
  type NewConfirmationRequest,
} from '@granola/shared';

/**
 * The confirmation and idempotency state machine.
 *
 * Deliberately storage-agnostic: the Durable Object passes its own storage in,
 * and the tests pass an in-memory map. Every mutation runs through one promise
 * chain, and every state change is a conditional write that reports whether it
 * was the one that landed. That is what makes "a second approval of the same
 * confirmation is refused" true atomically, not just usually.
 *
 * An Allow claims the request rather than finishing it: the record stays
 * pending with a claimId while the action runs, and a claim that never
 * finishes becomes failed after CONFIRMATION_CLAIM_TIMEOUT_MS.
 */

export type GateErrorCode = 'not_found' | 'already_decided';

export class GateError extends Error {
  constructor(
    readonly code: GateErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'GateError';
  }
}

export interface StorageLike {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(options?: { prefix?: string }): Promise<Map<string, T>>;
}

interface MutationResult {
  /** 1 when this caller's write is the one that landed, 0 when the guard refused it. */
  changes: 0 | 1;
  record: ConfirmationRecord | undefined;
}

const CONFIRMATION_PREFIX = 'conf:';
const IDEMPOTENCY_PREFIX = 'idem:';
const TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000;

export class ConfirmationState implements ConfirmationStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: StorageLike,
    private readonly ttlSeconds: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Serializes every mutation behind the previous one. */
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.chain.then(operation, operation);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private key(id: string): string {
    return `${CONFIRMATION_PREFIX}${id}`;
  }

  private newClaimId(): string {
    const webcrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (webcrypto?.randomUUID === undefined) throw new Error('crypto.randomUUID is required for a claim id');
    return webcrypto.randomUUID();
  }

  /**
   * The conditional write: the guard decides whether this caller may apply the
   * change, and the read-back after the write reports whether it landed.
   */
  private async mutate(
    id: string,
    guard: (record: ConfirmationRecord) => boolean,
    apply: (record: ConfirmationRecord) => ConfirmationRecord,
  ): Promise<MutationResult> {
    const key = this.key(id);
    const current = await this.storage.get<ConfirmationRecord>(key);
    if (current === undefined || !guard(current)) return { changes: 0, record: current };
    const next = apply(current);
    await this.storage.put(key, next);
    const stored = await this.storage.get<ConfirmationRecord>(key);
    const applied = stored !== undefined && stored.claimId === next.claimId && stored.status === next.status;
    return { changes: applied ? 1 : 0, record: stored };
  }

  /** Fails a claim that has been running too long. */
  private async sweep(id: string): Promise<void> {
    const record = await this.storage.get<ConfirmationRecord>(this.key(id));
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

  /** Builds the request and the words a human approves, then stores it. */
  prompt(input: NewConfirmationRequest): Promise<ConfirmationPrompt> {
    return this.serialize(async () => {
      const built = buildConfirmationPrompt(input, this.ttlSeconds, new Date(this.now()));
      await this.storage.put<ConfirmationRecord>(this.key(built.request.id), {
        request: built.request,
        status: 'pending',
      });
      return built;
    });
  }

  create(request: ConfirmationRequest): Promise<ConfirmationRecord> {
    return this.serialize(async () => {
      const record: ConfirmationRecord = { request, status: 'pending' };
      await this.storage.put(this.key(request.id), record);
      return record;
    });
  }

  async get(id: string): Promise<ConfirmationRecord | undefined> {
    await this.sweep(id);
    return this.storage.get<ConfirmationRecord>(this.key(id));
  }

  decide(decision: ConfirmationDecision): Promise<ConfirmationRecord> {
    return this.serialize(async () => {
      await this.sweep(decision.confirmationId);
      const existing = await this.storage.get<ConfirmationRecord>(this.key(decision.confirmationId));
      if (existing === undefined) {
        throw new GateError('not_found', `No confirmation with id ${decision.confirmationId}`);
      }
      if (existing.status !== 'pending' || existing.claimedAt !== undefined) {
        // The atomic refusal: whoever got here second is told, not obeyed.
        throw new GateError(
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
            claimId: this.newClaimId(),
          }),
        );
        if (expired.record !== undefined) return expired.record;
        throw new GateError('already_decided', `Confirmation ${decision.confirmationId} expired`);
      }

      const result = await this.mutate(
        decision.confirmationId,
        (current) => current.status === 'pending' && current.claimedAt === undefined,
        (current) =>
          decision.status === 'approved'
            ? // An Allow claims the request; it stays pending until it is consumed.
              { ...current, decision, claimedAt: decidedAt, claimId: this.newClaimId() }
            : { ...current, status: 'denied', decision, claimedAt: decidedAt, claimId: this.newClaimId() },
      );

      if (result.changes !== 1 || result.record === undefined) {
        throw new GateError(
          'already_decided',
          `Confirmation ${decision.confirmationId} was answered by someone else`,
        );
      }
      return result.record;
    });
  }

  consume(id: string): Promise<boolean> {
    return this.serialize(async () => {
      await this.sweep(id);
      const record = await this.storage.get<ConfirmationRecord>(this.key(id));
      if (record === undefined || record.status !== 'pending' || record.claimId === undefined) return false;
      const result = await this.mutate(
        id,
        (current) => current.status === 'pending' && current.claimId === record.claimId,
        (current) => ({ ...current, status: 'consumed', consumedAt: new Date(this.now()).toISOString() }),
      );
      return result.changes === 1;
    });
  }

  fail(id: string, reason: string): Promise<boolean> {
    return this.serialize(async () => {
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
    const records = await this.storage.list<ConfirmationRecord>({ prefix: CONFIRMATION_PREFIX });
    const pending: ConfirmationRecord[] = [];
    for (const [key, record] of records) {
      const id = key.slice(CONFIRMATION_PREFIX.length);
      await this.sweep(id);
      const current = await this.storage.get<ConfirmationRecord>(key);
      if (current?.status === 'pending' && current.claimedAt === undefined) pending.push(current);
    }
    return pending;
  }

  prune(now: Date = new Date(this.now())): Promise<number> {
    return this.serialize(async () => {
      const records = await this.storage.list<ConfirmationRecord>({ prefix: CONFIRMATION_PREFIX });
      let removed = 0;
      for (const [key, record] of records) {
        const id = key.slice(CONFIRMATION_PREFIX.length);
        await this.sweep(id);
        const current = (await this.storage.get<ConfirmationRecord>(key)) ?? record;
        const isStalePending =
          current.status === 'pending' && Date.parse(current.request.expiresAt) <= now.getTime();
        if (isStalePending) {
          const result = await this.mutate(
            id,
            (candidate) => candidate.status === 'pending' && candidate.claimedAt === undefined,
            (candidate) => ({ ...candidate, status: 'expired' }),
          );
          if (result.changes === 1) removed += 1;
          continue;
        }
        const terminal =
          current.status === 'consumed' ||
          current.status === 'denied' ||
          current.status === 'expired' ||
          current.status === 'failed';
        const ageMs = now.getTime() - Date.parse(current.request.createdAt);
        if (terminal && ageMs > TERMINAL_RETENTION_MS) {
          await this.storage.delete(key);
          removed += 1;
        }
      }
      return removed;
    });
  }

  // --- Idempotency ---------------------------------------------------------
  // Same storage, same mutex, same object. `getRecord` is named separately
  // because ConfirmationStore.get already means "get a confirmation".

  async getRecord(key: string): Promise<IdempotencyRecord | undefined> {
    return this.storage.get<IdempotencyRecord>(`${IDEMPOTENCY_PREFIX}${key}`);
  }

  claim(key: string, toolName: string): Promise<IdempotencyClaim> {
    return this.serialize(async () => {
      const storageKey = `${IDEMPOTENCY_PREFIX}${key}`;
      const existing = await this.storage.get<IdempotencyRecord>(storageKey);
      const nowIso = new Date(this.now()).toISOString();

      if (existing !== undefined) {
        if (existing.status === 'completed') return { outcome: 'completed', record: existing };
        if (existing.status === 'in_flight') return { outcome: 'in_flight', record: existing };
        const retried: IdempotencyRecord = { ...existing, status: 'in_flight', updatedAt: nowIso };
        await this.storage.put(storageKey, retried);
        return { outcome: 'claimed', record: retried };
      }

      const record: IdempotencyRecord = {
        key,
        toolName,
        status: 'in_flight',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await this.storage.put(storageKey, record);
      return { outcome: 'claimed', record };
    });
  }

  complete(key: string, result: unknown): Promise<void> {
    return this.serialize(async () => {
      const storageKey = `${IDEMPOTENCY_PREFIX}${key}`;
      const existing = await this.storage.get<IdempotencyRecord>(storageKey);
      if (existing === undefined) throw new GateError('not_found', `Unknown idempotency key ${key}`);
      const resultJson = JSON.stringify(result ?? null);
      await this.storage.put<IdempotencyRecord>(storageKey, {
        ...existing,
        status: 'completed',
        resultJson,
        updatedAt: new Date(this.now()).toISOString(),
      });
    });
  }

  /** `fail` already means "fail a confirmation"; this is the idempotency side. */
  failRecord(key: string, reason: string): Promise<void> {
    return this.serialize(async () => {
      const storageKey = `${IDEMPOTENCY_PREFIX}${key}`;
      const existing = await this.storage.get<IdempotencyRecord>(storageKey);
      if (existing === undefined) return;
      await this.storage.put<IdempotencyRecord>(storageKey, {
        ...existing,
        status: 'failed',
        resultJson: JSON.stringify({ error: reason }),
        updatedAt: new Date(this.now()).toISOString(),
      });
    });
  }
}
