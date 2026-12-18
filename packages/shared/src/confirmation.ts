/**
 * The confirmation contract shared by the backend gate and the desktop client.
 *
 * Every irreversible action produces a ConfirmationRequest. Nothing executes
 * until the request is approved, and execution is claimed with the request's
 * idempotency key so a double tap, a retry, or a reconnect cannot charge twice.
 */

export type ConfirmationActionKind =
  | 'purchase'
  | 'booking'
  | 'send_email'
  | 'send_message'
  | 'shell_command'
  | 'file_write'
  | 'other';

export interface MoneyAmount {
  /** Minor units (cents) so no float ever touches a price. */
  amountMinor: number;
  /** ISO 4217 code, e.g. EUR. */
  currency: string;
}

export interface ConfirmationRequest {
  id: string;
  /** Stable hash of the action. Reusing it must not repeat the side effect. */
  idempotencyKey: string;
  toolName: string;
  actionKind: ConfirmationActionKind;
  /** One sentence, spoken aloud. Says the action and the amount. */
  summary: string;
  /** Notification body: merchant, recipient, item, total breakdown. */
  details: string;
  amount?: MoneyAmount;
  /** Merchant, recipient address, file path, or command being run. */
  target?: string;
  /** ISO timestamp. After this the request can no longer be approved. */
  expiresAt: string;
  createdAt: string;
  sessionId?: string;
}

/**
 * A request is `pending` until a human answers. An Allow stays `pending` while
 * the action runs, carrying `claimedAt`/`claimId`, and only then becomes
 * `consumed`. A claim that never finishes becomes `failed`, never a pending
 * request nobody can act on.
 */
export type ConfirmationStatus = 'pending' | 'denied' | 'expired' | 'consumed' | 'failed';

/**
 * How long an Allow may take to run before it counts as failed. Matches the
 * vault gate in dorks: a worker that died mid-execution leaves a request that
 * reports failed instead of sitting pending forever.
 */
export const CONFIRMATION_CLAIM_TIMEOUT_MS = 60_000;

/** Where the human said yes or no. */
export type ConfirmationChannel = 'spoken' | 'notification' | 'api';

export interface ConfirmationDecision {
  confirmationId: string;
  status: 'approved' | 'denied' | 'expired';
  decidedAt: string;
  channel: ConfirmationChannel;
  /** Optional verbatim phrase the user said, for the audit trail. */
  spokenPhrase?: string;
}

export interface ConfirmationRecord {
  request: ConfirmationRequest;
  status: ConfirmationStatus;
  decision?: ConfirmationDecision;
  /** When a human answered Allow. The request stays pending while it runs. */
  claimedAt?: string;
  /**
   * Identifies the one claim that won. A conditional write stores this stamp
   * and reads it back, so exactly one caller can own an approval.
   */
  claimId?: string;
  /** Set when the approved action finished. */
  consumedAt?: string;
  /** Why a claimed action failed, or why it was abandoned. */
  failureReason?: string;
}

/** Everything the caller supplies; the gate owns id, createdAt and expiresAt. */
export type NewConfirmationRequest = Omit<ConfirmationRequest, 'id' | 'createdAt' | 'expiresAt'>;

export interface ConfirmationPrompt {
  request: ConfirmationRequest;
  /** The sentence the assistant reads out before waiting for a yes. */
  spoken: string;
  notification: { title: string; body: string };
}

/**
 * One prompt builder for every gate implementation, so the words a human
 * approves are identical whether the gate runs locally or in a Durable Object.
 */
export function buildConfirmationPrompt(
  input: NewConfirmationRequest,
  ttlSeconds: number,
  now: Date = new Date(),
  idFactory: () => string = defaultIdFactory,
): ConfirmationPrompt {
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  const request: ConfirmationRequest = {
    ...input,
    id: idFactory(),
    createdAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
  return {
    request,
    spoken: `${ensureSentence(input.summary)} Should I go ahead?`,
    notification: {
      title: input.summary,
      body: `${input.details}\n\nExpires in ${Math.round(ttlSeconds / 60) || 1} minute(s).`,
    },
  };
}

function ensureSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function defaultIdFactory(): string {
  // Structural access keeps this package free of DOM or Node lib types while
  // still using the platform's CSPRNG (present in Node 19+ and in Workers).
  const webcrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (webcrypto?.randomUUID === undefined) {
    throw new Error('crypto.randomUUID is required to build a confirmation id');
  }
  return `conf_${webcrypto.randomUUID()}`;
}

export interface ConfirmationStore {
  create(request: ConfirmationRequest): Promise<ConfirmationRecord>;
  get(id: string): Promise<ConfirmationRecord | undefined>;
  /** Returns the record only if it was still pending and not expired. */
  decide(decision: ConfirmationDecision): Promise<ConfirmationRecord>;
  /** Atomically flips a claimed approval -> consumed. False means someone else got it. */
  consume(id: string): Promise<boolean>;
  /** Marks a claimed approval failed, so it never sits pending after a crash. */
  fail(id: string, reason: string): Promise<boolean>;
  listPending(): Promise<ConfirmationRecord[]>;
  /** Drops expired requests and old terminal records. */
  prune(now?: Date): Promise<number>;
}

export type IdempotencyStatus = 'in_flight' | 'completed' | 'failed';

export interface IdempotencyRecord {
  key: string;
  toolName: string;
  status: IdempotencyStatus;
  /** Digest of the result, so a replay returns the same answer. */
  resultDigest?: string;
  resultJson?: string;
  createdAt: string;
  updatedAt: string;
}

export type IdempotencyClaim =
  | { outcome: 'claimed'; record: IdempotencyRecord }
  | { outcome: 'in_flight'; record: IdempotencyRecord }
  | { outcome: 'completed'; record: IdempotencyRecord };

export interface IdempotencyStore {
  /** Atomically take ownership of a key, or report who already has it. */
  claim(key: string, toolName: string): Promise<IdempotencyClaim>;
  complete(key: string, result: unknown): Promise<void>;
  fail(key: string, reason: string): Promise<void>;
  get(key: string): Promise<IdempotencyRecord | undefined>;
}

/**
 * Deterministic key builder. Same intent in, same key out, so a retried
 * checkout or a re-sent confirmation resolves to the existing record.
 */
export function buildIdempotencyKey(parts: {
  toolName: string;
  actionKind: ConfirmationActionKind;
  target?: string;
  amountMinor?: number;
  currency?: string;
  /** Coarse time bucket keeps identical everyday actions from colliding forever. */
  bucket?: string;
}): string {
  const raw = [
    parts.toolName,
    parts.actionKind,
    parts.target ?? '',
    parts.amountMinor ?? '',
    parts.currency ?? '',
    parts.bucket ?? '',
  ].join('|');
  return `idem_${fnv1a64(raw)}`;
}

/** Small, dependency-free stable hash. Not cryptographic, and not meant to be. */
export function fnv1a64(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

export function formatAmount(amount: MoneyAmount): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: amount.currency,
  }).format(amount.amountMinor / 100);
}
