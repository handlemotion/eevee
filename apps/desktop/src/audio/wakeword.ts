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

export class WakeWordBridge {
  private unsubscribePcm: (() => void) | undefined;
  private unsubscribeDetected: (() => void) | undefined;
  private unsubscribeStatus: (() => void) | undefined;
  private running = false;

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
    this.options.bridge.setWakePaused(false);
    this.unsubscribePcm = mic.onPcm16k((samples) => {
      if (this.running) {
        this.options.bridge.sendWakeAudio(samples);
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
