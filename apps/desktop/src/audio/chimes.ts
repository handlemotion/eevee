/**
 * Synthesized tactile feedback chimes via Web Audio API.
 * Zero external audio assets; soft envelope with low gain so it never clips
 * or bleeds harshly into the open mic.
 */

let sharedCtx: AudioContext | undefined;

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
}

/** Crisp, gentle two-note rising chime when "Hey Granola" wakes up. */
export function playWakeChime(): void {
  const ctx = getContext();
  if (ctx === undefined) return;
  playTone(ctx, 523.25, 0, 0.14, 0.09); // C5
  playTone(ctx, 659.25, 0.08, 0.18, 0.08); // E5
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
