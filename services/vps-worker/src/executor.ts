import { spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { VpsWorkerConfig } from './config.js';
import { runEeveeTask } from './eevee/runner.js';
import {
  buildClaudeHookSettingsJson,
  CLAUDE_SECRET_HOOK_SCRIPT,
  EEVEE_ARTIFACT_CLI,
  EEVEE_INPUT_CLI,
  EEVEE_PAY_CLI,
  EEVEE_SECRET_CLI,
  EEVEE_SEND_CLI,
  EEVEE_TASK_CLI,
  EEVEE_TODO_CLI,
  EEVEE_VAULT_CLI,
} from './helpers.js';

export type WorkerRunner = 'eevee' | 'claude' | 'codex' | 'agy';

export interface ClaimedCloudTask {
  task: {
    id: string;
    description: string;
    title?: string | null;
    runner?: string | null;
    model?: string | null;
    sessionId: string;
    urgency: string;
    target?: string;
  };
  prompt?: string;
  mcpConfig?: {
    mcpServers?: Record<
      string,
      {
        command?: string;
        args?: string[];
        env?: Record<string, string>;
        url?: string;
        serverUrl?: string;
        headers?: Record<string, string>;
      }
    >;
  };
  claudeMcpConfigJson?: string;
  codexMcpConfigToml?: string;
  vaultItems?: unknown[];
  env?: Record<string, string>;
  resumeSessionId?: string;
  taskRuntime?: {
    serverUrl: string;
    taskId: string;
    token: string;
  };
  eeveeConfig?: {
    defaultModel: string;
    cheapModel: string | null;
    escalationModel: string | null;
    maxUsd: number;
    maxSteps: number;
  };
  eeveeResume?: {
    wasPaused?: boolean;
    pauseMessage?: string | null;
    checkpoint?: string | null;
    userMessage?: string | null;
  };
  accountEmail?: string | null;
  inputNames?: string[];
  codexAuthJson?: string;
  agyToken?: string;
}

export interface TaskExecutionResult {
  status: 'completed' | 'failed';
  stdout: string;
  stderr: string;
  exitCode: number;
  error: string | null;
  cancelled: boolean;
  timedOut: boolean;
}

export interface ExecuteTaskCallbacks {
  onProgress?: (delta: { stdoutDelta: string; stderrDelta: string }) => Promise<{ cancelled: boolean }>;
  signal?: AbortSignal;
}

const MAX_OUTPUT_CHARS = 120_000;

function normalizeRunner(raw: string | null | undefined): WorkerRunner {
  if (raw === 'eevee') return 'eevee';
  if (raw === 'codex') return 'codex';
  if (raw === 'agy') return 'agy';
  return 'claude';
}

export function buildClaudeMcpConfigForVps(
  claimed: ClaimedCloudTask,
  cuaDriverBin: string,
): string {
  let parsed: { mcpServers?: Record<string, Record<string, unknown>> } = { mcpServers: {} };
  if (claimed.claudeMcpConfigJson) {
    try {
      const obj = JSON.parse(claimed.claudeMcpConfigJson) as {
        mcpServers?: Record<string, Record<string, unknown>>;
      };
      if (obj && typeof obj === 'object') {
        parsed = { mcpServers: { ...(obj.mcpServers ?? {}) } };
      }
    } catch {
      parsed = { mcpServers: {} };
    }
  } else if (claimed.mcpConfig?.mcpServers) {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [name, cfg] of Object.entries(claimed.mcpConfig.mcpServers)) {
      const url = cfg.url || cfg.serverUrl;
      if (url) {
        out[name] = {
          type: 'http',
          url,
          ...(cfg.headers && Object.keys(cfg.headers).length > 0 ? { headers: cfg.headers } : {}),
        };
      } else if (cfg.command) {
        out[name] = {
          command: cfg.command,
          ...(Array.isArray(cfg.args) ? { args: cfg.args } : {}),
          ...(cfg.env && Object.keys(cfg.env).length > 0 ? { env: cfg.env } : {}),
        };
      }
    }
    parsed = { mcpServers: out };
  }

  const servers = parsed.mcpServers ?? {};
  if (!servers.computer) {
    servers.computer = { command: cuaDriverBin, args: ['mcp'] };
  } else if (servers.computer.command === 'cua-driver' && cuaDriverBin !== 'cua-driver') {
    servers.computer = { ...servers.computer, command: cuaDriverBin };
  }
  return JSON.stringify({ mcpServers: servers }, null, 2);
}

function killProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    if (process.platform !== 'win32') {
      process.kill(-pid, signal);
    } else {
      process.kill(pid, signal);
    }
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already exited
    }
  }
}

/**
 * Executes a claimed cloud task on the persistent VPS in a per-task isolated
 * temp directory (for secrets, todos, and MCP config) while sharing the persistent
 * workspace and pre-authenticated CLIs (`claude`, `codex`, `agy`, `cua-driver`).
 */
export async function executeCloudTask(
  config: VpsWorkerConfig,
  claimed: ClaimedCloudTask,
  callbacks: ExecuteTaskCallbacks = {},
): Promise<TaskExecutionResult> {
  const runner = normalizeRunner(claimed.task.runner);
  const prompt = (claimed.prompt || claimed.task.description).trim();
  const taskDir = mkdtempSync(join(tmpdir(), `eevee-task-${claimed.task.id.slice(0, 8)}-`));
  chmodSync(taskDir, 0o700);
  const binDir = join(taskDir, 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });

  try {
    // Write task-scoped helper CLIs so concurrent tasks never collide.
    const todoPath = join(binDir, 'eevee-todo');
    const artifactPath = join(binDir, 'eevee-artifact');
    writeFileSync(todoPath, EEVEE_TODO_CLI, { mode: 0o700 });
    writeFileSync(artifactPath, EEVEE_ARTIFACT_CLI, { mode: 0o700 });
    writeFileSync(join(binDir, 'eevee-send'), EEVEE_SEND_CLI, { mode: 0o700 });

    if (claimed.taskRuntime?.serverUrl && claimed.taskRuntime?.token) {
      writeFileSync(join(taskDir, 'runtime.json'), JSON.stringify(claimed.taskRuntime), {
        mode: 0o600,
      });
      writeFileSync(join(binDir, 'eevee-task'), EEVEE_TASK_CLI, { mode: 0o700 });
      writeFileSync(join(binDir, 'eevee-input'), EEVEE_INPUT_CLI, { mode: 0o700 });
      writeFileSync(join(binDir, 'eevee-pay'), EEVEE_PAY_CLI, { mode: 0o700 });
      writeFileSync(join(binDir, 'eevee-secret'), EEVEE_SECRET_CLI, { mode: 0o700 });
    }

    if (Array.isArray(claimed.vaultItems) && claimed.vaultItems.length > 0) {
      // Strip any raw `values` defensively so secrets are NEVER written to worker disk.
      const safeMetadata = claimed.vaultItems.map((raw) => {
        if (!raw || typeof raw !== 'object') return raw;
        const { values: _drop, ...rest } = raw as Record<string, unknown>;
        return rest;
      });
      writeFileSync(join(taskDir, 'vault.json'), JSON.stringify({ items: safeMetadata }), {
        mode: 0o600,
      });
      writeFileSync(join(binDir, 'eevee-vault'), EEVEE_VAULT_CLI, { mode: 0o700 });
    }

    const home = process.env.HOME || homedir();
    const localBin = join(home, '.local', 'bin');
    const pathParts = [binDir, localBin, '/usr/local/bin', process.env.PATH || ''].filter(Boolean);

    // Strictly allowlist base env so worker secrets (e.g. EEVEE_TOKEN) NEVER leak to agent subprocesses.
    const safeBaseEnv: NodeJS.ProcessEnv = {
      HOME: home,
      USER: process.env.USER || 'eevee',
      LANG: process.env.LANG || 'C.UTF-8',
      TERM: process.env.TERM || 'xterm-256color',
      ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
      ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
      ...(process.env.XDG_DATA_HOME ? { XDG_DATA_HOME: process.env.XDG_DATA_HOME } : {}),
      ...(process.env.XDG_CACHE_HOME ? { XDG_CACHE_HOME: process.env.XDG_CACHE_HOME } : {}),
      ...(process.env.NPM_CONFIG_PREFIX ? { NPM_CONFIG_PREFIX: process.env.NPM_CONFIG_PREFIX } : {}),
      ...(process.env.UV_TOOL_DIR ? { UV_TOOL_DIR: process.env.UV_TOOL_DIR } : {}),
      ...(process.env.UV_TOOL_BIN_DIR ? { UV_TOOL_BIN_DIR: process.env.UV_TOOL_BIN_DIR } : {}),
      ...(process.env.UV_CACHE_DIR ? { UV_CACHE_DIR: process.env.UV_CACHE_DIR } : {}),
      ...(process.env.PIP_USER ? { PIP_USER: process.env.PIP_USER } : {}),
      ...(process.env.PYTHONUSERBASE ? { PYTHONUSERBASE: process.env.PYTHONUSERBASE } : {}),
      ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
    };

    const childEnv: NodeJS.ProcessEnv = {
      ...safeBaseEnv,
      ...(claimed.env ?? {}),
      DISPLAY: config.display,
      EEVEE_TASK_DIR: taskDir,
      EEVEE_TASK_ID: claimed.task.id,
      EEVEE_HOLD_ALIVE_FILE: join(config.stateDir, 'hold-alive.json'),
      PATH: pathParts.join(delimiter),
    };
    delete childEnv.EEVEE_TOKEN;
    delete childEnv.FLY_API_TOKEN;
    delete childEnv.ANTHROPIC_API_KEY;
    delete childEnv.OPENAI_API_KEY;
    delete childEnv.GEMINI_API_KEY;

    if (runner === 'eevee') {
      return await runEeveeTask(config, claimed, { ...safeBaseEnv, PATH: pathParts.join(delimiter) }, callbacks);
    }

    let command: string;
    let args: string[];

    if (runner === 'claude') {
      // Strictly rely on the Claude Code subscription connected in Eevee Settings—never a separate machine login.
      if (!childEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
        return {
          status: 'failed',
          stdout: '',
          stderr: 'Claude Code is not connected in Eevee Settings (missing CLAUDE_CODE_OAUTH_TOKEN).',
          exitCode: 1,
          error: 'Claude Code is not connected in Eevee Settings.',
          cancelled: false,
          timedOut: false,
        };
      }
      // Per-task session dir on persistent storage enables native `claude --resume <sessionId>`
      // across pauses and Fly sleep/wake while still requiring CLAUDE_CODE_OAUTH_TOKEN from Eevee.
      const safeTaskKey = claimed.task.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'task';
      const claudeCfgDir = join(config.sessionsDir, safeTaskKey);
      const hasExistingSession = Boolean(claimed.resumeSessionId?.trim()) && existsSync(claudeCfgDir);
      mkdirSync(claudeCfgDir, { recursive: true, mode: 0o700 });
      childEnv.CLAUDE_CONFIG_DIR = claudeCfgDir;

      const mcpPath = join(taskDir, 'claude-mcp.json');
      writeFileSync(mcpPath, buildClaudeMcpConfigForVps(claimed, config.cuaDriverBin), {
        mode: 0o600,
      });
      command = config.claudeBin;
      args = [
        ...(hasExistingSession && claimed.resumeSessionId?.trim()
          ? ['--resume', claimed.resumeSessionId.trim()]
          : []),
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        '--verbose',
        '--dangerously-skip-permissions',
        '--mcp-config',
        mcpPath,
      ];
      if (claimed.taskRuntime?.serverUrl && claimed.taskRuntime?.token) {
        const hookPath = join(taskDir, 'claude-secret-hook.js');
        const settingsPath = join(taskDir, 'claude-settings.json');
        writeFileSync(hookPath, CLAUDE_SECRET_HOOK_SCRIPT, { mode: 0o700 });
        writeFileSync(settingsPath, buildClaudeHookSettingsJson(hookPath), { mode: 0o600 });
        args.push('--settings', settingsPath);
      }
      if (claimed.task.model?.trim()) {
        args.push('--model', claimed.task.model.trim());
      }
    } else if (runner === 'codex') {
      // Persist Codex home under sessionsDir so `codex exec resume <threadId>` survives pauses & Fly sleep/wake.
      const safeTaskKey = claimed.task.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'task';
      const codexHome = join(config.sessionsDir, safeTaskKey, 'codex-home');
      const hasExistingSession = Boolean(claimed.resumeSessionId?.trim()) && existsSync(codexHome);
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      if (claimed.codexAuthJson) {
        writeFileSync(join(codexHome, 'auth.json'), claimed.codexAuthJson, { mode: 0o600 });
      } else {
        const hostAuth = join(home, '.codex', 'auth.json');
        if (existsSync(hostAuth)) {
          copyFileSync(hostAuth, join(codexHome, 'auth.json'));
          chmodSync(join(codexHome, 'auth.json'), 0o600);
        }
      }
      if (claimed.codexMcpConfigToml) {
        writeFileSync(join(codexHome, 'config.toml'), claimed.codexMcpConfigToml, { mode: 0o600 });
      }
      childEnv.CODEX_HOME = codexHome;
      command = config.codexBin;
      if (hasExistingSession && claimed.resumeSessionId?.trim()) {
        args = ['exec', 'resume', '--json', '--dangerously-bypass-approvals-and-sandbox'];
        if (claimed.task.model?.trim()) {
          args.push('--model', claimed.task.model.trim());
        }
        args.push(claimed.resumeSessionId.trim(), prompt);
      } else {
        args = ['exec', '--json', '--dangerously-bypass-approvals-and-sandbox'];
        if (claimed.task.model?.trim()) {
          args.push('--model', claimed.task.model.trim());
        }
        args.push(prompt);
      }
    } else {
      const safeTaskKey = claimed.task.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'task';
      const agyHome = join(config.sessionsDir, safeTaskKey, 'agy-home');
      mkdirSync(agyHome, { recursive: true, mode: 0o700 });
      if (claimed.agyToken) {
        const agyDir = join(agyHome, '.gemini', 'antigravity-cli');
        mkdirSync(agyDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(agyDir, 'antigravity-oauth-token'), claimed.agyToken, { mode: 0o600 });
      }
      if (claimed.mcpConfig) {
        const geminiCfgDir = join(agyHome, '.gemini', 'config');
        mkdirSync(geminiCfgDir, { recursive: true, mode: 0o700 });
        writeFileSync(
          join(geminiCfgDir, 'mcp_config.json'),
          JSON.stringify(claimed.mcpConfig, null, 2),
          { mode: 0o600 },
        );
      }
      childEnv.HOME = agyHome;
      childEnv.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/nonexistent/no-keyring';
      command = config.agyBin;
      args = ['-p', prompt, '--output-format', 'stream-json', '--dangerously-skip-permissions'];
      if (claimed.task.model?.trim()) {
        args.push('--model', claimed.task.model.trim());
      }
    }

    mkdirSync(config.workspaceDir, { recursive: true });

    return await new Promise<TaskExecutionResult>((resolve) => {
      const child = spawn(command, args, {
        cwd: config.workspaceDir,
        env: childEnv,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let pendingStdout = '';
      let pendingStderr = '';
      let cancelled = false;
      let timedOut = false;
      let finished = false;
      let progressInFlight = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const terminate = (reason: 'cancel' | 'timeout') => {
        if (finished) return;
        if (reason === 'cancel') cancelled = true;
        if (reason === 'timeout') timedOut = true;
        killProcessTree(child.pid, 'SIGTERM');
        if (!killTimer) {
          killTimer = setTimeout(() => killProcessTree(child.pid, 'SIGKILL'), 5_000);
          killTimer.unref?.();
        }
      };

      const onAbort = () => terminate('cancel');
      callbacks.signal?.addEventListener('abort', onAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        terminate('timeout');
      }, config.defaultTimeoutSeconds * 1000);
      timeoutTimer.unref?.();

      const flushProgress = async () => {
        if (finished || progressInFlight || !callbacks.onProgress) return;
        const stdoutDelta = pendingStdout;
        const stderrDelta = pendingStderr;
        pendingStdout = '';
        pendingStderr = '';
        progressInFlight = true;
        try {
          const res = await callbacks.onProgress({ stdoutDelta, stderrDelta });
          if (res?.cancelled) {
            terminate('cancel');
          }
        } catch {
          // Re-queue unsent deltas on transient network failure.
          pendingStdout = (stdoutDelta + pendingStdout).slice(-MAX_OUTPUT_CHARS);
          pendingStderr = (stderrDelta + pendingStderr).slice(-MAX_OUTPUT_CHARS);
        } finally {
          progressInFlight = false;
        }
      };

      const progressTimer = setInterval(() => {
        void flushProgress();
      }, config.progressIntervalMs);
      progressTimer.unref?.();

      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stdout = (stdout + text).slice(-MAX_OUTPUT_CHARS);
        pendingStdout = (pendingStdout + text).slice(-MAX_OUTPUT_CHARS);
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stderr = (stderr + text).slice(-MAX_OUTPUT_CHARS);
        pendingStderr = (pendingStderr + text).slice(-MAX_OUTPUT_CHARS);
      });

      const finalize = (code: number | null, spawnErr?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeoutTimer);
        clearInterval(progressTimer);
        if (killTimer) clearTimeout(killTimer);
        callbacks.signal?.removeEventListener('abort', onAbort);

        if (spawnErr) {
          stderr = (stderr + `\nFailed to spawn ${command}: ${spawnErr.message}`).trim().slice(-MAX_OUTPUT_CHARS);
        }

        const exitCode = code ?? (spawnErr ? 127 : 1);
        const failed = Boolean(spawnErr) || cancelled || timedOut || exitCode !== 0;
        const error = !failed
          ? null
          : timedOut
            ? 'Task timed out.'
            : cancelled
              ? 'Task cancelled.'
              : spawnErr
                ? `Failed to start ${command}: ${spawnErr.message}`
                : stderr.trim().slice(0, 500) || `Command exited with code ${exitCode}`;

        resolve({
          status: failed ? 'failed' : 'completed',
          stdout,
          stderr,
          exitCode,
          error,
          cancelled,
          timedOut,
        });
      };

      child.on('error', (err) => finalize(127, err));
      child.on('close', (code) => finalize(code));
    });
  } finally {
    rmSync(taskDir, { recursive: true, force: true });
  }
}
