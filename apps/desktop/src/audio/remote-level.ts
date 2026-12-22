import { createSilentAudioContext } from './mic.js';

/**
 * Measures real-time remote AI speech amplitude (0..1) from the WebRTC
 * `<audio>` element's `MediaStream` without interfering with playback.
 *
 * Also supports a lightweight transcript-activity fallback pulse in case a
 * platform's WebRTC MediaStreamSource yields silent analyser frames.
 */

export interface RemoteAudioMonitorOptions {
  audioElement: HTMLAudioElement;
  onLevel: (level: number) => void;
  intervalMs?: number;
}

export class RemoteAudioMonitor {
  private ctx: AudioContext | undefined;
  private analyser: AnalyserNode | undefined;
  private source: MediaStreamAudioSourceNode | undefined;
  private attachedStream: MediaStream | undefined;
  private samples: Uint8Array<ArrayBuffer> | undefined;
  private timer: number | undefined;
  private fallbackPulse = 0;
  private lastEmitted = -1;

  constructor(private readonly options: RemoteAudioMonitorOptions) {}

  start(): void {
    if (this.timer !== undefined) return;
    const interval = this.options.intervalMs ?? 33;
    this.timer = window.setInterval(() => this.tick(), interval);
  }

  /** Soft fallback hint when model transcript text streams in. */
  noteModelSpeech(): void {
    this.fallbackPulse = Math.max(this.fallbackPulse, 0.42);
  }

  stop(): void {
    if (this.timer !== undefined) {
      window.clearInterval(this.timer);
      this.timer = undefined;
    }
    this.detachStream();
    if (this.ctx !== undefined) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = undefined;
    }
    this.fallbackPulse = 0;
    if (this.lastEmitted !== 0) {
      this.lastEmitted = 0;
      this.options.onLevel(0);
    }
  }

  private detachStream(): void {
    try {
      this.source?.disconnect();
    } catch {
      // Ignore disconnect errors during teardown.
    }
    this.source = undefined;
    this.analyser = undefined;
    this.attachedStream = undefined;
    this.samples = undefined;
  }

  private ensureAttached(): void {
    const srcObject = this.options.audioElement.srcObject;
    if (!(srcObject instanceof MediaStream) || srcObject.getAudioTracks().length === 0) {
      if (this.attachedStream !== undefined) {
        this.detachStream();
      }
      return;
    }

    if (this.attachedStream === srcObject && this.analyser !== undefined) {
      if (this.ctx?.state === 'suspended') {
        void this.ctx.resume().catch(() => undefined);
      }
      return;
    }

    this.detachStream();

    if (typeof AudioContext === 'undefined') return;
    try {
      if (this.ctx === undefined || this.ctx.state === 'closed') {
        this.ctx = createSilentAudioContext();
      }
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => undefined);
      }
      const source = this.ctx.createMediaStreamSource(srcObject);
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;
      // Intentionally do NOT connect to ctx.destination — `<audio>` already outputs audio.
      source.connect(analyser);

      this.source = source;
      this.analyser = analyser;
      this.attachedStream = srcObject;
      this.samples = new Uint8Array(new ArrayBuffer(analyser.fftSize));
    } catch {
      this.detachStream();
    }
  }

  private tick(): void {
    this.ensureAttached();

    let rmsLevel = 0;
    if (this.analyser !== undefined && this.samples !== undefined) {
      this.analyser.getByteTimeDomainData(this.samples);
      let sumSq = 0;
      for (let i = 0; i < this.samples.length; i++) {
        const centered = (this.samples[i]! - 128) / 128;
        sumSq += centered * centered;
      }
      const rms = Math.sqrt(sumSq / this.samples.length);
      // Noise gate + responsive speech gain
      rmsLevel = rms < 0.012 ? 0 : Math.min(1, (rms - 0.012) * 5.2);
    }

    // Decay fallback pulse smoothly
    if (this.fallbackPulse > 0.01) {
      this.fallbackPulse *= 0.86;
    } else {
      this.fallbackPulse = 0;
    }

    const level = Math.max(rmsLevel, this.fallbackPulse);
    const rounded = Math.round(level * 100) / 100;
    if (rounded !== this.lastEmitted) {
      this.lastEmitted = rounded;
      this.options.onLevel(rounded);
    }
  }
}
