import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import {
  MediaStreamTrack,
  RTCIceCandidate,
  RTCPeerConnection,
  RTCSessionDescription,
  RtpPacket,
  useH264,
} from 'werift';
import type { VpsWorkerConfig } from './config.js';
import type { VpsWorkerLogger } from './worker.js';

const ENCODER_IDLE_STOP_MS = 10_000;
const DEFAULT_VIDEO_SIZE = '1440x900';
const MOUSE_MOVE_THROTTLE_MS = 16;

export interface WebRtcIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface WebRtcSignalToServer {
  type: 'rtc-answer' | 'rtc-ice' | 'rtc-unavailable';
  viewerId: string;
  sdp?: string;
  candidate?: {
    candidate: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
  } | null;
}

interface ActiveRtcViewer {
  viewerId: string;
  pc: RTCPeerConnection;
  track: MediaStreamTrack;
  closed: boolean;
}

const SPECIAL_KEY_MAP: Record<string, string> = {
  Enter: 'Return',
  Backspace: 'BackSpace',
  Tab: 'Tab',
  Escape: 'Escape',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'Page_Up',
  PageDown: 'Page_Down',
  ' ': 'space',
  Control: 'Control_L',
  Shift: 'Shift_L',
  Alt: 'Alt_L',
  Meta: 'Super_L',
};

function toXdotoolKey(key: string): string | null {
  if (!key) return null;
  if (SPECIAL_KEY_MAP[key]) return SPECIAL_KEY_MAP[key]!;
  if (key.length === 1 && /^[a-zA-Z0-9]$/.test(key)) return key;
  if (/^F([1-9]|1[0-2])$/.test(key)) return key;
  return null;
}

/**
 * Low-latency WebRTC H.264 screenshare publisher for Eevee's Machine.
 * - Spawns ONE shared `ffmpeg -f x11grab` H.264 Baseline RTP encoder on demand when a viewer connects,
 *   and stops it 10s after the last viewer disconnects ($0 CPU when idle).
 * - Fans raw RTP packets directly into each viewer's `werift` video track (near-zero Node CPU).
 * - Accepts mouse/wheel/keyboard events over the `input` RTCDataChannel for interactive "Take control".
 */
export class WebRtcScreenManager {
  private readonly config: VpsWorkerConfig;
  private readonly logger: VpsWorkerLogger;
  private readonly viewers = new Map<string, ActiveRtcViewer>();
  private udp: UdpSocket | null = null;
  private udpPort: number | null = null;
  private ffmpegProc: ChildProcess | null = null;
  private idleStopTimer: ReturnType<typeof setTimeout> | undefined;
  private lastMoveAt = 0;
  private ffmpegAvailable: boolean | null = null;

  constructor(config: VpsWorkerConfig, logger: VpsWorkerLogger) {
    this.config = config;
    this.logger = logger;
  }

  get activeCount(): number {
    return this.viewers.size;
  }

  async handleOffer(
    viewerId: string,
    sdp: string,
    iceServers: WebRtcIceServer[] | undefined,
    sendSignal: (msg: WebRtcSignalToServer) => void,
  ): Promise<void> {
    if (!viewerId || !sdp) return;
    if (!(await this.checkFfmpeg())) {
      sendSignal({ type: 'rtc-unavailable', viewerId });
      return;
    }

    this.closeViewer(viewerId);
    if (this.idleStopTimer !== undefined) {
      clearTimeout(this.idleStopTimer);
      this.idleStopTimer = undefined;
    }

    const normalizedIce =
      Array.isArray(iceServers) && iceServers.length > 0
        ? iceServers.flatMap((s) => {
            const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
            return urls.map((u) => ({
              urls: u,
              ...(s.username ? { username: s.username } : {}),
              ...(s.credential ? { credential: s.credential } : {}),
            }));
          })
        : [{ urls: 'stun:stun.cloudflare.com:3478' }];

    let pc: RTCPeerConnection;
    try {
      pc = new RTCPeerConnection({
        iceServers: normalizedIce,
        codecs: { video: [useH264()] },
      });
    } catch (err) {
      this.logger.warn(`WebRTC init failed: ${err instanceof Error ? err.message : String(err)}`);
      sendSignal({ type: 'rtc-unavailable', viewerId });
      return;
    }

    const track = new MediaStreamTrack({ kind: 'video' });
    pc.addTrack(track);
    const viewer: ActiveRtcViewer = { viewerId, pc, track, closed: false };
    this.viewers.set(viewerId, viewer);

    pc.onIceCandidate.subscribe((candidate) => {
      if (viewer.closed) return;
      if (!candidate?.candidate) return;
      sendSignal({
        type: 'rtc-ice',
        viewerId,
        candidate: {
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid ?? null,
          sdpMLineIndex: candidate.sdpMLineIndex ?? null,
        },
      });
    });

    pc.connectionStateChange.subscribe((state) => {
      if (state === 'failed' || state === 'closed' || state === 'disconnected') {
        this.closeViewer(viewerId);
      }
    });

    pc.onDataChannel.subscribe((channel) => {
      if (channel.label !== 'input') return;
      channel.onMessage.subscribe((raw) => {
        if (viewer.closed) return;
        const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
        this.handleInputMessage(text);
      });
    });

    try {
      await this.ensureEncoder();
      await pc.setRemoteDescription(new RTCSessionDescription(sdp, 'offer'));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (viewer.closed) return;
      sendSignal({ type: 'rtc-answer', viewerId, sdp: answer.sdp });
      this.logger.info(`WebRTC live screen answer sent (viewer=${viewerId.slice(0, 8)})`);
    } catch (err) {
      this.logger.warn(`WebRTC offer failed: ${err instanceof Error ? err.message : String(err)}`);
      this.closeViewer(viewerId);
      sendSignal({ type: 'rtc-unavailable', viewerId });
    }
  }

  async handleIce(
    viewerId: string,
    candidate: { candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null | undefined,
  ): Promise<void> {
    const viewer = this.viewers.get(viewerId);
    if (!viewer || viewer.closed || !candidate?.candidate) return;
    try {
      await viewer.pc.addIceCandidate(
        new RTCIceCandidate({
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid ?? undefined,
          sdpMLineIndex: candidate.sdpMLineIndex ?? undefined,
        }),
      );
    } catch {
      // Ignore late or duplicate ICE candidates.
    }
  }

  closeViewer(viewerId: string): void {
    const viewer = this.viewers.get(viewerId);
    if (!viewer || viewer.closed) return;
    viewer.closed = true;
    this.viewers.delete(viewerId);
    try {
      void viewer.pc.close();
    } catch {}
    if (this.viewers.size === 0) {
      this.scheduleEncoderStop();
    }
  }

  stopAll(): void {
    if (this.idleStopTimer !== undefined) {
      clearTimeout(this.idleStopTimer);
      this.idleStopTimer = undefined;
    }
    for (const id of Array.from(this.viewers.keys())) {
      this.closeViewer(id);
    }
    this.stopEncoder();
  }

  private async checkFfmpeg(): Promise<boolean> {
    if (this.ffmpegAvailable !== null) return this.ffmpegAvailable;
    this.ffmpegAvailable = await new Promise<boolean>((resolve) => {
      execFile('ffmpeg', ['-version'], { timeout: 2_000 }, (err) => resolve(!err));
    });
    return this.ffmpegAvailable;
  }

  private async ensureEncoder(): Promise<void> {
    if (!this.udp) {
      const sock = createSocket('udp4');
      sock.on('message', (msg) => {
        if (this.viewers.size === 0) return;
        let rtp: RtpPacket;
        try {
          rtp = RtpPacket.deSerialize(msg);
        } catch {
          return;
        }
        for (const viewer of this.viewers.values()) {
          if (viewer.closed) continue;
          try {
            viewer.track.writeRtp(rtp);
          } catch {
            // Viewer track closing.
          }
        }
      });
      await new Promise<void>((resolve, reject) => {
        sock.once('error', reject);
        sock.bind(0, '127.0.0.1', () => {
          sock.off('error', reject);
          resolve();
        });
      });
      this.udp = sock;
      this.udpPort = sock.address().port;
    }

    if (this.ffmpegProc || !this.udpPort) return;

    const geom = (process.env.EEVEE_SCREEN_GEOM || `${DEFAULT_VIDEO_SIZE}x24`).replace(/x\d+$/, '');
    const videoSize = /^\d+x\d+$/.test(geom) ? geom : DEFAULT_VIDEO_SIZE;
    const proc = spawn(
      'ffmpeg',
      [
        '-loglevel',
        'warning',
        '-f',
        'x11grab',
        '-framerate',
        '30',
        '-video_size',
        videoSize,
        '-draw_mouse',
        '1',
        '-i',
        `${this.config.display}.0`,
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-profile:v',
        'baseline',
        '-level',
        '3.1',
        '-pix_fmt',
        'yuv420p',
        '-crf',
        '23',
        '-maxrate',
        '4000k',
        '-bufsize',
        '2000k',
        '-g',
        '30',
        '-keyint_min',
        '30',
        '-sc_threshold',
        '0',
        '-x264-params',
        'repeat-headers=1:scenecut=0',
        '-f',
        'rtp',
        '-payload_type',
        '96',
        `rtp://127.0.0.1:${this.udpPort}?pkt_size=1200`,
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, DISPLAY: this.config.display },
      },
    );
    this.ffmpegProc = proc;
    proc.on('exit', () => {
      if (this.ffmpegProc === proc) this.ffmpegProc = null;
    });
    proc.on('error', () => {
      if (this.ffmpegProc === proc) this.ffmpegProc = null;
    });
  }

  private scheduleEncoderStop(): void {
    if (this.idleStopTimer !== undefined) clearTimeout(this.idleStopTimer);
    this.idleStopTimer = setTimeout(() => {
      this.idleStopTimer = undefined;
      if (this.viewers.size === 0) this.stopEncoder();
    }, ENCODER_IDLE_STOP_MS);
    this.idleStopTimer.unref?.();
  }

  private stopEncoder(): void {
    const proc = this.ffmpegProc;
    this.ffmpegProc = null;
    if (proc) {
      try {
        proc.kill('SIGTERM');
      } catch {}
    }
    const sock = this.udp;
    this.udp = null;
    this.udpPort = null;
    if (sock) {
      try {
        sock.close();
      } catch {}
    }
  }

  private handleInputMessage(raw: string): void {
    let msg: { t?: string; x?: number; y?: number; button?: number; dy?: number; key?: string; down?: boolean };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    const env = { ...process.env, DISPLAY: this.config.display };
    const x = typeof msg.x === 'number' && Number.isFinite(msg.x) ? Math.max(0, Math.round(msg.x)) : null;
    const y = typeof msg.y === 'number' && Number.isFinite(msg.y) ? Math.max(0, Math.round(msg.y)) : null;

    if (msg.t === 'move' && x !== null && y !== null) {
      const now = Date.now();
      if (now - this.lastMoveAt < MOUSE_MOVE_THROTTLE_MS) return;
      this.lastMoveAt = now;
      execFile('xdotool', ['mousemove', String(x), String(y)], { env }, () => {});
      return;
    }
    if ((msg.t === 'down' || msg.t === 'up') && x !== null && y !== null) {
      const btn = msg.button === 2 ? '3' : msg.button === 1 ? '2' : '1';
      const action = msg.t === 'down' ? 'mousedown' : 'mouseup';
      execFile('xdotool', ['mousemove', String(x), String(y), action, btn], { env }, () => {});
      return;
    }
    if (msg.t === 'wheel' && x !== null && y !== null && typeof msg.dy === 'number' && msg.dy !== 0) {
      const btn = msg.dy > 0 ? '5' : '4';
      execFile('xdotool', ['mousemove', String(x), String(y), 'click', btn], { env }, () => {});
      return;
    }
    if (msg.t === 'key' && typeof msg.key === 'string') {
      const xKey = toXdotoolKey(msg.key);
      if (xKey) {
        execFile('xdotool', [msg.down ? 'keydown' : 'keyup', xKey], { env }, () => {});
      } else if (msg.down && msg.key.length === 1) {
        execFile('xdotool', ['type', '--delay', '0', '--', msg.key], { env }, () => {});
      }
    }
  }
}
