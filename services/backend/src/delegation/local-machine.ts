import { access } from 'node:fs/promises';
import type { MachineHealth, MachineProvider, MachineTask, TaskOutcome } from '@granola/shared';
import { runLocalAgy } from './local-agy.js';

/**
 * The local machine: `agy` on the user's own computer.
 *
 * The provider whenever there is no BOAT_API_KEY, and the only one that can
 * touch the user's files and shell.
 */
export class LocalMachine implements MachineProvider {
  readonly kind = 'local' as const;
  /** One subprocess per task; nothing to pack onto. */
  readonly capacity = { packing: false, tasksPerMachine: 1 } as const;

  constructor(
    private readonly options: {
      bin: string;
      cwd: string;
      timeoutSeconds: number;
      /** The agent's provider key, as a child-process variable only. */
      taskEnv?: Record<string, string>;
    },
  ) {}

  async start(): Promise<void> {
    // Nothing to start: the binary either runs or it does not.
  }

  async resume(): Promise<void> {
    // Nothing to resume.
  }

  async stop(): Promise<void> {
    // Nothing to stop.
  }

  async health(): Promise<MachineHealth> {
    if (!this.options.bin.includes('/')) return { ok: true, state: 'local' };
    try {
      await access(this.options.bin);
      return { ok: true, state: 'local' };
    } catch {
      return { ok: false, state: 'missing', reason: `${this.options.bin} is not executable` };
    }
  }

  async run(task: MachineTask): Promise<TaskOutcome> {
    const timeoutSeconds = task.timeoutSeconds ?? this.options.timeoutSeconds;
    const run = await runLocalAgy({
      bin: this.options.bin,
      task: task.description,
      cwd: this.options.cwd,
      timeoutMs: timeoutSeconds * 1000,
      ...(this.options.taskEnv !== undefined ? { env: this.options.taskEnv } : {}),
    });

    if (run.spawnError !== undefined) {
      return {
        status: 'failed',
        taskId: task.taskId,
        provider: this.kind,
        exitCode: null,
        stdout: '',
        stderr: `Could not start ${this.options.bin}: ${run.spawnError}`,
        durationMs: run.durationMs,
        timedOut: false,
      };
    }

    return {
      status: run.timedOut ? 'failed' : run.exitCode === 0 ? 'completed' : 'failed',
      taskId: task.taskId,
      provider: this.kind,
      exitCode: run.exitCode,
      stdout: run.stdout,
      stderr: run.stderr,
      durationMs: run.durationMs,
      timedOut: run.timedOut,
    };
  }
}
