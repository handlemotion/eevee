import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { CuaAgentProgressEvent, CuaDesktopAgentResult } from './agent.js';
import { findCuaDriverBinary } from './driver.js';

export const DEFAULT_LOCAL_CLAUDE_TIMEOUT_MS = 600_000;
export const DEFAULT_KILL_GRACE_MS = 3_000;
export const EEVEE_PAUSE_MARKER = '[EEVEE_PAUSE]';

export type WhichImpl = (command: string) => Promise<string | null> | string | null;

export interface LocalClaudeProgressEvent extends CuaAgentProgressEvent {
  sessionId?: string;
}

export interface LocalClaudeRawOutput {
  stdoutDelta?: string;
  stderrDelta?: string;
}

export interface LocalClaudeTaskOptions {
  prompt: string;
  mcpConfig?: unknown;
  resumeSessionId?: string;
  model?: string;
  cwd?: string;
  env?: Record<string, string>;
  claudePath?: string;
  cuaDriverPath?: string;
  timeoutMs?: number;
  killGraceMs?: number;
  signal?: AbortSignal;
  onProgress?: (event: LocalClaudeProgressEvent) => void;
  onRawOutput?: (delta: LocalClaudeRawOutput) => void;
  spawnImpl?: typeof spawn;
  whichImpl?: WhichImpl;
}

export interface LocalClaudeTaskResult extends CuaDesktopAgentResult {
  sessionId?: string;
  paused?: boolean;
  pauseMessage?: string;
  rawStdout?: string;
  rawStderr?: string;
}

/**
 * Resolves the local `claude` CLI binary path.
 * When `whichImpl` is provided (e.g. in unit tests), delegates directly to it.
 */
export async function detectLocalClaudeCli(opts?: {
  claudePath?: string;
  whichImpl?: WhichImpl;
}): Promise<string | null> {
  if (opts?.claudePath?.trim()) {
    return opts.claudePath.trim();
  }

  if (opts?.whichImpl) {
    const resolved = await opts.whichImpl('claude');
    return resolved?.trim() ? resolved.trim() : null;
  }

  const candidates: string[] = [];
  const envBin = process.env.EEVEE_CLAUDE_BIN?.trim() || process.env.CLAUDE_BIN?.trim();
  if (envBin) candidates.push(envBin);

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim();
    const appData = process.env.APPDATA?.trim();
    if (localAppData) {
      candidates.push(join(localAppData, 'Programs', 'claude', 'claude.exe'));
    }
    if (appData) {
      candidates.push(join(appData, 'npm', 'claude.cmd'));
      candidates.push(join(appData, 'npm', 'claude.exe'));
    }
    candidates.push(join(homedir(), '.local', 'bin', 'claude.exe'));
  } else {
    candidates.push(join(homedir(), '.local', 'bin', 'claude'));
    candidates.push(join(homedir(), '.claude', 'local', 'claude'));
    candidates.push('/opt/homebrew/bin/claude');
    candidates.push('/usr/local/bin/claude');
    candidates.push('/usr/bin/claude');
  }

  const exeNames = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const exe of exeNames) {
      candidates.push(join(trimmed, exe));
    }
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (existsSync(candidate)) return candidate;
  }

  return null;
}

/**
 * Builds a merged MCP config object combining `cua-driver` (local binary or
 * `npx -y cua-driver mcp`) with any `mcpConfig` returned by `pollComputerTask`.
 */
export function buildLocalClaudeMcpConfig(
  mcpConfig?: unknown,
  cuaDriverPath?: string,
): { mcpServers: Record<string, unknown> } {
  const servers: Record<string, unknown> = {};

  let parsedConfig: unknown = mcpConfig;
  if (typeof parsedConfig === 'string' && parsedConfig.trim()) {
    try {
      parsedConfig = JSON.parse(parsedConfig);
    } catch {
      parsedConfig = undefined;
    }
  }

  if (parsedConfig && typeof parsedConfig === 'object' && !Array.isArray(parsedConfig)) {
    const record = parsedConfig as Record<string, unknown>;
    const nested = record.mcpServers;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      Object.assign(servers, nested as Record<string, unknown>);
    } else if (!('mcpServers' in record)) {
      // Allow callers that pass a direct map of server configs.
      for (const [key, value] of Object.entries(record)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          servers[key] = value;
        }
      }
    }
  }

  if (!servers['cua-driver']) {
    const localBin = findCuaDriverBinary(cuaDriverPath);
    servers['cua-driver'] = localBin
      ? { command: localBin, args: ['mcp'] }
      : { command: 'npx', args: ['-y', 'cua-driver', 'mcp'] };
  }

  return { mcpServers: servers };
}

function isClaudeModelName(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return (
    normalized.startsWith('claude-') ||
    normalized === 'sonnet' ||
    normalized === 'opus' ||
    normalized === 'haiku'
  );
}

function summarizeInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  try {
    const str = JSON.stringify(input);
    if (str === '{}') return '';
    return str.length > 140 ? `${str.slice(0, 140)}…` : str;
  } catch {
    return '';
  }
}

function extractPauseMarker(text: string): string | null {
  const idx = text.indexOf(EEVEE_PAUSE_MARKER);
  if (idx === -1) return null;
  const after = text.slice(idx + EEVEE_PAUSE_MARKER.length).trim();
  const before = text.slice(0, idx).trim();
  return after || before || 'Waiting for your input before continuing.';
}

function extractPauseToolMessage(input: unknown): string {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    for (const key of ['message', 'question', 'reason', 'prompt', 'summary']) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim()) {
        return val.trim();
      }
    }
  }
  return 'Waiting for your input before continuing.';
}

function isPauseToolName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return (
    normalized === 'pause_task' ||
    normalized.endsWith('__pause_task') ||
    normalized.endsWith(':pause_task') ||
    normalized.endsWith('/pause_task')
  );
}

/**
 * Executes a computer task locally via the Claude Code CLI (`claude -p ... --output-format stream-json`),
 * wiring up `cua-driver` + cloud-provided MCP servers via a temporary MCP config file.
 */
export async function runLocalClaudeComputerTask(
  opts: LocalClaudeTaskOptions,
): Promise<LocalClaudeTaskResult> {
  const prompt = opts.prompt.trim();
  if (!prompt) {
    return {
      ok: false,
      summary: '',
      logs: [],
      stepsUsed: 0,
      error: 'Task prompt is empty.',
    };
  }

  if (opts.signal?.aborted) {
    const reason = opts.signal.reason;
    return {
      ok: false,
      summary: '',
      logs: [],
      stepsUsed: 0,
      error: reason instanceof Error ? reason.message : 'Task cancelled.',
    };
  }

  const claudeBin = await detectLocalClaudeCli({
    claudePath: opts.claudePath,
    whichImpl: opts.whichImpl,
  });
  if (!claudeBin) {
    return {
      ok: false,
      summary: '',
      logs: [],
      stepsUsed: 0,
      error: 'Claude Code CLI (`claude`) was not found on this machine.',
    };
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'eevee-claude-mcp-'));
  const tmpConfigPath = join(tmpDir, 'mcp-config.json');
  const mergedMcpConfig = buildLocalClaudeMcpConfig(opts.mcpConfig, opts.cuaDriverPath);
  writeFileSync(tmpConfigPath, JSON.stringify(mergedMcpConfig, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });

  const args = [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'bypassPermissions',
    '--mcp-config',
    tmpConfigPath,
  ];
  if (opts.resumeSessionId?.trim()) {
    args.push('--resume', opts.resumeSessionId.trim());
  }
  if (opts.model?.trim() && isClaudeModelName(opts.model)) {
    args.push('--model', opts.model.trim());
  }

  const spawnFn = opts.spawnImpl ?? spawn;
  const timeoutMs = Math.max(1_000, opts.timeoutMs ?? DEFAULT_LOCAL_CLAUDE_TIMEOUT_MS);
  const killGraceMs = Math.max(20, opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS);

  const logs: string[] = [];
  let rawStdout = '';
  let rawStderr = '';
  let stepsUsed = 0;
  let sessionId: string | undefined = opts.resumeSessionId?.trim() || undefined;
  let lastAssistantText = '';
  let finalResultText = '';
  let resultIsError = false;
  let resultErrorMessage: string | undefined;
  let paused = false;
  let pauseMessage: string | undefined;
  let aborted = false;
  let abortMessage: string | undefined;

  const processStdoutLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed: Record<string, unknown> | undefined;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      // Non-JSON output line
    }

    if (!parsed) {
      logs.push(trimmed);
      const markerMsg = extractPauseMarker(trimmed);
      if (markerMsg) {
        paused = true;
        pauseMessage = markerMsg;
      }
      return;
    }

    const rawSessionId =
      typeof parsed.session_id === 'string'
        ? parsed.session_id.trim()
        : typeof parsed.sessionId === 'string'
          ? parsed.sessionId.trim()
          : '';
    if (rawSessionId) {
      sessionId = rawSessionId;
    }

    const eventType = typeof parsed.type === 'string' ? parsed.type : '';

    if (eventType === 'system') {
      if (parsed.subtype === 'init' && sessionId) {
        opts.onProgress?.({
          step: stepsUsed,
          detail: 'Claude Code session started.',
          sessionId,
        });
      }
      return;
    }

    if (eventType === 'assistant') {
      const message = parsed.message as { content?: unknown } | undefined;
      const contentBlocks = Array.isArray(message?.content) ? message.content : [];
      for (const block of contentBlocks) {
        if (!block || typeof block !== 'object') continue;
        const rec = block as Record<string, unknown>;
        if (rec.type === 'tool_use' && typeof rec.name === 'string' && rec.name.trim()) {
          const toolName = rec.name.trim();
          stepsUsed += 1;
          const argsSummary = summarizeInput(rec.input);
          const detail = `[${stepsUsed}] ${toolName}(${argsSummary})`;
          logs.push(detail);

          if (isPauseToolName(toolName)) {
            paused = true;
            pauseMessage = extractPauseToolMessage(rec.input);
          }

          opts.onProgress?.({
            step: stepsUsed,
            tool: toolName,
            detail,
            ...(sessionId ? { sessionId } : {}),
          });
        } else if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
          const text = rec.text.trim();
          lastAssistantText = text;
          const markerMsg = extractPauseMarker(text);
          if (markerMsg) {
            paused = true;
            pauseMessage = markerMsg;
          }
          opts.onProgress?.({
            step: Math.max(1, stepsUsed),
            detail: text.length > 240 ? `${text.slice(0, 240)}…` : text,
            ...(sessionId ? { sessionId } : {}),
          });
        }
      }
      return;
    }

    if (eventType === 'result') {
      const resultStr = typeof parsed.result === 'string' ? parsed.result.trim() : '';
      if (resultStr) {
        finalResultText = resultStr;
        const markerMsg = extractPauseMarker(resultStr);
        if (markerMsg) {
          paused = true;
          pauseMessage = markerMsg;
        }
      }
      if (parsed.is_error === true || (typeof parsed.subtype === 'string' && parsed.subtype.startsWith('error'))) {
        resultIsError = true;
        resultErrorMessage = resultStr || (typeof parsed.error === 'string' ? parsed.error : 'Claude task failed.');
      }
    }
  };

  try {
    const childResult = await new Promise<{ exitCode: number | null; spawnError?: Error }>((resolve) => {
      let settled = false;
      let killGraceTimer: ReturnType<typeof setTimeout> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let stdoutBuffer = '';

      const finish = (res: { exitCode: number | null; spawnError?: Error }) => {
        if (settled) return;
        settled = true;
        if (killGraceTimer !== undefined) clearTimeout(killGraceTimer);
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        if (opts.signal) {
          opts.signal.removeEventListener('abort', onAbort);
        }
        resolve(res);
      };

      let child: ChildProcess;
      try {
        child = spawnFn(claudeBin, args, {
          cwd: opts.cwd,
          env: opts.env ? { ...process.env, ...opts.env } : process.env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        finish({ exitCode: null, spawnError: err instanceof Error ? err : new Error(String(err)) });
        return;
      }

      const terminateChild = (reasonMsg: string) => {
        if (aborted) return;
        aborted = true;
        abortMessage = reasonMsg;
        try {
          child.kill('SIGTERM');
        } catch {
          // process may already have exited
        }
        killGraceTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, killGraceMs);
        // Keep this one ref'd: once we've sent SIGTERM the SIGKILL must fire even if nothing else holds the loop open.
      };

      const onAbort = () => {
        const reason = opts.signal?.reason;
        const msg = reason instanceof Error ? reason.message : 'Task cancelled.';
        terminateChild(msg);
      };

      if (opts.signal) {
        if (opts.signal.aborted) {
          onAbort();
        } else {
          opts.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      timeoutTimer = setTimeout(() => {
        terminateChild(`Local Claude task timed out after ${Math.round(timeoutMs / 1000)}s.`);
      }, timeoutMs);
      timeoutTimer.unref?.();

      child.stdin?.end();

      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk: string | Buffer) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        rawStdout += text;
        opts.onRawOutput?.({ stdoutDelta: text });

        stdoutBuffer += text;
        let newlineIdx = stdoutBuffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = stdoutBuffer.slice(0, newlineIdx);
          stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
          processStdoutLine(line);
          newlineIdx = stdoutBuffer.indexOf('\n');
        }
      });

      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on('data', (chunk: string | Buffer) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        rawStderr += text;
        opts.onRawOutput?.({ stderrDelta: text });
      });

      child.on('error', (err) => {
        finish({ exitCode: null, spawnError: err });
      });

      child.on('close', (code) => {
        if (stdoutBuffer.trim()) {
          processStdoutLine(stdoutBuffer);
          stdoutBuffer = '';
        }
        finish({ exitCode: code });
      });
    });

    if (childResult.spawnError) {
      return {
        ok: false,
        summary: '',
        logs,
        stepsUsed,
        ...(sessionId ? { sessionId } : {}),
        rawStdout,
        rawStderr,
        error: childResult.spawnError.message,
      };
    }

    if (aborted) {
      return {
        ok: false,
        summary: '',
        logs,
        stepsUsed,
        ...(sessionId ? { sessionId } : {}),
        rawStdout,
        rawStderr,
        error: abortMessage || 'Task cancelled.',
      };
    }

    if (paused) {
      return {
        ok: true,
        summary: pauseMessage || finalResultText || lastAssistantText || 'Task paused.',
        logs,
        stepsUsed,
        ...(sessionId ? { sessionId } : {}),
        paused: true,
        pauseMessage: pauseMessage || 'Waiting for your input before continuing.',
        rawStdout,
        rawStderr,
      };
    }

    const failed = resultIsError || (childResult.exitCode !== null && childResult.exitCode !== 0);
    if (failed) {
      const errMsg =
        resultErrorMessage ||
        rawStderr.trim().slice(-400) ||
        `Claude Code exited with code ${childResult.exitCode ?? 'unknown'}.`;
      return {
        ok: false,
        summary: '',
        logs,
        stepsUsed,
        ...(sessionId ? { sessionId } : {}),
        rawStdout,
        rawStderr,
        error: errMsg,
      };
    }

    const summary = finalResultText || lastAssistantText || 'Completed the desktop task.';
    return {
      ok: true,
      summary,
      logs,
      stepsUsed,
      ...(sessionId ? { sessionId } : {}),
      rawStdout,
      rawStderr,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
