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
    const noiseFloorRms = this.options.noiseFloorRms ?? 0.005;
    const maxGain = this.options.maxGain ?? 6.0;

    let sumSq = 0;
    for (let i = 0; i < input.length; i++) {
      const s = input[i]!;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / input.length);

    const desiredGain =
      rms >= noiseFloorRms ? Math.min(maxGain, Math.max(0.5, targetRms / rms)) : 1;
    // Smooth transitions (faster attenuation on loud spikes, gentler ramp-up).
    const alpha = desiredGain < this.gain ? 0.45 : 0.18;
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

export class WakeWordBridge {
  private unsubscribePcm: (() => void) | undefined;
  private unsubscribeDetected: (() => void) | undefined;
  private unsubscribeStatus: (() => void) | undefined;
  private running = false;
  private readonly normalizer = new WakeAudioNormalizer();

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
    this.options.bridge.setWakePaused(false);
    this.unsubscribePcm = mic.onPcm16k((samples) => {
      if (this.running) {
        this.options.bridge.sendWakeAudio(this.normalizer.process(samples));
      }
    });
  }

  pauseStreaming(): void {
    this.running = false;
    this.unsubscribePcm?.();
    this.unsubscribePcm = undefined;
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
