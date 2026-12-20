/**
 * Generates the self-contained, zero-dependency Node.js scripts installed inside
 * the user's persistent Boat.dev chat sandbox:
 *
 * 1. `~/.eevee/eevee-bridge.cjs` — Hardened single-instance bridge that receives
 *    real-time WebSocket turn pushes from `apps/server` (falling back seamlessly
 *    to 1200ms HTTP polling), executes unmodified `agy -p` in an isolated process
 *    group with strict timeouts & signal traps, and self-exits if idle for 12
 *    minutes so no orphan process ever lingers.
 *
 * 2. `~/.eevee/eevee-mcp.cjs` — Stdio JSON-RPC 2.0 MCP server wired into
 *    `~/.gemini/config/mcp_config.json` exposing Eevee's shared MemoryEngine,
 *    TaskCoordinator (`delegate_task`, `list_tasks`, `cancel_task`), and
 *    ConfirmationStoreObject (`request_confirmation`).
 */

import { shellQuote } from '../boat/client.js';

export const EEVEE_BRIDGE_JS = `#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SERVER_URL = (process.env.EEVEE_SERVER_URL || '').replace(/\\/+$/, '');
const TOKEN_FILE = process.env.EEVEE_BRIDGE_TOKEN_FILE || path.join(process.env.HOME || '/root', '.eevee', 'bridge-token');
const MODEL = (process.env.EEVEE_CHAT_MODEL || '').trim();
const PID_FILE = '/tmp/eevee-chat-bridge.pid';
const POLL_INTERVAL_MS = 1200;
const TURN_TIMEOUT_MS = 120_000;
const SELF_EXIT_IDLE_MS = 12 * 60_000; // 2m safety margin past DO's 10m idle stop
const WS_PING_INTERVAL_MS = 25_000;
const WS_REPLY_ACK_TIMEOUT_MS = 3_000;
const WS_RECONNECT_MIN_MS = 1_000;
const WS_RECONNECT_MAX_MS = 30_000;

if (!SERVER_URL) {
  console.error('[eevee-bridge] EEVEE_SERVER_URL is required');
  process.exit(1);
}

let BRIDGE_TOKEN = '';
try {
  BRIDGE_TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
} catch (err) {
  console.error('[eevee-bridge] failed to read token file:', err.message);
  process.exit(1);
}
if (!BRIDGE_TOKEN) {
  console.error('[eevee-bridge] empty bridge token');
  process.exit(1);
}

// --- Single-instance PID + /proc/<pid>/cmdline lock ---
function isExistingBridgeAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const cmdline = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8');
    return cmdline.includes('eevee-bridge.cjs');
  } catch {
    return true;
  }
}

try {
  if (fs.existsSync(PID_FILE)) {
    const oldPid = Number.parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
    if (isExistingBridgeAlive(oldPid)) {
      // Already running cleanly — exit 0 for idempotent wake.
      process.exit(0);
    }
    try { fs.unlinkSync(PID_FILE); } catch {}
  }
  fs.writeFileSync(PID_FILE, String(process.pid) + '\\n', { mode: 0o600, flag: 'wx' });
} catch (err) {
  if (err && err.code === 'EEXIST') process.exit(0);
  console.error('[eevee-bridge] lock error:', err.message);
  process.exit(1);
}

// --- Orphan-proof child process group management ---
let activeChild = null;
let shuttingDown = false;
let lastActivityAt = Date.now();
let ws = null;
let wsOpen = false;
let wsReconnectMs = WS_RECONNECT_MIN_MS;
let wsReconnectTimer = null;
let wsPingTimer = null;
let processingTurn = false;
const turnQueue = [];
const seenTurns = new Set();
const pendingReplyAcks = new Map();

function killActiveChildGroup(signal) {
  const child = activeChild;
  if (!child || !child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch {}
  }
}

function cleanupLock() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const current = Number.parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
      if (current === process.pid) fs.unlinkSync(PID_FILE);
    }
  } catch {}
}

function closeWebSocket() {
  wsOpen = false;
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (wsPingTimer) {
    clearInterval(wsPingTimer);
    wsPingTimer = null;
  }
  if (ws) {
    try { ws.close(1000, 'shutdown'); } catch {}
    ws = null;
  }
}

function shutdown(reason, code) {
  if (shuttingDown) return;
  shuttingDown = true;
  closeWebSocket();
  killActiveChildGroup('SIGTERM');
  setTimeout(() => {
    killActiveChildGroup('SIGKILL');
    cleanupLock();
    process.exit(code);
  }, 2500).unref();
  if (!activeChild) {
    cleanupLock();
    process.exit(code);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGHUP', () => shutdown('SIGHUP', 0));
process.on('uncaughtException', (err) => {
  console.error('[eevee-bridge] uncaught:', err && err.name ? err.name : 'error');
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', () => {
  shutdown('unhandledRejection', 1);
});
process.on('exit', () => {
  killActiveChildGroup('SIGKILL');
  cleanupLock();
});

async function api(method, pathname, body) {
  const res = await fetch(SERVER_URL + pathname, {
    method,
    headers: {
      authorization: 'Bearer ' + BRIDGE_TOKEN,
      'content-type': 'application/json',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (res.status === 401 || res.status === 410) {
    shutdown('auth_revoked', 0);
    return null;
  }
  const text = await res.text();
  let parsed = {};
  if (text.trim()) {
    try { parsed = JSON.parse(text); } catch { parsed = {}; }
  }
  return { status: res.status, ok: res.ok, body: parsed };
}

function runAgyTurn(prompt, modelOverride) {
  return new Promise((resolve) => {
    const args = ['-p', prompt, '--dangerously-skip-permissions'];
    const chosenModel = (modelOverride || MODEL || '').trim();
    if (chosenModel) {
      args.push('--model', chosenModel);
    }

    const childEnv = {
      ...process.env,
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent/no-keyring',
      PATH: (process.env.HOME || '/root') + '/.local/bin:' + (process.env.PATH || '/usr/local/bin:/usr/bin:/bin'),
    };
    delete childEnv.EEVEE_BRIDGE_TOKEN;

    const child = spawn('agy', args, {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
    });
    activeChild = child;

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killActiveChildGroup('SIGTERM');
      setTimeout(() => killActiveChildGroup('SIGKILL'), 3000).unref();
    }, TURN_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      stdout = (stdout + chunk.toString('utf8')).slice(-64_000);
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-16_000);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      resolve({ ok: false, stdout: '', error: 'agy spawn error: ' + err.message, timedOut: false });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      if (timedOut) {
        resolve({
          ok: false,
          stdout: '',
          error: 'took too long on that one — try sending that again',
          timedOut: true,
        });
        return;
      }
      const cleanStdout = stdout.trim();
      const cleanStderr = stderr.trim();
      if (code === 0 && !cleanStdout) {
        resolve({
          ok: false,
          stdout: '',
          error: cleanStderr.slice(-240) || 'empty response from agy',
          timedOut: false,
          emptyOutput: true,
        });
        return;
      }
      resolve({
        ok: code === 0,
        stdout: cleanStdout,
        error: code === 0 ? null : (cleanStderr.slice(-240) || ('agy exited with code ' + code)),
        timedOut: false,
        emptyOutput: false,
      });
    });
  });
}

async function deliverReply(payload) {
  if (ws && wsOpen && ws.readyState === 1) {
    const acked = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingReplyAcks.delete(payload.turnId);
        resolve(false);
      }, WS_REPLY_ACK_TIMEOUT_MS);
      pendingReplyAcks.set(payload.turnId, () => {
        clearTimeout(timer);
        pendingReplyAcks.delete(payload.turnId);
        resolve(true);
      });
      try {
        ws.send(JSON.stringify({ type: 'reply', ...payload }));
      } catch {
        clearTimeout(timer);
        pendingReplyAcks.delete(payload.turnId);
        resolve(false);
      }
    });
    if (acked) return;
  }
  await api('POST', '/v1/imessage/bridge/reply', payload);
}

async function drainTurnQueue() {
  if (processingTurn || shuttingDown) return;
  processingTurn = true;
  try {
    while (!shuttingDown && turnQueue.length > 0) {
      const turn = turnQueue.shift();
      lastActivityAt = Date.now();
      let result = await runAgyTurn(String(turn.prompt || ''), turn.model);
      if (!shuttingDown && result.emptyOutput && !result.timedOut) {
        // Retry once on transient empty stdout from headless agy -p before surfacing fallback.
        result = await runAgyTurn(String(turn.prompt || ''), turn.model);
      }
      lastActivityAt = Date.now();
      try {
        await deliverReply({
          turnId: turn.turnId,
          ok: result.ok,
          reply: result.stdout || (result.timedOut ? result.error : ''),
          error: result.error,
        });
      } catch {
        // Transient network hiccup; DO timeout safety net handles unacked turns.
      }
    }
  } finally {
    processingTurn = false;
  }
}

function enqueueTurn(turn) {
  if (!turn || !turn.turnId) return;
  if (seenTurns.has(turn.turnId)) return;
  seenTurns.add(turn.turnId);
  if (seenTurns.size > 64) {
    const first = seenTurns.values().next().value;
    if (first !== undefined) seenTurns.delete(first);
  }
  turnQueue.push(turn);
  void drainTurnQueue();
}

function scheduleWsReconnect() {
  if (shuttingDown || wsReconnectTimer) return;
  const delay = wsReconnectMs;
  wsReconnectMs = Math.min(wsReconnectMs * 2, WS_RECONNECT_MAX_MS);
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    connectWebSocket();
  }, delay);
  wsReconnectTimer.unref();
}

function connectWebSocket() {
  if (shuttingDown || typeof globalThis.WebSocket !== 'function') return;
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;

  const wsUrl =
    SERVER_URL.replace(/^http/i, 'ws') +
    '/v1/imessage/bridge/ws?token=' +
    encodeURIComponent(BRIDGE_TOKEN);

  let socket;
  try {
    socket = new globalThis.WebSocket(wsUrl);
  } catch {
    scheduleWsReconnect();
    return;
  }
  ws = socket;

  socket.addEventListener('open', () => {
    if (ws !== socket) return;
    wsOpen = true;
    wsReconnectMs = WS_RECONNECT_MIN_MS;
    if (wsPingTimer) clearInterval(wsPingTimer);
    wsPingTimer = setInterval(() => {
      if (ws === socket && wsOpen && socket.readyState === 1) {
        try { socket.send(JSON.stringify({ type: 'ping' })); } catch {}
      }
    }, WS_PING_INTERVAL_MS);
    wsPingTimer.unref();
  });

  socket.addEventListener('message', (event) => {
    const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'drain') {
      shutdown('server_drain', 0);
      return;
    }
    if (msg.type === 'reply_ack' && typeof msg.turnId === 'string') {
      const resolveAck = pendingReplyAcks.get(msg.turnId);
      if (resolveAck) resolveAck();
      return;
    }
    if (msg.type === 'turn' && msg.turn) {
      enqueueTurn(msg.turn);
    }
  });

  const handleDisconnect = () => {
    if (ws === socket) {
      ws = null;
      wsOpen = false;
      if (wsPingTimer) {
        clearInterval(wsPingTimer);
        wsPingTimer = null;
      }
    }
    if (!shuttingDown) {
      scheduleWsReconnect();
    }
  };

  socket.addEventListener('close', handleDisconnect);
  socket.addEventListener('error', handleDisconnect);
}

async function loop() {
  connectWebSocket();
  while (!shuttingDown) {
    if (!processingTurn && Date.now() - lastActivityAt > SELF_EXIT_IDLE_MS) {
      shutdown('idle_watchdog', 0);
      return;
    }

    if (!wsOpen && !processingTurn) {
      try {
        const res = await api('GET', '/v1/imessage/bridge/poll');
        if (!res) return;
        if (res.ok && res.body && res.body.action === 'drain') {
          shutdown('server_drain', 0);
          return;
        }
        if (res.ok && res.body && res.body.turn) {
          enqueueTurn(res.body.turn);
          await drainTurnQueue();
          continue;
        }
      } catch {
        // Transient network hiccup; retry on next tick.
      }
    }

    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

loop();
`;

export const EEVEE_MCP_JS = `#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const SERVER_URL = (process.env.EEVEE_SERVER_URL || '').replace(/\\/+$/, '');
const TOKEN_FILE = process.env.EEVEE_BRIDGE_TOKEN_FILE || path.join(process.env.HOME || '/root', '.eevee', 'bridge-token');

function readToken() {
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { return ''; }
}

const TOOLS = [
  {
    name: 'search_memory',
    description: 'Search Eevee shared memory (same memory engine as voice Eevee) for user facts, preferences, and context.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        kind: { type: 'string', description: 'Optional kind filter (fact, preference, task, contact, summary)' },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
      required: ['query'],
    },
  },
  {
    name: 'save_memory',
    description: 'Save a durable fact or preference to Eevee shared memory so both voice and text Eevee remember it.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Concise memory statement to store' },
        kind: { type: 'string', description: 'fact | preference | task | contact | summary' },
      },
      required: ['text'],
    },
  },
  {
    name: 'delegate_task',
    description: "Hidden backend worker strictly for heavy coding, deploys, shell commands, browser automation, or controlling the user's desktop via Cua Driver. NEVER use this for email/inbox checks, thread lookups, Drive docs/sheets/files, calendars, meetings, or anything your connected MCP tools can do directly — even if it takes multiple sequential MCP calls. Never pass chat history; pass one self-contained instruction. NEVER mention tasks, background tasks, sandboxes, or task IDs to the user.",
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'One self-contained internal instruction' },
        target: {
          type: 'string',
          enum: ['auto', 'computer', 'cloud'],
          description: "Use 'computer' to control apps, windows, browser tabs, or UI on the user's desktop via Cua Driver; 'cloud' for isolated cloud sandboxes; defaults to 'auto' (cloud when connected, otherwise your computer).",
        },
        urgency: { type: 'string', enum: ['routine', 'urgent'] },
        timeoutSeconds: { type: 'integer', minimum: 30, maximum: 1800 },
      },
      required: ['task'],
    },
  },
  {
    name: 'list_tasks',
    description: 'List recent and currently running background tasks for the user.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
    },
  },
  {
    name: 'cancel_task',
    description: 'Cancel a running or queued background task by taskId.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'react_message',
    description: 'Send an iMessage tapback reaction (love, like, dislike, laugh, emphasize, question) to a user message. If the reaction alone is the best response, return [NO_REPLY] as your text output.',
    inputSchema: {
      type: 'object',
      properties: {
        messageId: { type: 'string', description: 'The messageId of the incoming iMessage to react to' },
        reaction: {
          type: 'string',
          enum: ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question'],
          description: 'Tapback reaction type',
        },
      },
      required: ['messageId', 'reaction'],
    },
  },
  {
    name: 'request_confirmation',
    description: 'Park an irreversible action behind Eevee ConfirmationGate before executing it.',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Exact plain-text summary of what will happen (including amount/recipient)' },
        idempotencyKey: { type: 'string', description: 'Stable idempotency key for this action' },
      },
      required: ['summary', 'idempotencyKey'],
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

async function callServer(toolName, args) {
  const token = readToken();
  if (!SERVER_URL || !token) {
    return { isError: true, content: [{ type: 'text', text: 'Eevee MCP bridge is not configured.' }] };
  }
  const res = await fetch(SERVER_URL + '/v1/imessage/bridge/mcp', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ tool: toolName, args: args || {} }),
  });
  const text = await res.text();
  let parsed = {};
  try { parsed = JSON.parse(text); } catch { parsed = { text }; }
  if (!res.ok) {
    return {
      isError: true,
      content: [{ type: 'text', text: String(parsed.message || parsed.error || ('HTTP ' + res.status)) }],
    };
  }
  return {
    isError: false,
    content: [{ type: 'text', text: JSON.stringify(parsed, null, 2) }],
  };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  const id = req.id;

  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'eevee-mcp', version: '0.1.0' },
      },
    });
    return;
  }
  if (req.method === 'notifications/initialized') return;
  if (req.method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (req.method === 'tools/call') {
    try {
      const result = await callServer(req.params && req.params.name, req.params && req.params.arguments);
      send({ jsonrpc: '2.0', id, result });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: err && err.message ? err.message : 'MCP call failed' }] },
      });
    }
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
});
`;

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export interface ChatSandboxLaunchInput {
  serverUrl: string;
  bridgeToken: string;
  model?: string | null;
  agyToken?: string | null;
  userMcpServers?: Record<string, unknown>;
}

/**
 * Builds the idempotent detached startup script for Eevee's persistent chat Boat sandbox.
 *
 * - Installs `agy` if absent (official unmodified binary).
 * - Writes `eevee-bridge.mjs` and `eevee-mcp.mjs` into `~/.eevee/`.
 * - Writes the scoped bridge token to `~/.eevee/bridge-token` (0600, never in argv).
 * - Merges `eevee` into `~/.gemini/config/mcp_config.json`.
 * - Launches `eevee-bridge.mjs` once (self-guarded by PID + /proc cmdline lock).
 */
export function buildChatBridgeLaunchScript(input: ChatSandboxLaunchInput): string {
  const b64Bridge = utf8ToBase64(EEVEE_BRIDGE_JS);
  const b64Mcp = utf8ToBase64(EEVEE_MCP_JS);
  const b64Token = utf8ToBase64(input.bridgeToken);

  const mcpConfig = {
    mcpServers: {
      ...(input.userMcpServers ?? {}),
      eevee: {
        command: 'node',
        args: ['__EEVEE_MCP_PATH__'],
        env: {
          EEVEE_SERVER_URL: input.serverUrl,
          EEVEE_BRIDGE_TOKEN_FILE: '__EEVEE_TOKEN_PATH__',
        },
      },
    },
  };
  const b64McpCfg = utf8ToBase64(JSON.stringify(mcpConfig, null, 2));

  const lines: string[] = [
    'set -euo pipefail',
    'if ! command -v agy >/dev/null 2>&1; then',
    '  curl -fsSL https://antigravity.google/cli/install.sh | bash >/dev/null 2>&1',
    '  export PATH="$HOME/.local/bin:$PATH"',
    'fi',
    'mkdir -p "$HOME/.eevee" "$HOME/.gemini/config"',
    'chmod 700 "$HOME/.eevee" "$HOME/.gemini/config"',
    `printf '%s' ${shellQuote(b64Bridge)} | base64 -d > "$HOME/.eevee/eevee-bridge.cjs"`,
    'chmod 700 "$HOME/.eevee/eevee-bridge.cjs"',
    `printf '%s' ${shellQuote(b64Mcp)} | base64 -d > "$HOME/.eevee/eevee-mcp.cjs"`,
    'chmod 700 "$HOME/.eevee/eevee-mcp.cjs"',
    `printf '%s' ${shellQuote(b64Token)} | base64 -d > "$HOME/.eevee/bridge-token"`,
    'chmod 600 "$HOME/.eevee/bridge-token"',
    `printf '%s' ${shellQuote(b64McpCfg)} | base64 -d | sed "s|__EEVEE_MCP_PATH__|$HOME/.eevee/eevee-mcp.cjs|g; s|__EEVEE_TOKEN_PATH__|$HOME/.eevee/bridge-token|g" > "$HOME/.gemini/config/mcp_config.json"`,
    'chmod 600 "$HOME/.gemini/config/mcp_config.json"',
  ];

  // If the user has not yet signed in on this persistent sandbox's disk and has a sealed
  // subscription token from Settings, seed it only if the file does not already exist.
  if (input.agyToken) {
    const b64Agy = utf8ToBase64(input.agyToken);
    lines.push(
      'mkdir -p "$HOME/.gemini/antigravity-cli"',
      'chmod 700 "$HOME/.gemini/antigravity-cli"',
      'if [ ! -s "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" ]; then',
      `  printf '%s' ${shellQuote(b64Agy)} | base64 -d > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"`,
      '  chmod 600 "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"',
      'fi',
    );
  }

  const modelExport = input.model?.trim() ? `EEVEE_CHAT_MODEL=${shellQuote(input.model.trim())} ` : '';
  lines.push(
    `exec env EEVEE_SERVER_URL=${shellQuote(input.serverUrl)} EEVEE_BRIDGE_TOKEN_FILE="$HOME/.eevee/bridge-token" ${modelExport}node "$HOME/.eevee/eevee-bridge.cjs"`,
  );

  return lines.join('\n');
}

/** Graceful drain command executed right before Boat stops the idle chat sandbox. */
export const EEVEE_BRIDGE_DRAIN_SCRIPT = [
  'if [ -f /tmp/eevee-chat-bridge.pid ]; then',
  '  PID=$(cat /tmp/eevee-chat-bridge.pid 2>/dev/null || true)',
  '  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then',
  '    kill -TERM "$PID" 2>/dev/null || true',
  '    for _ in 1 2 3 4 5 6; do',
  '      kill -0 "$PID" 2>/dev/null || break',
  '      sleep 0.5',
  '    done',
  '  fi',
  'fi',
  'exit 0',
].join('\n');
