/**
 * Audio feedback chimes for Granola.
 *
 * - Listening / wake chime: randomly selects one of the 3 bundled WAV chimes
 *   (`chime-1.wav`, `chime-2.wav`, `chime-3.wav`) without repeating the same
 *   chime back-to-back, with a soft Web Audio fallback if HTMLAudio playback
 *   is unavailable.
 * - Close / mute chimes: gentle synthesized Web Audio tones.
 */

export const LISTENING_CHIME_FILES = [
  './chimes/chime-1.wav',
  './chimes/chime-2.wav',
  './chimes/chime-3.wav',
] as const;

export interface PickRandomChimeOptions {
  lastPicked?: string | undefined;
  rng?: () => number;
}

/**
 * Picks a chime path uniformly at random from `files`.
 * When `lastPicked` is provided and `files.length > 1`, avoids repeating the
 * immediately preceding chime so consecutive activations feel varied.
 */
export function pickRandomChime(
  files: readonly string[],
  options: PickRandomChimeOptions = {},
): string {
  if (files.length === 0) {
    throw new Error('Cannot pick a chime from an empty list');
  }
  if (files.length === 1) {
    return files[0]!;
  }

  const rng = options.rng ?? Math.random;
  const candidates =
    options.lastPicked !== undefined
      ? files.filter((file) => file !== options.lastPicked)
      : files;
  const pool = candidates.length > 0 ? candidates : files;
  const raw = rng();
  const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(0.999999999999, raw)) : 0;
  const idx = Math.floor(clamped * pool.length);
  return pool[idx] ?? pool[0]!;
}

let sharedCtx: AudioContext | undefined;
let suspendTimer: ReturnType<typeof setTimeout> | undefined;
let lastWakeChime: string | undefined;
let activeWakeAudio: HTMLAudioElement | undefined;
const preloadedChimes = new Map<string, HTMLAudioElement>();

function scheduleContextSuspend(delayMs: number): void {
  if (suspendTimer !== undefined) {
    clearTimeout(suspendTimer);
  }
  suspendTimer = setTimeout(() => {
    suspendTimer = undefined;
    if (sharedCtx !== undefined && sharedCtx.state === 'running') {
      void sharedCtx.suspend().catch(() => undefined);
    }
  }, delayMs);
}

function getContext(): AudioContext | undefined {
  if (typeof AudioContext === 'undefined') return undefined;
  if (sharedCtx === undefined || sharedCtx.state === 'closed') {
    sharedCtx = new AudioContext();
  }
  if (sharedCtx.state === 'suspended') {
    void sharedCtx.resume().catch(() => undefined);
  }
  return sharedCtx;
}

function playTone(
  ctx: AudioContext,
  freq: number,
  startOffsetSec: number,
  durationSec: number,
  peakGain: number,
): void {
  const now = ctx.currentTime + startOffsetSec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(freq, now);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(peakGain, now + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + durationSec + 0.01);
  // Suspend the chime AudioContext shortly after playback so no idle audio stream stays active.
  scheduleContextSuspend(Math.ceil((startOffsetSec + durationSec) * 1000) + 250);
}

function playSynthWakeFallback(): void {
  const ctx = getContext();
  if (ctx === undefined) return;
  playTone(ctx, 523.25, 0, 0.14, 0.09); // C5
  playTone(ctx, 659.25, 0.08, 0.18, 0.08); // E5
}

/** Preloads all 3 WAV listening chimes so wake-word playback is instantaneous. */
export function preloadListeningChimes(): void {
  if (typeof Audio === 'undefined') return;
  for (const src of LISTENING_CHIME_FILES) {
    if (!preloadedChimes.has(src)) {
      const audio = new Audio(src);
      audio.preload = 'auto';
      audio.volume = 0.72;
      preloadedChimes.set(src, audio);
    }
  }
}

/** Plays one of the 3 bundled listening chimes at random when Granola starts listening. */
export function playWakeChime(): string {
  const chosen = pickRandomChime(LISTENING_CHIME_FILES, { lastPicked: lastWakeChime });
  lastWakeChime = chosen;

  if (typeof Audio === 'undefined') {
    playSynthWakeFallback();
    return chosen;
  }

  try {
    if (activeWakeAudio !== undefined) {
      activeWakeAudio.pause();
      activeWakeAudio.currentTime = 0;
    }

    let audio = preloadedChimes.get(chosen);
    if (audio === undefined) {
      audio = new Audio(chosen);
      audio.preload = 'auto';
      audio.volume = 0.72;
      preloadedChimes.set(chosen, audio);
    }

    audio.currentTime = 0;
    audio.volume = 0.72;
    activeWakeAudio = audio;

    const playback = audio.play();
    if (playback !== undefined && typeof playback.catch === 'function') {
      void playback.catch(() => {
        playSynthWakeFallback();
      });
    }
  } catch {
    playSynthWakeFallback();
  }

  return chosen;
}

/** Soft descending tone when a live duplex session closes. */
export function playCloseChime(): void {
  const ctx = getContext();
  if (ctx === undefined) return;
  playTone(ctx, 493.88, 0, 0.12, 0.06); // B4
  playTone(ctx, 392.0, 0.07, 0.16, 0.05); // G4
}

/** Subtle tick for mute toggle. */
export function playTickChime(muted: boolean): void {
  const ctx = getContext();
  if (ctx === undefined) return;
  playTone(ctx, muted ? 330 : 440, 0, 0.07, 0.045);
}

/** Pleasant three-note chime when a local countdown timer finishes. */
export function playTimerDoneChime(): void {
  const ctx = getContext();
  if (ctx === undefined) return;
  playTone(ctx, 587.33, 0, 0.16, 0.11); // D5
  playTone(ctx, 739.99, 0.14, 0.16, 0.11); // F#5
  playTone(ctx, 880.0, 0.28, 0.34, 0.12); // A5
}
