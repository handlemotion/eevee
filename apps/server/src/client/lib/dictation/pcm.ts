// Microphone audio as Gemini Transcribe Live 1 takes it: 16 kHz mono 16-bit PCM in
// 100 ms chunks, plus RMS level metering for the waveform (adapted from handlemotion/dorks).

export const DICTATION_RATE = 16_000;
/** 100 ms at 16 kHz: the chunk size Google's Live API expects. */
export const CHUNK_FRAMES = 1600;

/**
 * Packs a stream of float samples at `inputRate` into 16-bit signed PCM chunks at 16 kHz.
 * `push` accepts any block size from AudioWorklet/ScriptProcessor; `flush` emits any remainder.
 */
export function pcmChunker(inputRate: number, emit: (pcm: Int16Array) => void, frames = CHUNK_FRAMES) {
  const step = inputRate / DICTATION_RATE;
  let chunk = new Int16Array(frames);
  let filled = 0;
  let sum = 0;
  let count = 0;
  let next = step;
  let seen = 0;

  const put = (sample: number) => {
    const s = Math.max(-1, Math.min(1, sample));
    chunk[filled++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    if (filled === frames) {
      emit(chunk);
      chunk = new Int16Array(frames);
      filled = 0;
    }
  };

  return {
    push(samples: Float32Array) {
      if (Math.abs(step - 1) < 0.001) {
        for (let i = 0; i < samples.length; i++) put(samples[i]!);
        return;
      }
      for (let i = 0; i < samples.length; i++) {
        sum += samples[i]!;
        count++;
        if (++seen >= next) {
          put(sum / count);
          sum = 0;
          count = 0;
          next += step;
        }
      }
    },
    flush() {
      if (!filled) return;
      emit(chunk.slice(0, filled));
      chunk = new Int16Array(frames);
      filled = 0;
    },
  };
}

/**
 * Loudness of a block of float samples in [0, 1]: RMS on a curve that puts
 * ordinary speech in the upper half and a quiet room near 0.
 */
export function levelOf(samples: Float32Array): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return Math.min(1, Math.sqrt(Math.sqrt(sum / samples.length)) * 1.8);
}

/** Encodes 16-bit PCM as base64 for Gemini Live realtime input messages. */
export function pcmBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}
