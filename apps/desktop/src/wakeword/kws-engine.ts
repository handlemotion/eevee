import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { formatKeywordLine, loadSentencePieceModel } from './bpe.js';
import type { KwsModelPaths } from './model-manager.js';

const require = createRequire(import.meta.url);

interface SherpaKwsStream {
  acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void;
}

interface SherpaKeywordSpotter {
  createStream(): SherpaKwsStream;
  isReady(stream: SherpaKwsStream): boolean;
  decode(stream: SherpaKwsStream): void;
  getResult(stream: SherpaKwsStream): { keyword?: string };
  reset(stream: SherpaKwsStream): void;
}

interface SherpaOnnxModule {
  KeywordSpotter: new (config: Record<string, unknown>) => SherpaKeywordSpotter;
}

export interface WakeWordEngineOptions {
  modelPaths: KwsModelPaths;
  /** Writable directory where generated keywords.txt is written. */
  runtimeDir: string;
  /** Default: "Hey Granola". */
  phrase?: string;
  /**
   * User-facing sensitivity from 0.1 (strict, fewer false triggers) to 0.9
   * (more sensitive). Mapped internally to sherpa-onnx keywordsThreshold and
   * keywordsScore. Default 0.55.
   */
  sensitivity?: number;
  /** Minimum milliseconds between detections. Default 2500. */
  cooldownMs?: number;
  onDetected: (keyword: string) => void;
}

export interface SensitivityTuning {
  keywordsScore: number;
  keywordsThreshold: number;
}

/**
 * Maps a friendly 0.1..0.9 sensitivity slider to sherpa-onnx KWS parameters.
 * Higher sensitivity -> higher boosting score + slightly lower threshold.
 */
export function sensitivityToKwsTuning(sensitivity: number): SensitivityTuning {
  const clamped = Math.max(0.1, Math.min(0.9, sensitivity));
  const keywordsScore = Number((1.0 + clamped * 1.4).toFixed(2));
  const keywordsThreshold = Number((0.45 - clamped * 0.35).toFixed(2));
  return { keywordsScore, keywordsThreshold };
}

/**
 * Offline, CPU-only "Hey Granola" wake-word engine powered by sherpa-onnx
 * Zipformer KWS (Apache-2.0, ~5.5 MB int8 model, ~1% CPU idle).
 *
 * Runs in Electron's main process and accepts 16 kHz mono Float32 PCM frames
 * streamed over IPC from the renderer's microphone AudioWorklet.
 */
export class HeyGranolaWakeWordEngine {
  private spotter: SherpaKeywordSpotter | undefined;
  private stream: SherpaKwsStream | undefined;
  private paused = false;
  private lastDetectedAt = 0;
  private readonly cooldownMs: number;
  private phrase: string;
  private sensitivity: number;

  constructor(private readonly options: WakeWordEngineOptions) {
    this.cooldownMs = options.cooldownMs ?? 2500;
    this.phrase = options.phrase?.trim() || 'Hey Granola';
    this.sensitivity = options.sensitivity ?? 0.55;
  }

  get activePhrase(): string {
    return this.phrase;
  }

  get isReady(): boolean {
    return this.spotter !== undefined && this.stream !== undefined;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  init(): void {
    const sherpa = require('sherpa-onnx-node') as SherpaOnnxModule;
    const { modelPaths, runtimeDir } = this.options;
    mkdirSync(runtimeDir, { recursive: true });

    const scores = loadSentencePieceModel(modelPaths.bpeModel);
    const keywordLine = formatKeywordLine(this.phrase, scores, this.phrase);
    const keywordsFile = join(runtimeDir, 'active_keywords.txt');
    writeFileSync(keywordsFile, `${keywordLine}\n`, 'utf8');

    const { keywordsScore, keywordsThreshold } = sensitivityToKwsTuning(this.sensitivity);

    this.spotter = new sherpa.KeywordSpotter({
      featConfig: {
        sampleRate: 16_000,
        featureDim: 80,
      },
      modelConfig: {
        transducer: {
          encoder: modelPaths.encoder,
          decoder: modelPaths.decoder,
          joiner: modelPaths.joiner,
        },
        tokens: modelPaths.tokens,
        numThreads: 2,
        provider: 'cpu',
        debug: 0,
      },
      keywordsFile,
      keywordsScore,
      keywordsThreshold,
    });
    this.stream = this.spotter.createStream();
  }

  /** Reconfigure wake phrase or sensitivity cleanly without restarting the app. */
  reconfigure(next: { phrase?: string; sensitivity?: number }): void {
    if (next.phrase !== undefined && next.phrase.trim() !== '') {
      this.phrase = next.phrase.trim();
    }
    if (next.sensitivity !== undefined && Number.isFinite(next.sensitivity)) {
      this.sensitivity = next.sensitivity;
    }
    this.dispose();
    this.init();
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!paused && this.spotter !== undefined && this.stream !== undefined) {
      this.spotter.reset(this.stream);
    }
  }

  /**
   * Feeds a 16 kHz mono Float32 PCM frame. Returns the detected keyword if a
   * wake phrase fired on this chunk.
   */
  processFrame(samples: Float32Array, sampleRate = 16_000, now = Date.now()): string | null {
    if (this.paused || this.spotter === undefined || this.stream === undefined) return null;
    if (samples.length === 0) return null;

    this.stream.acceptWaveform({ sampleRate, samples });
    while (this.spotter.isReady(this.stream)) {
      this.spotter.decode(this.stream);
      const result = this.spotter.getResult(this.stream);
      const keyword = result.keyword?.trim() ?? '';
      if (keyword !== '') {
        this.spotter.reset(this.stream);
        if (now - this.lastDetectedAt >= this.cooldownMs) {
          this.lastDetectedAt = now;
          const display = keyword.replace(/_/g, ' ');
          this.options.onDetected(display);
          return display;
        }
      }
    }
    return null;
  }

  dispose(): void {
    this.stream = undefined;
    this.spotter = undefined;
  }
}
