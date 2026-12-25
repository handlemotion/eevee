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
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 8_000;
const MAX_SCREENS = 6;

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

function copyFrame(from: HTMLCanvasElement, to: HTMLCanvasElement): void {
  to.width = from.width;
  to.height = from.height;
  to.getContext('2d')?.drawImage(from, 0, 0);
}

/** Shared by every stream: they all come over this window's connection. */
const quality = new StreamQuality();

/** Follows the connection: counts what arrives and what is drawn, and sets the stream's quality from it. */
function followConnection(rfb: Rfb, socket: WebSocket, canvas: HTMLCanvasElement): () => void {
  let bytes = 0;
  let frames = 0;
  socket.addEventListener('message', (event) => {
    if (event.data instanceof ArrayBuffer) bytes += event.data.byteLength;
  });
  // noVNC draws each finished frame onto the visible canvas once, and has no event for it.
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => undefined;
  const draw = ctx.drawImage;
  ctx.drawImage = (...args: unknown[]) => {
    frames += 1;
    Reflect.apply(draw, ctx, args);
  };
  const timer = window.setInterval(() => {
    // A hidden window draws late, which says nothing about the connection.
    if (!document.hidden) rfb.qualityLevel = quality.next(frames, bytes);
    frames = 0;
    bytes = 0;
  }, QUALITY_WINDOW_MS);
  return () => window.clearInterval(timer);
}

const probe = document.createElement('canvas');
probe.width = 16;
probe.height = 10;

/** A stream's canvas starts transparent and is opaque once the first full frame is in. */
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
 * One task's stream, shared by every place that shows it. The preview opened last holds the live picture; the ones
 * below it keep a still. Moving between them moves the element, so nothing reconnects.
 */
class LiveScreen {
  private readonly host = document.createElement('div');
  private readonly slots: Slot[] = [];
  private rfb: Rfb | null = null;
  private frame: HTMLCanvasElement | null = null;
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
    return this.slots.length > 0 || this.rfb !== null || this.connecting;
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
    if (!this.rfb && !this.connecting) this.connect();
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
    // noVNC measures the size on screen, which is wrong while the preview scales in. The still covers until it settles.
    const moving = document
      .getAnimations()
      .filter((a) => a.playState === 'running' && (a.effect as KeyframeEffect | null)?.target?.contains(top.el));
    if (moving.length > 0) void Promise.allSettled(moving.map((a) => a.finished)).then(() => this.show());
    this.host.style.visibility = this.live && moving.length === 0 ? 'visible' : 'hidden';
    if (this.rfb) {
      this.rfb.scaleViewport = true;
      this.rfb.viewOnly = !top.interactive;
    }
    for (const slot of this.slots) slot.onChange({ live: this.live, hasFrame: this.hasFrame });
  }

  retryNow(): void {
    if (this.slots.length > 0 && !this.rfb && !this.connecting) this.connect();
  }

  private connect(): void {
    const attempt = ++this.attempt;
    this.connecting = true;
    window.clearTimeout(this.retryTimer);
    window.clearTimeout(this.stallTimer);
    this.stallTimer = window.setTimeout(() => this.restart(attempt), STALL_MS);
    Promise.all([
      import('@novnc/novnc'),
      api<{ path: string; serverUrl: string }>(`/v1/tasks/${encodeURIComponent(this.taskId)}/screen/ticket`, { method: 'POST' }),
    ])
      .then(([{ default: RFB }, ticket]) => {
        if (attempt !== this.attempt) return;
        this.start(RFB, attempt, ticket);
      })
      .catch(() => this.restart(attempt));
  }

  private start(RFB: RfbConstructor, attempt: number, ticket: { path: string; serverUrl: string }): void {
    // The desktop app's own page may be a local file, so there the server says where it is.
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
    // Moving parts go out lighter, so they keep up on a slow connection. The machine resends them sharp once still.
    rfb.qualityLevel = quality.level;
    rfb.compressionLevel = 2;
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
  // Newest last, so the oldest unused frame is the one let go.
  screens.delete(taskId);
  screens.set(taskId, screen);
  for (const [id, old] of screens) {
    if (screens.size <= MAX_SCREENS) break;
    if (old !== screen && !old.inUse) screens.delete(id);
  }
  return screen;
}

/** Loads the stream's code while a running task sits in the chat, so opening it only has to connect. */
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
