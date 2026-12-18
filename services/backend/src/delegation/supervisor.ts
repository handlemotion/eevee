import type {
  MachineProvider,
  MachineRunner,
  MachineTask,
  TaskLimit,
  TaskOutcome,
  TaskRegistry,
  TaskRegistryEntry,
} from '@granola/shared';
import type { Logger } from '../log.js';

/**
 * The two caps in front of the provider, matching dorks' crew limits.
 *
 * 1. Live task sandboxes: how many may exist at once. A fork per task means this
 *    is also a spend bound, so it is the one cap a user notices.
 * 2. Starts per hour: how many sandboxes may be created in a rolling hour.
 *
 * Both answer immediately with a typed limit and a sentence that says what is
 * going on, because a task either starts now or answers now. Waiting is the
 * queue's job, not the cap's. Dedupe stays: an identical description inside the
 * window is a mistake, not a second request.
 */

export interface SupervisorOptions {
  /** Cap on live task sandboxes. */
  maxLiveTasks: number;
  /** Cap on task sandbox starts in a rolling hour. */
  startsPerHour: number;
  dedupeWindowMs: number;
  now?: () => number;
  log: Logger;
}

const DEFAULT_SESSION = 'default';

interface DedupeEntry {
  taskId: string;
  at: number;
  machineId?: string;
  outcome?: TaskOutcome;
}

export class TaskSupervisor implements MachineRunner {
  readonly registry: TaskRegistry;

  private readonly entries = new Map<string, TaskRegistryEntry>();
  private readonly dedupe = new Map<string, DedupeEntry>();
  private readonly starts: number[] = [];
  private readonly now: () => number;

  constructor(
    /** Exposed so a maintenance task can reach the provider it supervises. */
    readonly provider: MachineProvider,
    private readonly options: SupervisorOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.registry = {
      list: (sessionId) => this.list(sessionId),
      running: (sessionId) => this.list(sessionId).filter((entry) => entry.state === 'busy'),
      get: (taskId) => this.entries.get(taskId),
    };
  }

  get providerKind(): string {
    return this.provider.kind;
  }

  async run(task: MachineTask): Promise<TaskOutcome> {
    const nowMs = this.now();
    this.pruneStarts(nowMs);
    this.pruneDedupe(nowMs);

    const sessionId = task.sessionId ?? DEFAULT_SESSION;
    const key = dedupeKey(task);
    const prior = this.dedupe.get(key);
    if (prior !== undefined) {
      const message =
        prior.outcome === undefined
          ? 'That task is already running. I will tell you when it is done.'
          : 'That task just ran. Here is what it returned.';
      this.options.log.info('deduped an identical task', { taskId: prior.taskId, dedupedAs: task.taskId });
      this.record({
        taskId: prior.taskId,
        sessionId,
        description: task.description,
        state: 'deduped',
        provider: this.provider.kind,
        startedAt: new Date(nowMs).toISOString(),
        ...(prior.machineId !== undefined ? { machineId: prior.machineId } : {}),
        message,
      });
      return prior.outcome !== undefined
        ? { ...prior.outcome, status: 'deduped', message }
        : {
            status: 'deduped',
            taskId: prior.taskId,
            provider: this.provider.kind,
            ...(prior.machineId !== undefined ? { machineId: prior.machineId } : {}),
            exitCode: null,
            stdout: '',
            stderr: '',
            durationMs: 0,
            timedOut: false,
            message,
          };
    }

    const running = this.list(sessionId).filter((entry) => entry.state === 'busy');
    const limited = this.checkCapacity();
    if (limited !== undefined) {
      return this.busy(task, sessionId, limited, this.limitMessage(limited, running));
    }

    this.record({
      taskId: task.taskId,
      sessionId,
      description: task.description,
      state: 'busy',
      provider: this.provider.kind,
      startedAt: new Date(nowMs).toISOString(),
    });
    this.dedupe.set(key, { taskId: task.taskId, at: nowMs });
    this.starts.push(nowMs);

    try {
      const outcome = await this.provider.run(task);
      this.dedupe.set(key, {
        taskId: task.taskId,
        at: this.now(),
        ...(outcome.machineId !== undefined ? { machineId: outcome.machineId } : {}),
        outcome,
      });
      this.record({
        taskId: task.taskId,
        sessionId,
        description: task.description,
        state: outcome.status,
        provider: outcome.provider,
        startedAt: new Date(nowMs).toISOString(),
        finishedAt: new Date(this.now()).toISOString(),
        exitCode: outcome.exitCode,
        ...(outcome.machineId !== undefined ? { machineId: outcome.machineId } : {}),
      });
      return outcome;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.record({
        taskId: task.taskId,
        sessionId,
        description: task.description,
        state: 'failed',
        provider: this.provider.kind,
        startedAt: new Date(nowMs).toISOString(),
        finishedAt: new Date(this.now()).toISOString(),
        message,
      });
      throw error;
    }
  }

  /** Newest first. Omit sessionId for every session. */
  list(sessionId?: string): TaskRegistryEntry[] {
    return [...this.entries.values()]
      .filter((entry) => sessionId === undefined || entry.sessionId === sessionId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  private busy(task: MachineTask, sessionId: string, limit: TaskLimit, message: string): TaskOutcome {
    this.options.log.info('task answered busy at a real ceiling', {
      sessionId,
      kind: limit.kind,
      limit: limit.limit,
      current: limit.current,
    });
    this.record({
      taskId: task.taskId,
      sessionId,
      description: task.description,
      state: 'busy',
      provider: this.provider.kind,
      startedAt: new Date(this.now()).toISOString(),
      message,
    });
    return {
      status: 'busy',
      taskId: task.taskId,
      provider: this.provider.kind,
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      timedOut: false,
      message,
      limit,
    };
  }

  /**
   * The cap that would stop a task right now, if any. Used by run() and by the
   * queue before it accepts a job, so the answer is the same either way.
   */
  checkCapacity(): TaskLimit | undefined {
    const nowMs = this.now();
    this.pruneStarts(nowMs);
    const live = Math.max(
      this.list().filter((entry) => entry.state === 'busy').length,
      this.provider.liveTaskCount?.() ?? 0,
    );

    if (live >= this.options.maxLiveTasks) {
      return { kind: 'live_task_cap', limit: this.options.maxLiveTasks, current: live };
    }
    if (this.starts.length >= this.options.startsPerHour) {
      const oldest = this.starts[0] ?? nowMs;
      return {
        kind: 'starts_per_hour',
        limit: this.options.startsPerHour,
        current: this.starts.length,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + 3_600_000 - nowMs) / 1000)),
      };
    }
    return undefined;
  }

  /** Says what is already going, so the answer can be conversational. */
  private limitMessage(limit: TaskLimit, running: TaskRegistryEntry[]): string {
    const names = running
      .slice(0, 3)
      .map((entry) => `"${entry.description.slice(0, 60)}"`)
      .join(', ');

    if (limit.kind === 'live_task_cap') {
      return (
        `I have ${limit.current} task sandboxes live, which is the cap of ${limit.limit}. ` +
        (names === '' ? '' : `They are ${names}. `) +
        'This one starts as soon as one of them finishes, or raise GRANOLA_TASK_MAX_LIVE.'
      );
    }
    return (
      `I have started ${limit.current} task sandboxes in the last hour, which is the cap of ${limit.limit}. ` +
      `Give me about ${limit.retryAfterSeconds ?? 60} seconds, or raise GRANOLA_TASK_STARTS_PER_HOUR.`
    );
  }

  private record(entry: TaskRegistryEntry): void {
    this.entries.set(entry.taskId, entry);
    // The registry is for the conversation, not an audit log: keep it small.
    if (this.entries.size > 200) {
      const oldest = [...this.entries.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt))[0];
      if (oldest !== undefined) this.entries.delete(oldest.taskId);
    }
  }

  private pruneStarts(nowMs: number): void {
    const cutoff = nowMs - 3_600_000;
    while (this.starts.length > 0 && (this.starts[0] ?? Infinity) <= cutoff) this.starts.shift();
  }

  private pruneDedupe(nowMs: number): void {
    for (const [key, entry] of this.dedupe) {
      if (nowMs - entry.at > this.options.dedupeWindowMs) this.dedupe.delete(key);
    }
  }
}

/** Same session, same words, same task. */
export function dedupeKey(task: MachineTask): string {
  return `${task.sessionId ?? DEFAULT_SESSION}::${task.description.trim().toLowerCase().replace(/\s+/g, ' ')}`;
}
