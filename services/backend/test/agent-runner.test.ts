import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BoatClient,
  EphemeralMachine,
  chooseAgentCommand,
  commandLeaksSecret,
  redactSecrets,
} from '../src/delegation/index.js';
import { runLocalAgy } from '../src/delegation/local-agy.js';
import { FakeBoatApi } from './shims/boat-api.js';
import { testLogger } from './shims/logger.js';

const GEMINI_KEY = 'gk-live-abcdef123456';

test('the default is the subscription: agy on its own sign-in, no key injected', () => {
  const choice = chooseAgentCommand({ geminiApiKey: GEMINI_KEY });
  assert.equal(choice.runner, 'agy');
  assert.equal(choice.command, 'agy -p {task}');
  assert.deepEqual(choice.env, {}, 'a task must not spend API credit by default');
  assert.match(choice.note, /subscription sign-in/);
  assert.match(choice.note, /plan quota/);
});

test('api-key mode follows the Gemini key, and the note says what it bills', () => {
  const choice = chooseAgentCommand({ geminiApiKey: GEMINI_KEY }, undefined, 'api-key');
  assert.equal(choice.runner, 'agy');
  assert.equal(choice.command, 'agy -p {task}');
  assert.deepEqual(choice.env, { GEMINI_API_KEY: GEMINI_KEY });
  assert.equal(choice.keyName, 'GEMINI_API_KEY');
  assert.match(choice.note, /Gemini API/);
  assert.match(choice.note, /not AI Pro quota/);
  assert.equal(commandLeaksSecret(choice), false, 'the key is never in the command');
});

test('api-key mode with no key still runs agy on its own sign-in, and says so', () => {
  const choice = chooseAgentCommand({}, undefined, 'api-key');
  assert.equal(choice.runner, 'agy');
  assert.deepEqual(choice.env, {});
  assert.match(choice.note, /own sign-in/);
});

test('claude and codex are alternatives behind the same interface', () => {
  const claude = chooseAgentCommand({ anthropicApiKey: 'sk-ant-123456' }, undefined, 'api-key');
  assert.equal(claude.runner, 'claude');
  assert.equal(claude.command, 'claude -p {task}');
  assert.deepEqual(claude.env, { ANTHROPIC_API_KEY: 'sk-ant-123456' });

  const codex = chooseAgentCommand({ openaiApiKey: 'sk-openai-123456' }, undefined, 'api-key');
  assert.equal(codex.runner, 'codex');
  assert.equal(codex.command, 'codex exec {task}');
  assert.deepEqual(codex.env, { OPENAI_API_KEY: 'sk-openai-123456' });
});

test('an explicit command override wins and still gets its own key', () => {
  const choice = chooseAgentCommand(
    { geminiApiKey: GEMINI_KEY, anthropicApiKey: 'sk-ant-123456' },
    'claude -p {task}',
    'subscription',
  );
  assert.equal(choice.runner, 'claude');
  assert.deepEqual(choice.env, { ANTHROPIC_API_KEY: 'sk-ant-123456' });
});

test('the key reaches the sandbox through env only, never through the command or a log line', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0, stdout: `working with ${GEMINI_KEY}` } });
  const log = testLogger();
  const choice = chooseAgentCommand({ geminiApiKey: GEMINI_KEY }, undefined, 'api-key');
  const client = new BoatClient({ apiKey: 'boat_test_key', fetchImpl: api.fetch as unknown as typeof fetch });
  const machine = new EphemeralMachine({
    client,
    taskCommand: choice.command,
    taskEnv: choice.env,
    ttlSeconds: 600,
    pollMs: 1,
    startTimeoutMs: 5_000,
    log,
  });

  const outcome = await machine.run({ taskId: 'call_env', description: 'summarise the repo' });
  assert.equal(outcome.status, 'completed');

  const created = api.createdBodies[0];
  assert.ok(created !== undefined);
  assert.deepEqual(created.env, { GEMINI_API_KEY: GEMINI_KEY }, 'the key travels as sandbox env');

  assert.equal(api.commands.length, 1);
  const command = api.commands[0] ?? '';
  assert.match(command, /^agy -p /);
  assert.ok(!command.includes(GEMINI_KEY), 'the command string never carries the key');

  for (const line of log.lines) {
    assert.ok(!line.message.includes(GEMINI_KEY), 'no log line carries the key');
  }
  assert.ok(!outcome.stdout.includes(GEMINI_KEY), 'output that echoes the key comes back redacted');
  assert.match(outcome.stdout, /\[redacted\]/);
});

test('the default subscription run sends no env to the sandbox at all', async () => {
  const api = new FakeBoatApi({ command: { exitCode: 0 } });
  const client = new BoatClient({ apiKey: 'boat_test_key', fetchImpl: api.fetch as unknown as typeof fetch });
  const machine = new EphemeralMachine({
    client,
    taskCommand: 'agy -p {task}',
    taskEnv: {},
    ttlSeconds: 600,
    pollMs: 1,
    startTimeoutMs: 5_000,
    log: testLogger(),
  });

  const choice = chooseAgentCommand({ geminiApiKey: GEMINI_KEY });
  const subscriptionMachine = new EphemeralMachine({
    client,
    taskCommand: choice.command,
    taskEnv: choice.env,
    ttlSeconds: 600,
    pollMs: 1,
    startTimeoutMs: 5_000,
    log: testLogger(),
  });

  await subscriptionMachine.run({ taskId: 'call_nokey', description: 'hello' });
  assert.equal(api.createdBodies[0]?.env, undefined, 'no API key reaches a subscription sandbox');
  assert.match(api.commands[0] ?? '', /^agy -p /);
});

test('the local runner passes the key as a child variable and redacts its output', async () => {
  // `node -p <expression>` is exactly the `-p` shape the local runner uses.
  const run = await runLocalAgy({
    bin: process.execPath,
    task: 'process.env.GEMINI_API_KEY',
    cwd: process.cwd(),
    timeoutMs: 20_000,
    env: { GEMINI_API_KEY: GEMINI_KEY },
  });

  assert.equal(run.exitCode, 0);
  assert.equal(run.stderr, '');
  assert.equal(run.stdout.trim(), '[redacted]', 'the child saw the key, and the output was scrubbed');
});

test('an unsigned sandbox says to sign in instead of looking like a random failure', async () => {
  const api = new FakeBoatApi({
    command: { exitCode: 1, stderr: 'authentication required: run `agy` once to sign in' },
  });
  const client = new BoatClient({ apiKey: 'boat_test_key', fetchImpl: api.fetch as unknown as typeof fetch });
  const machine = new EphemeralMachine({
    client,
    taskCommand: 'agy -p {task}',
    taskEnv: {},
    ttlSeconds: 600,
    pollMs: 1,
    startTimeoutMs: 5_000,
    log: testLogger(),
  });

  const outcome = await machine.run({ taskId: 'call_unsigned', description: 'hello' });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.stderr, /no agy sign-in/);
  assert.match(outcome.stderr, /template sandbox/);
});

test('redaction leaves ordinary text alone', () => {
  assert.equal(redactSecrets('nothing secret here', ['gk-live-abcdef123456']), 'nothing secret here');
  assert.equal(redactSecrets('key gk-live-abcdef123456 end', ['gk-live-abcdef123456']), 'key [redacted] end');
});
