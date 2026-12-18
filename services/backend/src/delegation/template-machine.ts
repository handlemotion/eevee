import type { MachineHealth, MachineProvider, MachineTask, TaskOutcome } from '@granola/shared';
import type { Logger } from '../log.js';
import {
  BOAT_READY_STATES,
  BOAT_STOPPED_STATES,
  BoatApiError,
  BoatClient,
  buildTaskCommand,
  idempotencyKeyForTask,
} from './boat-client.js';
import { redactRecord, redactSecrets } from './redact.js';

/**
 * Template and fork, with the template stopped between tasks.
 *
 * Following dorks' runtime lifecycle: the sandbox is prepared once (tools
 * installed, agy signed in by the user), then every task is a fork of it. The
 * template is not kept running, because a running sandbox bills by the second
 * and nothing needs it between tasks.
 *
 * Documented behaviour this leans on:
 * - "A stopped sandbox costs nothing" and its disk is saved
 *   (docs.boat.dev/snapshots/stop.md).
 * - "Resume and fork both start a machine from the newest snapshot of a
 *   sandbox" and "a fork of a stopped sandbox has everything, because the stop
 *   took the last snapshot" (docs.boat.dev/snapshots/resume-and-fork.md), via
 *   `POST /sandboxes/:id/fork`. So a stopped template is forked directly: no
 *   resume, no per-task install, no per-task sign-in.
 * - A fork of an automatic snapshot needs no saved snapshot, and saved
 *   snapshots are the $100-plan feature (docs.boat.dev/snapshots/templates.md).
 *   This path therefore stays on a $20 plan.
 * - The stopped disk is kept for at least 14 days; after that a fork fails with
 *   `409 snapshot_data_expired`, and the fix is to prepare a new template.
 *   Forks do not documentedly refresh that clock, so `refresh()` exists to
 *   take a fresh snapshot by resuming and stopping the template.
 *
 * A fork inherits the whole disk, which includes the home-directory credentials
 * of the sign-in. That is why a fork is never shared, never handed to a second
 * person, and never created with `noEnv` (which would strip the very sign-in the
 * template exists for).
 */

const STOPPED = [...BOAT_STOPPED_STATES, 'stopping', 'stopped'] as const;
const WEDGED = ['error', 'failed', 'unhealthy', 'unknown'] as const;

export interface TemplateMachineOptions {
  client: BoatClient;
  taskCommand: string;
  /** Provider key for api-key mode. Subscription mode passes none. */
  taskEnv?: Record<string, string>;
  sandboxType?: string;
  /** ttl of a fork, raised when a task's own timeout is longer. */
  ttlSeconds: number;
  pollMs: number;
  startTimeoutMs: number;
  /** A template prepared by hand, so nothing is created behind the user's back. */
  templateId?: string;
  log: Logger;
  now?: () => number;
}

export class TemplateMachine implements MachineProvider {
  readonly kind = 'boat-template' as const;
  /** A fork per task: nothing packs onto one machine. */
  readonly capacity = { packing: false, tasksPerMachine: 1 } as const;

  private template: string | undefined;
  /** Bumped when a template is replaced, so the idempotency key is not reused. */
  private generation = 0;
  private live = 0;
  private readonly now: () => number;

  constructor(private readonly options: TemplateMachineOptions) {
    this.now = options.now ?? Date.now;
    this.template = options.templateId;
  }

  liveTaskCount(): number {
    return this.live;
  }

  async start(): Promise<void> {
    // Nothing to warm: a stopped template is what tasks fork from.
  }

  /** Stops the template, if it was left running by a prepare or a refresh. */
  async stop(): Promise<void> {
    if (this.template === undefined) return;
    await this.stopTemplate(this.template);
  }

  async resume(): Promise<void> {
    await this.prepare();
  }

  async health(): Promise<MachineHealth> {
    if (this.template === undefined) return { ok: true, state: 'no-template-yet' };
    try {
      const sandbox = await this.options.client.getSandbox(this.template);
      if ((WEDGED as readonly string[]).includes(sandbox.state)) {
        this.options.log.warn('template sandbox is wedged; a new one is needed', { state: sandbox.state });
        await this.recycleTemplate(this.template);
        return { ok: false, state: sandbox.state, machineId: this.template, reason: 'recycled' };
      }
      // `archived` is the resting state, not a fault.
      return { ok: true, state: sandbox.state, machineId: this.template };
    } catch (error) {
      if (error instanceof BoatApiError && (error.status === 404 || error.status === 409)) {
        this.template = undefined;
        return { ok: false, state: 'gone', reason: 'The template sandbox no longer exists; prepare a new one.' };
      }
      return { ok: false, state: 'unreachable', reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async run(task: MachineTask): Promise<TaskOutcome> {
    const startedAt = this.now();
    const timeoutSeconds = task.timeoutSeconds ?? 900;
    const secrets = Object.values(this.options.taskEnv ?? {});

    let outcome: TaskOutcome = {
      status: 'failed',
      taskId: task.taskId,
      provider: this.kind,
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      timedOut: false,
    };

    let template: string;
    try {
      template = await this.templateForFork();
    } catch (error) {
      return {
        ...outcome,
        stderr: redactSecrets(error instanceof Error ? error.message : String(error), secrets),
        durationMs: this.now() - startedAt,
      };
    }

    const ttlSeconds = Math.max(this.options.ttlSeconds, timeoutSeconds + 600);
    let forkId: string | undefined;
    this.live += 1;

    try {
      const fork = await this.options.client.forkSandbox(template, {
        ttlSeconds,
        ...(this.options.sandboxType !== undefined ? { type: this.options.sandboxType } : {}),
        ...(Object.keys(this.options.taskEnv ?? {}).length > 0 ? { env: this.options.taskEnv } : {}),
      });
      forkId = fork.id;
      await this.options.client.waitForState(fork.id, BOAT_READY_STATES, {
        timeoutMs: this.options.startTimeoutMs,
        pollMs: this.options.pollMs,
      });

      const run = await this.options.client.runCommand(
        fork.id,
        buildTaskCommand(this.options.taskCommand, task.description),
        { timeoutMs: timeoutSeconds * 1000, pollMs: this.options.pollMs },
      );

      return {
        ...outcome,
        status: run.timedOut ? 'failed' : run.exitCode === 0 ? 'completed' : 'failed',
        machineId: fork.id,
        exitCode: run.exitCode,
        stdout: redactSecrets(run.stdout, secrets),
        stderr: signedInHint(redactSecrets(run.stderr, secrets), run.exitCode),
        timedOut: run.timedOut,
        durationMs: this.now() - startedAt,
      };
    } catch (error) {
      return {
        ...outcome,
        ...(forkId !== undefined ? { machineId: forkId } : {}),
        stderr: redactSecrets(error instanceof Error ? error.message : String(error), secrets),
        durationMs: this.now() - startedAt,
      };
    } finally {
      this.live = Math.max(0, this.live - 1);
      // Always stop the fork: it bills by the second and it carries the sign-in.
      if (forkId !== undefined) {
        try {
          await this.options.client.stopSandbox(forkId, { exact: true });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.options.log.error(
            'failed to stop a task fork',
            redactRecord({ sandboxId: forkId, error: message }, secrets),
          );
          outcome.stopError = message;
        }
      }
    }
  }

  /** The template's id, for status output and tests. */
  templateId(): string | undefined {
    return this.template;
  }

  /**
   * Brings the template up so it can be prepared: install the tools, sign in to
   * agy once. This is the only path that resumes it.
   */
  async prepare(): Promise<string> {
    const id = await this.templateForFork();
    try {
      const sandbox = await this.options.client.getSandbox(id);
      if (!(BOAT_READY_STATES as readonly string[]).includes(sandbox.state)) {
        const resumed = await this.options.client.resumeSandbox(id, { ttlSeconds: null });
        this.template = resumed.id;
        await this.options.client.waitForState(resumed.id, BOAT_READY_STATES, {
          timeoutMs: this.options.startTimeoutMs,
          pollMs: this.options.pollMs,
        });
        return resumed.id;
      }
      return id;
    } catch (error) {
      if (error instanceof BoatApiError && (error.status === 404 || error.status === 409)) {
        this.template = undefined;
        this.generation += 1;
        return await this.createTemplate();
      }
      throw error;
    }
  }

  /**
   * Resumes and stops the template, which takes a fresh snapshot. Use it before
   * the 14-day retention window closes on a template nobody has forked in a
   * while: forks do not documentedly refresh that clock.
   */
  async refresh(): Promise<void> {
    const id = await this.prepare();
    await this.stopTemplate(id);
  }

  /**
   * The template id to fork from.
   *
   * A stopped template is forked directly, per the docs: no resume, because the
   * stop already saved everything. Only a missing or expired template is
   * created, and only a wedged one is replaced.
   */
  private async templateForFork(): Promise<string> {
    if (this.template === undefined) return await this.createTemplate();
    try {
      const sandbox = await this.options.client.getSandbox(this.template);
      if ((WEDGED as readonly string[]).includes(sandbox.state)) {
        await this.recycleTemplate(this.template);
        return await this.createTemplate();
      }
      // ready or archived: both fork. A running template forks from its last
      // background snapshot, which Boat takes each minute.
      return this.template;
    } catch (error) {
      if (error instanceof BoatApiError && (error.status === 404 || error.status === 409)) {
        this.options.log.warn('the template is gone; creating a new one', { sandboxId: this.template });
        this.template = undefined;
        this.generation += 1;
        return await this.createTemplate();
      }
      throw error;
    }
  }

  private async createTemplate(): Promise<string> {
    const sandbox = await this.options.client.createSandbox({
      ttlSeconds: null,
      idempotencyKey: idempotencyKeyForTask(`granola-template-${this.generation}`),
      labels: { granola: 'template' },
      ...(Object.keys(this.options.taskEnv ?? {}).length > 0 ? { env: this.options.taskEnv } : {}),
      ...(this.options.sandboxType !== undefined ? { type: this.options.sandboxType } : {}),
    });
    this.template = sandbox.id;
    await this.options.client.waitForState(sandbox.id, BOAT_READY_STATES, {
      timeoutMs: this.options.startTimeoutMs,
      pollMs: this.options.pollMs,
    });
    this.options.log.info('created the template sandbox: prepare it once, then stop it', {
      sandboxId: sandbox.id,
    });
    return sandbox.id;
  }

  private async stopTemplate(sandboxId: string): Promise<void> {
    try {
      await this.options.client.stopSandbox(sandboxId, { exact: true });
      this.options.log.info('stopped the template sandbox; it costs nothing while stopped', { sandboxId });
    } catch (error) {
      this.options.log.error('failed to stop the template sandbox', {
        sandboxId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async recycleTemplate(sandboxId: string): Promise<void> {
    this.template = undefined;
    this.generation += 1;
    try {
      await this.options.client.stopSandbox(sandboxId, { force: true });
    } catch {
      // Gone is what we wanted.
    }
  }
}

/** True when the state is the resting state of a stopped sandbox. */
export function isStopped(state: string): boolean {
  return (STOPPED as readonly string[]).includes(state);
}

/**
 * A subscription task in a fork with no sign-in says so in one line. Add what to
 * do about it, so the failure is actionable rather than a bare exit.
 */
export function signedInHint(stderr: string, exitCode: number | null): string {
  if (exitCode === 0 || !/authentication required/i.test(stderr)) return stderr;
  return (
    `${stderr.trim()}\n\n` +
    'This fork had no agy sign-in, so the task could not spend plan quota. Prepare the template sandbox once ' +
    '(install the tools, sign in to agy) and stop it again; every fork inherits it from there.'
  );
}
