import {
  type DeferredToolResult,
  type MachineRunner,
  type MachineTask,
  type ResultUrgency,
  type SchedulingMode,
  schedulingForUrgency,
} from '@granola/shared';
import type { Logger } from '../log.js';

/**
 * The task job queue.
 *
 * Task lifecycle is driven off a queue rather than ad-hoc spawning, the way
 * dorks drives RUNTIME_JOBS: one job in, one sandbox out, and the result comes
 * back on its own rather than inside the call that asked for it. The Cloudflare
 * Queue is the production driver (services/edge/src/jobs/queue.ts, with
 * max_batch_size 1); this in-process driver is the same contract for the local
 * backend and for tests, and it also runs one job at a time.
 *
 * The caps are checked at enqueue, so a caller learns immediately that the cap
 * is hit instead of after a machine was created.
 */

export interface TaskJob {
  jobId: string;
  task: MachineTask;
  urgency: ResultUrgency;
  /** Where the result goes. Results never cross sessions. */
  sessionId: string;
  callId: string;
}

export interface EnqueueResult {
  status: 'queued' | 'busy';
  jobId: string;
  scheduling: SchedulingMode;
  /** Present when a cap answered. */
  limit?: { kind: string; limit: number; current: number; retryAfterSeconds?: number };
  message?: string;
}

export interface TaskResultSink {
  enqueue(result: DeferredToolResult): void | Promise<void>;
}

export interface TaskQueue {
  enqueue(job: TaskJob): Promise<EnqueueResult>;
  /** Jobs waiting or running. */
  depth(): number;
}

export interface InProcessQueueOptions {
  /** One job at a time, matching the Cloudflare Queue's max_batch_size 1. */
  maxBatchSize?: number;
}

export class InProcessTaskQueue implements TaskQueue {
  private readonly pending: TaskJob[] = [];
  private running = false;
  private readonly maxBatchSize: number;

  constructor(
    private readonly runner: MachineRunner,
    private readonly sink: TaskResultSink,
    private readonly log: Logger,
    options: InProcessQueueOptions = {},
  ) {
    this.maxBatchSize = options.maxBatchSize ?? 1;
  }

  async enqueue(job: TaskJob): Promise<EnqueueResult> {
    const scheduling = schedulingForUrgency(job.urgency);
    const supervisor = this.runner as MachineRunner & { checkCapacity?: () => EnqueueResult['limit'] };

    const limited = supervisor.checkCapacity?.();
    if (limited !== undefined) {
      this.log.info('task job refused at a cap', { jobId: job.jobId, kind: limited.kind });
      return {
        status: 'busy',
        jobId: job.jobId,
        scheduling,
        limit: limited,
        message:
          limited.kind === 'live_task_cap'
            ? `I have ${limited.current} task sandboxes live, which is the cap of ${limited.limit}. ` +
              'This one starts as soon as one finishes.'
            : `I have started ${limited.current} task sandboxes in the last hour, which is the cap of ` +
              `${limited.limit}. Give me about ${limited.retryAfterSeconds ?? 60} seconds.`,
      };
    }

    this.pending.push(job);
    void this.pump();
    return { status: 'queued', jobId: job.jobId, scheduling };
  }

  depth(): number {
    return this.pending.length + (this.running ? 1 : 0);
  }

  /** Runs jobs one batch at a time, in order. */
  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending.length > 0) {
        const batch = this.pending.splice(0, this.maxBatchSize);
        for (const job of batch) await this.runOne(job);
      }
    } finally {
      this.running = false;
    }
  }

  private async runOne(job: TaskJob): Promise<void> {
    const scheduling = schedulingForUrgency(job.urgency);
    try {
      const outcome = await this.runner.run(job.task);
      await this.sink.enqueue({
        callId: job.callId,
        sessionId: job.sessionId,
        name: 'delegate_task',
        output: {
          status: outcome.status,
          taskId: outcome.taskId,
          provider: outcome.provider,
          machineId: outcome.machineId,
          exitCode: outcome.exitCode,
          stdout: outcome.stdout.slice(0, 4000),
          stderr: outcome.stderr.slice(0, 2000),
          durationMs: outcome.durationMs,
          message: outcome.message,
        },
        scheduling,
      });
    } catch (error) {
      this.log.error('task job threw', {
        jobId: job.jobId,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.sink.enqueue({
        callId: job.callId,
        sessionId: job.sessionId,
        name: 'delegate_task',
        output: {
          status: 'failed',
          taskId: job.task.taskId,
          error: error instanceof Error ? error.message : String(error),
        },
        scheduling,
      });
    }
  }
}

/**
 * Where finished results wait for the conversation.
 *
 * The desktop asks for them when it is idle, which is exactly the WHEN_IDLE
 * contract: nothing is spoken over the user, and nothing is lost.
 */
export class ResultInbox implements TaskResultSink {
  private readonly results: DeferredToolResult[] = [];

  enqueue(result: DeferredToolResult): void {
    this.results.push(result);
  }

  /** Oldest first, drained on read. Omit sessionId for every session. */
  drain(sessionId?: string): DeferredToolResult[] {
    const taken: DeferredToolResult[] = [];
    for (let index = this.results.length - 1; index >= 0; index -= 1) {
      const result = this.results[index];
      if (result === undefined) continue;
      if (sessionId !== undefined && result.sessionId !== sessionId) continue;
      taken.unshift(result);
      this.results.splice(index, 1);
    }
    return taken;
  }

  size(): number {
    return this.results.length;
  }
}
