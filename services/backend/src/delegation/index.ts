import type { MachineRunner } from '@granola/shared';
import type { BackendConfig } from '../config.js';
import type { Logger } from '../log.js';
import { chooseAgentCommand, secretsOf } from './agent-runner.js';
import { BoatClient } from './boat-client.js';

import { EphemeralMachine } from './ephemeral-machine.js';
import { TemplateMachine } from './template-machine.js';
import { TemplateMaintenance } from './template-maintenance.js';
import { LocalMachine } from './local-machine.js';
import { TaskSupervisor } from './supervisor.js';

export * from './agent-runner.js';
export * from './boat-client.js';

export * from './ephemeral-machine.js';
export * from './template-machine.js';
export * from './template-maintenance.js';
export * from './local-agy.js';
export * from './local-machine.js';
export * from './redact.js';
export * from './supervisor.js';

export interface TaskRunnerDeps {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Builds the task runner from config.
 *
 * BOAT_API_KEY present means the template-and-fork provider: one prepared
 * sandbox, a fork per task, following dorks' runtime lifecycle. Absent, the
 * local `agy` runs the task and everything still works. Either way the
 * supervisor sits in front, so the voice loop gets an immediate answer when a
 * cap is reached.
 */
export function createTaskRunner(config: BackendConfig, log: Logger, deps: TaskRunnerDeps = {}): MachineRunner {
  const choice = chooseAgentCommand(config.tasks.agentKeys, config.boat.taskCommand, config.tasks.runnerMode);

  const supervisorOptions = {
    maxLiveTasks: config.tasks.maxLiveTasks,
    startsPerHour: config.tasks.startsPerHour,
    dedupeWindowMs: config.tasks.dedupeWindowSeconds * 1000,
    log,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  };

  const local = new LocalMachine({
    bin: config.tasks.agyBin,
    cwd: config.tasks.cwd,
    timeoutSeconds: config.tasks.timeoutSeconds,
    ...(Object.keys(choice.env).length > 0 ? { taskEnv: choice.env } : {}),
  });

  if (config.boat.apiKey === undefined) {
    log.info('tasks: running locally, because BOAT_API_KEY is not set', {
      runner: choice.runner,
      runnerNote: choice.note,
    });
    return new TaskSupervisor(local, supervisorOptions);
  }

  const client = new BoatClient({
    apiKey: config.boat.apiKey,
    baseUrl: config.boat.baseUrl,
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
  });

  const ephemeral = new EphemeralMachine({
    client,
    taskCommand: choice.command,
    taskEnv: choice.env,
    ttlSeconds: config.boat.ttlSeconds,
    pollMs: config.boat.pollIntervalMs,
    startTimeoutMs: 180_000,
    log,
    ...(config.boat.sandboxType !== undefined ? { sandboxType: config.boat.sandboxType } : {}),
  });

  if (config.template.provider === 'ephemeral') {
    log.info('tasks: one Boat sandbox per task; the template is not in use', {
      runner: choice.runner,
      runnerMode: config.tasks.runnerMode,
      keyInjected: secretsOf(choice).length > 0,
      maxLiveTasks: config.tasks.maxLiveTasks,
      startsPerHour: config.tasks.startsPerHour,
    });
    return new TaskSupervisor(ephemeral, supervisorOptions);
  }

  const template = new TemplateMachine({
    client,
    taskCommand: choice.command,
    taskEnv: choice.env,
    ttlSeconds: config.template.ttlSeconds,
    pollMs: config.boat.pollIntervalMs,
    startTimeoutMs: 180_000,
    log,
    ...(config.template.sandboxId !== undefined ? { templateId: config.template.sandboxId } : {}),
    ...(config.boat.sandboxType !== undefined ? { sandboxType: config.boat.sandboxType } : {}),
  });

  log.info('tasks: one stopped template sandbox, a fork per task', {
    runner: choice.runner,
    runnerMode: config.tasks.runnerMode,
    runnerNote: choice.note,
    keyInjected: secretsOf(choice).length > 0,
    maxLiveTasks: config.tasks.maxLiveTasks,
    startsPerHour: config.tasks.startsPerHour,
  });

  return new TaskSupervisor(template, supervisorOptions);

}

/**
 * The base sandbox's one maintenance task.
 *
 * A stopped base keeps its automatic snapshot for at least 14 days; a monthly
 * resume-then-stop takes a fresh one long before that. Nothing else here needs a
 * cron, because every fork is created and stopped around its own task.
 */
export function createTemplateMaintenance(
  runner: MachineRunner,
  config: BackendConfig,
  log: Logger,
): TemplateMaintenance | undefined {
  const provider = (runner as { provider?: { kind?: string } }).provider;
  if (!(provider instanceof TemplateMachine)) return undefined;
  return new TemplateMaintenance({
    template: provider,
    intervalDays: config.template.refreshIntervalDays,
    log,
  });
}
