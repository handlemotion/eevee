import assert from 'node:assert/strict';
import test from 'node:test';
import { BoatClient } from '../src/delegation/boat-client.js';
import { EphemeralMachine } from '../src/delegation/ephemeral-machine.js';
import { FakeBoatApi } from './shims/boat-api.js';
import { testLogger } from './shims/logger.js';

function machineFor(api: FakeBoatApi) {
  const clock = { now: 0 };
  const client = new BoatClient({
    apiKey: 'boat_test_key',
    fetchImpl: api.fetch as unknown as typeof fetch,
    sleep: async (ms: number) => {
      clock.now += ms;
    },
    now: () => clock.now,
  });
  return new EphemeralMachine({
    client,
    taskCommand: 'agy -p {task}',
    ttlSeconds: 600,
    pollMs: 1_000,
    startTimeoutMs: 30_000,
    log: testLogger(),
  });
}

test('one sandbox per task runs the task and is stopped afterwards', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0, stdout: 'the answer' } });
  const machine = machineFor(api);

  const outcome = await machine.run({ taskId: 'call_1', description: 'summarise the repo' });

  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.provider, 'boat-ephemeral');
  assert.equal(outcome.machineId, 'bx_1');
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.stdout, 'the answer');
  assert.deepEqual(api.created, ['bx_1']);
  assert.deepEqual(api.stopped, ['bx_1'], 'the sandbox is always stopped');
  assert.equal((api.stoppedWith[0]?.body as { exact?: boolean } | undefined)?.exact, true);
});

test('a retried task reuses the sandbox its idempotency key already created', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0, stdout: 'ok' } });
  const machine = machineFor(api);

  const first = await machine.run({ taskId: 'call_retry', description: 'do the thing' });
  const second = await machine.run({ taskId: 'call_retry', description: 'do the thing' });

  assert.equal(first.machineId, second.machineId);
  assert.deepEqual(api.created, ['bx_1'], 'a retry must not create a second billable sandbox');
  assert.equal(api.idempotencyKeys[0], api.idempotencyKeys[1]);
});

test('a command that never finishes is reported timed out and the sandbox is still stopped', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0, stdout: 'partial', neverFinishes: true } });
  const machine = machineFor(api);

  const outcome = await machine.run({ taskId: 'call_slow', description: 'long job', timeoutSeconds: 5 });

  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.exitCode, null);
  assert.equal(outcome.stdout, 'partial');
  assert.deepEqual(api.stopped, ['bx_1'], 'a timed-out run still stops its sandbox');
});

test('a failing command still stops the sandbox and keeps its exit code', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 1, stdout: '', stderr: 'boom' } });
  const machine = machineFor(api);

  const outcome = await machine.run({ taskId: 'call_fail', description: 'fail please' });

  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.stderr, 'boom');
  assert.deepEqual(api.stopped, ['bx_1']);
});

test('a sandbox that cannot be created reports the error and leaves nothing running', async () => {
  const api = new FakeBoatApi();
  const client = new BoatClient({
    apiKey: 'boat_test_key',
    fetchImpl: (async () =>
      new Response('{"error":{"code":"rate_limited","message":"starts full"}}', { status: 429 })) as unknown as typeof fetch,
  });
  const machine = new EphemeralMachine({
    client,
    taskCommand: 'agy -p {task}',
    ttlSeconds: 600,
    pollMs: 1_000,
    startTimeoutMs: 30_000,
    log: testLogger(),
  });

  await assert.rejects(() => machine.run({ taskId: 'call_x', description: 'x' }), /starts full/);
  assert.deepEqual(api.stopped, []);
});
