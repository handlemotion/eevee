import {
  CuaDesktopAgent,
  createDirectGeminiTurnProvider,
  type CuaAgentProgressEvent,
  type CuaAgentTurnProvider,
  type CuaAgentTurnResponse,
  type CuaDesktopAgentResult,
} from './agent.js';
import type { CuaMcpSessionLike } from './driver.js';

export const DEFAULT_POLL_INTERVAL_MS = 4_000;
export const MAX_POLL_BACKOFF_MS = 30_000;

export interface ComputerTaskBackendLike {
  pollComputerTask(computerId: string): Promise<{
    task: {
      id: string;
      description: string;
      model: string | null;
      sessionId: string;
      urgency: string;
    } | null;
    mcpConfig?: unknown;
  }>;
  completeComputerTask(
    computerId: string,
    taskId: string,
    body: {
      status: 'completed' | 'failed';
      stdout: string;
      stderr: string;
      exitCode: number;
      error?: string | null;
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

export interface ComputerTaskCompletionEvent extends ComputerTaskEvent {
  result: CuaDesktopAgentResult;
}

export interface ComputerTaskRunnerOptions {
  getBackend: () => ComputerTaskBackendLike;
  getComputerId: () => string;
  isCloudSignedIn: () => boolean;
  getLocalApiKey?: () => string | undefined;
  createSession?: () => CuaMcpSessionLike;
  pollIntervalMs?: number;
  maxBackoffMs?: number;
  onTaskStart?: (event: ComputerTaskEvent) => void;
  onTaskProgress?: (event: ComputerTaskEvent & { progress: CuaAgentProgressEvent }) => void;
  onTaskComplete?: (event: ComputerTaskCompletionEvent) => void;
}

/**
 * Main-process worker that executes `target: "computer"` tasks locally via
 * `CuaDesktopAgent` (`cua-driver mcp`).
 *
 * - When signed into Eevee Cloud, polls `GET /v1/computers/:id/poll`, runs the
 *   task through the cloud Gemini proxy (`POST /v1/agent/generate`), and reports
 *   completion to `POST /v1/computers/:id/tasks/:taskId/complete`.
 * - When running offline/API-key-only, `runLocalTask()` executes directly with
 *   the local Keychain Gemini key.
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
      const { task } = await backend.pollComputerTask(computerId);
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

      const result = await agent.run({
        task: task.description,
        ...(task.model ? { model: task.model } : {}),
        signal: controller.signal,
        onProgress: (progress) => {
          this.options.onTaskProgress?.({ ...event, progress });
        },
      });

      const stdout = result.ok ? result.summary : result.logs.join('\n');
      const stderr = result.ok ? result.logs.join('\n') : (result.error ?? '');

      await backend
        .completeComputerTask(computerId, task.id, {
          status: result.ok ? 'completed' : 'failed',
          stdout,
          stderr,
          exitCode: result.ok ? 0 : 1,
          error: result.ok ? null : (result.error ?? 'Desktop task failed.'),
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

  /** Runs a desktop task directly in local API-key mode (no cloud account required). */
  async runLocalTask(
    description: string,
    opts?: {
      taskId?: string;
      model?: string;
      onProgress?: (progress: CuaAgentProgressEvent) => void;
    },
  ): Promise<CuaDesktopAgentResult> {
    const apiKey = this.options.getLocalApiKey?.()?.trim();
    if (!apiKey) {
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
      const agent = new CuaDesktopAgent({
        provider: createDirectGeminiTurnProvider(apiKey),
        ...(this.options.createSession ? { createSession: this.options.createSession } : {}),
      });

      const result = await agent.run({
        task: description,
        ...(opts?.model ? { model: opts.model } : {}),
        signal: controller.signal,
        onProgress: (progress) => {
          opts?.onProgress?.(progress);
          this.options.onTaskProgress?.({ ...event, progress });
        },
      });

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
