import assert from 'node:assert/strict';
import test from 'node:test';
import { BoatClient } from '../src/delegation/boat-client.js';
import { TemplateMachine } from '../src/delegation/template-machine.js';
import { FakeBoatApi } from './shims/boat-api.js';
import { testLogger } from './shims/logger.js';

function machineFor(api: FakeBoatApi, overrides: { taskEnv?: Record<string, string> } = {}) {
  const clock = { now: 0 };
  const client = new BoatClient({
    apiKey: 'boat_test_key',
    fetchImpl: api.fetch as unknown as typeof fetch,
    sleep: async (ms) => {
      clock.now += ms;
    },
    now: () => clock.now,
  });
  return new TemplateMachine({
    client,
    taskCommand: 'agy -p {task}',
    ttlSeconds: 600,
    pollMs: 1,
    startTimeoutMs: 5_000,
    log: testLogger(),
    ...(overrides.taskEnv !== undefined ? { taskEnv: overrides.taskEnv } : {}),
  });
}

test('the first task prepares a template and forks it, and the fork is stopped', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0, stdout: 'done' } });
  const machine = machineFor(api);

  const outcome = await machine.run({ taskId: 'call_1', description: 'summarise the repo' });

  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.provider, 'boat-template');
  assert.equal(api.created.length, 2, 'a template and one fork');
  assert.equal(machine.templateId(), 'bx_1');
  assert.deepEqual(api.forks, ['bx_1'], 'the fork came from the template');
  assert.equal(outcome.machineId, 'bx_2', 'the task ran on the fork');
  assert.deepEqual(api.stopped, ['bx_2'], 'the fork is stopped in the finally; the template is never left running');
  assert.equal(api.commands.length, 1);
  assert.match(api.commands[0] ?? '', /^agy -p /);
});

test('the second task forks again instead of reinstalling anything', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0 } });
  const machine = machineFor(api);

  await machine.run({ taskId: 'call_1', description: 'one' });
  await machine.run({ taskId: 'call_2', description: 'two' });

  assert.equal(api.created.length, 3, 'one template, two forks');
  assert.deepEqual(api.forks, ['bx_1', 'bx_1']);
  assert.deepEqual(api.stopped, ['bx_2', 'bx_3'], 'each fork is stopped after its task');
});

test('a failing task still stops its fork', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 2, stderr: 'boom' } });
  const machine = machineFor(api);

  const outcome = await machine.run({ taskId: 'call_fail', description: 'fail' });

  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.exitCode, 2);
  assert.deepEqual(api.stopped, ['bx_2'], 'a fork left running bills by the second');
});

test('a fork that never starts is still stopped', async () => {
  const api = new FakeBoatApi({ unresponsive: true });
  const machine = machineFor(api);

  const outcome = await machine.run({ taskId: 'call_bad', description: 'fail' });
  assert.equal(outcome.status, 'failed');
  assert.deepEqual(api.stopped, ['bx_2']);
});

test('a stopped template is forked without being resumed', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0 } });
  const machine = machineFor(api);

  await machine.run({ taskId: 'call_1', description: 'one' });
  // The template is stopped: its disk is the snapshot, and it costs nothing.
  const template = api.sandboxes.get('bx_1');
  assert.ok(template !== undefined);
  template.state = 'archived';

  await machine.run({ taskId: 'call_2', description: 'two' });
  assert.deepEqual(api.resumed, [], 'a stopped template is forked directly, never resumed for a task');
  assert.deepEqual(api.forks, ['bx_1', 'bx_1'], 'both forks came from the stopped template');
  assert.equal(api.created.length, 3, 'no second template was created');
});

test('prepare is the only path that resumes the template, and refresh stops it again', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0 } });
  const machine = machineFor(api);
  await machine.run({ taskId: 'call_1', description: 'one' });
  const template = api.sandboxes.get('bx_1');
  assert.ok(template !== undefined);
  template.state = 'archived';

  const prepared = await machine.prepare();
  assert.equal(prepared, 'bx_1');
  assert.deepEqual(api.resumed, ['bx_1'], 'prepare resumes it so it can be signed in');

  await machine.refresh();
  assert.ok(api.stopped.includes('bx_1'), 'refresh stops it again, which takes a fresh snapshot');
});

test('the template is never forked from a task sandbox', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0 } });
  const machine = machineFor(api);

  await machine.run({ taskId: 'call_1', description: 'one' });
  await machine.run({ taskId: 'call_2', description: 'two' });

  assert.deepEqual(new Set(api.forks), new Set(['bx_1']), 'every fork comes from the template, never from a fork');
  for (const body of api.forkBodies) {
    assert.equal('noEnv' in body, false, 'noEnv would strip the sign-in the template exists for');
  }
});

test('a wedged template is recreated rather than failing every task', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0 } });
  const machine = machineFor(api);
  await machine.run({ taskId: 'call_1', description: 'one' });

  const template = api.sandboxes.get('bx_1');
  assert.ok(template !== undefined);
  template.state = 'error';

  const outcome = await machine.run({ taskId: 'call_2', description: 'two' });
  assert.equal(outcome.status, 'completed');
  assert.notEqual(machine.templateId(), 'bx_1', 'a fresh template replaced the wedged one');
});

test('an unsigned fork says to sign in to the template', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 1, stderr: 'authentication required' } });
  const machine = machineFor(api);

  const outcome = await machine.run({ taskId: 'call_unsigned', description: 'hello' });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.stderr, /template sandbox/);
});
