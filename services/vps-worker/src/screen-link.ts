const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 10_000;
const PING_MS = 20_000;

export interface ScreenLinkRtcSignal {
  type: 'rtc-offer' | 'rtc-ice' | 'rtc-close';
  viewerId: string;
  sdp?: string;
  iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  candidate?: { candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null;
}

export interface ScreenLinkOptions {
  url: string;
  token: string;
  onViewer: (viewerId: string) => void;
  onRtcSignal?: (signal: ScreenLinkRtcSignal) => void;
  captureFrame: () => Promise<Buffer | undefined>;
}

/**
 * Open to the server for as long as a task runs. The server uses it to say that someone opened the live screen,
 * and to ask for a single frame. Reconnects by itself.
 */
export class ScreenLink {
  private ws: WebSocket | null = null;
  private retryMs = RETRY_MIN_MS;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private answered = true;
  private closed = false;

  constructor(private readonly opts: ScreenLinkOptions) {
    this.connect();
  }

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.drop();
  }

  sendJson(payload: Record<string, unknown>): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      // Closing; reconnect handles recovery.
    }
  }

  private connect(): void {
    // Node's WebSocket takes headers, which the DOM type does not know.
    const Ctor = WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocket;
    let ws: WebSocket;
    try {
      ws = new Ctor(this.opts.url, { headers: { authorization: `Bearer ${this.opts.token}` } });
    } catch {
      this.retry();
      return;
    }
    this.ws = ws;
    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.retryMs = RETRY_MIN_MS;
      this.answered = true;
      this.pingTimer = setInterval(() => {
        // A link that went quiet still looks open, so a missed answer counts as closed.
        if (!this.answered) {
          this.drop();
          this.retry();
          return;
        }
        this.answered = false;
        ws.send('ping');
      }, PING_MS);
      this.pingTimer.unref?.();
    });
    ws.addEventListener('message', (event) => {
      if (this.ws === ws && typeof event.data === 'string') void this.handle(ws, event.data);
    });
    const lost = () => {
      if (this.ws !== ws) return;
      this.drop();
      this.retry();
    };
    ws.addEventListener('close', lost);
    ws.addEventListener('error', lost);
  }

  private async handle(ws: WebSocket, data: string): Promise<void> {
    this.answered = true;
    if (data === 'pong') return;
    let message: {
      type?: unknown;
      viewerId?: unknown;
      sdp?: unknown;
      iceServers?: unknown;
      candidate?: unknown;
    };
    try {
      message = JSON.parse(data) as typeof message;
    } catch {
      return;
    }
    if (message.type === 'viewer' && typeof message.viewerId === 'string') {
      this.opts.onViewer(message.viewerId);
    } else if (
      (message.type === 'rtc-offer' || message.type === 'rtc-ice' || message.type === 'rtc-close') &&
      typeof message.viewerId === 'string'
    ) {
      this.opts.onRtcSignal?.({
        type: message.type,
        viewerId: message.viewerId,
        ...(typeof message.sdp === 'string' ? { sdp: message.sdp } : {}),
        ...(Array.isArray(message.iceServers)
          ? { iceServers: message.iceServers as ScreenLinkRtcSignal['iceServers'] }
          : {}),
        ...(message.candidate && typeof message.candidate === 'object'
          ? { candidate: message.candidate as ScreenLinkRtcSignal['candidate'] }
          : {}),
      });
    } else if (message.type === 'frame') {
      const frame = await this.opts.captureFrame().catch(() => undefined);
      if (ws.readyState === WebSocket.OPEN) ws.send(frame ? new Uint8Array(frame) : new Uint8Array());
    }
  }

  private drop(): void {
    clearInterval(this.pingTimer);
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      // Already gone.
    }
  }

  private retry(): void {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
    this.retryTimer.unref?.();
    this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
  }
}
