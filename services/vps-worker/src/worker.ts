import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { VpsWorkerConfig } from './config.js';
import { closeWarmMcpPool } from './eevee/mcp-pool.js';
import { prewarmDefaultLocalMcpServers } from './eevee/tools.js';
import {
  executeCloudTask,
  type ClaimedCloudTask,
  type TaskExecutionResult,
} from './executor.js';
import { ScreenLink } from './screen-link.js';
import { VncBridgeManager } from './vnc-bridge.js';
import { WebRtcScreenManager } from './webrtc-bridge.js';

export const VPS_WORKER_CAPABILITIES = [
  'cloud-worker',
  'eevee',
  'claude',
  'codex',
  'agy',
  'cua',
  'computer-tasks',
] as const;

export interface VpsWorkerLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

const defaultLogger: VpsWorkerLogger = {
  info: (msg) => console.log(`[eevee-vps-worker] ${msg}`),
  warn: (msg) => console.warn(`[eevee-vps-worker] ${msg}`),
  error: (msg) => console.error(`[eevee-vps-worker] ${msg}`),
};

export interface VpsCloudWorkerOptions {
  config: VpsWorkerConfig;
  fetchImpl?: typeof fetch;
  executeTask?: typeof executeCloudTask;
  logger?: VpsWorkerLogger;
  onIdleShutdown?: () => void;
}

const execFileAsync = promisify(execFile);

/** The screen as a JPEG of at most 650 KB: the last frame a finished task freezes on, and the iPhone app's live view. */
export async function captureDisplayFrame(display: string | undefined, taskId: string): Promise<Buffer | undefined> {
  if (!display) return undefined;
  const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'task';
  const outPath = join(tmpdir(), `eevee-frame-${safeId}-${randomUUID()}.jpg`);
  const env = { ...process.env, DISPLAY: display };
  const attempts: Array<[string, string[]]> = [
    ['scrot', ['-q', '78', '-o', outPath]],
    ['scrot', ['-q', '45', '-o', outPath]],
    ['import', ['-window', 'root', '-quality', '78', outPath]],
    ['ffmpeg', ['-y', '-loglevel', 'error', '-f', 'x11grab', '-i', display, '-frames:v', '1', '-q:v', '5', outPath]],
  ];
  try {
    for (const [cmd, args] of attempts) {
      try {
        await execFileAsync(cmd, args, { env, timeout: 2_500 });
        const buf = readFileSync(outPath);
        if (buf.length > 0 && buf.length <= 650_000) return buf;
      } catch {
        // Try next available capture tool
      }
    }
    return undefined;
  } finally {
    rmSync(outPath, { force: true });
  }
}

export class VpsCloudWorker {
  private readonly config: VpsWorkerConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly executeTask: typeof executeCloudTask;
  private readonly logger: VpsWorkerLogger;
  private readonly onIdleShutdown: (() => void) | undefined;
  private readonly vncBridge: VncBridgeManager;
  private readonly webrtcBridge: WebRtcScreenManager;
  private readonly activeTasks = new Map<string, AbortController>();
  private running = false;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private watchdogTimer: ReturnType<typeof setInterval> | undefined;
  private pollInFlight = false;
  private sleepRequestInFlight = false;
  private currentDelayMs: number;
  private readonly startedAt = Date.now();
  private lastActivityAt = Date.now();
  private holdAliveUntil = 0;

  /** Extends the worker's idle keep-alive lease (capped at 6 minutes from `now`) for live 3DS bank approvals. */
  extendHoldAlive(durationMs: number, now = Date.now()): number {
    const clamped = Math.min(Math.max(durationMs, 0), 360_000);
    this.holdAliveUntil = Math.max(this.holdAliveUntil, now + clamped);
    return this.holdAliveUntil;
  }

  private readEffectiveHoldAliveUntil(now: number): number {
    let until = this.holdAliveUntil;
    try {
      const raw = readFileSync(join(this.config.stateDir, 'hold-alive.json'), 'utf8');
      const parsed = JSON.parse(raw) as { holdAliveUntil?: unknown };
      if (typeof parsed.holdAliveUntil === 'number' && Number.isFinite(parsed.holdAliveUntil)) {
        const capped = Math.min(parsed.holdAliveUntil, now + 360_000);
        if (capped > until) until = capped;
      }
    } catch {
      // No lease file present
    }
    return until;
  }

  constructor(opts: VpsCloudWorkerOptions) {
    this.config = opts.config;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.executeTask = opts.executeTask ?? executeCloudTask;
    this.logger = opts.logger ?? defaultLogger;
    this.onIdleShutdown = opts.onIdleShutdown;
    this.vncBridge = new VncBridgeManager(this.config, this.logger);
    this.webrtcBridge = new WebRtcScreenManager(this.config, this.logger);
    this.currentDelayMs = this.config.pollIntervalMs;
  }

  get activeTaskCount(): number {
    return this.activeTasks.size;
  }

  private async api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.config.serverUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${this.config.token}`,
        'content-type': 'application/json',
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await res.text();
    let payload: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        payload = { message: text.slice(0, 300) };
      }
    }
    if (!res.ok) {
      const msg =
        typeof payload.message === 'string'
          ? payload.message
          : typeof payload.error === 'string'
            ? payload.error
            : `HTTP ${res.status}`;
      throw new Error(`${init.method ?? 'GET'} ${path} failed (${res.status}): ${msg}`);
    }
    return payload as T;
  }

  async register(): Promise<void> {
    await this.api('/v1/computers/register', {
      method: 'POST',
      body: {
        id: this.config.workerId,
        name: this.config.workerName,
        platform: 'linux-vps',
        capabilities: [...VPS_WORKER_CAPABILITIES],
      },
    });
    this.logger.info(
      `Registered cloud worker "${this.config.workerName}" (${this.config.workerId}) -> ${this.config.serverUrl} (concurrency=${this.config.maxConcurrency}, display=${this.config.display})`,
    );
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.lastActivityAt = Date.now();
    this.startWatchdog();
    if (this.executeTask === executeCloudTask) {
      // Pre-warm local Playwright & CUA MCP servers in parallel with worker registration
      // so even the very first task after a cold boot skips 2–4s of MCP startup latency.
      prewarmDefaultLocalMcpServers({
        cuaDriverBin: this.config.cuaDriverBin,
        display: this.config.display,
      });
    }
    await this.register();
    this.scheduleNextPoll(100);
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.watchdogTimer !== undefined) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
    for (const [taskId, ctrl] of this.activeTasks) {
      this.logger.warn(`Stopping active task ${taskId}...`);
      ctrl.abort();
    }
    this.vncBridge.stopAll();
    this.webrtcBridge.stopAll();
    void closeWarmMcpPool();
  }

  private startWatchdog(): void {
    if (this.config.idleShutdownSeconds <= 0 && this.config.maxUptimeSeconds <= 0) return;
    if (this.watchdogTimer !== undefined) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => {
      this.checkWatchdogs();
    }, 10_000);
    this.watchdogTimer.unref?.();
  }

  /** Enforces idle auto-sleep and hard max-uptime cap even if poll requests are failing. */
  checkWatchdogs(now = Date.now()): boolean {
    const holdAliveUntil = this.readEffectiveHoldAliveUntil(now);
    const holdingForBank = holdAliveUntil > now;

    if (
      this.config.maxUptimeSeconds > 0 &&
      now - this.startedAt >= this.config.maxUptimeSeconds * 1000 &&
      this.activeTasks.size === 0 &&
      !holdingForBank
    ) {
      this.logger.info(
        `Max uptime cap (${this.config.maxUptimeSeconds}s) reached; shutting down cleanly.`,
      );
      this.stop();
      this.onIdleShutdown?.();
      return true;
    }
    if (
      this.config.idleShutdownSeconds > 0 &&
      this.activeTasks.size === 0 &&
      !holdingForBank &&
      !this.sleepRequestInFlight &&
      now - this.lastActivityAt >= this.config.idleShutdownSeconds * 1000
    ) {
      this.sleepRequestInFlight = true;
      this.logger.info(
        `No tasks for ${this.config.idleShutdownSeconds}s; requesting fast Firecracker suspend (falling back to clean exit).`,
      );
      void this.requestIdleSuspendOrShutdown();
      return true;
    }
    return false;
  }

  private async requestIdleSuspendOrShutdown(): Promise<void> {
    try {
      const res = await this.fetchImpl(
        `${this.config.serverUrl}/v1/computers/${encodeURIComponent(this.config.workerId)}/sleep`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.config.token}`,
            'content-type': 'application/json',
          },
          body: '{}',
          signal: AbortSignal.timeout(3_000),
        },
      );
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          suspended?: boolean;
          reason?: string;
        };
        if (data.suspended) {
          // VM is about to freeze in RAM via Fly /suspend; reset idle clock so upon resume it polls immediately.
          this.lastActivityAt = Date.now();
          this.sleepRequestInFlight = false;
          return;
        }
        if (data.reason === 'active_or_queued_task') {
          this.lastActivityAt = Date.now();
          this.sleepRequestInFlight = false;
          this.scheduleNextPoll(100);
          return;
        }
      }
    } catch {
      // Server offline or non-Fly worker: fall through to local clean shutdown.
    }
    this.sleepRequestInFlight = false;
    this.stop();
    this.onIdleShutdown?.();
  }

  /** Claims up to available concurrency slots in a single poll tick. */
  async pollOnce(): Promise<number> {
    if (this.pollInFlight) return 0;
    if (this.activeTasks.size >= this.config.maxConcurrency) return 0;
    this.pollInFlight = true;
    let claimedCount = 0;

    try {
      while (this.activeTasks.size < this.config.maxConcurrency) {
        const res = await this.api<ClaimedCloudTask | { task: null }>(
          `/v1/computers/${encodeURIComponent(this.config.workerId)}/poll`,
        );
        this.currentDelayMs = this.config.pollIntervalMs;

        if (!res.task) break;
        claimedCount++;
        this.lastActivityAt = Date.now();
        this.launchTask(res as ClaimedCloudTask);
      }
      return claimedCount;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Poll error: ${msg}`);
      this.currentDelayMs = Math.min(30_000, this.currentDelayMs * 2);
      return claimedCount;
    } finally {
      this.pollInFlight = false;
      this.checkWatchdogs();
    }
  }

  private launchTask(claimed: ClaimedCloudTask): void {
    const taskId = claimed.task.id;
    const ctrl = new AbortController();
    this.activeTasks.set(taskId, ctrl);

    this.logger.info(
      `Started task ${taskId} (runner=${claimed.task.runner || 'claude'}, model=${claimed.task.model || 'default'})`,
    );

    void this.runClaimedTask(claimed, ctrl.signal).finally(() => {
      this.activeTasks.delete(taskId);
      this.lastActivityAt = Date.now();
      if (this.running && !this.pollInFlight) {
        this.scheduleNextPoll(200);
      }
    });
  }

  private async runClaimedTask(claimed: ClaimedCloudTask, signal: AbortSignal): Promise<TaskExecutionResult> {
    const taskId = claimed.task.id;
    const workerId = encodeURIComponent(this.config.workerId);
    const encTaskId = encodeURIComponent(taskId);

    const connectPendingViewers = (viewerIds: unknown) => {
      if (!Array.isArray(viewerIds)) return;
      for (const id of viewerIds) {
        if (typeof id === 'string' && id) {
          this.vncBridge.connectViewer(taskId, id);
        }
      }
    };

    // The server says at once when someone opens the preview. Poll only while that link is down.
    const link = new ScreenLink({
      url: `${this.config.serverUrl.replace(/^http/, 'ws')}/v1/computers/${workerId}/tasks/${encTaskId}/screen/ws`,
      token: this.config.token,
      onViewer: (viewerId) => this.vncBridge.connectViewer(taskId, viewerId),
      onRtcSignal: (signal) => {
        if (signal.type === 'rtc-offer' && signal.sdp) {
          void this.webrtcBridge.handleOffer(signal.viewerId, signal.sdp, signal.iceServers, (msg) =>
            link.sendJson(msg as unknown as Record<string, unknown>),
          );
        } else if (signal.type === 'rtc-ice') {
          void this.webrtcBridge.handleIce(signal.viewerId, signal.candidate);
        } else if (signal.type === 'rtc-close') {
          this.webrtcBridge.closeViewer(signal.viewerId);
        }
      },
      captureFrame: () => captureDisplayFrame(this.config.display, taskId),
    });
    const vncPollTimer = setInterval(() => {
      if (signal.aborted || link.isOpen) return;
      void this.api<{ viewerIds?: string[] }>(
        `/v1/computers/${workerId}/tasks/${encTaskId}/vnc/pending`,
      )
        .then((res) => connectPendingViewers(res.viewerIds))
        .catch(() => {});
    }, 1_500);
    vncPollTimer.unref?.();

    let result: TaskExecutionResult;
    let finalFrame: Buffer | undefined;
    try {
      result = await this.executeTask(this.config, claimed, {
        signal,
        onProgress: async (delta) => {
          const res = await this.api<{ ok?: boolean; cancelled?: boolean; vncViewerIds?: string[] }>(
            `/v1/computers/${workerId}/tasks/${encTaskId}/progress`,
            {
              method: 'POST',
              body: delta,
            },
          );
          connectPendingViewers(res.vncViewerIds);
          return { cancelled: Boolean(res.cancelled) };
        },
      });
      finalFrame = await captureDisplayFrame(this.config.display, taskId).catch(() => undefined);
    } finally {
      clearInterval(vncPollTimer);
      link.close();
      this.vncBridge.closeTask(taskId);
      if (this.activeTasks.size <= 1) {
        this.webrtcBridge.stopAll();
      }
    }

    try {
      const completeRes = await this.api<{ ok?: boolean; taskId?: string; status?: string }>(
        `/v1/computers/${workerId}/tasks/${encTaskId}/complete`,
        {
          method: 'POST',
          body: {
            status: result.status,
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exitCode,
            error: result.error,
            ...(finalFrame ? { finalFrame: `data:image/jpeg;base64,${finalFrame.toString('base64')}` } : {}),
          },
        },
      );
      // Preserve persistent Claude session dir for paused, completed, and failed tasks so Eevee
      // can re-wake the exact same task & browser flow via `claude --resume <sessionId>`.
      // Only scrub immediately when cancelled; entrypoint.sh prunes sessions older than 7 days.
      if (completeRes.status === 'cancelled') {
        const safeTaskKey = taskId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
        if (safeTaskKey) {
          rmSync(join(this.config.sessionsDir, safeTaskKey), { recursive: true, force: true });
        }
      }
      this.logger.info(
        `Finished task ${taskId}: status=${completeRes.status || result.status} exit=${result.exitCode}${result.cancelled ? ' (cancelled)' : ''}${result.timedOut ? ' (timed out)' : ''}`,
      );
    } catch (err) {
      this.logger.error(
        `Failed to report completion for task ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return result;
  }

  private scheduleNextPoll(delayMs: number): void {
    if (!this.running) return;
    if (this.pollTimer !== undefined) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      void this.pollOnce().finally(() => {
        if (this.running) {
          this.scheduleNextPoll(this.currentDelayMs);
        }
      });
    }, delayMs);
  }
}
