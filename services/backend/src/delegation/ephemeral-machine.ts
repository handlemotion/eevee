import type { MachineHealth, MachineProvider, MachineTask, TaskOutcome } from '@granola/shared';
import type { Logger } from '../log.js';
import { BOAT_READY_STATES, BoatClient, buildTaskCommand, idempotencyKeyForTask } from './boat-client.js';
import { signedInHint } from './template-machine.js';
import { redactRecord, redactSecrets } from './redact.js';

/**
 * A Boat sandbox per task: the burst and isolation provider.
 *
 * Created with an Idempotency-Key derived from the task id, so a retry after a
 * lost response resolves to the same sandbox instead of a second billable one
 * (docs.boat.dev/api/reference/sandboxes/create-sandbox.md). The command runs
 * detached and is polled, so it can outlive the 30 second request default
 * (docs.boat.dev/long-running-tasks/background-commands.md). The sandbox is
 * stopped in a finally, and its ttl is a backstop for a process that dies
 * before the finally runs.
 */

export interface EphemeralMachineOptions {
  client: BoatClient;
  taskCommand: string;
  sandboxType?: string;
  /** Backstop ttl. Raised when the task's own timeout is longer. */
  ttlSeconds: number;
  pollMs: number;
  startTimeoutMs: number;
  log: Logger;
  /**
   * The agent's provider key, injected as sandbox environment variables. It is
   * never part of the command and never logged: Boat's `env` on create is the
   * documented place for it, so it also never lands in a snapshot or an image.
   */
  taskEnv?: Record<string, string>;
}

export class EphemeralMachine implements MachineProvider {
  readonly kind = 'boat-ephemeral' as const;
  /**
   * One machine per task. TODO(packing): several small tasks could share one
   * sandbox; see the design note in the README. This is where that would say
   * `packing: true` with `tasksPerMachine`.
   */
  readonly capacity = { packing: false, tasksPerMachine: 1 } as const;

  constructor(private readonly options: EphemeralMachineOptions) {}

  async start(): Promise<void> {
    // A sandbox is created per task, not up front.
  }

  async stop(): Promise<void> {
    // Each run stops its own sandbox in its finally block.
  }

  async resume(): Promise<void> {
    // An ephemeral sandbox is not resumed; a retry resolves by idempotency key.
  }

  async health(): Promise<MachineHealth> {
    return { ok: true, state: 'per-task' };
  }

  async run(task: MachineTask): Promise<TaskOutcome> {
    const startedAt = Date.now();
    const timeoutSeconds = task.timeoutSeconds ?? 900;
    // The ttl is a backstop, not the deadline: it must outlive the command.
    const ttlSeconds = Math.max(this.options.ttlSeconds, timeoutSeconds + 600);
    const idempotencyKey = idempotencyKeyForTask(task.taskId);
    const taskEnv = this.options.taskEnv ?? {};
    const secrets = Object.values(taskEnv);

    const sandbox = await this.options.client.createSandbox({
      ttlSeconds,
      idempotencyKey,
      labels: { granola: 'task', task: task.taskId.slice(0, 60) },
      ...(Object.keys(taskEnv).length > 0 ? { env: taskEnv } : {}),
      ...(this.options.sandboxType !== undefined ? { type: this.options.sandboxType } : {}),
    });

    let outcome: TaskOutcome = {
      status: 'failed',
      taskId: task.taskId,
      provider: this.kind,
      machineId: sandbox.id,
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      timedOut: false,
    };

    try {
      await this.options.client.waitForState(sandbox.id, BOAT_READY_STATES, {
        timeoutMs: this.options.startTimeoutMs,
        pollMs: this.options.pollMs,
      });

      const run = await this.options.client.runCommand(
        sandbox.id,
        buildTaskCommand(this.options.taskCommand, task.description),
        { timeoutMs: timeoutSeconds * 1000, pollMs: this.options.pollMs },
      );

      outcome = {
        ...outcome,
        status: run.timedOut ? 'failed' : run.exitCode === 0 ? 'completed' : 'failed',
        exitCode: run.exitCode,
        // An agent that echoes its environment must not hand the key back to
        // the conversation.
        stdout: redactSecrets(run.stdout, secrets),
        stderr: signedInHint(redactSecrets(run.stderr, secrets), run.exitCode),
        timedOut: run.timedOut,
        durationMs: Date.now() - startedAt,
      };
      return outcome;
    } catch (error) {
      return {
        ...outcome,
        status: 'failed',
        stderr: redactSecrets(error instanceof Error ? error.message : String(error), secrets),
        durationMs: Date.now() - startedAt,
      };
    } finally {
      // Always stop: a sandbox left running bills by the second.
      try {
        await this.options.client.stopSandbox(sandbox.id, { exact: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.options.log.error(
          'failed to stop a task sandbox',
          redactRecord({ sandboxId: sandbox.id, error: message }, secrets),
        );
        outcome.stopError = message;
      }
    }
  }
}
