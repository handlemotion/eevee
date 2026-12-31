import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CuaDesktopAgent,
  DEFAULT_CUA_AGENT_MODEL,
  ESCALATION_CUA_AGENT_MODEL,
  pruneOlderScreenshots,
  type CuaAgentTurnProvider,
  type GeminiContent,
} from '../src/cua/agent.js';
import {
  CuaMcpSession,
  EXCLUDED_CUA_TOOLS,
  filterAndBuildCuaDeclarations,
  findCuaDriverBinary,
  normalizeCuaToolResult,
  type CuaMcpSessionLike,
} from '../src/cua/driver.js';
import { ComputerTaskRunner, type ComputerTaskBackendLike } from '../src/cua/task-runner.js';

function createTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'eevee-cua-test-'));
}

test('findCuaDriverBinary respects explicit customPath override', () => {
  const dir = createTempDir();
  try {
    const fakeBin = join(dir, 'cua-driver');
    writeFileSync(fakeBin, '#!/bin/sh\necho "cua-driver 0.99.0"\n', 'utf8');
    chmodSync(fakeBin, 0o755);

    assert.equal(findCuaDriverBinary(fakeBin), fakeBin);
    assert.equal(findCuaDriverBinary(join(dir, 'missing-bin')), findCuaDriverBinary());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('filterAndBuildCuaDeclarations omits deprecated/housekeeping tools and sanitizes schemas', () => {
  const rawTools = [
    {
      name: 'get_window_state',
      description: 'Snapshot a window',
      inputSchema: { type: 'object', properties: { pid: { type: ['integer', 'null'] } }, additionalProperties: false },
    },
    { name: 'click', description: 'Click an element', inputSchema: { type: 'object', properties: { x: { type: 'number' } } } },
    ...Array.from(EXCLUDED_CUA_TOOLS).slice(0, 5).map((name) => ({ name, description: 'excluded' })),
  ];

  const { tools, declarations } = filterAndBuildCuaDeclarations(rawTools);
  assert.deepEqual(tools.map((t) => t.name), ['get_window_state', 'click']);
  assert.equal(declarations.length, 2);
  assert.equal(declarations[0]?.parameters.additionalProperties, undefined);
  const props = declarations[0]?.parameters.properties as Record<string, Record<string, unknown>>;
  assert.equal(props.pid?.type, 'integer');
  assert.equal(props.pid?.nullable, true);
});

test('normalizeCuaToolResult preserves base64 screenshot images and text', () => {
  const res = normalizeCuaToolResult({
    isError: false,
    content: [
      { type: 'text', text: 'Calculator window focused.' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ],
  });
  assert.equal(res.isError, false);
  assert.equal(res.text, 'Calculator window focused.');
  assert.deepEqual(res.images, [{ mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' }]);
});

test('CuaMcpSession speaks stdio JSON-RPC, filters tools, preserves images, and cleans up', async () => {
  const mockServerScript = `
    const rl = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    let sessionEnded = false;
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock-cua', version: '1.0' } } });
      } else if (msg.method === 'tools/list') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              { name: 'get_window_state', description: 'Capture window', inputSchema: { type: 'object', properties: {} } },
              { name: 'start_session', description: 'Start session', inputSchema: { type: 'object', properties: {} } },
              { name: 'end_session', description: 'End session', inputSchema: { type: 'object', properties: {} } },
              { name: 'replay_trajectory', description: 'Deprecated', inputSchema: { type: 'object', properties: {} } },
            ],
          },
        });
      } else if (msg.method === 'tools/call') {
        if (msg.params.name === 'start_session') {
          send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'started' }] } });
        } else if (msg.params.name === 'end_session') {
          sessionEnded = true;
          send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ended' }] } });
        } else if (msg.params.name === 'get_window_state') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [
                { type: 'text', text: 'Window tree: button[Submit]' },
                { type: 'image', mimeType: 'image/png', data: 'QUJDREVGRw==' },
              ],
            },
          });
        }
      }
    });
  `;

  const session = new CuaMcpSession({
    command: process.execPath,
    args: ['-e', mockServerScript],
    connectTimeoutMs: 5_000,
    callTimeoutMs: 5_000,
  });

  try {
    await session.connect();
    const { tools } = session.getTools();
    assert.deepEqual(tools.map((t) => t.name), ['get_window_state']);

    const call = await session.callTool('get_window_state', {});
    assert.equal(call.isError, false);
    assert.equal(call.text, 'Window tree: button[Submit]');
    assert.deepEqual(call.images, [{ mimeType: 'image/png', dataBase64: 'QUJDREVGRw==' }]);
  } finally {
    await session.close();
  }
});

test('pruneOlderScreenshots keeps only the latest N screenshots', () => {
  const contents: GeminiContent[] = [
    { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'img1' } }] },
    { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'img2' } }] },
    { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'img3' } }] },
  ];
  const pruned = pruneOlderScreenshots(contents, 2);
  assert.equal(pruned[0]?.parts[0]?.inlineData, undefined);
  assert.equal(pruned[0]?.parts[0]?.text, '[Earlier screenshot omitted]');
  assert.equal(pruned[1]?.parts[0]?.inlineData?.data, 'img2');
  assert.equal(pruned[2]?.parts[0]?.inlineData?.data, 'img3');
});

test('CuaDesktopAgent executes perceive-act-verify loop with screenshots and enforces maxSteps', async () => {
  let turnIndex = 0;
  const seenContents: GeminiContent[][] = [];

  const mockSession: CuaMcpSessionLike = {
    async connect() {},
    getTools() {
      return {
        tools: [{ name: 'get_window_state' }, { name: 'click' }],
        declarations: [
          { name: 'get_window_state', description: 'Capture', parameters: { type: 'object', properties: {} } },
          { name: 'click', description: 'Click', parameters: { type: 'object', properties: {} } },
        ],
      };
    },
    async callTool(name) {
      if (name === 'get_window_state') {
        return {
          isError: false,
          text: 'Display shows 42',
          images: [{ mimeType: 'image/png', dataBase64: `shot-${turnIndex}` }],
        };
      }
      return { isError: false, text: 'clicked', images: [] };
    },
    async close() {},
  };

  const mockProvider: CuaAgentTurnProvider = {
    async generateTurn(req) {
      seenContents.push(req.contents);
      turnIndex += 1;
      if (turnIndex === 1) {
        return {
          candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'get_window_state', args: {} } }] } }],
        };
      }
      return {
        candidates: [{ content: { role: 'model', parts: [{ text: 'Calculator shows 42.' }] } }],
      };
    },
  };

  const agent = new CuaDesktopAgent({
    provider: mockProvider,
    createSession: () => mockSession,
  });

  const result = await agent.run({ task: 'Verify Calculator displays 42' });
  assert.equal(result.ok, true);
  assert.equal(result.summary, 'Calculator shows 42.');
  assert.equal(result.stepsUsed, 2);
  // Turn 2 must have received the screenshot inlineData from get_window_state.
  const turn2Parts = seenContents[1]?.at(-1)?.parts ?? [];
  assert.ok(turn2Parts.some((p) => p.inlineData?.data === 'shot-1'));

  // Verify maxSteps cap.
  const loopingAgent = new CuaDesktopAgent({
    provider: {
      async generateTurn() {
        return {
          candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'click', args: {} } }] } }],
        };
      },
    },
    createSession: () => mockSession,
  });
  const capped = await loopingAgent.run({ task: 'Loop forever', maxSteps: 2 });
  assert.equal(capped.ok, false);
  assert.equal(capped.stepsUsed, 2);
  assert.match(capped.error ?? '', /maximum of 2 steps/);

  // Verify AbortSignal cancellation.
  const abortController = new AbortController();
  abortController.abort(new Error('User cancelled'));
  const cancelled = await agent.run({ task: 'Should not run', signal: abortController.signal });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.stepsUsed, 0);
});

test('ComputerTaskRunner polls, executes via CuaDesktopAgent, and reports completion', async () => {
  const completedPayloads: Array<{ computerId: string; taskId: string; status: string; stdout: string }> = [];
  let polled = false;

  const backend: ComputerTaskBackendLike = {
    async pollComputerTask() {
      if (polled) return { task: null };
      polled = true;
      return {
        task: {
          id: 'task-123',
          description: 'Check Calculator',
          model: 'gemini-2.5-flash',
          sessionId: 'voice-1',
          urgency: 'routine',
        },
      };
    },
    async completeComputerTask(computerId, taskId, body) {
      completedPayloads.push({ computerId, taskId, status: body.status, stdout: body.stdout });
      return { ok: true, taskId, status: body.status };
    },
    async generateAgentTurn() {
      return {
        candidates: [{ content: { role: 'model', parts: [{ text: 'Done: Calculator is open.' }] } }],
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
    getComputerId: () => 'comp-abc',
    isCloudSignedIn: () => true,
    createSession: () => mockSession,
    engine: 'cua',
  });

  const handled = await runner.pollOnce();
  assert.equal(handled, true);
  assert.deepEqual(completedPayloads, [
    {
      computerId: 'comp-abc',
      taskId: 'task-123',
      status: 'completed',
      stdout: 'Done: Calculator is open.',
    },
  ]);

  const idle = await runner.pollOnce();
  assert.equal(idle, false);
  runner.dispose();
});

test('CuaDesktopAgent defaults to gemini-3.5-flash-lite with low thinking and escalates to gemini-helium after 2 consecutive tool errors', async () => {
  assert.equal(DEFAULT_CUA_AGENT_MODEL, 'gemini-3.5-flash-lite');
  const seenModels: string[] = [];
  const seenLevels: Array<string | undefined> = [];
  let stepIdx = 0;

  const mockSession: CuaMcpSessionLike = {
    async connect() {},
    getTools() {
      return {
        tools: [{ name: 'click' }],
        declarations: [{ name: 'click', description: 'Click', parameters: { type: 'object', properties: {} } }],
      };
    },
    async callTool() {
      return { isError: true, text: 'element not found', images: [] };
    },
    async close() {},
  };

  const agent = new CuaDesktopAgent({
    provider: {
      async generateTurn(req) {
        seenModels.push(req.model);
        const tc = (req.generationConfig as { thinkingConfig?: { thinkingLevel?: string } } | undefined)?.thinkingConfig;
        seenLevels.push(tc?.thinkingLevel);
        stepIdx += 1;
        if (stepIdx <= 2) {
          return {
            candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'click', args: {} } }] } }],
          };
        }
        return {
          candidates: [{ content: { role: 'model', parts: [{ text: 'Recovered on escalation.' }] } }],
        };
      },
    },
    createSession: () => mockSession,
  });

  const res = await agent.run({ task: 'Click Submit button' });
  assert.equal(res.ok, true);
  assert.deepEqual(seenModels, [
    DEFAULT_CUA_AGENT_MODEL,
    DEFAULT_CUA_AGENT_MODEL,
    ESCALATION_CUA_AGENT_MODEL,
  ]);
  assert.deepEqual(seenLevels, ['low', 'low', 'medium']);
});
