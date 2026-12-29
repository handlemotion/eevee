import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { VpsWorkerConfig } from '../src/config.js';
import { executeCloudTask } from '../src/executor.js';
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
    cuaDriverBin: '/usr/local/bin/cua-driver',
    ...overrides,
  };
}

test('executeCloudTask routes to hosted Eevee engine and rejects missing taskRuntime token cleanly', async () => {
  const config = makeTestConfig();
  try {
    const res = await executeCloudTask(config, {
      task: {
        id: 't-no-runtime',
        description: 'Check status',
        runner: 'eevee',
        sessionId: 'browser',
        urgency: 'routine',
      },
    });
    assert.equal(res.status, 'failed');
    assert.match(res.error ?? '', /runtime token is missing/i);
  } finally {
    rmSync(join(config.workspaceDir, '..'), { recursive: true, force: true });
  }
});

test('VpsCloudWorker registers as cloud-worker, claims task, streams progress, and completes', async () => {
  const config = makeTestConfig({ display: '' });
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
              runner: 'eevee',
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

  const sessionDir = join(config.sessionsDir, 'task-abc');
  const worker = new VpsCloudWorker({
    config,
    fetchImpl: mockFetch,
    logger: { info() {}, warn() {}, error() {} },
    executeTask: async (_cfg, _claimed, cbs) => {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, 'session.jsonl'), '{"session_id":"s-1"}\n');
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
    await new Promise((r) => setTimeout(r, 80));

    const reg = requests.find((r) => r.url.endsWith('/v1/computers/register'));
    assert.ok(reg);
    assert.deepEqual((reg.body as { capabilities: string[] }).capabilities, [
      ...VPS_WORKER_CAPABILITIES,
    ]);
    assert.ok(requests.some((r) => r.url.endsWith('/tasks/task-abc/progress')));
    const complete = requests.find((r) => r.url.endsWith('/tasks/task-abc/complete'));
    assert.ok(complete);
    assert.equal((complete.body as { status: string }).status, 'completed');
    // Session dir MUST stay preserved after completion so Eevee can re-wake the same task via --resume.
    assert.equal(existsSync(sessionDir), true);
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
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(shutDown, true);
  } finally {
    worker.stop();
    rmSync(join(config.workspaceDir, '..'), { recursive: true, force: true });
  }
});

test('VpsCloudWorker.checkWatchdogs respects holdAliveUntil lease during live 3DS bank approvals', async () => {
  const config = makeTestConfig({ idleShutdownSeconds: 60 });
  mkdirSync(config.stateDir, { recursive: true });
  let shutdownCalled = false;
  const worker = new VpsCloudWorker({
    config,
    fetchImpl: (async () => new Response(JSON.stringify({ ok: true, suspended: false }), { status: 200 })) as typeof fetch,
    logger: { info() {}, warn() {}, error() {} },
    onIdleShutdown: () => {
      shutdownCalled = true;
    },
  });

  try {
    const now = Date.now();
    writeFileSync(
      join(config.stateDir, 'hold-alive.json'),
      JSON.stringify({ holdAliveUntil: now + 240_000, taskId: 'task-3ds', reason: 'awaiting_bank' }),
    );
    // Past idleShutdownSeconds (60s), worker MUST stay alive while 3DS lease is active
    assert.equal(worker.checkWatchdogs(now + 120_000), false);
    assert.equal(shutdownCalled, false);

    // Once the 3DS lease expires, idle shutdown proceeds cleanly
    assert.equal(worker.checkWatchdogs(now + 260_000), true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(shutdownCalled, true);
  } finally {
    worker.stop();
    rmSync(join(config.workspaceDir, '..'), { recursive: true, force: true });
  }
});

test('VpsCloudWorker prefers fast Fly /suspend over cold exit when server suspends idle VM', async () => {
  const config = makeTestConfig({ idleShutdownSeconds: 60 });
  let sleepCalls = 0;
  let shutdownCalled = false;
  const worker = new VpsCloudWorker({
    config,
    fetchImpl: (async (input) => {
      if (String(input).endsWith('/sleep')) {
        sleepCalls += 1;
        return new Response(JSON.stringify({ ok: true, suspended: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
    logger: { info() {}, warn() {}, error() {} },
    onIdleShutdown: () => {
      shutdownCalled = true;
    },
  });

  try {
    assert.equal(worker.checkWatchdogs(Date.now() + 120_000), true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sleepCalls, 1);
    assert.equal(shutdownCalled, false, 'worker should remain ready for RAM resume when Fly /suspend succeeds');
  } finally {
    worker.stop();
    rmSync(join(config.workspaceDir, '..'), { recursive: true, force: true });
  }
});
