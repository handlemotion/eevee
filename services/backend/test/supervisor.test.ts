import assert from 'node:assert/strict';
import test from 'node:test';
import type { MachineProvider, MachineTask, TaskOutcome } from '@granola/shared';
import { TaskSupervisor } from '../src/delegation/supervisor.js';
import { FakeBoatApi } from './shims/boat-api.js';
import { testLogger } from './shims/logger.js';

interface Controlled {
  provider: MachineProvider;
  runs: MachineTask[];
  release: () => void;
  waitForRuns: (count: number) => Promise<void>;
}

/** A provider whose runs wait until the test releases them. */
function controlledProvider(kind: MachineProvider['kind'] = 'boat-ephemeral'): Controlled {
  const runs: MachineTask[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider: MachineProvider = {
    kind,
    start: async () => undefined,
    stop: async () => undefined,
    resume: async () => undefined,
    health: async () => ({ ok: true, state: 'ready' }),
    run: async (task) => {
      runs.push(task);
      await gate;
      return completed(task, kind);
    },
  };
  return {
    provider,
    runs,
    release,
    waitForRuns: async (count: number) => {
      for (let i = 0; i < 200 && runs.length < count; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
  };
}

function completed(task: MachineTask, kind: MachineProvider['kind'] = 'boat-ephemeral'): TaskOutcome {
  return {
    status: 'completed',
    taskId: task.taskId,
    provider: kind,
    machineId: 'bx_1',
    exitCode: 0,
    stdout: 'done',
    stderr: '',
    durationMs: 1,
    timedOut: false,
  };
}

function supervisorFor(
  provider: MachineProvider,
  overrides: Partial<{
    maxLiveTasks: number;
    dedupeWindowMs: number;
    startsPerHour: number;
    now: () => number;
  }> = {},
) {
  return new TaskSupervisor(provider, {
    maxLiveTasks: overrides.maxLiveTasks ?? 3,
    dedupeWindowMs: overrides.dedupeWindowMs ?? 60_000,
    startsPerHour: overrides.startsPerHour ?? 60,
    ...(overrides.now !== undefined ? { now: overrides.now } : {}),
    log: testLogger(),
  });
}

test('a task runs and completes', async () => {
  const controlled = controlledProvider();
  controlled.release();
  const supervisor = supervisorFor(controlled.provider);

  const outcome = await supervisor.run({ taskId: 'call_1', description: 'summarise the repo' });
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.machineId, 'bx_1');
});

test('several tasks run at once up to the live cap', async () => {
  const controlled = controlledProvider();
  const supervisor = supervisorFor(controlled.provider);

  const first = supervisor.run({ taskId: 'call_a', description: 'one', sessionId: 's1' });
  const second = supervisor.run({ taskId: 'call_b', description: 'two', sessionId: 's1' });
  const third = supervisor.run({ taskId: 'call_c', description: 'three', sessionId: 's1' });
  await controlled.waitForRuns(3);

  assert.equal(supervisor.registry?.running('s1').length, 3, 'all three are in flight');
  controlled.release();
  for (const outcome of await Promise.all([first, second, third])) {
    assert.equal(outcome.status, 'completed');
  }
});

test('the registry says what is running, what was asked and when it started', async () => {
  const controlled = controlledProvider();
  const supervisor = supervisorFor(controlled.provider);

  const running = supervisor.run({ taskId: 'call_a', description: 'check the deploy', sessionId: 's1' });
  await controlled.waitForRuns(1);

  const entries = supervisor.registry?.running('s1') ?? [];
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.description, 'check the deploy');
  assert.equal(entries[0]?.state, 'busy');
  assert.ok(entries[0]?.startedAt);
  assert.equal(supervisor.registry?.get('call_a')?.taskId, 'call_a');

  controlled.release();
  await running;
  assert.equal(supervisor.registry?.running('s1').length, 0);
  assert.equal(supervisor.registry?.get('call_a')?.state, 'completed');
  assert.equal(supervisor.registry?.get('call_a')?.exitCode, 0);
});

test('the live cap answers busy with a typed limit and names what is running', async () => {
  const controlled = controlledProvider();
  const supervisor = supervisorFor(controlled.provider, { maxLiveTasks: 1 });

  const first = supervisor.run({ taskId: 'call_a', description: 'check the deploy', sessionId: 's1' });
  await controlled.waitForRuns(1);

  const second = await supervisor.run({ taskId: 'call_b', description: 'other task', sessionId: 's1' });
  assert.equal(second.status, 'busy');
  assert.equal(second.limit?.kind, 'live_task_cap');
  assert.equal(second.limit?.limit, 1);
  assert.equal(second.limit?.current, 1);
  assert.match(second.message ?? '', /cap of 1/);
  assert.match(second.message ?? '', /check the deploy/);

  controlled.release();
  await first;
});

test('the starts window forgets old starts', async () => {
  const controlled = controlledProvider();
  controlled.release();
  let clock = 1_000_000;
  const supervisor = supervisorFor(controlled.provider, {
    startsPerHour: 1,
    now: () => clock,
  });

  await supervisor.run({ taskId: 'call_a', description: 'one', sessionId: 's1' });
  clock += 3_601_000;
  const later = await supervisor.run({ taskId: 'call_b', description: 'two', sessionId: 's1' });
  assert.equal(later.status, 'completed');
});

test('an identical description inside the window returns the existing task', async () => {
  const controlled = controlledProvider();
  const supervisor = supervisorFor(controlled.provider);

  const first = supervisor.run({ taskId: 'call_a', description: 'check the deploy', sessionId: 's1' });
  await controlled.waitForRuns(1);

  const duplicate = await supervisor.run({ taskId: 'call_b', description: 'Check the  deploy', sessionId: 's1' });
  assert.equal(duplicate.status, 'deduped');
  assert.equal(duplicate.taskId, 'call_a', 'the duplicate points at the task that is already running');
  assert.match(duplicate.message ?? '', /already running/);
  assert.equal(controlled.runs.length, 1, 'no second machine was started');

  controlled.release();
  await first;
});

test('a finished task inside the window is returned instead of re-run', async () => {
  const controlled = controlledProvider();
  controlled.release();
  const supervisor = supervisorFor(controlled.provider);

  await supervisor.run({ taskId: 'call_a', description: 'check the deploy', sessionId: 's1' });
  const again = await supervisor.run({ taskId: 'call_b', description: 'check the deploy', sessionId: 's1' });
  assert.equal(again.status, 'deduped');
  assert.equal(again.stdout, 'done');
  assert.equal(controlled.runs.length, 1);
});

test('the dedupe window ends, so the same task can be asked again later', async () => {
  const controlled = controlledProvider();
  controlled.release();
  let clock = 1_000_000;
  const supervisor = supervisorFor(controlled.provider, { now: () => clock });

  await supervisor.run({ taskId: 'call_a', description: 'check the deploy', sessionId: 's1' });
  clock += 61_000;
  const later = await supervisor.run({ taskId: 'call_b', description: 'check the deploy', sessionId: 's1' });
  assert.equal(later.status, 'completed');
  assert.equal(controlled.runs.length, 2);
});

test('the caps apply to every provider, so a local run cannot slip past them', async () => {
  const controlled = controlledProvider('local');
  controlled.release();
  const supervisor = supervisorFor(controlled.provider, { startsPerHour: 1 });

  await supervisor.run({ taskId: 'call_a', description: 'one', sessionId: 's1' });
  const second = await supervisor.run({ taskId: 'call_b', description: 'two', sessionId: 's1' });
  assert.equal(second.status, 'busy');
  assert.equal(second.limit?.kind, 'starts_per_hour');
});

test('the supervisor with the real ephemeral provider stops the sandbox on failure', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 2, stderr: 'nope' } });
  const { BoatClient } = await import('../src/delegation/boat-client.js');
  const { EphemeralMachine } = await import('../src/delegation/ephemeral-machine.js');
  const clock = { now: 0 };
  const client = new BoatClient({
    apiKey: 'boat_test_key',
    fetchImpl: api.fetch as unknown as typeof fetch,
    sleep: async (ms: number) => {
      clock.now += ms;
    },
    now: () => clock.now,
  });
  const machine = new EphemeralMachine({
    client,
    taskCommand: 'claude -p {task}',
    ttlSeconds: 600,
    pollMs: 1_000,
    startTimeoutMs: 30_000,
    log: testLogger(),
  });
  const supervisor = supervisorFor(machine);

  const outcome = await supervisor.run({ taskId: 'call_fail', description: 'fail', sessionId: 's1' });
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.exitCode, 2);
  assert.deepEqual(api.stopped, ['bx_1'], 'the sandbox is stopped even when the task fails');
  assert.equal(supervisor.registry?.get('call_fail')?.state, 'failed');
});
