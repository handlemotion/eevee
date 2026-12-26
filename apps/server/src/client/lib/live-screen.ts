import { api, isDesktopApp } from '../api.js';
import { QUALITY_WINDOW_MS, StreamQuality } from './stream-quality.js';

type RfbConstructor = typeof import('@novnc/novnc').default;
type Rfb = InstanceType<RfbConstructor>;

/** Closing a preview and opening it again within this time continues the same stream. */
const LINGER_MS = 60_000;
/** A stream opened early, because the pointer reached the pill, is dropped when no preview follows in this time. */
const PREPARE_MS = 10_000;
/** A connection with no picture after this long is started over. */
const STALL_MS = 15_000;
/** If WebRTC does not produce a video frame within this window, fall back to VNC automatically. */
const RTC_FALLBACK_MS = 4_500;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 8_000;
const MAX_SCREENS = 6;

interface ScreenTicket {
  path: string;
  rtcPath?: string;
  iceServers?: RTCIceServer[];
  serverUrl: string;
}

interface Slot {
  still: HTMLCanvasElement;
  el: HTMLElement;
  interactive: boolean;
  onChange: (state: ScreenState) => void;
}

export interface ScreenState {
  /** The stream is running now. */
  live: boolean;
  /** There is a picture to show, live or the last one received. */
  hasFrame: boolean;
}

type FrameSource = HTMLCanvasElement | HTMLVideoElement;

function copyFrame(from: FrameSource, to: HTMLCanvasElement): void {
  const w = from instanceof HTMLVideoElement ? from.videoWidth : from.width;
  const h = from instanceof HTMLVideoElement ? from.videoHeight : from.height;
  if (w === 0 || h === 0) return;
  to.width = w;
  to.height = h;
  to.getContext('2d')?.drawImage(from, 0, 0, w, h);
}

/** Maps a pointer event on a `<video>` with `object-fit: contain` to X11 framebuffer coordinates. */
function mapVideoCoords(video: HTMLVideoElement, clientX: number, clientY: number): { x: number; y: number } | null {
  const rect = video.getBoundingClientRect();
  const vw = video.videoWidth || 1440;
  const vh = video.videoHeight || 900;
  if (rect.width <= 0 || rect.height <= 0) return null;
  const scale = Math.min(rect.width / vw, rect.height / vh);
  const drawW = vw * scale;
  const drawH = vh * scale;
  const offX = rect.left + (rect.width - drawW) / 2;
  const offY = rect.top + (rect.height - drawH) / 2;
  const x = Math.round(((clientX - offX) / drawW) * vw);
  const y = Math.round(((clientY - offY) / drawH) * vh);
  if (x < 0 || y < 0 || x > vw || y > vh) return null;
  return { x, y };
}

/** Shared by every VNC stream: they all come over this window's connection. */
const quality = new StreamQuality();

/** Follows the VNC connection: counts what arrives and what is drawn, and sets the stream's quality from it. */
function followConnection(rfb: Rfb, socket: WebSocket, canvas: HTMLCanvasElement): () => void {
  let bytes = 0;
  let frames = 0;
  socket.addEventListener('message', (event) => {
    if (event.data instanceof ArrayBuffer) bytes += event.data.byteLength;
  });
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => undefined;
  const draw = ctx.drawImage;
  ctx.drawImage = (...args: unknown[]) => {
    frames += 1;
    Reflect.apply(draw, ctx, args);
  };
  const timer = window.setInterval(() => {
    if (!document.hidden) rfb.qualityLevel = quality.next(frames, bytes);
    frames = 0;
    bytes = 0;
  }, QUALITY_WINDOW_MS);
  return () => window.clearInterval(timer);
}

const probe = document.createElement('canvas');
probe.width = 16;
probe.height = 10;

/** A VNC canvas starts transparent and is opaque once the first full frame is in. */
function isPainted(canvas: HTMLCanvasElement): boolean {
  if (canvas.width === 0 || canvas.height === 0) return false;
  const ctx = probe.getContext('2d', { willReadFrequently: true });
  if (!ctx) return true;
  ctx.clearRect(0, 0, probe.width, probe.height);
  ctx.drawImage(canvas, 0, 0, probe.width, probe.height);
  const { data } = ctx.getImageData(0, 0, probe.width, probe.height);
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false;
  return true;
}

/**
 * One task's stream, shared by every place that shows it.
 * Prefers WebRTC H.264 (30fps hardware-decoded, <150ms latency, DataChannel input) and falls back
 * transparently to noVNC over WebSocket if WebRTC ICE fails or the worker does not support it yet.
 */
class LiveScreen {
  private readonly host = document.createElement('div');
  private readonly slots: Slot[] = [];
  private rfb: Rfb | null = null;
  private pc: RTCPeerConnection | null = null;
  private rtcWs: WebSocket | null = null;
  private rtcCleanup: (() => void) | undefined;
  private rtcFallbackTimer: number | undefined;
  private frame: FrameSource | null = null;
  private live = false;
  private connecting = false;
  private attempt = 0;
  private retryMs = RETRY_MIN_MS;
  private retryTimer: number | undefined;
  private stallTimer: number | undefined;
  private unfollow: (() => void) | undefined;
  private lingerTimer: number | undefined;

  constructor(private readonly taskId: string) {
    this.host.style.cssText = 'position:absolute;inset:0';
  }

  get inUse(): boolean {
    return this.slots.length > 0 || this.rfb !== null || this.pc !== null || this.connecting;
  }

  get hasFrame(): boolean {
    return this.frame !== null;
  }

  paint(canvas: HTMLCanvasElement): void {
    if (this.frame) copyFrame(this.frame, canvas);
  }

  /** Connects ahead of a likely open, so the picture is there when the preview is. */
  prepare(): void {
    if (this.inUse) return;
    this.connect();
    this.lingerTimer = window.setTimeout(() => this.disconnect(), PREPARE_MS);
  }

  attach(slot: Slot): () => void {
    window.clearTimeout(this.lingerTimer);
    const below = this.slots.at(-1);
    if (below) this.paint(below.still);
    this.slots.push(slot);
    this.show();
    if (!this.rfb && !this.pc && !this.connecting) this.connect();
    return () => {
      const wasTop = this.slots.at(-1) === slot;
      if (wasTop) this.paint(slot.still);
      this.slots.splice(this.slots.indexOf(slot), 1);
      if (this.slots.length > 0) {
        if (wasTop) this.show();
        return;
      }
      this.host.remove();
      if (this.rfb) this.rfb.viewOnly = true;
      this.lingerTimer = window.setTimeout(() => this.disconnect(), LINGER_MS);
    };
  }

  /** Puts the live picture in the slot on top. */
  show(): void {
    const top = this.slots.at(-1);
    if (!top) return;
    this.paint(top.still);
    if (this.host.parentElement !== top.el) top.el.appendChild(this.host);
    const moving = document
      .getAnimations()
      .filter((a) => a.playState === 'running' && (a.effect as KeyframeEffect | null)?.target?.contains(top.el));
    if (moving.length > 0) void Promise.allSettled(moving.map((a) => a.finished)).then(() => this.show());
    this.host.style.visibility = this.live && moving.length === 0 ? 'visible' : 'hidden';
    if (this.rfb) {
      this.rfb.scaleViewport = true;
      this.rfb.viewOnly = !top.interactive;
    }
    if (this.frame instanceof HTMLVideoElement && top.interactive) {
      this.frame.focus();
    }
    for (const slot of this.slots) slot.onChange({ live: this.live, hasFrame: this.hasFrame });
  }

  retryNow(): void {
    if (this.slots.length > 0 && !this.rfb && !this.pc && !this.connecting) this.connect();
  }

  private connect(): void {
    const attempt = ++this.attempt;
    this.connecting = true;
    window.clearTimeout(this.retryTimer);
    window.clearTimeout(this.stallTimer);
    this.stallTimer = window.setTimeout(() => this.restart(attempt), STALL_MS);
    api<ScreenTicket>(`/v1/tasks/${encodeURIComponent(this.taskId)}/screen/ticket`, { method: 'POST' })
      .then((ticket) => {
        if (attempt !== this.attempt) return;
        if (ticket.rtcPath && typeof RTCPeerConnection !== 'undefined') {
          this.startWebRtc(attempt, ticket);
        } else {
          void this.startVnc(attempt, ticket);
        }
      })
      .catch(() => this.restart(attempt));
  }

  private startWebRtc(attempt: number, ticket: ScreenTicket): void {
    const url = new URL(ticket.rtcPath!, isDesktopApp() ? ticket.serverUrl : window.location.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';

    const iceServers =
      Array.isArray(ticket.iceServers) && ticket.iceServers.length > 0
        ? ticket.iceServers
        : [{ urls: 'stun:stun.cloudflare.com:3478' }];

    const video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.tabIndex = -1;
    video.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;outline:none;background:transparent';
    this.host.replaceChildren(video);

    const pc = new RTCPeerConnection({ iceServers });
    this.pc = pc;
    this.connecting = false;

    const ws = new WebSocket(url.href);
    this.rtcWs = ws;

    const dc = pc.createDataChannel('input');
    const sendInput = (payload: Record<string, unknown>) => {
      if (!this.slots.at(-1)?.interactive || dc.readyState !== 'open') return;
      try {
        dc.send(JSON.stringify(payload));
      } catch {}
    };

    const onPointerMove = (e: PointerEvent) => {
      const pt = mapVideoCoords(video, e.clientX, e.clientY);
      if (pt) sendInput({ t: 'move', ...pt });
    };
    const onPointerDown = (e: PointerEvent) => {
      video.focus();
      const pt = mapVideoCoords(video, e.clientX, e.clientY);
      if (pt) sendInput({ t: 'down', button: e.button, ...pt });
    };
    const onPointerUp = (e: PointerEvent) => {
      const pt = mapVideoCoords(video, e.clientX, e.clientY);
      if (pt) sendInput({ t: 'up', button: e.button, ...pt });
    };
    const onWheel = (e: WheelEvent) => {
      if (!this.slots.at(-1)?.interactive) return;
      e.preventDefault();
      const pt = mapVideoCoords(video, e.clientX, e.clientY);
      if (pt) sendInput({ t: 'wheel', dy: e.deltaY, ...pt });
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!this.slots.at(-1)?.interactive) return;
      if (e.key === 'Escape') return;
      e.preventDefault();
      sendInput({ t: 'key', key: e.key, down: true });
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (!this.slots.at(-1)?.interactive) return;
      if (e.key === 'Escape') return;
      e.preventDefault();
      sendInput({ t: 'key', key: e.key, down: false });
    };
    const onContextMenu = (e: MouseEvent) => {
      if (this.slots.at(-1)?.interactive) e.preventDefault();
    };

    video.addEventListener('pointermove', onPointerMove);
    video.addEventListener('pointerdown', onPointerDown);
    video.addEventListener('pointerup', onPointerUp);
    video.addEventListener('wheel', onWheel, { passive: false });
    video.addEventListener('keydown', onKeyDown);
    video.addEventListener('keyup', onKeyUp);
    video.addEventListener('contextmenu', onContextMenu);

    this.rtcCleanup = () => {
      video.removeEventListener('pointermove', onPointerMove);
      video.removeEventListener('pointerdown', onPointerDown);
      video.removeEventListener('pointerup', onPointerUp);
      video.removeEventListener('wheel', onWheel);
      video.removeEventListener('keydown', onKeyDown);
      video.removeEventListener('keyup', onKeyUp);
      video.removeEventListener('contextmenu', onContextMenu);
      video.srcObject = null;
    };

    let settled = false;
    const fallbackToVnc = () => {
      if (attempt !== this.attempt || settled) return;
      settled = true;
      this.teardownRtc();
      void this.startVnc(attempt, ticket);
    };

    this.rtcFallbackTimer = window.setTimeout(fallbackToVnc, RTC_FALLBACK_MS);

    pc.addTransceiver('video', { direction: 'recvonly' });

    pc.ontrack = (event) => {
      if (attempt !== this.attempt) return;
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      video.srcObject = stream;
      void video.play().catch(() => {});
    };

    const markReady = () => {
      if (attempt !== this.attempt || settled || video.videoWidth === 0) return;
      settled = true;
      window.clearTimeout(this.rtcFallbackTimer);
      window.clearTimeout(this.stallTimer);
      this.retryMs = RETRY_MIN_MS;
      this.frame = video;
      this.live = true;
      this.show();
    };
    video.addEventListener('loadeddata', markReady);
    video.addEventListener('playing', markReady);

    pc.onicecandidate = (event) => {
      if (attempt !== this.attempt || !event.candidate || ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        JSON.stringify({
          type: 'rtc-ice',
          candidate: {
            candidate: event.candidate.candidate,
            sdpMid: event.candidate.sdpMid,
            sdpMLineIndex: event.candidate.sdpMLineIndex,
          },
        }),
      );
    };

    pc.onconnectionstatechange = () => {
      if (attempt !== this.attempt) return;
      if (pc.connectionState === 'failed') {
        if (!settled) fallbackToVnc();
        else this.restart(attempt);
      } else if (pc.connectionState === 'disconnected' && settled) {
        this.restart(attempt);
      }
    };

    ws.addEventListener('open', () => {
      if (attempt !== this.attempt) return;
      void pc
        .createOffer()
        .then((offer) => pc.setLocalDescription(offer).then(() => offer))
        .then((offer) => {
          if (attempt !== this.attempt || ws.readyState !== WebSocket.OPEN) return;
          ws.send(JSON.stringify({ type: 'rtc-offer', sdp: offer.sdp, iceServers }));
        })
        .catch(fallbackToVnc);
    });

    ws.addEventListener('message', (event) => {
      if (attempt !== this.attempt || typeof event.data !== 'string') return;
      let msg: { type?: string; sdp?: string; candidate?: RTCIceCandidateInit };
      try {
        msg = JSON.parse(event.data) as typeof msg;
      } catch {
        return;
      }
      if (msg.type === 'rtc-unavailable') {
        fallbackToVnc();
      } else if (msg.type === 'rtc-answer' && msg.sdp) {
        void pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).catch(fallbackToVnc);
      } else if (msg.type === 'rtc-ice' && msg.candidate?.candidate) {
        void pc.addIceCandidate(msg.candidate).catch(() => {});
      }
    });

    ws.addEventListener('error', () => {
      if (!settled) fallbackToVnc();
    });
    ws.addEventListener('close', () => {
      if (!settled) fallbackToVnc();
    });
  }

  private async startVnc(attempt: number, ticket: ScreenTicket): Promise<void> {
    let RFB: RfbConstructor;
    try {
      ({ default: RFB } = await import('@novnc/novnc'));
    } catch {
      this.restart(attempt);
      return;
    }
    if (attempt !== this.attempt) return;

    const url = new URL(ticket.path, isDesktopApp() ? ticket.serverUrl : window.location.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const target = document.createElement('div');
    target.style.cssText = 'width:100%;height:100%';
    this.host.replaceChildren(target);
    const socket = new WebSocket(url.href, ['binary']);
    const rfb = new RFB(target, socket);
    this.rfb = rfb;
    this.connecting = false;
    rfb.scaleViewport = true;
    rfb.viewOnly = !this.slots.at(-1)?.interactive;
    rfb.background = 'transparent';
    rfb.qualityLevel = quality.level;
    rfb.compressionLevel = 1;
    const canvas = target.querySelector('canvas');
    if (canvas) this.unfollow = followConnection(rfb, socket, canvas);
    rfb.addEventListener('disconnect', () => this.restart(attempt));
    rfb.addEventListener('connect', () => {
      const waitForPicture = () => {
        if (attempt !== this.attempt || !canvas) return;
        if (!isPainted(canvas)) {
          window.setTimeout(waitForPicture, 30);
          return;
        }
        window.clearTimeout(this.stallTimer);
        this.retryMs = RETRY_MIN_MS;
        this.frame = canvas;
        this.live = true;
        this.show();
      };
      waitForPicture();
    });
  }

  private teardownRtc(): void {
    window.clearTimeout(this.rtcFallbackTimer);
    this.rtcFallbackTimer = undefined;
    this.rtcCleanup?.();
    this.rtcCleanup = undefined;
    const ws = this.rtcWs;
    this.rtcWs = null;
    try {
      ws?.close();
    } catch {}
    const pc = this.pc;
    this.pc = null;
    try {
      pc?.close();
    } catch {}
  }

  private restart(attempt: number): void {
    if (attempt !== this.attempt) return;
    this.disconnect();
    if (this.slots.length === 0) return;
    this.retryTimer = window.setTimeout(() => this.connect(), this.retryMs);
    this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
  }

  private disconnect(): void {
    this.attempt += 1;
    this.connecting = false;
    this.unfollow?.();
    this.unfollow = undefined;
    window.clearTimeout(this.stallTimer);
    window.clearTimeout(this.retryTimer);
    this.teardownRtc();
    const { rfb } = this;
    this.rfb = null;
    this.live = false;
    this.show();
    rfb?.disconnect();
    this.host.replaceChildren();
  }
}

const screens = new Map<string, LiveScreen>();

window.addEventListener('online', () => {
  for (const screen of screens.values()) screen.retryNow();
});

function screenFor(taskId: string): LiveScreen {
  const screen = screens.get(taskId) ?? new LiveScreen(taskId);
  screens.delete(taskId);
  screens.set(taskId, screen);
  for (const [id, old] of screens) {
    if (screens.size <= MAX_SCREENS) break;
    if (old !== screen && !old.inUse) screens.delete(id);
  }
  return screen;
}

/** Loads the fallback VNC module while a running task sits in the chat, so fallback is instant if needed. */
export function preloadLiveScreen(): void {
  void import('@novnc/novnc').catch(() => undefined);
}

/** Opens a task's stream before its preview. Safe to call often. */
export function prepareLiveScreen(taskId: string): void {
  screenFor(taskId).prepare();
}

/** Shows a task's stream in `el`, over `still`, until detached. */
export function attachLiveScreen(
  taskId: string,
  el: HTMLElement,
  still: HTMLCanvasElement,
  onChange: (state: ScreenState) => void,
): { detach: () => void; setInteractive: (on: boolean) => void } {
  const screen = screenFor(taskId);
  const slot: Slot = { el, still, interactive: false, onChange };
  const detach = screen.attach(slot);
  return {
    detach,
    setInteractive: (on) => {
      slot.interactive = on;
      screen.show();
    },
  };
}

/** Draws the last frame this window received from a task. False when there is none. */
export function paintLastFrame(taskId: string, canvas: HTMLCanvasElement): boolean {
  const screen = screens.get(taskId);
  screen?.paint(canvas);
  return screen?.hasFrame ?? false;
}

export function hasLastFrame(taskId: string): boolean {
  return screens.get(taskId)?.hasFrame ?? false;
}
