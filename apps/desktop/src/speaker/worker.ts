import { parentPort } from 'node:worker_threads';
import { OnnxSpeakerEngine } from './onnx-engine.js';
import type { SpeakerModelPaths } from './model-manager.js';

/**
 * Dedicated Node `worker_threads` worker for Silero VAD + CAM++ ONNX inference.
 *
 * Keeps Electron's main-process event loop at 0 ms blocking during live voice
 * calls and adds a lightweight RMS pre-gate so room silence uses ~0% CPU.
 */

const SAMPLE_RATE = 16_000;
const SILERO_WINDOW_SAMPLES = 512;
const MID_UTTERANCE_MIN_SAMPLES = Math.round(1.25 * SAMPLE_RATE);
const MID_UTTERANCE_COOLDOWN_MS = 1_200;
const MIN_SEGMENT_SAMPLES = Math.round(0.65 * SAMPLE_RATE);
const RMS_GATE_MIN = 0.0035;
const RMS_HANGOVER_MS = 450;

type WorkerInboundMessage =
  | { type: 'init'; reqId: number; modelPaths: SpeakerModelPaths }
  | { type: 'reset-vad' }
  | { type: 'frame'; samples: Float32Array; now: number }
  | { type: 'extract-clip'; reqId: number; samples: Float32Array; minVoicedMs?: number }
  | { type: 'dispose' };

let engine: OnnxSpeakerEngine | undefined;
let pendingPcm = new Float32Array(0);
let ongoingVoiced: Float32Array[] = [];
let ongoingVoicedSamples = 0;
let lastMidScoreAt = 0;
let gateActiveUntil = 0;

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

function resetVadState(): void {
  pendingPcm = new Float32Array(0);
  ongoingVoiced = [];
  ongoingVoicedSamples = 0;
  lastMidScoreAt = 0;
  gateActiveUntil = 0;
  if (engine?.isReady) {
    try {
      engine.getLiveVad().reset();
    } catch {
      // ignore
    }
  }
}

function handleFrame(samples: Float32Array, now: number): void {
  if (!engine?.isReady || samples.length === 0) return;

  // Lightweight RMS pre-gate: keep Silero VAD completely idle (~0% CPU) during
  // quiet room silence while keeping a 450 ms hangover tail so trailing words
  // flush cleanly through Silero VAD.
  const rms = computeRms(samples);
  if (rms >= RMS_GATE_MIN) {
    gateActiveUntil = now + RMS_HANGOVER_MS;
  } else if (now > gateActiveUntil && ongoingVoicedSamples === 0 && pendingPcm.length === 0) {
    return;
  }

  const combined = pendingPcm.length > 0 ? concatFloat32([pendingPcm, samples]) : samples;
  const vad = engine.getLiveVad();

  let offset = 0;
  while (offset + SILERO_WINDOW_SAMPLES <= combined.length) {
    const window = combined.subarray(offset, offset + SILERO_WINDOW_SAMPLES);
    offset += SILERO_WINDOW_SAMPLES;
    vad.acceptWaveform(window);

    if (vad.isDetected()) {
      const copy = new Float32Array(window);
      ongoingVoiced.push(copy);
      ongoingVoicedSamples += copy.length;

      if (
        ongoingVoicedSamples >= MID_UTTERANCE_MIN_SAMPLES &&
        now - lastMidScoreAt >= MID_UTTERANCE_COOLDOWN_MS
      ) {
        lastMidScoreAt = now;
        const slice = concatFloat32(ongoingVoiced);
        const maxSamples = Math.round(2.5 * SAMPLE_RATE);
        const recentSlice = slice.length > maxSamples ? slice.subarray(slice.length - maxSamples) : slice;
        const embedding = engine.computeEmbedding(recentSlice, SAMPLE_RATE);
        if (embedding) {
          parentPort?.postMessage({
            type: 'embedding',
            embedding,
            voicedMs: Math.round((recentSlice.length / SAMPLE_RATE) * 1000),
            at: now,
          });
        }
      }
    }

    while (!vad.isEmpty()) {
      const seg = vad.front(false);
      vad.pop();
      ongoingVoiced = [];
      ongoingVoicedSamples = 0;

      if (seg?.samples && seg.samples.length >= MIN_SEGMENT_SAMPLES) {
        const segSamples = new Float32Array(seg.samples);
        const embedding = engine.computeEmbedding(segSamples, SAMPLE_RATE);
        if (embedding) {
          parentPort?.postMessage({
            type: 'embedding',
            embedding,
            voicedMs: Math.round((segSamples.length / SAMPLE_RATE) * 1000),
            at: now,
          });
        }
      }
    }
  }

  pendingPcm = offset < combined.length ? new Float32Array(combined.subarray(offset)) : new Float32Array(0);
}

parentPort?.on('message', (msg: WorkerInboundMessage) => {
  if (!msg || typeof msg.type !== 'string') return;
  if (msg.type === 'init') {
    try {
      engine?.dispose();
      engine = new OnnxSpeakerEngine(msg.modelPaths);
      engine.init();
      resetVadState();
      parentPort?.postMessage({ type: 'init-result', reqId: msg.reqId, ok: true, dim: engine.dim });
    } catch (error) {
      parentPort?.postMessage({
        type: 'init-result',
        reqId: msg.reqId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (msg.type === 'reset-vad') {
    resetVadState();
    return;
  }

  if (msg.type === 'frame') {
    handleFrame(msg.samples, msg.now);
    return;
  }

  if (msg.type === 'extract-clip') {
    if (!engine?.isReady) {
      parentPort?.postMessage({
        type: 'extract-result',
        reqId: msg.reqId,
        result: { ok: false, voicedMs: 0, error: 'Speaker model is not initialized.' },
      });
      return;
    }
    try {
      const result = engine.extractFromClip(msg.samples, {
        ...(msg.minVoicedMs !== undefined ? { minVoicedMs: msg.minVoicedMs } : {}),
      });
      parentPort?.postMessage({ type: 'extract-result', reqId: msg.reqId, result });
    } catch (error) {
      parentPort?.postMessage({
        type: 'extract-result',
        reqId: msg.reqId,
        result: {
          ok: false,
          voicedMs: 0,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
    return;
  }

  if (msg.type === 'dispose') {
    resetVadState();
    engine?.dispose();
    engine = undefined;
  }
});
