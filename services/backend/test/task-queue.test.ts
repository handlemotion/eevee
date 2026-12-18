import assert from 'node:assert/strict';
import test from 'node:test';
import type { MachineProvider, MachineTask, TaskOutcome } from '@granola/shared';
import { TaskSupervisor } from '../src/delegation/supervisor.js';
import { InProcessTaskQueue, ResultInbox } from '../src/jobs/task-queue.js';
import { testLogger } from './shims/logger.js';

function provider(behaviour: 'ok' | 'throw' | 'slow' = 'ok'): MachineProvider & {
  runs: MachineTask[];
  release: () => void;
} {
  const runs: MachineTask[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    kind: 'boat-template',
    runs,
    release: () => release(),
    start: async () => undefined,
    stop: async () => undefined,
    resume: async () => undefined,
    health: async () => ({ ok: true, state: 'ready' }),
    run: async (task) => {
      runs.push(task);
      if (behaviour === 'slow') await gate;
      if (behaviour === 'throw') throw new Error('the machine fell over');
      return {
        status: 'completed',
        taskId: task.taskId,
        provider: 'boat-template',
        machineId: 'bx_fork',
        exitCode: 0,
        stdout: 'the answer',
        stderr: '',
        durationMs: 5,
        timedOut: false,
      } satisfies TaskOutcome;
    },
  };
}

function build(behaviour: 'ok' | 'throw' | 'slow' = 'ok', caps: { maxLiveTasks?: number; startsPerHour?: number } = {}) {
  const log = testLogger();
  const machine = provider(behaviour);
  const supervisor = new TaskSupervisor(machine, {
    maxLiveTasks: caps.maxLiveTasks ?? 3,
    startsPerHour: caps.startsPerHour ?? 60,
    dedupeWindowMs: 60_000,
    log,
  });
  const inbox = new ResultInbox();
  const queue = new InProcessTaskQueue(supervisor, inbox, log);
  return { machine, supervisor, inbox, queue, log };
}

async function settle(inbox: ResultInbox, count: number): Promise<void> {
  for (let i = 0; i < 200 && inbox.size() < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('a job is accepted at once and its result arrives on its own, WHEN_IDLE', async () => {
  const { queue, inbox, machine } = build();

  const accepted = await queue.enqueue({
    jobId: 'job_1',
    callId: 'call_1',
    sessionId: 's1',
    task: { taskId: 'call_1', description: 'summarise the repo', sessionId: 's1' },
    urgency: 'routine',
  });

  assert.equal(accepted.status, 'queued');
  assert.equal(accepted.scheduling, 'WHEN_IDLE', 'a routine task waits for the conversation to pause');

  await settle(inbox, 1);
  const [result] = inbox.drain('s1');
  assert.ok(result !== undefined);
  assert.equal(result.name, 'delegate_task');
  assert.equal(result.scheduling, 'WHEN_IDLE');
  assert.equal((result.output as { status: string }).status, 'completed');
  assert.equal(machine.runs.length, 1);
});

test('an urgent job interrupts instead of waiting', async () => {
  const { queue } = build();
  const accepted = await queue.enqueue({
    jobId: 'job_2',
    callId: 'call_2',
    sessionId: 's1',
    task: { taskId: 'call_2', description: 'the deploy broke', sessionId: 's1' },
    urgency: 'urgent',
  });
  assert.equal(accepted.scheduling, 'INTERRUPT');
});

test('the cap is answered at enqueue, before any machine is created', async () => {
  const { queue, machine } = build('slow', { maxLiveTasks: 1 });

  const first = await queue.enqueue({
    jobId: 'job_a',
    callId: 'call_a',
    sessionId: 's1',
    task: { taskId: 'call_a', description: 'one', sessionId: 's1' },
    urgency: 'routine',
  });
  assert.equal(first.status, 'queued');

  // Let the first job start so it counts as live.
  await new Promise((resolve) => setTimeout(resolve, 5));

  const second = await queue.enqueue({
    jobId: 'job_b',
    callId: 'call_b',
    sessionId: 's1',
    task: { taskId: 'call_b', description: 'two', sessionId: 's1' },
    urgency: 'routine',
  });

  assert.equal(second.status, 'busy');
  assert.equal(second.limit?.kind, 'live_task_cap');
  assert.match(second.message ?? '', /cap of 1/);
  assert.equal(machine.runs.length, 1, 'no second machine was created');
  machine.release();
});

test('a job that throws still delivers a result, so nothing is silently lost', async () => {
  const { queue, inbox } = build('throw');

  await queue.enqueue({
    jobId: 'job_3',
    callId: 'call_3',
    sessionId: 's1',
    task: { taskId: 'call_3', description: 'explode', sessionId: 's1' },
    urgency: 'routine',
  });

  await settle(inbox, 1);
  const [result] = inbox.drain('s1');
  assert.ok(result !== undefined);
  assert.equal((result.output as { status: string }).status, 'failed');
});

test('results are per session and never cross one', async () => {
  const { queue, inbox } = build();
  await queue.enqueue({
    jobId: 'job_4',
    callId: 'call_4',
    sessionId: 's1',
    task: { taskId: 'call_4', description: 'one', sessionId: 's1' },
    urgency: 'routine',
  });
  await settle(inbox, 1);

  assert.deepEqual(inbox.drain('s2'), [], 'another session sees nothing');
  assert.equal(inbox.drain('s1').length, 1);
});
