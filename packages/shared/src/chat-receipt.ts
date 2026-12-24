/**
 * The line under the user's message while it is the last one: Sent once Eevee's server has it, Read
 * once she starts on it. Then her typing bubble takes over and the line goes away.
 */
export type ReceiptPhase = 'sending' | 'sent' | 'read' | 'typing';

export interface ChatReceipt {
  messageId: string;
  replyId: string;
  phase: ReceiptPhase;
}

export const RECEIPT_TIMING = {
  /** Sent stays up at least this long, or it would flash by. */
  sentMs: 700,
  /** Read stays up this long before the typing bubble replaces it. */
  typingDelayMs: 900,
} as const;

export interface ReceiptTracker {
  /** The message is saved on the server. */
  delivered(): void;
  /** Eevee started on the answer. */
  opened(): void;
  /** The answer is here. */
  replied(): void;
  /** The answer failed or was stopped. The message can still turn out to be delivered. */
  failed(): void;
  /** A newer message took over; report nothing more. */
  cancel(): void;
}

// This package builds without DOM or Node types; every surface has these two.
declare const setTimeout: (run: () => void, ms: number) => unknown;
declare const clearTimeout: (timer: unknown) => void;

export function trackReceipt(
  ids: { messageId: string; replyId: string },
  onChange: (receipt: ChatReceipt) => void,
): ReceiptTracker {
  let phase: ReceiptPhase = 'sending';
  let sentAt = 0;
  let started = false;
  let cancelled = false;
  let timer: unknown;

  const set = (next: ReceiptPhase) => {
    if (cancelled || phase === next) return;
    phase = next;
    onChange({ ...ids, phase });
  };
  const delivered = () => {
    if (phase !== 'sending') return;
    sentAt = Date.now();
    set('sent');
  };
  const stop = () => {
    started = true;
    clearTimeout(timer);
  };

  onChange({ ...ids, phase });
  return {
    delivered,
    opened() {
      if (started) return;
      started = true;
      delivered();
      timer = setTimeout(() => {
        set('read');
        timer = setTimeout(() => set('typing'), RECEIPT_TIMING.typingDelayMs);
      }, Math.max(0, sentAt + RECEIPT_TIMING.sentMs - Date.now()));
    },
    replied() {
      stop();
      if (phase !== 'typing') set('read');
    },
    failed: stop,
    cancel() {
      stop();
      cancelled = true;
    },
  };
}

/** The reply's placeholder, before Eevee is writing: not shown yet. */
export function isReplyHidden(
  entry: { id: string; kind: string; text?: string; streaming?: boolean },
  receipt: ChatReceipt | null | undefined,
): boolean {
  return (
    entry.kind === 'assistant' &&
    Boolean(entry.streaming) &&
    !entry.text &&
    receipt?.replyId === entry.id &&
    receipt.phase !== 'typing'
  );
}

/** What the receipt says, once there is something to say. */
export function receiptLabel(phase: ReceiptPhase): 'Sent' | 'Read' | null {
  if (phase === 'sending') return null;
  return phase === 'sent' ? 'Sent' : 'Read';
}

/** The receipt, only while the user's message is the last thing in the chat. */
export function receiptForLatest(
  entries: readonly { id: string }[],
  receipt: ChatReceipt | null | undefined,
): ChatReceipt | null {
  return receipt && entries.at(-1)?.id === receipt.messageId ? receipt : null;
}
