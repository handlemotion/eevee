import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';

/** Canonical width shared by all inline chat cards (MCP connect, secure input, paused task, confirmations). */
export const CHAT_CARD_WIDTH_CLASS = 'w-full max-w-[440px]';

/** Canonical surface shared by all inline chat cards (matches the canvas fill, no extra shade). */
export const CHAT_CARD_SURFACE_CLASS =
  'rounded-[16px] border border-[var(--card-border)] bg-[var(--canvas-bg)]';

export interface SpringConfig {
  /** Spring stiffness (higher = snappier). Default 220 for a silky, unhurried glide. */
  stiffness?: number;
  /** Spring damping (critically damped ~= 2 * sqrt(stiffness)). Default 29. */
  damping?: number;
}

interface AxisState {
  current: number;
  target: number;
  velocity: number;
}

const DEFAULT_STIFFNESS = 195;
const DEFAULT_DAMPING = 27;
const SETTLE_POS = 0.2;
const SETTLE_VEL = 0.2;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function stepSpring(axis: AxisState, dt: number, stiffness: number, damping: number): boolean {
  const displacement = axis.current - axis.target;
  const force = -stiffness * displacement - damping * axis.velocity;
  axis.velocity += force * dt;
  axis.current += axis.velocity * dt;

  if (Math.abs(axis.target - axis.current) <= SETTLE_POS && Math.abs(axis.velocity) <= SETTLE_VEL) {
    axis.current = axis.target;
    axis.velocity = 0;
    return true;
  }
  return false;
}

export interface SmoothResizeProps {
  className?: string;
  /** Also animate horizontal width in lockstep with height (useful when morphing pill <-> card). */
  animateWidth?: boolean;
  /** Optional spring tuning override. */
  spring?: SpringConfig;
  /**
   * Optional overlay rendered directly inside the live-resizing outer box (positioned against the
   * animating bounds rather than the full target inner size), ideal for bottom-pinned controls.
   */
  overlay?: ReactNode;
  /** Called when a spring resize animation finishes settling at its target dimensions. */
  onSettled?: () => void;
  children: ReactNode;
}

/**
 * Reusable, velocity-preserving spring resize container for chat cards and morphing surfaces.
 *
 * Measures inner content via ResizeObserver + layout effects, locks the outer container before
 * paint to prevent 1-frame pops, and drives a critically-damped spring on height (and optionally
 * width) so the card's own rounded frame and neighboring chat messages glide smoothly in lockstep.
 * Clears inline dimensions once settled so responsive layout stays native.
 */
export function SmoothResize({
  className = '',
  animateWidth = false,
  spring,
  overlay,
  onSettled,
  children,
}: SmoothResizeProps) {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;

  const stiffness = spring?.stiffness ?? DEFAULT_STIFFNESS;
  const damping = spring?.damping ?? DEFAULT_DAMPING;

  const heightAxisRef = useRef<AxisState | null>(null);
  const widthAxisRef = useRef<AxisState | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(0);

  const syncTargetRef = useRef<() => void>(() => {});

  useEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner || typeof ResizeObserver === 'undefined') return;

    const getChrome = () => {
      const cs = window.getComputedStyle(outer);
      return {
        x:
          (Number.parseFloat(cs.borderLeftWidth) || 0) +
          (Number.parseFloat(cs.borderRightWidth) || 0) +
          (Number.parseFloat(cs.paddingLeft) || 0) +
          (Number.parseFloat(cs.paddingRight) || 0),
        y:
          (Number.parseFloat(cs.borderTopWidth) || 0) +
          (Number.parseFloat(cs.borderBottomWidth) || 0) +
          (Number.parseFloat(cs.paddingTop) || 0) +
          (Number.parseFloat(cs.paddingBottom) || 0),
      };
    };

    const clearInline = () => {
      outer.style.height = '';
      if (animateWidth) outer.style.width = '';
      outer.style.willChange = '';
    };

    const stopLoop = () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameTimeRef.current = 0;
    };

    const tick = (now: number) => {
      const hAxis = heightAxisRef.current;
      const wAxis = animateWidth ? widthAxisRef.current : null;
      if (!hAxis) {
        stopLoop();
        clearInline();
        onSettledRef.current?.();
        return;
      }

      const rawDt = lastFrameTimeRef.current > 0 ? (now - lastFrameTimeRef.current) / 1000 : 1 / 60;
      lastFrameTimeRef.current = now;
      // Clamp dt so tab switches or frame stalls never explode the spring.
      const dt = Math.min(Math.max(rawDt, 1 / 240), 1 / 30);

      // Sub-step large frames for rock-solid spring stability.
      const steps = dt > 1 / 90 ? 2 : 1;
      const subDt = dt / steps;
      let hDone = false;
      let wDone = !wAxis;
      for (let i = 0; i < steps; i += 1) {
        hDone = stepSpring(hAxis, subDt, stiffness, damping);
        if (wAxis) wDone = stepSpring(wAxis, subDt, stiffness, damping);
      }

      outer.style.height = `${Math.max(0, hAxis.current)}px`;
      if (wAxis) {
        outer.style.width = `${Math.max(0, wAxis.current)}px`;
      }

      if (hDone && wDone) {
        stopLoop();
        clearInline();
        onSettledRef.current?.();
      } else {
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    const syncTarget = () => {
      const chrome = getChrome();
      const rect = inner.getBoundingClientRect();
      const nextH = rect.height + chrome.y;
      const nextW = rect.width + chrome.x;

      if (!heightAxisRef.current) {
        heightAxisRef.current = { current: nextH, target: nextH, velocity: 0 };
        if (animateWidth) {
          widthAxisRef.current = { current: nextW, target: nextW, velocity: 0 };
        }
        return;
      }

      const hAxis = heightAxisRef.current;
      const wAxis = animateWidth ? widthAxisRef.current : null;

      const hChanged = Math.abs(nextH - hAxis.target) >= 0.5;
      const wChanged = Boolean(wAxis && Math.abs(nextW - wAxis.target) >= 0.5);
      if (!hChanged && !wChanged) return;

      if (prefersReducedMotion()) {
        stopLoop();
        hAxis.current = nextH;
        hAxis.target = nextH;
        hAxis.velocity = 0;
        if (wAxis) {
          wAxis.current = nextW;
          wAxis.target = nextW;
          wAxis.velocity = 0;
        }
        clearInline();
        onSettledRef.current?.();
        return;
      }

      hAxis.target = nextH;
      if (wAxis) wAxis.target = nextW;

      // Immediately pin outer to current interpolated size before browser paints the new target.
      outer.style.height = `${Math.max(0, hAxis.current)}px`;
      if (wAxis) outer.style.width = `${Math.max(0, wAxis.current)}px`;
      outer.style.willChange = animateWidth ? 'height, width' : 'height';

      if (rafRef.current === null) {
        lastFrameTimeRef.current = performance.now();
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    syncTargetRef.current = syncTarget;

    const ro = new ResizeObserver(() => {
      syncTarget();
    });
    ro.observe(inner);

    return () => {
      ro.disconnect();
      stopLoop();
      clearInline();
      syncTargetRef.current = () => {};
    };
  }, [animateWidth, stiffness, damping]);

  // Synchronously lock dimensions right after React commits DOM changes so there is zero 1-frame flash.
  useLayoutEffect(() => {
    syncTargetRef.current();
  });

  return (
    <div ref={outerRef} className={`relative overflow-hidden ${className}`}>
      <div ref={innerRef} className={animateWidth ? 'w-max' : 'w-full'}>
        {children}
      </div>
      {overlay}
    </div>
  );
}
