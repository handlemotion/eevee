import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { VpsWorkerConfig } from '../src/config.js';
import {
  buildClaudeMcpConfigForVps,
  executeCloudTask,
  type ClaimedCloudTask,
} from '../src/executor.js';
import { VPS_WORKER_CAPABILITIES, VpsCloudWorker } from '../src/worker.js';

function makeTestConfig(overrides: Partial<VpsWorkerConfig> = {}): VpsWorkerConfig {
  const dir = mkdtempSync(join(tmpdir(), 'eevee-vps-test-'));
  return {
    serverUrl: 'https://eevee.test',
    token: 'test-token',
    workerId: 'vps-test-1',
    workerName: "Eevee's Machine",
    workspaceDir: join(dir, 'workspace'),
    stateDir: join(dir, 'state'),
    sessionsDir: join(dir, 'sessions'),
    display: ':99',
    maxConcurrency: 2,
    pollIntervalMs: 100,
    progressIntervalMs: 80,
    defaultTimeoutSeconds: 30,
    idleShutdownSeconds: 0,
    maxUptimeSeconds: 0,
    claudeBin: 'claude',
    codexBin: 'codex',
    agyBin: 'agy',
    cuaDriverBin: '/usr/local/bin/cua-driver',
    ...overrides,
  };
}

test('buildClaudeMcpConfigForVps always includes cua-driver computer MCP alongside remote MCP servers', () => {
  const claimed: ClaimedCloudTask = {
    task: {
      id: 't-1',
      description: 'Open browser',
      runner: 'claude',
      sessionId: 'browser',
      urgency: 'routine',
    },
    mcpConfig: {
      mcpServers: {
        linear: { url: 'https://mcp.linear.app/sse', headers: { authorization: 'Bearer abc' } },
      },
    },
  };

  const parsed = JSON.parse(buildClaudeMcpConfigForVps(claimed, '/opt/bin/cua-driver')) as {
    mcpServers: Record<string, Record<string, unknown>>;
  };

  assert.deepEqual(parsed.mcpServers.computer, {
    command: '/opt/bin/cua-driver',
    args: ['mcp'],
  });
  assert.deepEqual(parsed.mcpServers.linear, {
    type: 'http',
    url: 'https://mcp.linear.app/sse',
    headers: { authorization: 'Bearer abc' },
  });
});

test('executeCloudTask runs Claude Code with cua-driver MCP, isolated task dir, eevee-todo/vault helpers, and cleans up', async () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'eevee-fake-claude-'));
  const fakeClaude = join(fixtureDir, 'fake-claude.cjs');
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
const mcpIdx = args.indexOf('--mcp-config');
const mcpJson = JSON.parse(fs.readFileSync(args[mcpIdx + 1], 'utf8'));
const todoOut = execFileSync('eevee-todo', ['title', 'Check VPS'], { encoding: 'utf8' });
const vaultVal = execFileSync('eevee-vault', ['field', 'demo', 'api_key'], { encoding: 'utf8' });
process.stdout.write(todoOut);
process.stdout.write(JSON.stringify({
  display: process.env.DISPLAY,
  taskDir: process.env.EEVEE_TASK_DIR,
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
  leakedEeveeToken: Boolean(process.env.EEVEE_TOKEN),
  leakedAnthropicKey: Boolean(process.env.ANTHROPIC_API_KEY),
  hasClaudeOauth: Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN),
  hasSettingsFlag: args.includes('--settings'),
  hasRuntimeJson: fs.existsSync(require('node:path').join(process.env.EEVEE_TASK_DIR, 'runtime.json')),
  hasComputerMcp: Boolean(mcpJson.mcpServers?.computer),
  computerCmd: mcpJson.mcpServers?.computer?.command,
  vaultVal,
  args,
}) + '\\n');
`,
    { mode: 0o755 },
  );

  const config = makeTestConfig({ claudeBin: fakeClaude });
  const prevEeveeTok = process.env.EEVEE_TOKEN;
  const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
  process.env.EEVEE_TOKEN = 'must-not-leak';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-api-must-not-leak';
  try {
    const res = await executeCloudTask(config, {
      task: {
        id: 'task-12345678',
        description: 'Run test',
        runner: 'claude',
        model: 'claude-sonnet-4-6',
        sessionId: 'browser',
        urgency: 'routine',
      },
      prompt: 'Do the thing',
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-test-token' },
      taskRuntime: {
        serverUrl: 'https://eevee.test',
        taskId: 'task-12345678',
        token: 'task-scoped-token',
      },
      vaultItems: [
        { name: 'demo', title: 'Demo', kind: 'api_key', values: { api_key: 'secret-xyz' } },
      ],
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.exitCode, 0);
    const lines = res.stdout.trim().split('\n');
    const info = JSON.parse(lines[lines.length - 1]!) as {
      display: string;
      taskDir: string;
      claudeConfigDir: string;
      leakedEeveeToken: boolean;
      leakedAnthropicKey: boolean;
      hasClaudeOauth: boolean;
      hasSettingsFlag: boolean;
      hasRuntimeJson: boolean;
      hasComputerMcp: boolean;
      computerCmd: string;
      vaultVal: string;
      args: string[];
    };
    assert.equal(info.display, ':99');
    assert.equal(info.leakedEeveeToken, false);
    assert.equal(info.leakedAnthropicKey, false);
    assert.equal(info.hasClaudeOauth, true);
    assert.equal(info.hasSettingsFlag, true);
    assert.equal(info.hasRuntimeJson, true);
    assert.ok(info.claudeConfigDir.startsWith(config.sessionsDir));
    assert.equal(info.hasComputerMcp, true);
    assert.equal(info.computerCmd, '/usr/local/bin/cua-driver');
    assert.equal(info.vaultVal, 'secret-xyz');
    assert.ok(info.args.includes('--dangerously-skip-permissions'));
    assert.ok(info.args.includes('--model'));
    assert.ok(info.args.includes('claude-sonnet-4-6'));
    // Isolated task dir (containing vault.json & claude-mcp.json) must be cleaned up on exit.
    assert.equal(existsSync(info.taskDir), false);
  } finally {
    if (prevEeveeTok === undefined) delete process.env.EEVEE_TOKEN;
    else process.env.EEVEE_TOKEN = prevEeveeTok;
    if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
    rmSync(fixtureDir, { recursive: true, force: true });
    rmSync(join(config.workspaceDir, '..'), { recursive: true, force: true });
  }
});

test('executeCloudTask rejects Claude tasks without CLAUDE_CODE_OAUTH_TOKEN from Eevee', async () => {
  const config = makeTestConfig();
  try {
    const res = await executeCloudTask(config, {
      task: {
        id: 'task-no-auth',
        description: 'Run without token',
        runner: 'claude',
        sessionId: 'browser',
        urgency: 'routine',
      },
    });
    assert.equal(res.status, 'failed');
    assert.match(res.error ?? '', /Claude Code is not connected/i);
  } finally {
    rmSync(join(config.workspaceDir, '..'), { recursive: true, force: true });
  }
});

test('executeCloudTask terminates child immediately when progress endpoint signals cancellation', async () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'eevee-fake-slow-'));
  const fakeSlow = join(fixtureDir, 'fake-slow.cjs');
  writeFileSync(
    fakeSlow,
    `#!/usr/bin/env node
console.log('starting');
setInterval(() => console.log('tick'), 1000);
`,
    { mode: 0o755 },
  );

  const config = makeTestConfig({ claudeBin: fakeSlow, progressIntervalMs: 60 });
  try {
    let progressCalls = 0;
    const res = await executeCloudTask(
      config,
      {
        task: {
          id: 'task-cancel-1',
          description: 'Long running task',
          runner: 'claude',
          sessionId: 'browser',
          urgency: 'routine',
        },
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-test-token' },
      },
      {
        onProgress: async () => {
          progressCalls++;
          return { cancelled: true };
        },
      },
    );

    assert.equal(res.cancelled, true);
    assert.equal(res.status, 'failed');
    assert.ok(progressCalls >= 1);
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
    rmSync(join(config.workspaceDir, '..'), { recursive: true, force: true });
  }
});

test('VpsCloudWorker registers as cloud-worker, claims task, streams progress, and completes', async () => {
  const config = makeTestConfig();
  const requests: Array<{ url: string; method: string; body?: unknown }> = [];
  let polled = false;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body });

    if (url.endsWith('/v1/computers/register')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes('/poll')) {
      if (!polled) {
        polled = true;
        return new Response(
          JSON.stringify({
            task: {
              id: 'task-abc',
              description: 'Say hello',
              runner: 'claude',
              sessionId: 'browser',
              urgency: 'routine',
            },
            prompt: 'Say hello',
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ task: null }), { status: 200 });
    }
    if (url.endsWith('/progress')) {
      return new Response(JSON.stringify({ ok: true, cancelled: false }), { status: 200 });
    }
    if (url.endsWith('/complete')) {
      return new Response(JSON.stringify({ ok: true, taskId: 'task-abc', status: 'completed' }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
  }) as typeof fetch;

  const worker = new VpsCloudWorker({
    config,
    fetchImpl: mockFetch,
    logger: { info() {}, warn() {}, error() {} },
    executeTask: async (_cfg, _claimed, cbs) => {
      await cbs?.onProgress?.({ stdoutDelta: 'working...\n', stderrDelta: '' });
      return {
        status: 'completed',
        stdout: 'working...\ndone\n',
        stderr: '',
        exitCode: 0,
        error: null,
        cancelled: false,
        timedOut: false,
      };
    },
  });

  try {
    await worker.register();
    const claimed = await worker.pollOnce();
    assert.equal(claimed, 1);
    await new Promise((r) => setTimeout(r, 50));

    const reg = requests.find((r) => r.url.endsWith('/v1/computers/register'));
    assert.ok(reg);
    assert.deepEqual((reg.body as { capabilities: string[] }).capabilities, [
      ...VPS_WORKER_CAPABILITIES,
    ]);
    assert.ok(requests.some((r) => r.url.endsWith('/tasks/task-abc/progress')));
    const complete = requests.find((r) => r.url.endsWith('/tasks/task-abc/complete'));
    assert.ok(complete);
    assert.equal((complete.body as { status: string }).status, 'completed');
  } finally {
    worker.stop();
    rmSync(join(config.workspaceDir, '..'), { recursive: true, force: true });
  }
});

test('VpsCloudWorker triggers onIdleShutdown even when poll requests fail with 500', async () => {
  const config = makeTestConfig({ idleShutdownSeconds: 0.05 as unknown as number });
  let shutDown = false;
  const worker = new VpsCloudWorker({
    config,
    fetchImpl: (async () => new Response('D1 error', { status: 500 })) as typeof fetch,
    logger: { info() {}, warn() {}, error() {} },
    onIdleShutdown: () => {
      shutDown = true;
    },
  });

  try {
    await new Promise((r) => setTimeout(r, 70));
    await worker.pollOnce();
    assert.equal(shutDown, true);
  } finally {
    worker.stop();
    rmSync(join(config.workspaceDir, '..'), { recursive: true, force: true });
  }
});
