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
