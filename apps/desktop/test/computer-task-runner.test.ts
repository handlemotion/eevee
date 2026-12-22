import assert from 'node:assert/strict';
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  buildLocalClaudeMcpConfig,
  runLocalClaudeComputerTask,
  type LocalClaudeProgressEvent,
} from '../src/cua/claude-local-runner.js';
import type { CuaMcpSessionLike } from '../src/cua/driver.js';
import {
  ComputerTaskRunner,
  type ComputerTaskBackendLike,
  type ComputerTaskProgressReport,
} from '../src/cua/task-runner.js';
import { BackendClient } from '../src/backend-client.js';

interface MockChildHandle {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  killSignals: Array<NodeJS.Signals | number | undefined>;
  emitClose: (code: number | null) => void;
}

function createMockChild(opts?: { autoCloseOnSigterm?: boolean }): MockChildHandle {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const killSignals: Array<NodeJS.Signals | number | undefined> = [];
  let closed = false;

  const emitClose = (code: number | null) => {
    if (closed) return;
    closed = true;
    stdout.end();
    stderr.end();
    emitter.emit('close', code);
  };

  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 42424,
    kill(signal?: NodeJS.Signals | number) {
      killSignals.push(signal);
      if (opts?.autoCloseOnSigterm && signal === 'SIGTERM') {
        setTimeout(() => emitClose(143), 5);
      } else if (signal === 'SIGKILL') {
        setTimeout(() => emitClose(137), 5);
      }
      return true;
    },
  }) as unknown as ChildProcess;

  return { child, stdout, stderr, stdin, killSignals, emitClose };
}

test('buildLocalClaudeMcpConfig merges cua-driver with cloud mcpConfig', () => {
  const merged = buildLocalClaudeMcpConfig({
    mcpServers: {
      gmail: { type: 'http', url: 'https://mcp.example.com/gmail' },
    },
  });

  assert.ok(merged.mcpServers['cua-driver']);
  assert.deepEqual(merged.mcpServers.gmail, {
    type: 'http',
    url: 'https://mcp.example.com/gmail',
  });
});

test('runLocalClaudeComputerTask streams JSON lines, captures sessionId, emits progress, passes --resume, and cleans up temp MCP config', async () => {
  let capturedCommand = '';
  let capturedArgs: string[] = [];
  let tempMcpPath = '';
  let tempMcpContents = '';
  const progressEvents: LocalClaudeProgressEvent[] = [];

  const mockSpawn = ((command: string, args: readonly string[]) => {
    capturedCommand = command;
    capturedArgs = [...args];
    const mcpIdx = capturedArgs.indexOf('--mcp-config');
    assert.notEqual(mcpIdx, -1, 'expected --mcp-config flag');
    tempMcpPath = capturedArgs[mcpIdx + 1] ?? '';
    assert.ok(existsSync(tempMcpPath), 'temp MCP config should exist during spawn');
    tempMcpContents = readFileSync(tempMcpPath, 'utf8');

    const handle = createMockChild();
    queueMicrotask(() => {
      handle.stdout.write(
        `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-claude-99' })}\n`,
      );
      handle.stdout.write(
        `${JSON.stringify({
          type: 'assistant',
          session_id: 'sess-claude-99',
          message: {
            content: [
              { type: 'tool_use', name: 'mcp__cua-driver__list_apps', input: { activeOnly: true } },
            ],
          },
        })}\n`,
      );
      handle.stdout.write(
        `${JSON.stringify({
          type: 'assistant',
          session_id: 'sess-claude-99',
          message: {
            content: [{ type: 'text', text: 'Found Safari open on the main display.' }],
          },
        })}\n`,
      );
      handle.stdout.write(
        `${JSON.stringify({
          type: 'result',
          subtype: 'success',
          session_id: 'sess-claude-99',
          result: 'Safari is open and ready.',
        })}\n`,
      );
      handle.emitClose(0);
    });
    return handle.child;
  }) as unknown as typeof spawn;

  const result = await runLocalClaudeComputerTask({
    prompt: 'Check if Safari is open',
    resumeSessionId: 'sess-prev-42',
    mcpConfig: { mcpServers: { notes: { type: 'http', url: 'https://notes.local/mcp' } } },
    whichImpl: () => '/usr/local/bin/claude',
    spawnImpl: mockSpawn,
    onProgress: (ev) => progressEvents.push(ev),
  });

  assert.equal(capturedCommand, '/usr/local/bin/claude');
  assert.ok(capturedArgs.includes('-p'));
  assert.ok(capturedArgs.includes('Check if Safari is open'));
  assert.ok(capturedArgs.includes('--output-format'));
  assert.ok(capturedArgs.includes('stream-json'));
  assert.ok(capturedArgs.includes('--permission-mode'));
  assert.ok(capturedArgs.includes('bypassPermissions'));
  const resumeIdx = capturedArgs.indexOf('--resume');
  assert.notEqual(resumeIdx, -1);
  assert.equal(capturedArgs[resumeIdx + 1], 'sess-prev-42');

  const parsedMcp = JSON.parse(tempMcpContents) as { mcpServers: Record<string, unknown> };
  assert.ok(parsedMcp.mcpServers['cua-driver']);
  assert.ok(parsedMcp.mcpServers.notes);

  // Temp MCP config file must be cleaned up after execution.
  assert.equal(existsSync(tempMcpPath), false);

  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'sess-claude-99');
  assert.equal(result.summary, 'Safari is open and ready.');
  assert.equal(result.stepsUsed, 1);
  assert.ok(progressEvents.some((e) => e.tool === 'mcp__cua-driver__list_apps'));
  assert.ok(progressEvents.some((e) => e.sessionId === 'sess-claude-99'));
});

test('runLocalClaudeComputerTask detects [EEVEE_PAUSE] and pause_task markers', async () => {
  const mockSpawn = (() => {
    const handle = createMockChild();
    queueMicrotask(() => {
      handle.stdout.write(
        `${JSON.stringify({
          type: 'assistant',
          session_id: 'sess-pause-1',
          message: {
            content: [
              {
                type: 'text',
                text: '[EEVEE_PAUSE] Please complete the 2FA prompt in your browser.',
              },
            ],
          },
        })}\n`,
      );
      handle.emitClose(0);
    });
    return handle.child;
  }) as unknown as typeof spawn;

  const result = await runLocalClaudeComputerTask({
    prompt: 'Sign in to portal',
    whichImpl: () => '/usr/local/bin/claude',
    spawnImpl: mockSpawn,
  });

  assert.equal(result.ok, true);
  assert.equal(result.paused, true);
  assert.equal(result.pauseMessage, 'Please complete the 2FA prompt in your browser.');
  assert.equal(result.sessionId, 'sess-pause-1');

  const toolPauseSpawn = (() => {
    const handle = createMockChild();
    queueMicrotask(() => {
      handle.stdout.write(
        `${JSON.stringify({
          type: 'assistant',
          session_id: 'sess-pause-2',
          message: {
            content: [
              {
                type: 'tool_use',
                name: 'mcp__eevee__pause_task',
                input: { message: 'Confirm purchase amount before proceeding.' },
              },
            ],
          },
        })}\n`,
      );
      handle.emitClose(0);
    });
    return handle.child;
  }) as unknown as typeof spawn;

  const toolPauseResult = await runLocalClaudeComputerTask({
    prompt: 'Buy item',
    whichImpl: () => '/usr/local/bin/claude',
    spawnImpl: toolPauseSpawn,
  });

  assert.equal(toolPauseResult.ok, true);
  assert.equal(toolPauseResult.paused, true);
  assert.equal(toolPauseResult.pauseMessage, 'Confirm purchase amount before proceeding.');
  assert.equal(toolPauseResult.sessionId, 'sess-pause-2');
});

test('runLocalClaudeComputerTask respects AbortSignal with SIGTERM -> SIGKILL grace', async () => {
  let childHandle: MockChildHandle | undefined;
  let tempMcpPath = '';

  const mockSpawn = ((_command: string, args: readonly string[]) => {
    const mcpIdx = args.indexOf('--mcp-config');
    tempMcpPath = args[mcpIdx + 1] ?? '';
    // Do NOT exit on SIGTERM so we verify SIGKILL escalation after killGraceMs.
    childHandle = createMockChild({ autoCloseOnSigterm: false });
    return childHandle.child;
  }) as unknown as typeof spawn;

  const controller = new AbortController();
  const promise = runLocalClaudeComputerTask({
    prompt: 'Long running task',
    whichImpl: () => '/usr/local/bin/claude',
    spawnImpl: mockSpawn,
    signal: controller.signal,
    killGraceMs: 25,
  });

  setTimeout(() => controller.abort(new Error('Cancelled by user')), 10);

  const result = await promise;
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /Cancelled by user/);
  assert.deepEqual(childHandle?.killSignals, ['SIGTERM', 'SIGKILL']);
  assert.equal(existsSync(tempMcpPath), false);
});

test('ComputerTaskRunner falls back cleanly to CuaDesktopAgent when claude CLI is unavailable', async () => {
  const completed: Array<{ status: string; stdout: string }> = [];
  let polled = false;

  const backend: ComputerTaskBackendLike = {
    async pollComputerTask() {
      if (polled) return { task: null };
      polled = true;
      return {
        task: {
          id: 'task-fallback-1',
          description: 'Open Notes',
          model: 'gemini-2.5-flash',
          sessionId: 'sess-1',
          urgency: 'routine',
        },
      };
    },
    async completeComputerTask(_computerId, taskId, body) {
      completed.push({ status: body.status, stdout: body.stdout });
      return { ok: true, taskId, status: body.status };
    },
    async generateAgentTurn() {
      return {
        candidates: [{ content: { role: 'model', parts: [{ text: 'Opened Notes via CUA fallback.' }] } }],
      };
    },
  };

  const mockSession: CuaMcpSessionLike = {
    async connect() {},
    getTools() {
      return {
        tools: [{ name: 'list_apps' }],
        declarations: [{ name: 'list_apps', description: 'List apps', parameters: { type: 'object', properties: {} } }],
      };
    },
    async callTool() {
      return { isError: false, text: '[]', images: [] };
    },
    async close() {},
  };

  const runner = new ComputerTaskRunner({
    getBackend: () => backend,
    getComputerId: () => 'mac-1',
    isCloudSignedIn: () => true,
    engine: 'auto',
    detectClaudeCli: async () => null,
    createSession: () => mockSession,
  });

  const handled = await runner.pollOnce();
  assert.equal(handled, true);
  assert.deepEqual(completed, [{ status: 'completed', stdout: 'Opened Notes via CUA fallback.' }]);
  runner.dispose();
});

test('ComputerTaskRunner aborts active task when reportComputerTaskProgress returns { cancelled: true }', async () => {
  const progressCalls: ComputerTaskProgressReport[] = [];
  const completed: Array<{ status: string; error?: string | null; paused?: boolean; sessionId?: string }> = [];
  let abortedObserved = false;

  const backend: ComputerTaskBackendLike = {
    async pollComputerTask() {
      return {
        task: {
          id: 'task-cancel-1',
          description: 'Run long Claude task',
          model: null,
          sessionId: 'sess-1',
          urgency: 'routine',
        },
      };
    },
    async reportComputerTaskProgress(_computerId, _taskId, body) {
      progressCalls.push(body);
      return { ok: true, cancelled: true };
    },
    async completeComputerTask(_computerId, taskId, body) {
      completed.push({
        status: body.status,
        error: body.error,
        paused: body.paused,
        sessionId: body.sessionId,
      });
      return { ok: true, taskId, status: body.status };
    },
    async generateAgentTurn() {
      throw new Error('Should not call generateAgentTurn when Claude runner is active');
    },
  };

  const runner = new ComputerTaskRunner({
    getBackend: () => backend,
    getComputerId: () => 'mac-1',
    isCloudSignedIn: () => true,
    engine: 'auto',
    progressThrottleMs: 10,
    detectClaudeCli: async () => '/usr/local/bin/claude',
    claudeRunner: async (opts) =>
      new Promise((resolve) => {
        opts.onProgress?.({ step: 1, tool: 'bash', detail: '[1] bash(ls)', sessionId: 'sess-live-1' });
        const onAbort = () => {
          abortedObserved = true;
          resolve({
            ok: false,
            summary: '',
            logs: ['[1] bash(ls)'],
            stepsUsed: 1,
            sessionId: 'sess-live-1',
            error: opts.signal?.reason instanceof Error ? opts.signal.reason.message : 'Cancelled',
          });
        };
        if (opts.signal?.aborted) {
          onAbort();
        } else {
          opts.signal?.addEventListener('abort', onAbort, { once: true });
        }
      }),
  });

  const handled = await runner.pollOnce();
  assert.equal(handled, true);
  assert.equal(abortedObserved, true);
  assert.ok(progressCalls.length >= 1);
  assert.equal(completed.length, 1);
  assert.equal(completed[0]?.status, 'failed');
  assert.match(completed[0]?.error ?? '', /cancelled remotely/i);
  assert.equal(completed[0]?.sessionId, 'sess-live-1');
  runner.dispose();
});

test('ComputerTaskRunner passes paused and sessionId metadata on completeComputerTask', async () => {
  const completed: Array<{ status: string; paused?: boolean; pauseMessage?: string; sessionId?: string }> = [];

  const backend: ComputerTaskBackendLike = {
    async pollComputerTask() {
      return {
        task: {
          id: 'task-pause-1',
          description: 'Log in and wait for 2FA',
          model: null,
          sessionId: 'sess-1',
          urgency: 'routine',
        },
        resumeSessionId: 'sess-prev-1',
      };
    },
    async completeComputerTask(_computerId, taskId, body) {
      completed.push({
        status: body.status,
        paused: body.paused,
        pauseMessage: body.pauseMessage,
        sessionId: body.sessionId,
      });
      return { ok: true, taskId, status: body.status };
    },
    async generateAgentTurn() {
      throw new Error('Unused');
    },
  };

  let receivedResumeId: string | undefined;
  const runner = new ComputerTaskRunner({
    getBackend: () => backend,
    getComputerId: () => 'mac-1',
    isCloudSignedIn: () => true,
    engine: 'claude',
    detectClaudeCli: async () => '/usr/local/bin/claude',
    claudeRunner: async (opts) => {
      receivedResumeId = opts.resumeSessionId;
      return {
        ok: true,
        summary: 'Need 2FA code',
        logs: [],
        stepsUsed: 2,
        sessionId: 'sess-next-2',
        paused: true,
        pauseMessage: 'Need 2FA code',
      };
    },
  });

  const handled = await runner.pollOnce();
  assert.equal(handled, true);
  assert.equal(receivedResumeId, 'sess-prev-1');
  assert.deepEqual(completed, [
    {
      status: 'completed',
      paused: true,
      pauseMessage: 'Need 2FA code',
      sessionId: 'sess-next-2',
    },
  ]);
  runner.dispose();
});

test('BackendClient.reportComputerTaskProgress ignores 404 gracefully and returns remote cancel flag', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'Not Found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const client = new BackendClient('https://eevee.test', () => 'tok-1');
    const missing = await client.reportComputerTaskProgress('mac-1', 'task-1', { step: 1, detail: 'Working' });
    assert.deepEqual(missing, { ok: false });

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, cancelled: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const cancelled = await client.reportComputerTaskProgress('mac-1', 'task-1', { step: 2, detail: 'Still working' });
    assert.deepEqual(cancelled, { ok: true, cancelled: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
