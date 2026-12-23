import { useEffect, useRef, type ReactNode } from 'react';

const RESIZE_MS = 280;
const RESIZE_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

/** Canonical width shared by all inline chat cards (MCP connect, secure input, paused task, confirmations). */
export const CHAT_CARD_WIDTH_CLASS = 'w-full max-w-[440px]';

/** Canonical surface shared by all inline chat cards (matches the canvas fill, no extra shade). */
export const CHAT_CARD_SURFACE_CLASS =
  'rounded-[16px] border border-[var(--card-border)] bg-[var(--canvas-bg)]';

/**
 * Smoothly animates vertical height changes of its content via ResizeObserver + Web Animations API,
 * so cards expanding/collapsing (e.g. submitting a secure input or opening token fields) never snap
 * and the surrounding chat thread resizes smoothly frame-by-frame.
 */
export function SmoothHeight({
  className = '',
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const lastHeightRef = useRef<number | null>(null);
  const animRef = useRef<Animation | null>(null);

  useEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner || typeof ResizeObserver === 'undefined') return;

    const getChromeY = () => {
      const cs = window.getComputedStyle(outer);
      return (
        (Number.parseFloat(cs.borderTopWidth) || 0) +
        (Number.parseFloat(cs.borderBottomWidth) || 0) +
        (Number.parseFloat(cs.paddingTop) || 0) +
        (Number.parseFloat(cs.paddingBottom) || 0)
      );
    };

    const ro = new ResizeObserver(() => {
      const nextHeight = inner.getBoundingClientRect().height + getChromeY();
      const prevMeasured = lastHeightRef.current;

      if (prevMeasured === null) {
        lastHeightRef.current = nextHeight;
        return;
      }

      if (Math.abs(nextHeight - prevMeasured) < 0.5) return;

      // Capture the current visual height (even mid-animation) before cancelling so reversals are seamless.
      const fromHeight = animRef.current ? outer.getBoundingClientRect().height : prevMeasured;
      lastHeightRef.current = nextHeight;

      if (animRef.current) {
        animRef.current.cancel();
        animRef.current = null;
      }

      if (
        typeof outer.animate !== 'function' ||
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
        Math.abs(nextHeight - fromHeight) < 1
      ) {
        return;
      }

      const anim = outer.animate(
        [{ height: `${fromHeight}px` }, { height: `${nextHeight}px` }],
        { duration: RESIZE_MS, easing: RESIZE_EASE },
      );
      animRef.current = anim;

      const release = () => {
        if (animRef.current === anim) {
          animRef.current = null;
        }
      };
      anim.onfinish = release;
      anim.oncancel = release;
    });

    ro.observe(inner);
    return () => {
      ro.disconnect();
      animRef.current?.cancel();
      animRef.current = null;
    };
  }, []);

  return (
    <div ref={outerRef} className={`overflow-hidden ${className}`}>
      <div ref={innerRef}>{children}</div>
    </div>
  );
}
