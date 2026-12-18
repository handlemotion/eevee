import type { DeferredToolResult } from '@granola/shared';
import type { Logger } from '../log.js';

export type ResultDelivery = (result: DeferredToolResult) => void | Promise<void>;

/**
 * Holds background results until the conversation can take them.
 *
 * INTERRUPT goes out immediately (urgent failures, alerts).
 * WHEN_IDLE waits for the session to report a natural pause, then flushes.
 * SILENT is absorbed into context without being announced.
 *
 * State is per session, so a result can never surface in the wrong
 * conversation.
 */
export class ResultScheduler {
  private readonly queues = new Map<string, DeferredToolResult[]>();
  private readonly busy = new Map<string, boolean>();

  constructor(
    private readonly deliver: ResultDelivery,
    private readonly log: Logger,
  ) {}

  async enqueue(result: DeferredToolResult): Promise<void> {
    switch (result.scheduling) {
      case 'INTERRUPT':
        await this.send(result);
        return;
      case 'SILENT':
        this.log.info('result absorbed silently', { callId: result.callId, name: result.name });
        return;
      case 'WHEN_IDLE':
      default: {
        if (this.busy.get(result.sessionId) !== true) {
          await this.send(result);
          return;
        }
        const queue = this.queues.get(result.sessionId) ?? [];
        queue.push(result);
        this.queues.set(result.sessionId, queue);
        this.log.info('result queued until idle', {
          callId: result.callId,
          name: result.name,
          queued: queue.length,
        });
      }
    }
  }

  private async send(result: DeferredToolResult): Promise<void> {
    try {
      await this.deliver(result);
    } catch (error) {
      this.log.error('failed to deliver result', {
        callId: result.callId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The session reached a natural pause. */
  async markIdle(sessionId: string): Promise<void> {
    this.busy.set(sessionId, false);
    await this.flush(sessionId);
  }

  /** The session is mid-turn, so WHEN_IDLE results wait. */
  markBusy(sessionId: string): void {
    this.busy.set(sessionId, true);
  }

  async flush(sessionId: string): Promise<void> {
    const pending = this.queues.get(sessionId) ?? [];
    this.queues.delete(sessionId);
    for (const result of pending) await this.send(result);
  }

  pendingCount(sessionId: string): number {
    return this.queues.get(sessionId)?.length ?? 0;
  }

  forget(sessionId: string): void {
    this.queues.delete(sessionId);
    this.busy.delete(sessionId);
  }
}
