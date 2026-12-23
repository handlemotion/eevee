import { createRequire } from 'node:module';
import {
  SPEAKER_EMBEDDING_MODEL_ID,
  SpeakerTracker,
  l2Normalize,
  scoreAgainstEmbeddings,
  type ObserveEmbeddingResult,
  type SpeakerAuthorizationResult,
  type SpeakerConversationState,
  type VoiceProfile,
} from '@eevee/shared';
import type { SpeakerModelPaths } from './model-manager.js';
import type { SpeakerWorkerClient } from './worker-client.js';

const require = createRequire(import.meta.url);

const SAMPLE_RATE = 16_000;
const SILERO_WINDOW_SAMPLES = 512; // 32 ms at 16 kHz (required by Silero VAD)
const MID_UTTERANCE_MIN_SAMPLES = Math.round(1.25 * SAMPLE_RATE); // 1.25 s voiced speech
const MID_UTTERANCE_COOLDOWN_MS = 1_200;
const MIN_SEGMENT_SAMPLES = Math.round(0.65 * SAMPLE_RATE); // 650 ms
const MODEL_ECHO_TAIL_GUARD_MS = 260;

interface SherpaOnlineStream {
  acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void;
  inputFinished(): void;
}

interface SherpaSpeakerExtractor {
  dim: number;
  createStream(): SherpaOnlineStream;
  isReady(stream: SherpaOnlineStream): boolean;
  compute(stream: SherpaOnlineStream, enableExternalBuffer?: boolean): Float32Array;
}

interface SherpaVad {
  acceptWaveform(samples: Float32Array): void;
  isEmpty(): boolean;
  isDetected(): boolean;
  pop(): void;
  clear(): void;
  front(enableExternalBuffer?: boolean): { start: number; samples: Float32Array };
  reset(): void;
  flush(): void;
}

interface SherpaOnnxSpeakerModule {
  SpeakerEmbeddingExtractor: new (config: Record<string, unknown>) => SherpaSpeakerExtractor;
  Vad: new (config: Record<string, unknown>, bufferSizeInSeconds: number) => SherpaVad;
}

export interface ClipEmbeddingResult {
  ok: true;
  embedding: number[];
  dim: number;
  voicedMs: number;
  modelId: string;
}

export interface ClipEmbeddingFailure {
  ok: false;
  error: string;
  voicedMs: number;
}

function concatFloat32(chunks: Float32Array[]): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    sum += s * s;
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * Fallback RMS-based speech trimmer used only if Silero VAD is unusually strict
 * on a quiet enrollment clip. Still enforces minimum voiced energy & duration.
 */
function extractVoicedByRmsFallback(samples: Float32Array, minRms = 0.008): Float32Array {
  const frameSize = SILERO_WINDOW_SAMPLES;
  const kept: Float32Array[] = [];
  for (let offset = 0; offset + frameSize <= samples.length; offset += frameSize) {
    const frame = samples.subarray(offset, offset + frameSize);
    if (computeRms(frame) >= minRms) {
      kept.push(frame);
    }
  }
  return concatFloat32(kept);
}

/**
 * Thin wrapper around `sherpa-onnx-node` Silero VAD + CAM++ SpeakerEmbeddingExtractor.
 * Always passes `enableExternalBuffer = false` so Electron's V8 memory cage stays safe.
 */
export class OnnxSpeakerEngine {
  private sherpa: SherpaOnnxSpeakerModule | undefined;
  private extractor: SherpaSpeakerExtractor | undefined;
  private liveVad: SherpaVad | undefined;

  constructor(private readonly modelPaths: SpeakerModelPaths) {}

  get isReady(): boolean {
    return this.extractor !== undefined && this.liveVad !== undefined;
  }

  get dim(): number {
    return this.extractor?.dim ?? 512;
  }

  init(): void {
    if (this.extractor !== undefined && this.liveVad !== undefined) return;
    const sherpa = require('sherpa-onnx-node') as SherpaOnnxSpeakerModule;
    if (typeof sherpa?.SpeakerEmbeddingExtractor !== 'function' || typeof sherpa?.Vad !== 'function') {
      throw new Error('Installed sherpa-onnx-node build is missing SpeakerEmbeddingExtractor or Vad.');
    }
    this.sherpa = sherpa;
    this.extractor = new sherpa.SpeakerEmbeddingExtractor({
      model: this.modelPaths.embedding,
      numThreads: 2,
      provider: 'cpu',
      debug: 0,
    });
    this.liveVad = this.createVad();
  }

  createVad(): SherpaVad {
    if (!this.sherpa) {
      throw new Error('OnnxSpeakerEngine is not initialized.');
    }
    return new this.sherpa.Vad(
      {
        sileroVad: {
          model: this.modelPaths.vad,
          threshold: 0.45,
          minSilenceDuration: 0.35,
          minSpeechDuration: 0.25,
          windowSize: SILERO_WINDOW_SAMPLES,
          maxSpeechDuration: 12,
        },
        sampleRate: SAMPLE_RATE,
        numThreads: 1,
        provider: 'cpu',
        debug: 0,
      },
      30,
    );
  }

  getLiveVad(): SherpaVad {
    if (!this.liveVad) this.init();
    return this.liveVad!;
  }

  /** Computes an L2-normalized speaker embedding from already-voiced 16 kHz mono PCM. */
  computeEmbedding(voicedSamples: Float32Array, sampleRate = SAMPLE_RATE): number[] | null {
    if (!this.extractor) this.init();
    if (!this.extractor || voicedSamples.length < MIN_SEGMENT_SAMPLES) return null;
    const stream = this.extractor.createStream();
    stream.acceptWaveform({ sampleRate, samples: voicedSamples });
    stream.inputFinished();
    if (!this.extractor.isReady(stream)) return null;
    // enableExternalBuffer = false prevents V8 external-buffer crashes in Electron.
    const raw = this.extractor.compute(stream, false);
    if (!raw || raw.length === 0) return null;
    return l2Normalize(raw);
  }

  /**
   * Extracts a clean speaker embedding from a recorded 16 kHz clip (enrollment,
   * voice test, or pre-connect wake-word audio) using Silero VAD to strip
   * silence and room noise.
   */
  extractFromClip(
    samples: Float32Array,
    opts?: { sampleRate?: number; minVoicedMs?: number },
  ): ClipEmbeddingResult | ClipEmbeddingFailure {
    if (!this.extractor) this.init();
    const sampleRate = opts?.sampleRate ?? SAMPLE_RATE;
    const minVoicedMs = opts?.minVoicedMs ?? 800;

    if (samples.length < Math.round((minVoicedMs / 1000) * sampleRate)) {
      return {
        ok: false,
        error: 'Recording was too short. Speak naturally for at least 1.5 seconds.',
        voicedMs: Math.round((samples.length / sampleRate) * 1000),
      };
    }

    const vad = this.createVad();
    const voicedChunks: Float32Array[] = [];
    for (let offset = 0; offset + SILERO_WINDOW_SAMPLES <= samples.length; offset += SILERO_WINDOW_SAMPLES) {
      vad.acceptWaveform(samples.subarray(offset, offset + SILERO_WINDOW_SAMPLES));
      while (!vad.isEmpty()) {
        const seg = vad.front(false);
        vad.pop();
        if (seg?.samples && seg.samples.length > 0) {
          voicedChunks.push(new Float32Array(seg.samples));
        }
      }
    }
    vad.flush();
    while (!vad.isEmpty()) {
      const seg = vad.front(false);
      vad.pop();
      if (seg?.samples && seg.samples.length > 0) {
        voicedChunks.push(new Float32Array(seg.samples));
      }
    }

    let voiced = concatFloat32(voicedChunks);
    if (voiced.length < Math.round((minVoicedMs / 1000) * sampleRate)) {
      const fallback = extractVoicedByRmsFallback(samples);
      if (fallback.length > voiced.length) {
        voiced = fallback;
      }
    }

    const voicedMs = Math.round((voiced.length / sampleRate) * 1000);
    if (voicedMs < minVoicedMs) {
      return {
        ok: false,
        error: `Not enough clear speech detected (${(voicedMs / 1000).toFixed(1)}s). Speak a bit closer to the mic and try again.`,
        voicedMs,
      };
    }

    const embedding = this.computeEmbedding(voiced, sampleRate);
    if (!embedding) {
      return {
        ok: false,
        error: 'Could not extract a voiceprint from this clip. Please try again.',
        voicedMs,
      };
    }

    return {
      ok: true,
      embedding,
      dim: embedding.length,
      voicedMs,
      modelId: SPEAKER_EMBEDDING_MODEL_ID,
    };
  }

  dispose(): void {
    this.liveVad?.reset();
    this.liveVad = undefined;
    this.extractor = undefined;
    this.sherpa = undefined;
  }
}

/**
 * Lightweight rolling ring buffer holding the last ~2.5 seconds of 16 kHz wake-word
 * mic audio so the moment "Hey Eevee" fires we can identify the speaker while
 * WebRTC is still connecting (0 ms added startup delay).
 */
export class WakeAudioRingBuffer {
  private readonly capacity: number;
  private readonly buf: Float32Array;
  private writePos = 0;
  private filled = 0;

  constructor(durationMs = 2_600, sampleRate = SAMPLE_RATE) {
    this.capacity = Math.max(SILERO_WINDOW_SAMPLES, Math.round((durationMs / 1000) * sampleRate));
    this.buf = new Float32Array(this.capacity);
  }

  push(samples: Float32Array): void {
    if (samples.length === 0) return;
    if (samples.length >= this.capacity) {
      this.buf.set(samples.subarray(samples.length - this.capacity), 0);
      this.writePos = 0;
      this.filled = this.capacity;
      return;
    }
    const firstPart = Math.min(samples.length, this.capacity - this.writePos);
    this.buf.set(samples.subarray(0, firstPart), this.writePos);
    const remaining = samples.length - firstPart;
    if (remaining > 0) {
      this.buf.set(samples.subarray(firstPart), 0);
    }
    this.writePos = (this.writePos + samples.length) % this.capacity;
    this.filled = Math.min(this.capacity, this.filled + samples.length);
  }

  snapshot(): Float32Array {
    if (this.filled === 0) return new Float32Array(0);
    const out = new Float32Array(this.filled);
    if (this.filled < this.capacity) {
      out.set(this.buf.subarray(0, this.filled), 0);
      return out;
    }
    const tailLen = this.capacity - this.writePos;
    out.set(this.buf.subarray(this.writePos), 0);
    out.set(this.buf.subarray(0, this.writePos), tailLen);
    return out;
  }

  clear(): void {
    this.writePos = 0;
    this.filled = 0;
  }
}

export interface LiveSpeakerPipelineCallbacks {
  onContextHint?: (hint: string, state: SpeakerConversationState) => void;
  onStateChange?: (state: SpeakerConversationState) => void;
  onAdaptiveOwnerEmbedding?: (embedding: number[]) => void;
  onLog?: (message: string) => void;
}

/**
 * Parallel live-call speaker recognition pipeline.
 * Runs off the WebRTC audio path in Electron main process (delegating ONNX
 * inference to a dedicated worker thread when attached):
 *   16 kHz PCM tap -> echo guard -> worker (RMS gate + Silero VAD + CAM++) -> SpeakerTracker
 */
export class LiveSpeakerPipeline {
  readonly tracker: SpeakerTracker;
  private engine: OnnxSpeakerEngine | undefined;
  private workerClient: SpeakerWorkerClient | undefined;
  private pendingPcm = new Float32Array(0);
  private ongoingVoiced: Float32Array[] = [];
  private ongoingVoicedSamples = 0;
  private lastMidScoreAt = 0;
  private modelSpeaking = false;
  private modelEchoGuardUntil = 0;
  private active = false;

  constructor(private readonly callbacks: LiveSpeakerPipelineCallbacks = {}) {
    this.tracker = new SpeakerTracker();
  }

  attachEngine(engine: OnnxSpeakerEngine): void {
    this.engine = engine;
  }

  attachWorker(worker: SpeakerWorkerClient): void {
    this.workerClient = worker;
  }

  setOwnerProfile(profile: VoiceProfile | null): void {
    this.tracker.setOwnerProfile(profile);
  }

  startSession(preConnectAudio?: Float32Array): SpeakerConversationState {
    this.active = true;
    this.pendingPcm = new Float32Array(0);
    this.ongoingVoiced = [];
    this.ongoingVoicedSamples = 0;
    this.lastMidScoreAt = 0;
    this.modelSpeaking = false;
    this.modelEchoGuardUntil = 0;
    this.tracker.resetSession();
    this.workerClient?.resetVad();
    if (this.engine?.isReady) {
      this.engine.getLiveVad().reset();
    }

    if (preConnectAudio && preConnectAudio.length > 0) {
      if (this.workerClient?.isReady) {
        void this.workerClient
          .extractFromClip(preConnectAudio, { minVoicedMs: 550 })
          .then((extracted) => {
            if (!this.active || !extracted.ok) return;
            const res = this.tracker.observeEmbedding({
              embedding: extracted.embedding,
              voicedMs: extracted.voicedMs,
              isPreConnect: true,
            });
            this.emitResult(res);
          })
          .catch(() => undefined);
      } else if (this.engine?.isReady) {
        try {
          const extracted = this.engine.extractFromClip(preConnectAudio, { minVoicedMs: 550 });
          if (extracted.ok) {
            const res = this.tracker.observeEmbedding({
              embedding: extracted.embedding,
              voicedMs: extracted.voicedMs,
              isPreConnect: true,
            });
            this.emitResult(res);
          }
        } catch {
          // Best-effort pre-connect scoring; live frames will still run normally.
        }
      }
    }

    const state = this.tracker.getState();
    this.callbacks.onStateChange?.(state);
    return state;
  }

  stopSession(): void {
    this.active = false;
    this.pendingPcm = new Float32Array(0);
    this.ongoingVoiced = [];
    this.ongoingVoicedSamples = 0;
    this.modelSpeaking = false;
    this.workerClient?.resetVad();
    if (this.engine?.isReady) {
      try {
        this.engine.getLiveVad().reset();
      } catch {
        // ignore
      }
    }
  }

  /** Called by the ONNX worker thread when an embedding finishes off the main thread. */
  observeExternalEmbedding(input: { embedding: number[]; voicedMs: number; at?: number }): void {
    if (!this.active) return;
    const res = this.tracker.observeEmbedding({
      embedding: input.embedding,
      voicedMs: input.voicedMs,
      ...(input.at !== undefined ? { at: input.at } : {}),
    });
    this.emitResult(res);
  }

  nameRecentGuest(name: string) {
    return this.tracker.nameRecentGuest(name);
  }

  /**
   * Freezes voiced accumulation while Eevee is speaking so speaker bleed
   * through the microphone never pollutes embeddings or creates phantom guests.
   */
  setModelSpeaking(speaking: boolean, now = Date.now()): void {
    if (speaking) {
      if (!this.modelSpeaking) {
        this.tracker.noteModelSpoke(now);
      }
      this.modelSpeaking = true;
      this.pendingPcm = new Float32Array(0);
      this.ongoingVoiced = [];
      this.ongoingVoicedSamples = 0;
      this.workerClient?.resetVad();
      if (this.engine?.isReady) {
        try {
          this.engine.getLiveVad().reset();
        } catch {
          // ignore
        }
      }
    } else if (this.modelSpeaking) {
      this.modelSpeaking = false;
      this.modelEchoGuardUntil = now + MODEL_ECHO_TAIL_GUARD_MS;
      this.tracker.noteModelSpoke(now);
    }
  }

  noteUserTranscript(text: string): void {
    this.tracker.noteUserTranscript(text);
  }

  noteSignOffStarted(): void {
    this.tracker.noteSignOffStarted();
  }

  clearSignOff(): void {
    this.tracker.clearSignOff();
  }

  shouldCancelAutoCloseOnSpeech(transcriptText?: string): boolean {
    return this.tracker.shouldCancelAutoCloseOnSpeech(transcriptText);
  }

  authorizeToolCall(toolName: string, args?: Record<string, unknown>): SpeakerAuthorizationResult {
    return this.tracker.authorizeToolCall(toolName, args);
  }

  getState(): SpeakerConversationState {
    return this.tracker.getState();
  }

  /**
   * Test helper for Settings "Test my voice" button: scores a clip against the
   * currently loaded owner profile without mutating any live session state.
   */
  async testVoiceClip(samples: Float32Array): Promise<{
    ok: boolean;
    matched: boolean;
    similarity: number;
    voicedMs: number;
    label: string;
    error?: string;
  }> {
    const profile = this.tracker.getOwnerProfile();
    if (!profile) {
      return { ok: false, matched: false, similarity: 0, voicedMs: 0, label: '', error: 'No voiceprint enrolled yet.' };
    }
    let extracted: ClipEmbeddingResult | ClipEmbeddingFailure;
    if (this.workerClient?.isReady) {
      extracted = await this.workerClient.extractFromClip(samples, { minVoicedMs: 700 });
    } else if (this.engine?.isReady) {
      extracted = this.engine.extractFromClip(samples, { minVoicedMs: 700 });
    } else {
      return { ok: false, matched: false, similarity: 0, voicedMs: 0, label: profile.label, error: 'Speaker model is not ready yet.' };
    }
    if (!extracted.ok) {
      return {
        ok: false,
        matched: false,
        similarity: 0,
        voicedMs: extracted.voicedMs,
        label: profile.label,
        error: extracted.error,
      };
    }
    const similarity = Number(scoreAgainstEmbeddings(extracted.embedding, profile.embeddings).toFixed(3));
    return {
      ok: true,
      matched: similarity >= 0.62,
      similarity,
      voicedMs: extracted.voicedMs,
      label: profile.label,
    };
  }

  processFrame(samples: Float32Array, now = Date.now()): void {
    if (!this.active || samples.length === 0) return;
    if (this.modelSpeaking || now < this.modelEchoGuardUntil) return;
    if (this.workerClient?.isReady) {
      this.workerClient.processFrame(samples, now);
      return;
    }
    if (!this.engine?.isReady) return;

    const combined =
      this.pendingPcm.length > 0 ? concatFloat32([this.pendingPcm, samples]) : samples;
    const vad = this.engine.getLiveVad();

    let offset = 0;
    while (offset + SILERO_WINDOW_SAMPLES <= combined.length) {
      const window = combined.subarray(offset, offset + SILERO_WINDOW_SAMPLES);
      offset += SILERO_WINDOW_SAMPLES;
      vad.acceptWaveform(window);

      if (vad.isDetected()) {
        const copy = new Float32Array(window);
        this.ongoingVoiced.push(copy);
        this.ongoingVoicedSamples += copy.length;

        // Early mid-utterance check so GPT-Live gets speaker context while the
        // person is still talking (especially important for long requests or
        // two-person side conversations).
        if (
          this.ongoingVoicedSamples >= MID_UTTERANCE_MIN_SAMPLES &&
          now - this.lastMidScoreAt >= MID_UTTERANCE_COOLDOWN_MS
        ) {
          this.lastMidScoreAt = now;
          const slice = concatFloat32(this.ongoingVoiced);
          // Cap sliding window to most recent 2.5 s so embedding stays fresh.
          const maxSamples = Math.round(2.5 * SAMPLE_RATE);
          const recentSlice = slice.length > maxSamples ? slice.subarray(slice.length - maxSamples) : slice;
          const embedding = this.engine.computeEmbedding(recentSlice, SAMPLE_RATE);
          if (embedding) {
            const res = this.tracker.observeEmbedding({
              embedding,
              voicedMs: Math.round((recentSlice.length / SAMPLE_RATE) * 1000),
              at: now,
            });
            this.emitResult(res);
          }
        }
      }

      while (!vad.isEmpty()) {
        const seg = vad.front(false);
        vad.pop();
        this.ongoingVoiced = [];
        this.ongoingVoicedSamples = 0;

        if (seg?.samples && seg.samples.length >= MIN_SEGMENT_SAMPLES) {
          const segSamples = new Float32Array(seg.samples);
          const embedding = this.engine.computeEmbedding(segSamples, SAMPLE_RATE);
          if (embedding) {
            const res = this.tracker.observeEmbedding({
              embedding,
              voicedMs: Math.round((segSamples.length / SAMPLE_RATE) * 1000),
              at: now,
            });
            this.emitResult(res);
          }
        }
      }
    }

    this.pendingPcm = offset < combined.length ? new Float32Array(combined.subarray(offset)) : new Float32Array(0);
  }

  private emitResult(res: ObserveEmbeddingResult): void {
    this.callbacks.onStateChange?.(res.state);
    if (res.speakerChanged) {
      this.callbacks.onLog?.(
        `Speaker: ${res.state.activeSpeakerLabel} (${res.state.activeSpeakerRole}, ${Math.round(res.observation.similarity * 100)}%, ${(res.observation.voicedMs / 1000).toFixed(1)}s)`,
      );
    }
    if (res.contextHint) {
      this.callbacks.onContextHint?.(res.contextHint, res.state);
    }
    if (res.adaptiveOwnerEmbedding) {
      this.callbacks.onAdaptiveOwnerEmbedding?.(res.adaptiveOwnerEmbedding);
    }
  }
}
