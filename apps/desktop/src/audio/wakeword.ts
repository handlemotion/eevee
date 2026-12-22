import type { GranolaBridge, WakeWordEngineState } from '../bridge.js';
import type { MicStream } from './mic.js';

/**
 * Renderer-side wake-word bridge.
 *
 * Streams 16 kHz mono Float32 PCM frames from the microphone's AudioWorklet to
 * Electron's main-process `sherpa-onnx` Zipformer KWS engine ("Hey Granola"),
 * pausing automatically during live duplex calls so Granola's own voice never
 * triggers a false wake and zero CPU is spent while connected.
 */

export interface WakeWordBridgeOptions {
  bridge: GranolaBridge;
  onDetected: (keyword: string) => void;
  onStatus?: (status: WakeWordEngineState) => void;
}

/**
 * Lightweight automatic gain control for the offline wake-word PCM feed only
 * (never modifies the live WebRTC duplex audio track). Helps quiet / distant
 * speech reach the RMS range expected by the Zipformer KWS model without
 * boosting silence or steady room hum.
 */
export class WakeAudioNormalizer {
  private gain = 1;

  constructor(
    private readonly options: {
      targetRms?: number;
      noiseFloorRms?: number;
      maxGain?: number;
    } = {},
  ) {}

  process(input: Float32Array): Float32Array {
    if (input.length === 0) return input;
    const targetRms = this.options.targetRms ?? 0.1;
    const noiseFloorRms = this.options.noiseFloorRms ?? 0.002;
    const maxGain = this.options.maxGain ?? 8.0;

    let sumSq = 0;
    for (let i = 0; i < input.length; i++) {
      const s = input[i]!;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / input.length);

    const desiredGain =
      rms >= noiseFloorRms ? Math.min(maxGain, Math.max(0.5, targetRms / rms)) : 1;
    // Fast upward attack for 160 ms chunks so the first syllable ("Hey"/"Oye")
    // of quiet or casual speech reaches target RMS immediately.
    const alpha = desiredGain > this.gain ? 0.78 : 0.45;
    this.gain += (desiredGain - this.gain) * alpha;

    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const scaled = input[i]! * this.gain;
      out[i] = scaled > 1 ? 1 : scaled < -1 ? -1 : scaled;
    }
    return out;
  }

  reset(): void {
    this.gain = 1;
  }
}

export interface WakeSpeechGateOptions {
  sampleRate?: number;
  /** Minimum absolute RMS to consider a frame potential speech. Default 0.003. */
  minSpeechRms?: number;
  /** Multiplier above adaptive background noise floor to open the gate. Default 2.0. */
  snrThreshold?: number;
  /** Cap on adaptive noise floor so noisy rooms still allow speech triggers. Default 0.025. */
  maxNoiseFloor?: number;
  /** Pre-roll audio retained before speech onset so leading consonants are never clipped. Default 480 ms. */
  preRollMs?: number;
  /** Tail kept open after speech drops below threshold so full phrase + Zipformer chunks flush. Default 1440 ms. */
  hangoverMs?: number;
}

export interface WakeSpeechGateResult {
  /** Frames to forward to the KWS engine (empty while gated/silent). */
  frames: Float32Array[];
  /** True on the frame where hangover expires and the KWS stream should reset. */
  resetNeeded: boolean;
}

/**
 * Lightweight adaptive energy gate with a pre-roll ring buffer for the offline
 * wake-word pipeline.
 *
 * Keeps IPC and `sherpa-onnx` completely idle (0% CPU) during room silence,
 * while preserving ~480 ms of pre-roll before speech onset and ~1.4 s of
 * trailing hangover so wake-word accuracy is unaffected.
 */
export class WakeSpeechGate {
  private readonly sampleRate: number;
  private readonly minSpeechRms: number;
  private readonly snrThreshold: number;
  private readonly maxNoiseFloor: number;
  private readonly preRollMs: number;
  private readonly hangoverMs: number;

  private noiseFloor: number | undefined;
  private active = false;
  private silentMs = 0;
  private preRoll: { samples: Float32Array; durationMs: number }[] = [];
  private preRollDurationMs = 0;

  constructor(options: WakeSpeechGateOptions = {}) {
    this.sampleRate = options.sampleRate ?? 16_000;
    this.minSpeechRms = options.minSpeechRms ?? 0.0018;
    this.snrThreshold = options.snrThreshold ?? 1.45;
    this.maxNoiseFloor = options.maxNoiseFloor ?? 0.012;
    this.preRollMs = options.preRollMs ?? 480;
    this.hangoverMs = options.hangoverMs ?? 1440;
  }

  get isActive(): boolean {
    return this.active;
  }

  process(input: Float32Array): WakeSpeechGateResult {
    if (input.length === 0) {
      return { frames: [], resetNeeded: false };
    }

    let sumSq = 0;
    for (let i = 0; i < input.length; i++) {
      const s = input[i]!;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / input.length);
    const frameMs = (input.length / this.sampleRate) * 1000;

    if (this.noiseFloor === undefined) {
      this.noiseFloor = Math.min(rms, this.maxNoiseFloor);
    }

    const threshold = Math.max(this.minSpeechRms, this.noiseFloor * this.snrThreshold);
    const isSpeech = rms >= threshold;

    if (!this.active) {
      if (isSpeech) {
        this.active = true;
        this.silentMs = 0;
        const frames = this.preRoll.map((entry) => entry.samples);
        frames.push(input);
        this.preRoll = [];
        this.preRollDurationMs = 0;
        return { frames, resetNeeded: false };
      }

      // Adapt background noise floor slowly upward on quiet frames, quickly downward.
      const alpha = rms < this.noiseFloor ? 0.25 : 0.02;
      this.noiseFloor = Math.min(this.maxNoiseFloor, this.noiseFloor + (rms - this.noiseFloor) * alpha);

      this.preRoll.push({ samples: new Float32Array(input), durationMs: frameMs });
      this.preRollDurationMs += frameMs;
      while (this.preRoll.length > 1 && this.preRollDurationMs - this.preRoll[0]!.durationMs >= this.preRollMs) {
        this.preRollDurationMs -= this.preRoll.shift()!.durationMs;
      }
      return { frames: [], resetNeeded: false };
    }

    if (isSpeech) {
      this.silentMs = 0;
      return { frames: [input], resetNeeded: false };
    }

    // Track noise floor down if room got quieter during hangover.
    if (rms < this.noiseFloor) {
      this.noiseFloor += (rms - this.noiseFloor) * 0.2;
    }

    this.silentMs += frameMs;
    if (this.silentMs >= this.hangoverMs) {
      this.active = false;
      this.silentMs = 0;
      return { frames: [input], resetNeeded: true };
    }

    return { frames: [input], resetNeeded: false };
  }

  reset(): void {
    this.noiseFloor = undefined;
    this.active = false;
    this.silentMs = 0;
    this.preRoll = [];
    this.preRollDurationMs = 0;
  }
}

export interface WakeMicHealthInput {
  isAlive: boolean;
  /** Timestamp (ms) of the last PCM frame from the AudioWorklet, or 0 if none yet. */
  lastPcmAt: number;
  /** Timestamp (ms) when wake-word streaming started on the current MicStream. */
  startedAt: number;
  /** Current timestamp (ms). */
  now: number;
  /** Maximum milliseconds without PCM frames before considering the capture stalled. Default 5000. */
  stallMs?: number;
  /** Opened track label (e.g. "Default - AirPods (Bluetooth)"). */
  openedLabel?: string;
  /** Current OS default input device label reported by enumerateDevices(). */
  defaultDeviceLabel?: string;
  /** Opened track groupId, if available. */
  openedGroupId?: string;
  /** Current OS default input device groupId, if available. */
  defaultDeviceGroupId?: string;
}

/**
 * Decides whether the idle wake-word microphone stream needs to be reopened
 * (e.g. after macOS tears down a Bluetooth HFP AirPods stream when taken out
 * of ear, switches default input device, or silently stalls CoreAudio IO).
 */
export function shouldReopenWakeMic(input: WakeMicHealthInput): 'ended' | 'device_changed' | 'stalled' | null {
  if (!input.isAlive) return 'ended';

  if (
    input.defaultDeviceGroupId !== undefined &&
    input.openedGroupId !== undefined &&
    input.defaultDeviceGroupId !== '' &&
    input.openedGroupId !== '' &&
    input.defaultDeviceGroupId !== input.openedGroupId
  ) {
    return 'device_changed';
  }

  if (
    input.defaultDeviceLabel !== undefined &&
    input.openedLabel !== undefined &&
    input.defaultDeviceLabel !== '' &&
    input.openedLabel !== '' &&
    input.defaultDeviceLabel !== input.openedLabel
  ) {
    return 'device_changed';
  }

  const stallMs = input.stallMs ?? 5_000;
  const baseline = input.lastPcmAt > 0 ? input.lastPcmAt : input.startedAt;
  if (baseline > 0 && input.now - baseline >= stallMs) {
    return 'stalled';
  }

  return null;
}

export class WakeWordBridge {
  private unsubscribePcm: (() => void) | undefined;
  private unsubscribeDetected: (() => void) | undefined;
  private unsubscribeStatus: (() => void) | undefined;
  private running = false;
  private readonly normalizer = new WakeAudioNormalizer();
  private readonly gate = new WakeSpeechGate();

  constructor(private readonly options: WakeWordBridgeOptions) {}

  attach(): void {
    if (this.unsubscribeDetected !== undefined) return;
    this.unsubscribeDetected = this.options.bridge.onWakeDetected((keyword) => {
      this.options.onDetected(keyword);
    });
    this.unsubscribeStatus = this.options.bridge.onWakeStatus((status) => {
      this.options.onStatus?.(status);
    });
  }

  startStreaming(mic: MicStream): void {
    if (this.running) return;
    this.running = true;
    this.normalizer.reset();
    this.gate.reset();
    this.options.bridge.setWakePaused(false);
    this.unsubscribePcm = mic.onPcm16k((samples) => {
      if (!this.running) return;
      const { frames, resetNeeded } = this.gate.process(samples);
      for (const frame of frames) {
        this.options.bridge.sendWakeAudio(this.normalizer.process(frame));
      }
      if (resetNeeded) {
        this.normalizer.reset();
        this.options.bridge.resetWakeStream?.();
      }
    });
  }

  pauseStreaming(): void {
    this.running = false;
    this.unsubscribePcm?.();
    this.unsubscribePcm = undefined;
    this.gate.reset();
    this.normalizer.reset();
    this.options.bridge.setWakePaused(true);
  }

  dispose(): void {
    this.pauseStreaming();
    this.unsubscribeDetected?.();
    this.unsubscribeDetected = undefined;
    this.unsubscribeStatus?.();
    this.unsubscribeStatus = undefined;
  }
}
