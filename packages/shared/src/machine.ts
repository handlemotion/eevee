/**
 * Where delegated work runs.
 *
 * Three providers behind one interface, and the shape follows dorks' runtime
 * lifecycle (a long-lived machine whose snapshots are forked per job):
 *
 * - `boat-template`: one long-lived template sandbox with the tools installed
 *   and agy signed in. Every task is a fork of its newest background snapshot,
 *   so there is no per-task install and no per-task sign-in. The default.
 * - `boat-ephemeral`: one sandbox per task, for isolation and as a fallback.
 * - `local`: `agy` on the user's own machine, which needs no cloud account.
 */

export type MachineProviderKind = 'local' | 'boat-ephemeral' | 'boat-template';

/** Why a task ended the way it did. */
export type TaskStatus = 'queued' | 'completed' | 'failed' | 'busy' | 'deduped';

/**
 * A real ceiling that was hit. `busy` says what to tell the user; `limit` says
 * which ceiling it was, so the client can be precise instead of vague.
 */
/**
 * The two caps, matching dorks' crew limits rather than invented ones: how many
 * task sandboxes may be live at once, and how many may start in an hour.
 */
export type TaskLimitKind = 'live_task_cap' | 'starts_per_hour';

export interface TaskLimit {
  kind: TaskLimitKind;
  limit: number;
  /** How many are already running or started in the window. */
  current: number;
  /** Seconds until the ceiling is likely to lift, when that is knowable. */
  retryAfterSeconds?: number;
}

/** One row of the task registry the voice layer reads. */
export interface TaskRegistryEntry {
  taskId: string;
  sessionId: string;
  /** What the user asked for, so it can be read back out loud. */
  description: string;
  state: TaskStatus;
  provider: MachineProviderKind;
  machineId?: string;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  message?: string;
}

export interface TaskRegistry {
  /** Newest first. Omit sessionId for every session. */
  list(sessionId?: string): TaskRegistryEntry[];
  running(sessionId?: string): TaskRegistryEntry[];
  get(taskId: string): TaskRegistryEntry | undefined;
}

export interface MachineTask {
  /** Stable id for the work. The sandbox's idempotency key is derived from it. */
  taskId: string;
  /** The instruction handed to the task. */
  description: string;
  /** Session that asked, so the answer can be tied to the conversation. */
  sessionId?: string;
  /** Who the work is for, so a result can be delivered back to them. */
  userId?: string;
  timeoutSeconds?: number;
}

export interface TaskOutcome {
  status: TaskStatus;
  taskId: string;
  provider: MachineProviderKind;
  /** Boat sandbox id, when one was used. Absent for the local provider. */
  machineId?: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** Set when stopping the sandbox failed. The outcome still reports the run. */
  stopError?: string;
  /** A sentence the assistant can say as-is, for a busy or deduped task. */
  message?: string;
  /** Which ceiling answered busy, when one did. */
  limit?: TaskLimit;
}

export interface MachineHealth {
  ok: boolean;
  /** Boat state, or "local" / "missing" for the local provider. */
  state: string;
  machineId?: string;
  reason?: string;
}

/**
 * What a provider can do with machines. A per-task provider says
 * `packing: false`. The home provider packs, because the sign-in and the warm
 * machine are the expensive part.
 */
export interface MachineCapacity {
  packing: boolean;
  /** Tasks one machine can host at once, when the provider packs. */
  tasksPerMachine?: number;
}

export interface MachineProvider {
  readonly kind: MachineProviderKind;
  /** Live task machines this provider is running, when it tracks them. */
  liveTaskCount?(): number;
  readonly capacity?: MachineCapacity;
  /** Makes the provider usable. For a per-task provider this is a no-op. */
  start(): Promise<void>;
  run(task: MachineTask): Promise<TaskOutcome>;
  stop(): Promise<void>;
  resume(): Promise<void>;
  health(): Promise<MachineHealth>;
}

/** What delegate_task calls: the supervised entry point, not the raw provider. */
export interface MachineRunner {
  run(task: MachineTask): Promise<TaskOutcome>;
  /** Present when the runner keeps a registry the voice layer can read. */
  readonly registry?: TaskRegistry;
}
