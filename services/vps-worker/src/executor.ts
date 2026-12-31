import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { VpsWorkerConfig } from './config.js';
import { runEeveeTask } from './eevee/runner.js';

export type WorkerRunner = 'eevee';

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
    advisorModel?: string | null;
    extractModel?: string | null;
    escalationModel: string | null;
    decisionProxyEnabled?: boolean;
    taskRoute?: {
      lane?: 'light_vm' | 'standard_vm' | 'hard_vm';
      skills?: Array<'browser' | 'checkout' | 'shopping' | 'visual' | 'coding'>;
      startingModel?: string;
      maxSteps?: number;
      source?: 'decision_model' | 'heuristic';
    };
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

/**
 * Executes a claimed cloud task on the persistent Fly/VPS worker using Eevee's
 * hosted task engine (`runner: 'eevee'`), passing only a strictly allowlisted
 * environment so worker/platform secrets never leak to subprocesses.
 */
export async function executeCloudTask(
  config: VpsWorkerConfig,
  claimed: ClaimedCloudTask,
  callbacks: ExecuteTaskCallbacks = {},
): Promise<TaskExecutionResult> {
  const home = process.env.HOME || homedir();
  const localBin = join(home, '.local', 'bin');
  const pathParts = [localBin, '/usr/local/bin', process.env.PATH || ''].filter(Boolean);

  // Strictly allowlist base env so worker secrets (e.g. EEVEE_TOKEN) NEVER leak to agent subprocesses.
  const safeBaseEnv: NodeJS.ProcessEnv = {
    HOME: home,
    USER: process.env.USER || 'eevee',
    LANG: process.env.LANG || 'C.UTF-8',
    TERM: process.env.TERM || 'xterm-256color',
    PATH: pathParts.join(delimiter),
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

  return runEeveeTask(config, claimed, safeBaseEnv, callbacks);
}
