import { createSilentAudioContext } from './mic.js';

/**
 * Pre-connect speech capture buffer for instant wake-word responsiveness.
 *
 * When the user says "Hey Granola" (or triggers push-to-talk), minting an
 * ephemeral token and negotiating the WebRTC handshake takes ~1-3 seconds.
 * This module captures any speech spoken during that startup window inside
 * an AudioWorklet and streams it seamlessly into the WebRTC RTP audio track
 * the moment the peer connection opens — including mid-sentence speech that
 * spans the connect boundary — before snapping to direct 0 ms live passthrough.
 *
 * Because it feeds standard WebRTC RTP audio via `MediaStreamAudioDestinationNode`,
 * it works natively with both `gemini-live-duplex-1` and `gemini-live-1` without
 * relying on DataChannel audio payloads or SCTP message size limits.
 */

export type StartupBufferMode = 'buffering' | 'draining' | 'passthrough';

export interface PreConnectSpeechQueueOptions {
  sampleRate: number;
  /** Raw float RMS threshold above which audio counts as speech. */
  speechRmsThreshold?: number;
  /** Audio kept before speech onset so opening consonants are not clipped. */
  preRollMs?: number;
  /** Maximum trailing silence kept when starting drain. */
  trailingSilenceMs?: number;
  /** Live speech hangover while draining so inter-word pauses stay intact. */
  hangoverMs?: number;
  /** Hard memory cap on buffered audio duration. */
  maxBufferMs?: number;
}

export interface DrainStartResult {
  hadSpeech: boolean;
  bufferedMs: number;
}

export interface PopResult {
  /** True on the exact pop that empties the queue and enters passthrough. */
  drained: boolean;
}

export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] ?? 0;
    sum += s * s;
  }
  return Math.sqrt(sum / samples.length);
}

interface BufferedChunk {
  samples: Float32Array;
  isSpeech: boolean;
}

/**
 * Pure FIFO speech buffer state machine. Unit-tested directly in Node and
 * mirrored inside the AudioWorklet processor for real-time audio-thread use.
 */
export class PreConnectSpeechQueue {
  private readonly sampleRate: number;
  private readonly speechRmsThreshold: number;
  private readonly preRollSamples: number;
  private readonly trailingSilenceSamples: number;
  private readonly hangoverSamples: number;
  private readonly maxBufferSamples: number;

  private _mode: StartupBufferMode = 'buffering';
  private _hasSpeech = false;
  private preRoll: BufferedChunk[] = [];
  private preRollSampleCount = 0;
  private queue: BufferedChunk[] = [];
  private headOffset = 0;
  private queuedSampleCount = 0;
  private hangoverRemaining = 0;

  constructor(options: PreConnectSpeechQueueOptions) {
    this.sampleRate = Math.max(8_000, Math.round(options.sampleRate));
    this.speechRmsThreshold = options.speechRmsThreshold ?? 0.015;
    this.preRollSamples = Math.round(((options.preRollMs ?? 240) / 1000) * this.sampleRate);
    this.trailingSilenceSamples = Math.round(((options.trailingSilenceMs ?? 240) / 1000) * this.sampleRate);
    this.hangoverSamples = Math.round(((options.hangoverMs ?? 280) / 1000) * this.sampleRate);
    this.maxBufferSamples = Math.round(((options.maxBufferMs ?? 12_000) / 1000) * this.sampleRate);
  }

  get mode(): StartupBufferMode {
    return this._mode;
  }

  get hasSpeech(): boolean {
    return this._hasSpeech;
  }

  get bufferedSamples(): number {
    return this.queuedSampleCount;
  }

  get bufferedMs(): number {
    return Math.round((this.queuedSampleCount / this.sampleRate) * 1000);
  }

  /**
   * Push a live microphone audio block.
   * Returns true on the exact frame where speech is first detected during buffering.
   */
  push(frame: Float32Array): boolean {
    if (this._mode === 'passthrough' || frame.length === 0) {
      return false;
    }

    const rms = computeRms(frame);
    const isSpeech = rms >= this.speechRmsThreshold;

    if (this._mode === 'buffering') {
      const copy = new Float32Array(frame);
      if (!this._hasSpeech) {
        if (isSpeech) {
          this._hasSpeech = true;
          this.hangoverRemaining = this.hangoverSamples;
          for (const chunk of this.preRoll) {
            this.enqueue(chunk);
          }
          this.preRoll = [];
          this.preRollSampleCount = 0;
          this.enqueue({ samples: copy, isSpeech: true });
          return true;
        }
        this.preRoll.push({ samples: copy, isSpeech: false });
        this.preRollSampleCount += copy.length;
        while (this.preRollSampleCount > this.preRollSamples && this.preRoll.length > 1) {
          const dropped = this.preRoll.shift();
          if (dropped !== undefined) {
            this.preRollSampleCount -= dropped.samples.length;
          }
        }
        return false;
      }

      if (isSpeech) {
        this.hangoverRemaining = this.hangoverSamples;
      } else {
        this.hangoverRemaining = Math.max(0, this.hangoverRemaining - copy.length);
      }
      this.enqueue({ samples: copy, isSpeech });
      return false;
    }

    // Draining mode: append live speech (plus short hangover) so mid-sentence
    // speech that spans the connect boundary is never cut off or overlapped.
    // Skip extended silence so the queue naturally catches up to 0 ms live audio.
    if (isSpeech) {
      this.hangoverRemaining = this.hangoverSamples;
      this.enqueue({ samples: new Float32Array(frame), isSpeech: true });
    } else if (this.hangoverRemaining > 0) {
      this.hangoverRemaining = Math.max(0, this.hangoverRemaining - frame.length);
      this.enqueue({ samples: new Float32Array(frame), isSpeech: false });
    }
    return false;
  }

  /**
   * Called once WebRTC connects. If no speech was captured, switches straight
   * to passthrough with zero delay. Otherwise trims excess trailing silence
   * and begins draining buffered speech into the RTP track.
   */
  startDrain(): DrainStartResult {
    if (this._mode !== 'buffering') {
      return { hadSpeech: this._hasSpeech, bufferedMs: this.bufferedMs };
    }

    if (!this._hasSpeech || this.queuedSampleCount === 0) {
      this.clear();
      return { hadSpeech: false, bufferedMs: 0 };
    }

    // Trim excessive trailing silence while keeping a short tail so server VAD
    // receives a clean end-of-utterance boundary.
    let trailingSilentSamples = 0;
    let lastSpeechIndex = -1;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i]?.isSpeech) {
        lastSpeechIndex = i;
        break;
      }
      trailingSilentSamples += this.queue[i]?.samples.length ?? 0;
    }

    if (lastSpeechIndex >= 0 && trailingSilentSamples > this.trailingSilenceSamples) {
      let keptSilence = 0;
      let keepUntil = lastSpeechIndex;
      for (let i = lastSpeechIndex + 1; i < this.queue.length; i++) {
        const len = this.queue[i]?.samples.length ?? 0;
        if (keptSilence + len > this.trailingSilenceSamples) break;
        keptSilence += len;
        keepUntil = i;
      }
      while (this.queue.length - 1 > keepUntil) {
        const removed = this.queue.pop();
        if (removed !== undefined) {
          this.queuedSampleCount -= removed.samples.length;
        }
      }
    }

    this._mode = 'draining';
    return { hadSpeech: true, bufferedMs: this.bufferedMs };
  }

  /**
   * Pop the next `target.length` samples during draining.
   * When the queue empties, switches to `'passthrough'` and returns `{ drained: true }`.
   */
  pop(target: Float32Array): PopResult {
    if (this._mode !== 'draining') {
      target.fill(0);
      return { drained: false };
    }

    let writePos = 0;
    while (writePos < target.length && this.queue.length > 0) {
      const head = this.queue[0];
      if (head === undefined) break;
      const available = head.samples.length - this.headOffset;
      const take = Math.min(available, target.length - writePos);
      target.set(head.samples.subarray(this.headOffset, this.headOffset + take), writePos);
      writePos += take;
      this.headOffset += take;
      this.queuedSampleCount -= take;
      if (this.headOffset >= head.samples.length) {
        this.queue.shift();
        this.headOffset = 0;
      }
    }

    if (writePos < target.length) {
      target.fill(0, writePos);
    }

    if (this.queuedSampleCount <= 0) {
      this.queue = [];
      this.headOffset = 0;
      this.queuedSampleCount = 0;
      this._mode = 'passthrough';
      return { drained: true };
    }

    return { drained: false };
  }

  /** Drop any buffered audio and switch directly to live passthrough. */
  clear(): void {
    this.preRoll = [];
    this.preRollSampleCount = 0;
    this.queue = [];
    this.headOffset = 0;
    this.queuedSampleCount = 0;
    this.hangoverRemaining = 0;
    this._mode = 'passthrough';
  }

  private enqueue(chunk: BufferedChunk): void {
    this.queue.push(chunk);
    this.queuedSampleCount += chunk.samples.length;
    while (this.queuedSampleCount > this.maxBufferSamples && this.queue.length > 1) {
      const dropped = this.queue.shift();
      if (dropped !== undefined) {
        this.queuedSampleCount -= dropped.samples.length - this.headOffset;
        this.headOffset = 0;
      }
    }
  }
}

export interface StartupAudioBufferCallbacks {
  onSpeechDetected?: () => void;
  onDrainStart?: (info: DrainStartResult) => void;
  onDrained?: () => void;
}

export interface StartupAudioBuffer {
  /** MediaStream to pass into InteractionWebRTCTransport. */
  readonly stream: MediaStream;
  /** Call as soon as WebRTC connects so any buffered speech streams out immediately. */
  startDrain(): void;
  /** Discard buffered audio and switch directly to live passthrough. */
  clear(): void;
  /** Release the temporary Web Audio graph and AudioContext. */
  dispose(): void;
}

const STARTUP_BUFFER_WORKLET_SOURCE = `
class GranolaStartupBufferProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options.processorOptions || {};
    this.speechRmsThreshold = opts.speechRmsThreshold || 0.015;
    this.preRollSamples = Math.round(((opts.preRollMs || 240) / 1000) * sampleRate);
    this.trailingSilenceSamples = Math.round(((opts.trailingSilenceMs || 240) / 1000) * sampleRate);
    this.hangoverSamples = Math.round(((opts.hangoverMs || 280) / 1000) * sampleRate);
    this.maxBufferSamples = Math.round(((opts.maxBufferMs || 12000) / 1000) * sampleRate);

    this.mode = 'buffering';
    this.hasSpeech = false;
    this.preRoll = [];
    this.preRollSampleCount = 0;
    this.queue = [];
    this.headOffset = 0;
    this.queuedSampleCount = 0;
    this.hangoverRemaining = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'drain') {
        this.handleStartDrain();
      } else if (msg.type === 'clear') {
        this.handleClear();
      }
    };
  }

  computeRms(samples) {
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      sum += s * s;
    }
    return samples.length > 0 ? Math.sqrt(sum / samples.length) : 0;
  }

  enqueue(chunk) {
    this.queue.push(chunk);
    this.queuedSampleCount += chunk.samples.length;
    while (this.queuedSampleCount > this.maxBufferSamples && this.queue.length > 1) {
      const dropped = this.queue.shift();
      if (dropped) {
        this.queuedSampleCount -= dropped.samples.length - this.headOffset;
        this.headOffset = 0;
      }
    }
  }

  handleClear() {
    this.preRoll = [];
    this.preRollSampleCount = 0;
    this.queue = [];
    this.headOffset = 0;
    this.queuedSampleCount = 0;
    this.hangoverRemaining = 0;
    this.mode = 'passthrough';
  }

  handleStartDrain() {
    if (this.mode !== 'buffering') {
      this.port.postMessage({
        type: 'drain-started',
        hadSpeech: this.hasSpeech,
        bufferedMs: Math.round((this.queuedSampleCount / sampleRate) * 1000),
      });
      return;
    }

    if (!this.hasSpeech || this.queuedSampleCount === 0) {
      this.handleClear();
      this.port.postMessage({ type: 'drain-started', hadSpeech: false, bufferedMs: 0 });
      return;
    }

    let trailingSilentSamples = 0;
    let lastSpeechIndex = -1;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i].isSpeech) {
        lastSpeechIndex = i;
        break;
      }
      trailingSilentSamples += this.queue[i].samples.length;
    }

    if (lastSpeechIndex >= 0 && trailingSilentSamples > this.trailingSilenceSamples) {
      let keptSilence = 0;
      let keepUntil = lastSpeechIndex;
      for (let i = lastSpeechIndex + 1; i < this.queue.length; i++) {
        const len = this.queue[i].samples.length;
        if (keptSilence + len > this.trailingSilenceSamples) break;
        keptSilence += len;
        keepUntil = i;
      }
      while (this.queue.length - 1 > keepUntil) {
        const removed = this.queue.pop();
        if (removed) {
          this.queuedSampleCount -= removed.samples.length;
        }
      }
    }

    this.mode = 'draining';
    this.port.postMessage({
      type: 'drain-started',
      hadSpeech: true,
      bufferedMs: Math.round((this.queuedSampleCount / sampleRate) * 1000),
    });
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0] && outputs[0][0];
    if (!output) return true;

    if (!input) {
      output.fill(0);
      return true;
    }

    if (this.mode === 'passthrough') {
      output.set(input);
      return true;
    }

    const rms = this.computeRms(input);
    const isSpeech = rms >= this.speechRmsThreshold;

    if (this.mode === 'buffering') {
      output.fill(0);
      const copy = new Float32Array(input);
      if (!this.hasSpeech) {
        if (isSpeech) {
          this.hasSpeech = true;
          this.hangoverRemaining = this.hangoverSamples;
          for (let i = 0; i < this.preRoll.length; i++) {
            this.enqueue(this.preRoll[i]);
          }
          this.preRoll = [];
          this.preRollSampleCount = 0;
          this.enqueue({ samples: copy, isSpeech: true });
          this.port.postMessage({ type: 'speech-detected' });
        } else {
          this.preRoll.push({ samples: copy, isSpeech: false });
          this.preRollSampleCount += copy.length;
          while (this.preRollSampleCount > this.preRollSamples && this.preRoll.length > 1) {
            const dropped = this.preRoll.shift();
            if (dropped) {
              this.preRollSampleCount -= dropped.samples.length;
            }
          }
        }
      } else {
        if (isSpeech) {
          this.hangoverRemaining = this.hangoverSamples;
        } else {
          this.hangoverRemaining = Math.max(0, this.hangoverRemaining - copy.length);
        }
        this.enqueue({ samples: copy, isSpeech });
      }
      return true;
    }

    // Draining mode
    if (isSpeech) {
      this.hangoverRemaining = this.hangoverSamples;
      this.enqueue({ samples: new Float32Array(input), isSpeech: true });
    } else if (this.hangoverRemaining > 0) {
      this.hangoverRemaining = Math.max(0, this.hangoverRemaining - input.length);
      this.enqueue({ samples: new Float32Array(input), isSpeech: false });
    }

    let writePos = 0;
    while (writePos < output.length && this.queue.length > 0) {
      const head = this.queue[0];
      const available = head.samples.length - this.headOffset;
      const take = Math.min(available, output.length - writePos);
      output.set(head.samples.subarray(this.headOffset, this.headOffset + take), writePos);
      writePos += take;
      this.headOffset += take;
      this.queuedSampleCount -= take;
      if (this.headOffset >= head.samples.length) {
        this.queue.shift();
        this.headOffset = 0;
      }
    }

    if (writePos < output.length) {
      output.fill(0, writePos);
    }

    if (this.queuedSampleCount <= 0) {
      this.queue = [];
      this.headOffset = 0;
      this.queuedSampleCount = 0;
      this.mode = 'passthrough';
      this.port.postMessage({ type: 'drained' });
    }

    return true;
  }
}
registerProcessor('granola-startup-buffer', GranolaStartupBufferProcessor);
`;

export async function createStartupAudioBuffer(
  rawStream: MediaStream,
  callbacks: StartupAudioBufferCallbacks = {},
): Promise<StartupAudioBuffer> {
  if (typeof AudioContext === 'undefined') {
    return {
      stream: rawStream,
      startDrain: () => undefined,
      clear: () => undefined,
      dispose: () => undefined,
    };
  }

  const context = createSilentAudioContext();
  try {
    if (context.state === 'suspended') {
      await context.resume();
    }
    if (context.audioWorklet === undefined) {
      void context.close();
      return {
        stream: rawStream,
        startDrain: () => undefined,
        clear: () => undefined,
        dispose: () => undefined,
      };
    }

    const blob = new Blob([STARTUP_BUFFER_WORKLET_SOURCE], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    try {
      await context.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }

    const source = context.createMediaStreamSource(rawStream);
    const worklet = new AudioWorkletNode(context, 'granola-startup-buffer', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        speechRmsThreshold: 0.015,
        preRollMs: 240,
        trailingSilenceMs: 240,
        hangoverMs: 280,
        maxBufferMs: 12_000,
      },
    });
    const destination = context.createMediaStreamDestination();

    let disposed = false;

    worklet.port.onmessage = (event: MessageEvent<{ type?: string; hadSpeech?: boolean; bufferedMs?: number }>) => {
      if (disposed) return;
      const msg = event.data;
      if (msg?.type === 'speech-detected') {
        callbacks.onSpeechDetected?.();
      } else if (msg?.type === 'drain-started') {
        callbacks.onDrainStart?.({
          hadSpeech: msg.hadSpeech === true,
          bufferedMs: typeof msg.bufferedMs === 'number' ? msg.bufferedMs : 0,
        });
      } else if (msg?.type === 'drained') {
        callbacks.onDrained?.();
      }
    };

    source.connect(worklet);
    worklet.connect(destination);

    return {
      stream: destination.stream,
      startDrain() {
        if (!disposed) {
          worklet.port.postMessage({ type: 'drain' });
        }
      },
      clear() {
        if (!disposed) {
          worklet.port.postMessage({ type: 'clear' });
        }
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        worklet.port.onmessage = null;
        try {
          source.disconnect();
          worklet.disconnect();
        } catch {
          // Already disconnected.
        }
        for (const track of destination.stream.getTracks()) {
          track.stop();
        }
        void context.close().catch(() => undefined);
      },
    };
  } catch {
    void context.close().catch(() => undefined);
    return {
      stream: rawStream,
      startDrain: () => undefined,
      clear: () => undefined,
      dispose: () => undefined,
    };
  }
}
