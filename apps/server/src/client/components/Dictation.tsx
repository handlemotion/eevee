// Dictation UI components matching handlemotion/dorks:
// - DictationBar: round X (cancel, Esc), live scrolling canvas Waveform, round filled Check (accept, Enter)
// - Waveform: 3px rounded bars with 2px gaps, 60ms sample cadence, silence dots at 0.3 alpha, LevelMeter for reduced motion
// - DictationNotice: dismissible alert line below the composer when dictation fails or hits its time limit
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Dictation } from '../lib/dictation/useDictation.js';

const REDUCED = '(prefers-reduced-motion: reduce)';
const subscribeReduced = (notify: () => void) => {
  const query = window.matchMedia(REDUCED);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
const useReducedMotion = () =>
  useSyncExternalStore(
    subscribeReduced,
    () => (typeof window !== 'undefined' ? window.matchMedia(REDUCED).matches : false),
    () => false,
  );

/** One bar every 5px: a 3px bar and a 2px gap. */
const STEP = 5;
const BAR = 3;
/** A new bar every 60ms (~9 seconds across a 720px composer). */
const SAMPLE_MS = 60;
/** Below this threshold counts as silence and is drawn as a dot. */
const SILENT = 0.12;

export function DictationBar({
  dictation,
  className = '',
}: {
  dictation: Dictation;
  className?: string;
}) {
  const finishing = dictation.phase === 'finishing';

  return (
    <div
      role="group"
      aria-label="Dictation"
      data-testid="dictation-bar"
      data-phase={dictation.phase}
      className={`flex w-full items-center gap-3 ${className}`}
    >
      <button
        type="button"
        onClick={dictation.cancel}
        title="Cancel dictation (Esc)"
        aria-label="Cancel dictation"
        className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-[var(--row-hover)] text-[var(--muted)] transition-colors hover:bg-[var(--btn-bg)] hover:text-[var(--ink)] sm:h-7 sm:w-7"
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>

      <Waveform level={dictation.level} />

      <button
        type="button"
        disabled={finishing}
        onClick={dictation.accept}
        title="Accept dictation (Enter)"
        aria-label="Accept dictation"
        className="inline-flex h-8 min-w-[38px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-[var(--send-bg)] px-2.5 text-[var(--send-fg)] transition-[background-color,transform] duration-150 hover:enabled:bg-[var(--send-hover)] active:enabled:scale-[0.96] disabled:cursor-default disabled:opacity-100 sm:h-7 sm:min-w-[36px]"
      >
        {finishing ? (
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            className="animate-spin"
            aria-hidden="true"
          >
            <path d="M21 12a9 9 0 1 1-6.219-8.56" />
          </svg>
        ) : (
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="20 6 9 17 4 12" />
          </svg>
        )}
      </button>

      <span className="sr-only" role="status">
        {dictation.phase === 'starting'
          ? 'Starting dictation'
          : finishing
            ? 'Finishing dictation'
            : 'Listening'}
      </span>
    </div>
  );
}

export function DictationNotice({
  dictation,
  className = '',
}: {
  dictation: Dictation;
  className?: string;
}) {
  if (!dictation.notice) return null;

  return (
    <p
      role="alert"
      data-testid="dictation-notice"
      className={`flex items-start gap-2 text-[12.5px] leading-[18px] text-[var(--muted)] ${className}`}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="mt-[2px] shrink-0"
      >
        <line x1="2" y1="2" x2="22" y2="22" />
        <path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" />
        <path d="M5 10v2a7 7 0 0 0 12 5" />
        <path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
        <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
        <line x1="12" y1="19" x2="12" y2="22" />
      </svg>
      <span className="min-w-0 flex-1 text-pretty">{dictation.notice}</span>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={dictation.dismissNotice}
        className="-m-1 inline-flex cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-1 text-[var(--muted)] hover:text-[var(--ink)]"
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </p>
  );
}

/**
 * Live scrolling waveform across the available width: newest moment at the right edge,
 * older moments scrolling left, rounded bars scaled to loudness and dots for silence.
 * Drawn on a 2D canvas in `var(--ink)` so nothing re-renders while it runs.
 */
export function Waveform({ level }: { level: () => number }) {
  const reduced = useReducedMotion();
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext('2d');
    if (reduced || !el || !ctx) return;

    const history: number[] = [];
    let frame = 0;
    let last = 0;

    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      if (now - last < SAMPLE_MS) return;
      last = now;
      const { width, height } = el.getBoundingClientRect();
      if (width <= 0 || height <= 0) return;
      const ratio = window.devicePixelRatio || 1;
      const targetW = Math.round(width * ratio);
      const targetH = Math.round(height * ratio);
      if (el.width !== targetW || el.height !== targetH) {
        el.width = targetW;
        el.height = targetH;
      }
      const bars = Math.max(1, Math.floor(width / STEP));
      history.push(level());
      if (history.length > bars) history.splice(0, history.length - bars);

      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = getComputedStyle(el).color;
      const mid = height / 2;

      for (let i = 0; i < bars; i++) {
        const value = history[history.length - 1 - i] ?? 0;
        const x = width - (i + 1) * STEP + (STEP - BAR) / 2;
        if (value < SILENT) {
          ctx.globalAlpha = 0.3;
          ctx.beginPath();
          ctx.arc(x + BAR / 2, mid, 1, 0, Math.PI * 2);
          ctx.fill();
          continue;
        }
        const tall = Math.max(4, value * (height - 2));
        ctx.globalAlpha = 0.9;
        ctx.beginPath();
        ctx.roundRect(x, mid - tall / 2, BAR, tall, BAR / 2);
        ctx.fill();
      }
    };

    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [level, reduced]);

  if (reduced) return <LevelMeter level={level} />;
  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      data-testid="dictation-waveform"
      className="h-7 min-w-0 flex-1 text-[var(--ink)]"
    />
  );
}

function LevelMeter({ level }: { level: () => number }) {
  const [value, setValue] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setValue(Math.round(level() * 10) / 10), 250);
    return () => clearInterval(timer);
  }, [level]);
  return (
    <div
      role="meter"
      aria-label="Microphone level"
      aria-valuemin={0}
      aria-valuemax={1}
      aria-valuenow={value}
      data-testid="dictation-meter"
      className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--row-hover)]"
    >
      <div
        className="h-full rounded-full bg-[var(--ink)] opacity-70"
        style={{ width: `${value * 100}%` }}
      />
    </div>
  );
}
