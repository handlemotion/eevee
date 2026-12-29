/**
 * The line under the user's message while it is the last one: Sending (clock) until Eevee's server
 * has it, Sent (one check) once delivered, Read (two checks) with timestamp once she starts on it.
 * Then her typing bubble takes over and the line goes away.
 */
export type ReceiptPhase = 'sending' | 'sent' | 'read' | 'typing';

export interface ChatReceipt {
  messageId: string;
  replyId: string;
  phase: ReceiptPhase;
}

export interface ActiveChatTurn {
  messageId: string;
  replyId: string;
  status: 'queued' | 'running';
  startedAt: number;
}

export const RECEIPT_TIMING = {
  /** Sent stays up at least this long, or it would flash by. */
  sentMs: 700,
  /** Read stays up this long before the typing bubble replaces it. */
  typingDelayMs: 900,
} as const;

export interface ReceiptTracker {
  /** The message is saved on the server. */
  delivered(replyId?: string): void;
  /** Eevee started on the answer. */
  opened(replyId?: string): void;
  /** Server signal for whether Eevee is actively composing (true) or working behind the scenes (false). */
  setTyping(active: boolean): void;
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
  ids: { messageId: string; replyId: string; initialPhase?: ReceiptPhase },
  onChange: (receipt: ChatReceipt) => void,
): ReceiptTracker {
  let replyId = ids.replyId;
  let phase: ReceiptPhase = ids.initialPhase ?? 'sending';
  let sentAt = phase === 'sending' ? 0 : Date.now();
  let started = phase === 'read' || phase === 'typing';
  let stopped = false;
  let typingSuppressed = false;
  let cancelled = false;
  let readTimer: unknown;
  let typingTimer: unknown;

  const emit = () => {
    if (cancelled) return;
    onChange({ messageId: ids.messageId, replyId, phase });
  };
  const set = (next: ReceiptPhase) => {
    if (cancelled || phase === next) return;
    phase = next;
    emit();
  };
  const adoptReplyId = (nextReplyId?: string) => {
    if (nextReplyId && nextReplyId !== replyId) {
      replyId = nextReplyId;
    }
  };
  const scheduleTyping = () => {
    clearTimeout(typingTimer);
    if (cancelled || stopped || typingSuppressed) return;
    typingTimer = setTimeout(() => {
      if (!typingSuppressed && !stopped) set('typing');
    }, RECEIPT_TIMING.typingDelayMs);
  };
  const delivered = (nextReplyId?: string) => {
    adoptReplyId(nextReplyId);
    if (phase !== 'sending') return;
    sentAt = Date.now();
    set('sent');
  };
  const stop = () => {
    started = true;
    stopped = true;
    clearTimeout(readTimer);
    clearTimeout(typingTimer);
  };

  emit();
  if (phase === 'read') {
    scheduleTyping();
  }
  return {
    delivered,
    opened(nextReplyId?: string) {
      adoptReplyId(nextReplyId);
      if (started) return;
      started = true;
      delivered(nextReplyId);
      readTimer = setTimeout(() => {
        set('read');
        scheduleTyping();
      }, Math.max(0, sentAt + RECEIPT_TIMING.sentMs - Date.now()));
    },
    setTyping(active: boolean) {
      if (cancelled || stopped) return;
      typingSuppressed = !active;
      clearTimeout(typingTimer);
      if (!active) {
        if (phase === 'typing') set('read');
      } else if (phase === 'read') {
        set('typing');
      }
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

/** What the receipt says under the newest user message. */
export function receiptLabel(phase: ReceiptPhase): 'Sending' | 'Sent' | 'Read' {
  if (phase === 'sending') return 'Sending';
  return phase === 'sent' ? 'Sent' : 'Read';
}

/** The receipt, only while the user's message is the last thing in the chat. */
export function receiptForLatest(
  entries: readonly { id: string }[],
  receipt: ChatReceipt | null | undefined,
): ChatReceipt | null {
  return receipt && entries.at(-1)?.id === receipt.messageId ? receipt : null;
}
