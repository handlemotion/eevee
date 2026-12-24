import { TYPING_DOTS } from '@eevee/shared';
import type { CSSProperties } from 'react';

/** Three dots hopping in a cascade while Eevee writes. */
export function TypingDots() {
  return (
    <div className="flex h-5 items-center justify-center" style={{ gap: TYPING_DOTS.gap }} role="status" aria-label="Eevee is typing">
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="eevee-typing-dot rounded-full bg-[var(--muted)]"
          style={
            {
              width: TYPING_DOTS.size,
              height: TYPING_DOTS.size,
              opacity: TYPING_DOTS.restOpacity,
              animationDuration: `${TYPING_DOTS.durationMs}ms`,
              animationDelay: `${i * TYPING_DOTS.staggerMs}ms`,
              '--dot-lift': `${-TYPING_DOTS.lift}px`,
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
}
