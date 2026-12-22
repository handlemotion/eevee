/**
 * Post-hangup follow-through queue for live voice calls.
 *
 * When the user says "thanks, bye!" right after making a request, the live
 * audio WebSocket may close before async tool work (delegating a task,
 * setting a follow-up, posting a confirmation) finishes. This queue drains
 * those items atomically on hangup, isolates per-item failures, and registers
 * the flush promise with `waitUntil` when running inside a Worker/DO.
 */

export type VoiceFollowThroughKind = 'task' | 'watch' | 'message';

export interface VoiceFollowThroughItem {
  kind: VoiceFollowThroughKind;
  summary: string;
  taskId?: string;
  execute: () => Promise<void>;
}

export interface FlushOnHangupOptions {
  waitUntil?: (p: Promise<unknown>) => void;
  onError?: (err: unknown) => void;
}

export interface FlushOnHangupResult {
  completed: number;
  failed: number;
}

export class VoicePostHangupQueue {
  private readonly items: VoiceFollowThroughItem[] = [];

  enqueue(item: VoiceFollowThroughItem): void {
    this.items.push(item);
  }

  get size(): number {
    return this.items.length;
  }

  peekItems(): ReadonlyArray<VoiceFollowThroughItem> {
    return [...this.items];
  }

  flushOnHangup(opts?: FlushOnHangupOptions): Promise<FlushOnHangupResult> {
    const batch = this.items.splice(0, this.items.length);
    if (batch.length === 0) {
      return Promise.resolve({ completed: 0, failed: 0 });
    }

    const run = (async (): Promise<FlushOnHangupResult> => {
      let completed = 0;
      let failed = 0;

      await Promise.all(
        batch.map(async (item) => {
          try {
            await item.execute();
            completed += 1;
          } catch (err) {
            failed += 1;
            opts?.onError?.(err);
          }
        }),
      );

      return { completed, failed };
    })();

    opts?.waitUntil?.(run);
    return run;
  }
}

function cleanSummary(raw: string): string {
  return raw
    .replace(/[*_`#]+/g, '')
    .replace(/[—–]/g, ', ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?;]+$/, '');
}

/**
 * Formats a crisp single-line plain-text follow-up note for chat/iMessage
 * after a voice call ends, with zero internal jargon.
 */
export function formatPostHangupConfirmation(
  items: Array<{ kind: VoiceFollowThroughKind; summary: string }>,
): string {
  const cleaned = items
    .map((item) => ({ kind: item.kind, summary: cleanSummary(item.summary) }))
    .filter((item) => item.summary.length > 0);

  if (cleaned.length === 0) return '';

  if (cleaned.length === 1) {
    const only = cleaned[0]!;
    if (only.kind === 'task') return `on it: ${only.summary}.`;
    if (only.kind === 'watch') return `got it, keeping an eye on ${only.summary}.`;
    return `done: ${only.summary}.`;
  }

  const phrases = cleaned.map((item) => {
    if (item.kind === 'watch') return `keeping an eye on ${item.summary}`;
    return item.summary;
  });

  if (phrases.length === 2) {
    return `got it from our call: ${phrases[0]} and ${phrases[1]}.`;
  }

  const head = phrases.slice(0, -1).join(', ');
  const tail = phrases[phrases.length - 1];
  return `got it from our call: ${head}, and ${tail}.`;
}

/**
 * Formats and persists a concise post-hangup confirmation bubble into `chat_messages`
 * (`role = 'model'`, `source = 'voice'`). Gracefully returns `null` when items are empty
 * or if `chat_messages` does not exist in minimal/uninitialized databases.
 */
export async function persistPostHangupConfirmationToChat(
  db: D1Database,
  userId: string,
  items: Array<{ kind: VoiceFollowThroughKind; summary: string }>,
  nowMs?: number,
): Promise<string | null> {
  const text = formatPostHangupConfirmation(items);
  if (!text || !db || !userId) return null;

  const id = crypto.randomUUID();
  const createdAt = nowMs ?? Date.now();
  try {
    await db
      .prepare(
        'insert into chat_messages (id, user_id, role, text, source, error, created_at) values (?, ?, ?, ?, ?, null, ?)',
      )
      .bind(id, userId, 'model', text.slice(0, 16_000), 'voice', createdAt)
      .run();
    return text;
  } catch {
    // Non-fatal if chat_messages table does not exist in minimal or fresh DBs.
    return null;
  }
}

export interface VoiceCallFollowThroughHandlerOptions {
  db: D1Database;
  userId: string;
  waitUntil?: (p: Promise<unknown>) => void;
  onError?: (err: unknown) => void;
  now?: () => number;
}

export interface VoiceCallFollowThroughHangupResult extends FlushOnHangupResult {
  confirmationText: string | null;
}

export interface VoiceCallFollowThroughHandler {
  readonly queue: VoicePostHangupQueue;
  readonly size: number;
  enqueue(item: VoiceFollowThroughItem): void;
  onHangup(): Promise<VoiceCallFollowThroughHangupResult>;
}

/**
 * Reusable live-voice hangup lifecycle handler.
 *
 * Wraps `VoicePostHangupQueue` so that when the call ends, all queued follow-through
 * actions execute to completion inside `waitUntil` and a single concise confirmation
 * bubble is persisted to `chat_messages`.
 */
export function createVoiceCallFollowThroughHandler(
  opts: VoiceCallFollowThroughHandlerOptions,
): VoiceCallFollowThroughHandler {
  const queue = new VoicePostHangupQueue();

  return {
    queue,
    get size(): number {
      return queue.size;
    },
    enqueue(item: VoiceFollowThroughItem): void {
      queue.enqueue(item);
    },
    onHangup(): Promise<VoiceCallFollowThroughHangupResult> {
      const queued = queue.peekItems();
      if (queued.length === 0) {
        return Promise.resolve({ completed: 0, failed: 0, confirmationText: null });
      }

      const flushPromise = queue.flushOnHangup(
        opts.onError ? { onError: opts.onError } : undefined,
      );

      const run = (async (): Promise<VoiceCallFollowThroughHangupResult> => {
        const flushResult = await flushPromise;
        let confirmationText: string | null = null;
        if (flushResult.completed > 0) {
          confirmationText = await persistPostHangupConfirmationToChat(
            opts.db,
            opts.userId,
            queued.map((item) => ({ kind: item.kind, summary: item.summary })),
            opts.now?.(),
          );
        }
        return {
          ...flushResult,
          confirmationText,
        };
      })();

      opts.waitUntil?.(run);
      return run;
    },
  };
}
