import {
  CuaDesktopAgent,
  createDirectGeminiTurnProvider,
  type CuaAgentProgressEvent,
  type CuaAgentTurnProvider,
  type CuaAgentTurnResponse,
  type CuaDesktopAgentResult,
} from './agent.js';
import {
  detectLocalClaudeCli,
  runLocalClaudeComputerTask,
  type LocalClaudeTaskOptions,
  type LocalClaudeTaskResult,
} from './claude-local-runner.js';
import type { CuaMcpSessionLike } from './driver.js';

export const DEFAULT_POLL_INTERVAL_MS = 4_000;
export const MAX_POLL_BACKOFF_MS = 30_000;
export const DEFAULT_PROGRESS_THROTTLE_MS = 2_000;

export type ComputerTaskEngine = 'auto' | 'claude' | 'cua';

export interface ComputerTaskProgressReport {
  stdoutDelta?: string;
  stderrDelta?: string;
  stdout?: string;
  stderr?: string;
  step?: number;
  tool?: string;
  detail?: string;
  sessionId?: string;
}

export interface ComputerTaskBackendLike {
  pollComputerTask(computerId: string): Promise<{
    task: {
      id: string;
      description: string;
      model: string | null;
      sessionId: string;
      urgency: string;
      runner?: string | null;
    } | null;
    prompt?: string;
    mcpConfig?: unknown;
    claudeMcpConfigJson?: string;
    resumeSessionId?: string;
    env?: Record<string, string>;
  }>;
  reportComputerTaskProgress?(
    computerId: string,
    taskId: string,
    body: ComputerTaskProgressReport,
  ): Promise<{ ok?: boolean; cancelled?: boolean } | void>;
  completeComputerTask(
    computerId: string,
    taskId: string,
    body: {
      status: 'completed' | 'failed';
      stdout: string;
      stderr: string;
      exitCode: number;
      error?: string | null;
      paused?: boolean;
      pauseMessage?: string;
      sessionId?: string;
    },
  ): Promise<{ ok: boolean; taskId: string; status: string }>;
  generateAgentTurn(
    input: {
      model?: string;
      contents: unknown[];
      systemInstruction?: unknown;
      tools?: unknown[];
      generationConfig?: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
}

export interface ComputerTaskEvent {
  taskId: string;
  description: string;
  source: 'cloud' | 'local';
}

export interface ComputerTaskResult extends CuaDesktopAgentResult {
  sessionId?: string;
  paused?: boolean;
  pauseMessage?: string;
}

export interface ComputerTaskCompletionEvent extends ComputerTaskEvent {
  result: ComputerTaskResult;
}

export interface ComputerTaskRunnerOptions {
  getBackend: () => ComputerTaskBackendLike;
  getComputerId: () => string;
  isCloudSignedIn: () => boolean;
  getLocalApiKey?: () => string | undefined;
  createSession?: () => CuaMcpSessionLike;
  engine?: ComputerTaskEngine;
  progressThrottleMs?: number;
  detectClaudeCli?: () => Promise<string | null> | string | null;
  claudeRunner?: (opts: LocalClaudeTaskOptions) => Promise<LocalClaudeTaskResult>;
  pollIntervalMs?: number;
  maxBackoffMs?: number;
  onTaskStart?: (event: ComputerTaskEvent) => void;
  onTaskProgress?: (event: ComputerTaskEvent & { progress: CuaAgentProgressEvent }) => void;
  onTaskComplete?: (event: ComputerTaskCompletionEvent) => void;
}

/**
 * Main-process worker that executes `target: "computer"` tasks locally via
 * Claude Code CLI (when available in `'auto'` / `'claude'` mode) or
 * `CuaDesktopAgent` (`cua-driver mcp`).
 *
 * - When signed into Eevee Cloud, polls `GET /v1/computers/:id/poll`, streams
 *   throttled progress to `POST /v1/computers/:id/tasks/:taskId/progress`
 *   (honoring remote cancellation), and reports completion to
 *   `POST /v1/computers/:id/tasks/:taskId/complete`.
 * - When running offline/API-key-only, `runLocalTask()` executes directly with
 *   local Claude Code or the local Keychain Gemini key.
 */
export class ComputerTaskRunner {
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private disposed = false;
  private currentDelayMs: number;
  private activeTaskId: string | undefined;
  private activeAbort: AbortController | undefined;
  private pollInFlight = false;

  constructor(private readonly options: ComputerTaskRunnerOptions) {
    this.currentDelayMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get currentTaskId(): string | undefined {
    return this.activeTaskId;
  }

  start(): void {
    if (this.disposed || this.running) return;
    this.running = true;
    this.currentDelayMs = this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.scheduleNextPoll(250);
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.activeAbort?.abort(new Error('Task runner stopped.'));
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  /** Wakes the poll loop immediately (e.g. right after voice or chat delegates a computer task). */
  triggerPollNow(): void {
    if (this.disposed || !this.options.isCloudSignedIn()) return;
    if (!this.running) {
      this.running = true;
    }
    if (this.pollInFlight || this.activeTaskId !== undefined) return;
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.currentDelayMs = this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.scheduleNextPoll(0);
  }

  cancelTask(taskId: string): boolean {
    if (!taskId || this.activeTaskId !== taskId || !this.activeAbort) return false;
    this.activeAbort.abort(new Error('Cancelled by user.'));
    return true;
  }

  private async resolveClaudeBinary(): Promise<string | null> {
    if (this.options.detectClaudeCli) {
      const detected = await this.options.detectClaudeCli();
      return detected?.trim() ? detected.trim() : null;
    }
    return detectLocalClaudeCli();
  }

  private createProgressReporter(
    backend: ComputerTaskBackendLike,
    computerId: string,
    taskId: string,
    controller: AbortController,
  ): {
    enqueue: (patch: ComputerTaskProgressReport) => void;
    stop: () => void;
  } {
    const reportFn = backend.reportComputerTaskProgress?.bind(backend);
    if (!reportFn) {
      return {
        enqueue: () => undefined,
        stop: () => undefined,
      };
    }

    const throttleMs = Math.max(0, this.options.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS);
    let stopped = false;
    let inFlight = false;
    let lastSentAt = 0;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingStdoutDelta = '';
    let pendingStderrDelta = '';
    let pendingMeta: Omit<ComputerTaskProgressReport, 'stdoutDelta' | 'stderrDelta'> = {};
    let hasPending = false;

    const clearFlushTimer = () => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
    };

    const flush = () => {
      clearFlushTimer();
      if (stopped || inFlight || !hasPending || controller.signal.aborted) return;

      const payload: ComputerTaskProgressReport = {
        ...pendingMeta,
        ...(pendingStdoutDelta ? { stdoutDelta: pendingStdoutDelta } : {}),
        ...(pendingStderrDelta ? { stderrDelta: pendingStderrDelta } : {}),
      };

      pendingStdoutDelta = '';
      pendingStderrDelta = '';
      pendingMeta = {};
      hasPending = false;
      inFlight = true;
      lastSentAt = Date.now();

      void Promise.resolve(reportFn(computerId, taskId, payload))
        .then((res) => {
          if (!stopped && res && res.cancelled === true && !controller.signal.aborted) {
            controller.abort(new Error('Task cancelled remotely.'));
          }
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
          if (!stopped && hasPending && !controller.signal.aborted) {
            scheduleFlush();
          }
        });
    };

    const scheduleFlush = () => {
      if (stopped || !hasPending || controller.signal.aborted) return;
      if (inFlight) return;
      const elapsed = Date.now() - lastSentAt;
      if (lastSentAt === 0 || elapsed >= throttleMs) {
        flush();
      } else if (flushTimer === undefined) {
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          flush();
        }, throttleMs - elapsed);
        flushTimer.unref?.();
      }
    };

    return {
      enqueue(patch: ComputerTaskProgressReport) {
        if (stopped || controller.signal.aborted) return;
        if (patch.stdoutDelta) pendingStdoutDelta += patch.stdoutDelta;
        if (patch.stderrDelta) pendingStderrDelta += patch.stderrDelta;
        if (patch.stdout !== undefined) pendingMeta.stdout = patch.stdout;
        if (patch.stderr !== undefined) pendingMeta.stderr = patch.stderr;
        if (patch.step !== undefined) pendingMeta.step = patch.step;
        if (patch.tool !== undefined) pendingMeta.tool = patch.tool;
        if (patch.detail !== undefined) pendingMeta.detail = patch.detail;
        if (patch.sessionId !== undefined) pendingMeta.sessionId = patch.sessionId;
        hasPending = true;
        scheduleFlush();
      },
      stop() {
        stopped = true;
        clearFlushTimer();
      },
    };
  }

  /** Runs a single poll cycle (also exposed directly for unit tests). */
  async pollOnce(): Promise<boolean> {
    if (this.disposed || this.pollInFlight || this.activeTaskId !== undefined) return false;
    if (!this.options.isCloudSignedIn()) return false;

    this.pollInFlight = true;
    const baseInterval = this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const maxBackoff = this.options.maxBackoffMs ?? MAX_POLL_BACKOFF_MS;

    try {
      const backend = this.options.getBackend();
      const computerId = this.options.getComputerId();
      const pollResponse = await backend.pollComputerTask(computerId);
      const { task } = pollResponse;
      this.currentDelayMs = baseInterval;

      if (!task) return false;

      const controller = new AbortController();
      this.activeTaskId = task.id;
      this.activeAbort = controller;
      const event: ComputerTaskEvent = {
        taskId: task.id,
        description: task.description,
        source: 'cloud',
      };
      this.options.onTaskStart?.(event);

      const progressReporter = this.createProgressReporter(backend, computerId, task.id, controller);
      const engine: ComputerTaskEngine = this.options.engine ?? 'auto';
      let result: LocalClaudeTaskResult;

      try {
        const claudeBin = engine === 'cua' ? null : await this.resolveClaudeBinary();

        if (claudeBin) {
          const runClaude = this.options.claudeRunner ?? runLocalClaudeComputerTask;
          result = await runClaude({
            prompt: pollResponse.prompt?.trim() || task.description,
            mcpConfig: pollResponse.claudeMcpConfigJson ?? pollResponse.mcpConfig,
            resumeSessionId: pollResponse.resumeSessionId,
            model: task.model ?? undefined,
            env: pollResponse.env,
            claudePath: claudeBin,
            signal: controller.signal,
            onProgress: (progress) => {
              this.options.onTaskProgress?.({ ...event, progress });
              progressReporter.enqueue({
                step: progress.step,
                ...(progress.tool ? { tool: progress.tool } : {}),
                detail: progress.detail,
                ...(progress.sessionId ? { sessionId: progress.sessionId } : {}),
              });
            },
            onRawOutput: (delta) => {
              progressReporter.enqueue(delta);
            },
          });
        } else if (engine === 'claude') {
          result = {
            ok: false,
            summary: '',
            logs: [],
            stepsUsed: 0,
            error: 'Claude Code CLI (`claude`) is not installed on this computer.',
          };
        } else {
          const provider: CuaAgentTurnProvider = {
            generateTurn: async (request, signal) =>
              (await backend.generateAgentTurn(
                {
                  model: request.model,
                  contents: request.contents,
                  systemInstruction: request.systemInstruction,
                  tools: request.tools,
                  ...(request.generationConfig ? { generationConfig: request.generationConfig } : {}),
                },
                signal,
              )) as CuaAgentTurnResponse,
          };

          const agent = new CuaDesktopAgent({
            provider,
            ...(this.options.createSession ? { createSession: this.options.createSession } : {}),
          });

          result = await agent.run({
            task: pollResponse.prompt?.trim() || task.description,
            ...(task.model ? { model: task.model } : {}),
            signal: controller.signal,
            onProgress: (progress) => {
              this.options.onTaskProgress?.({ ...event, progress });
              progressReporter.enqueue({
                step: progress.step,
                ...(progress.tool ? { tool: progress.tool } : {}),
                detail: progress.detail,
                stdoutDelta: `${progress.detail}\n`,
              });
            },
          });
        }
      } finally {
        progressReporter.stop();
      }

      const stdout =
        typeof result.rawStdout === 'string' && result.rawStdout.trim() !== ''
          ? result.rawStdout
          : result.ok
            ? result.summary
            : result.logs.join('\n');
      const stderr =
        typeof result.rawStderr === 'string' && result.rawStderr.trim() !== ''
          ? result.rawStderr
          : result.ok
            ? result.logs.join('\n')
            : (result.error ?? '');

      await backend
        .completeComputerTask(computerId, task.id, {
          status: result.ok ? 'completed' : 'failed',
          stdout,
          stderr,
          exitCode: result.ok ? 0 : 1,
          error: result.ok ? null : (result.error ?? 'Desktop task failed.'),
          ...(result.paused ? { paused: true } : {}),
          ...(result.pauseMessage ? { pauseMessage: result.pauseMessage } : {}),
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        })
        .catch(() => undefined);

      this.options.onTaskComplete?.({ ...event, result });
      return true;
    } catch {
      this.currentDelayMs = Math.min(maxBackoff, this.currentDelayMs * 2);
      return false;
    } finally {
      this.activeTaskId = undefined;
      this.activeAbort = undefined;
      this.pollInFlight = false;
    }
  }

  /** Runs a desktop task directly in local mode (Claude Code CLI or local Gemini API key). */
  async runLocalTask(
    description: string,
    opts?: {
      taskId?: string;
      model?: string;
      resumeSessionId?: string;
      mcpConfig?: unknown;
      onProgress?: (progress: CuaAgentProgressEvent) => void;
    },
  ): Promise<ComputerTaskResult> {
    const engine: ComputerTaskEngine = this.options.engine ?? 'auto';
    const claudeBin = engine === 'cua' ? null : await this.resolveClaudeBinary();

    if (!claudeBin && engine === 'claude') {
      return {
        ok: false,
        summary: '',
        logs: [],
        stepsUsed: 0,
        error: 'Claude Code CLI (`claude`) is not installed on this computer.',
      };
    }

    const apiKey = claudeBin ? undefined : this.options.getLocalApiKey?.()?.trim();
    if (!claudeBin && !apiKey) {
      return {
        ok: false,
        summary: '',
        logs: [],
        stepsUsed: 0,
        error: 'Sign in to Eevee Cloud or add a local Gemini API key to run desktop tasks.',
      };
    }

    const taskId = opts?.taskId ?? `local-${Date.now()}`;
    const controller = new AbortController();
    this.activeTaskId = taskId;
    this.activeAbort = controller;

    const event: ComputerTaskEvent = {
      taskId,
      description,
      source: 'local',
    };
    this.options.onTaskStart?.(event);

    try {
      let result: ComputerTaskResult;
      if (claudeBin) {
        const runClaude = this.options.claudeRunner ?? runLocalClaudeComputerTask;
        result = await runClaude({
          prompt: description,
          mcpConfig: opts?.mcpConfig,
          resumeSessionId: opts?.resumeSessionId,
          model: opts?.model,
          claudePath: claudeBin,
          signal: controller.signal,
          onProgress: (progress) => {
            opts?.onProgress?.(progress);
            this.options.onTaskProgress?.({ ...event, progress });
          },
        });
      } else {
        const agent = new CuaDesktopAgent({
          provider: createDirectGeminiTurnProvider(apiKey!),
          ...(this.options.createSession ? { createSession: this.options.createSession } : {}),
        });

        result = await agent.run({
          task: description,
          ...(opts?.model ? { model: opts.model } : {}),
          signal: controller.signal,
          onProgress: (progress) => {
            opts?.onProgress?.(progress);
            this.options.onTaskProgress?.({ ...event, progress });
          },
        });
      }

      this.options.onTaskComplete?.({ ...event, result });
      return result;
    } finally {
      if (this.activeTaskId === taskId) {
        this.activeTaskId = undefined;
        this.activeAbort = undefined;
      }
    }
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.disposed || !this.running) return;
    if (this.pollTimer !== undefined) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      void this.pollOnce().finally(() => {
        if (this.running && !this.disposed) {
          this.scheduleNextPoll(this.currentDelayMs);
        }
      });
    }, delayMs);
    this.pollTimer.unref?.();
  }
}
