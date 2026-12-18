import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BoatApiError,
  BoatClient,
  buildTaskCommand,
  idempotencyKeyForTask,
} from '../src/delegation/boat-client.js';
import { FakeBoatApi } from './shims/boat-api.js';

function clientWith(api: FakeBoatApi, clock: { now: number } = { now: 0 }) {
  return new BoatClient({
    apiKey: 'boat_test_key',
    baseUrl: 'https://boat.dev/api/v1',
    fetchImpl: api.fetch as unknown as typeof fetch,
    sleep: async (ms: number) => {
      clock.now += ms;
    },
    now: () => clock.now,
  });
}

test('the idempotency key for a task is deterministic and fits the API limit', () => {
  const first = idempotencyKeyForTask('call_123');
  const second = idempotencyKeyForTask('call_123');
  assert.equal(first, second);
  assert.ok(first.startsWith('granola-task-'));
  assert.ok(first.length <= 255);
  assert.notEqual(first, idempotencyKeyForTask('call_124'));
});

test('the task is shell-quoted into the command', () => {
  assert.equal(buildTaskCommand('agy -p {task}', 'summarise the repo'), `agy -p 'summarise the repo'`);
  assert.equal(buildTaskCommand('agy -p {task}', "it's done"), `agy -p 'it'\\''s done'`);
  assert.equal(buildTaskCommand('claude -p', 'x'), `claude -p 'x'`);
});

test('create sends the Idempotency-Key header and the same key returns the same sandbox', async () => {
  const api = new FakeBoatApi();
  const client = clientWith(api);

  const first = await client.createSandbox({
    ttlSeconds: 600,
    labels: { granola: 'ephemeral' },
    idempotencyKey: 'granola-task-abc',
  });
  const second = await client.createSandbox({
    ttlSeconds: 600,
    labels: { granola: 'ephemeral' },
    idempotencyKey: 'granola-task-abc',
  });

  assert.equal(first.id, 'bx_1');
  assert.equal(second.id, first.id, 'a retry must not create a second billable sandbox');
  assert.deepEqual(api.created, ['bx_1']);
  assert.deepEqual(api.idempotencyKeys, ['granola-task-abc', 'granola-task-abc']);
});

test('a detached command is polled until it finishes, reading only new output', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0, stdout: 'hello', pollsBeforeFinish: 2 } });
  const clock = { now: 0 };
  const client = clientWith(api, clock);

  const result = await client.runCommand('bx_1', 'echo hello', { timeoutMs: 10_000, pollMs: 1_000 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'hello');
  assert.equal(result.timedOut, false);
  // Started once, then polled three times: twice running, once finished.
  assert.equal(api.calls.filter((call) => call.startsWith('GET /sandboxes/bx_1/commands/')).length, 3);
});

test('a command that outlives the deadline is reported timed out, not abandoned silently', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0, stdout: 'still going', neverFinishes: true } });
  const clock = { now: 0 };
  const client = clientWith(api, clock);

  const result = await client.runCommand('bx_1', 'sleep 100000', { timeoutMs: 3_000, pollMs: 1_000 });
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, null);
  assert.equal(result.stdout, 'still going');
  assert.ok(clock.now >= 3_000, 'the poll loop ran until the deadline');
});

test('a Boat error carries its status and code', async () => {
  const api = new FakeBoatApi({ unresponsive: true });
  const client = clientWith(api);
  await assert.rejects(
    () => client.runCommand('bx_1', 'echo hi', { timeoutMs: 5_000, pollMs: 10 }),
    (error: unknown) =>
      error instanceof BoatApiError && error.status === 504 && error.code === 'sandbox_unresponsive',
  );
});
