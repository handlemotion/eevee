import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';

/** Canonical width shared by all inline chat cards: the chat's full width on phones, 380px on larger screens. */
export const CHAT_CARD_WIDTH_CLASS = 'w-full max-w-[440px] sm:max-w-[380px]';

/** Canonical surface shared by all inline chat cards (matches the canvas fill and bubble radius). */
export const CHAT_CARD_SURFACE_CLASS =
  'rounded-[24px] border border-[var(--card-border)] bg-[var(--canvas-bg)]';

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
const SETTLE_POS = 0.6;
const SETTLE_VEL = 0.8;
const OPEN_SCALE = 100;

/** Whole device pixels: fractional heights make a bottom-pinned chat jitter as its scroll offset rounds. */
function snapHeight(px: number): number {
  const dpr = window.devicePixelRatio || 1;
  return Math.max(0, Math.round(px * dpr) / dpr);
}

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
  /**
   * Open state of a morphing surface. Its 0..1 progress rides the same spring as the size and is
   * published as the `--open` CSS variable, so overlay parts move in lockstep with the box.
   */
  open?: boolean;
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
  open = false,
  spring,
  overlay,
  onSettled,
  children,
}: SmoothResizeProps) {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;
  const openRef = useRef(open);
  openRef.current = open;

  const stiffness = spring?.stiffness ?? DEFAULT_STIFFNESS;
  const damping = spring?.damping ?? DEFAULT_DAMPING;

  const heightAxisRef = useRef<AxisState | null>(null);
  const widthAxisRef = useRef<AxisState | null>(null);
  /** 0..OPEN_SCALE, so the pixel settle thresholds also suit it. */
  const openAxisRef = useRef<AxisState | null>(null);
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
      if (animateWidth) {
        outer.style.width = '';
        outer.style.maxWidth = '';
      }
      outer.style.willChange = '';
    };

    /** Holds the outer box at the current spring values. */
    const applyFrame = () => {
      const hAxis = heightAxisRef.current;
      const wAxis = animateWidth ? widthAxisRef.current : null;
      const oAxis = openAxisRef.current;
      if (hAxis) outer.style.height = `${snapHeight(hAxis.current)}px`;
      if (wAxis) {
        outer.style.width = `${Math.max(0, wAxis.current)}px`;
        // The open and closed classes cap the width differently: neither may clip the morph.
        outer.style.maxWidth = 'none';
      }
      if (oAxis) outer.style.setProperty('--open', (oAxis.current / OPEN_SCALE).toFixed(4));
    };

    /** The width the box rests at, with its class's own width and max-width applied. */
    const measureRestingWidth = () => {
      const { width, maxWidth } = outer.style;
      outer.style.width = '';
      outer.style.maxWidth = '';
      const resting = outer.getBoundingClientRect().width;
      outer.style.width = width;
      outer.style.maxWidth = maxWidth;
      return resting;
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
      const oAxis = openAxisRef.current;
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
      let oDone = !oAxis;
      for (let i = 0; i < steps; i += 1) {
        hDone = stepSpring(hAxis, subDt, stiffness, damping);
        if (wAxis) wDone = stepSpring(wAxis, subDt, stiffness, damping);
        if (oAxis) oDone = stepSpring(oAxis, subDt, stiffness, damping);
      }

      applyFrame();

      if (hDone && wDone && oDone) {
        stopLoop();
        clearInline();
        onSettledRef.current?.();
      } else {
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    const syncTarget = () => {
      const idle = rafRef.current === null;
      // Hold the old height while measuring, so a shorter target cannot clamp the chat's scroll.
      if (idle && heightAxisRef.current) outer.style.height = `${snapHeight(heightAxisRef.current.current)}px`;
      const nextH = inner.getBoundingClientRect().height + getChrome().y;
      const nextW = animateWidth ? measureRestingWidth() : 0;
      const nextOpen = openRef.current ? OPEN_SCALE : 0;

      if (!heightAxisRef.current) {
        heightAxisRef.current = { current: nextH, target: nextH, velocity: 0 };
        if (animateWidth) {
          widthAxisRef.current = { current: nextW, target: nextW, velocity: 0 };
        }
        openAxisRef.current = { current: nextOpen, target: nextOpen, velocity: 0 };
        outer.style.setProperty('--open', String(nextOpen / OPEN_SCALE));
        return;
      }

      const hAxis = heightAxisRef.current;
      const wAxis = animateWidth ? widthAxisRef.current : null;
      const oAxis = openAxisRef.current;

      const hChanged = Math.abs(nextH - hAxis.target) >= 0.5;
      const wChanged = Boolean(wAxis && Math.abs(nextW - wAxis.target) >= 0.5);
      const oChanged = Boolean(oAxis && nextOpen !== oAxis.target);
      if (!hChanged && !wChanged && !oChanged) {
        if (idle) clearInline();
        return;
      }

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
        if (oAxis) {
          oAxis.current = nextOpen;
          oAxis.target = nextOpen;
          oAxis.velocity = 0;
        }
        applyFrame();
        clearInline();
        onSettledRef.current?.();
        return;
      }

      hAxis.target = nextH;
      if (wAxis) wAxis.target = nextW;
      if (oAxis) oAxis.target = nextOpen;

      // Immediately pin outer to current interpolated size before browser paints the new target.
      applyFrame();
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
