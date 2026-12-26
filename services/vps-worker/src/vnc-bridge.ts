import { spawn, type ChildProcess } from 'node:child_process';
import { createConnection, type Socket } from 'node:net';
import type { VpsWorkerConfig } from './config.js';
import { createRfbGreeting } from './rfb-greeting.js';
import type { VpsWorkerLogger } from './worker.js';

const VNC_PORT = 5900;
const VNC_HOST = '127.0.0.1';
const X11VNC_IDLE_STOP_MS = 60_000;
/** Coalesce small loopback TCP chunks into fewer WebSocket frames (cuts DO relay overhead 5-10x). */
const COALESCE_MS = 4;
const COALESCE_MAX_BYTES = 64 * 1024;
/** Backpressure thresholds: pause TigerVNC TCP read so stale frames merge on the server instead of queuing lag. */
const WS_HIGH_WATER_BYTES = 256 * 1024;
const WS_LOW_WATER_BYTES = 64 * 1024;
const BACKPRESSURE_POLL_MS = 16;

interface ActiveBridge {
  taskId: string;
  viewerId: string;
  tcp: Socket;
  ws: WebSocket;
  closed: boolean;
}

/**
 * On-demand VNC bridge for the cloud worker:
 * - The machine's X server (TigerVNC) already serves its screen on port 5900. On older machines with a plain
 *   Xvfb, starts `x11vnc` when a viewer connects, and stops it after 60s idle.
 * - For each viewer requesting a live preview, opens a local TCP connection to `x11vnc`
 *   and an outbound authenticated WebSocket to `/v1/computers/:id/tasks/:taskId/vnc/ws`,
 *   piping raw binary RFB frames 1:1 after the greeting (see rfb-greeting.ts).
 */
export class VncBridgeManager {
  private readonly config: VpsWorkerConfig;
  private readonly logger: VpsWorkerLogger;
  private readonly bridges = new Map<string, ActiveBridge>();
  private x11vncProc: ChildProcess | null = null;
  private x11vncStartPromise: Promise<boolean> | null = null;
  private idleStopTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(config: VpsWorkerConfig, logger: VpsWorkerLogger) {
    this.config = config;
    this.logger = logger;
  }

  get activeCount(): number {
    return this.bridges.size;
  }

  connectViewer(taskId: string, viewerId: string): void {
    if (!taskId || !viewerId || this.bridges.has(viewerId)) return;
    if (this.idleStopTimer !== undefined) {
      clearTimeout(this.idleStopTimer);
      this.idleStopTimer = undefined;
    }
    void this.openBridge(taskId, viewerId);
  }

  closeTask(taskId: string): void {
    for (const [viewerId, bridge] of this.bridges) {
      if (bridge.taskId === taskId) {
        this.teardownBridge(viewerId);
      }
    }
  }

  stopAll(): void {
    if (this.idleStopTimer !== undefined) {
      clearTimeout(this.idleStopTimer);
      this.idleStopTimer = undefined;
    }
    for (const viewerId of Array.from(this.bridges.keys())) {
      this.teardownBridge(viewerId);
    }
    this.stopX11Vnc();
  }

  private async openBridge(taskId: string, viewerId: string): Promise<void> {
    const ready = await this.ensureX11Vnc();
    if (!ready) {
      this.logger.warn(`VNC unavailable for task ${taskId}: x11vnc failed to start on ${this.config.display}`);
      return;
    }
    if (this.bridges.has(viewerId)) return;

    const wsBase = this.config.serverUrl.replace(/^http/, 'ws');
    const workerId = encodeURIComponent(this.config.workerId);
    const encTaskId = encodeURIComponent(taskId);
    const encViewerId = encodeURIComponent(viewerId);
    const wsUrl = `${wsBase}/v1/computers/${workerId}/tasks/${encTaskId}/vnc/ws?viewerId=${encViewerId}`;

    let ws: WebSocket;
    try {
      // Node 22 undici WebSocket accepts a custom headers init object.
      const WebSocketCtor = WebSocket as unknown as new (
        url: string,
        init?: { headers?: Record<string, string> },
      ) => WebSocket;
      ws = new WebSocketCtor(wsUrl, {
        headers: {
          authorization: `Bearer ${this.config.token}`,
        },
      });
      ws.binaryType = 'arraybuffer';
    } catch (err) {
      this.logger.warn(
        `Failed to open VNC WebSocket for task ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    const tcp = createConnection({ host: VNC_HOST, port: VNC_PORT });
    tcp.setNoDelay(true);
    const bridge: ActiveBridge = { taskId, viewerId, tcp, ws, closed: false };
    this.bridges.set(viewerId, bridge);

    const pendingToWs: Buffer[] = [];
    let pendingBytes = 0;
    let wsOpen = false;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let backpressureTimer: ReturnType<typeof setInterval> | undefined;
    let tcpPaused = false;

    const clearTimers = () => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (backpressureTimer !== undefined) {
        clearInterval(backpressureTimer);
        backpressureTimer = undefined;
      }
    };

    const close = () => {
      clearTimers();
      this.teardownBridge(viewerId);
    };

    const maybeApplyBackpressure = () => {
      if (bridge.closed || tcp.destroyed || !wsOpen) return;
      if (!tcpPaused && ws.bufferedAmount >= WS_HIGH_WATER_BYTES) {
        tcpPaused = true;
        tcp.pause();
        if (backpressureTimer === undefined) {
          backpressureTimer = setInterval(() => {
            if (bridge.closed || tcp.destroyed) {
              clearTimers();
              return;
            }
            if (ws.bufferedAmount <= WS_LOW_WATER_BYTES) {
              tcpPaused = false;
              clearInterval(backpressureTimer);
              backpressureTimer = undefined;
              tcp.resume();
            }
          }, BACKPRESSURE_POLL_MS);
          backpressureTimer.unref?.();
        }
      }
    };

    const flushToWs = () => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (bridge.closed || !wsOpen || pendingToWs.length === 0) return;
      if (ws.readyState !== WebSocket.OPEN) {
        close();
        return;
      }
      const payload = pendingToWs.length === 1 ? pendingToWs[0]! : Buffer.concat(pendingToWs, pendingBytes);
      pendingToWs.length = 0;
      pendingBytes = 0;
      try {
        ws.send(payload);
      } catch {
        close();
        return;
      }
      maybeApplyBackpressure();
    };

    const greeting = createRfbGreeting((data) => tcp.write(data));

    tcp.on('data', (raw: Buffer) => {
      if (bridge.closed) return;
      const chunk = greeting.fromServer(raw);
      if (!chunk) {
        this.logger.warn(`VNC server refused the live preview (task=${taskId})`);
        close();
        return;
      }
      if (chunk.length === 0) return;
      pendingToWs.push(chunk);
      pendingBytes += chunk.length;
      if (!wsOpen) return;
      if (pendingBytes >= COALESCE_MAX_BYTES) {
        flushToWs();
      } else if (flushTimer === undefined) {
        flushTimer = setTimeout(flushToWs, COALESCE_MS);
        flushTimer.unref?.();
      }
    });

    tcp.on('error', () => close());
    tcp.on('close', () => close());

    ws.addEventListener('open', () => {
      if (bridge.closed) {
        try {
          ws.close(1000, 'closed');
        } catch {}
        return;
      }
      wsOpen = true;
      this.logger.info(`VNC live preview connected (task=${taskId}, viewer=${viewerId.slice(0, 8)})`);
      flushToWs();
    });

    ws.addEventListener('message', (event) => {
      if (bridge.closed || tcp.destroyed) return;
      if (!(event.data instanceof ArrayBuffer)) return;
      const data = greeting.fromViewer(Buffer.from(event.data));
      if (data.length > 0) tcp.write(data);
    });

    ws.addEventListener('close', () => close());
    ws.addEventListener('error', () => close());
  }

  private teardownBridge(viewerId: string): void {
    const bridge = this.bridges.get(viewerId);
    if (!bridge || bridge.closed) return;
    bridge.closed = true;
    this.bridges.delete(viewerId);

    try {
      if (!bridge.tcp.destroyed) bridge.tcp.destroy();
    } catch {}
    try {
      if (bridge.ws.readyState === WebSocket.OPEN || bridge.ws.readyState === WebSocket.CONNECTING) {
        bridge.ws.close(1000, 'bridge_closed');
      }
    } catch {}

    if (this.bridges.size === 0) {
      this.scheduleIdleStop();
    }
  }

  private scheduleIdleStop(): void {
    if (this.idleStopTimer !== undefined) clearTimeout(this.idleStopTimer);
    this.idleStopTimer = setTimeout(() => {
      this.idleStopTimer = undefined;
      if (this.bridges.size === 0) {
        this.stopX11Vnc();
      }
    }, X11VNC_IDLE_STOP_MS);
    this.idleStopTimer.unref?.();
  }

  private async ensureX11Vnc(): Promise<boolean> {
    if (await this.probeVncPort()) return true;
    if (this.x11vncStartPromise) return this.x11vncStartPromise;

    this.x11vncStartPromise = (async () => {
      try {
        const proc = spawn(
          'x11vnc',
          [
            '-display',
            this.config.display,
            '-localhost',
            '-nopw',
            '-forever',
            '-shared',
            '-wait',
            '20',
            '-defer',
            '10',
            '-rfbport',
            String(VNC_PORT),
          ],
          {
            stdio: 'ignore',
            env: { ...process.env, DISPLAY: this.config.display },
          },
        );
        this.x11vncProc = proc;
        proc.on('exit', () => {
          if (this.x11vncProc === proc) this.x11vncProc = null;
        });
        proc.on('error', () => {
          if (this.x11vncProc === proc) this.x11vncProc = null;
        });

        const deadline = Date.now() + 4_000;
        while (Date.now() < deadline) {
          if (await this.probeVncPort()) return true;
          await new Promise((r) => setTimeout(r, 150));
        }
        return false;
      } catch {
        return false;
      } finally {
        this.x11vncStartPromise = null;
      }
    })();

    return this.x11vncStartPromise;
  }

  private probeVncPort(): Promise<boolean> {
    return new Promise((resolve) => {
      const sock = createConnection({ host: VNC_HOST, port: VNC_PORT });
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        sock.destroy();
        resolve(ok);
      };
      sock.setTimeout(350);
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
    });
  }

  private stopX11Vnc(): void {
    const proc = this.x11vncProc;
    this.x11vncProc = null;
    if (!proc) return;
    try {
      proc.kill('SIGTERM');
    } catch {}
  }
}
