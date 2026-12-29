import {
  PULL_TO_REFRESH,
  pullIndicatorTransform,
  pullProgress,
  pullRubberband,
  type PullRefreshPhase,
} from '@eevee/shared';
import { useEffect, useId, useRef, type RefObject } from 'react';

const {
  threshold: THRESHOLD,
  holdOffset: HOLD_OFFSET,
  maxPull: MAX_PULL,
  ringSize: RING_SIZE,
  ringStroke: RING_STROKE,
  armPulseScale: ARM_PULSE_SCALE,
  spinnerArcFraction: SPINNER_ARC,
  minHoldMs: MIN_HOLD_MS,
  settleSpring: SETTLE_SPRING,
  ringAmber: RING_AMBER,
  ringCyan: RING_CYAN,
} = PULL_TO_REFRESH;

const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const RUBBER_C = PULL_TO_REFRESH.rubberbandFactor;
/** How long the scroll container must sit at `scrollTop === 0` before trackpad wheel pull arms. */
const WHEEL_TOP_SETTLE_MS = 180;
/** Idle timeout after the last wheel tick before releasing into the spring. */
const WHEEL_RELEASE_MS = 140;

/** Invert `pullRubberband` so interrupting a spring mid-flight continues from the exact on-screen pixel. */
export function invertPullRubberband(visualY: number, maxPull = MAX_PULL): number {
  if (visualY <= 0 || maxPull <= 0) return 0;
  const clamped = Math.min(visualY, maxPull * 0.96);
  return (clamped * maxPull) / (RUBBER_C * (maxPull - clamped));
}

export interface PullIndicatorHandles {
  root: HTMLDivElement | null;
  inner: HTMLDivElement | null;
  aura: HTMLDivElement | null;
  ringWrap: HTMLDivElement | null;
  arc: SVGCircleElement | null;
  orbWrap: HTMLDivElement | null;
}

export interface UsePullToRefreshOptions {
  scrollRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  /** Optional centered header mark (e.g. Chat top-center orb) that gently yields while pulling. */
  headerOrbRef?: RefObject<HTMLElement | null>;
  onRefresh: () => Promise<void> | void;
  enabled?: boolean;
}

/**
 * Interruptible spring-driven pull-to-refresh for web & desktop scroll containers.
 * - Zero per-frame React re-renders: animates DOM transforms and SVG dashoffset directly in rAF.
 * - Carries finger velocity into an Apple-style damped spring on release.
 * - Supports mid-pull cancel, mid-exit re-grab, and immediate yield when scrolling into content.
 * - Works with both touch (mobile web / PWA / touchscreen) and deliberate trackpad pull at top.
 */
export function usePullToRefresh({
  scrollRef,
  contentRef,
  headerOrbRef,
  onRefresh,
  enabled = true,
}: UsePullToRefreshOptions) {
  const indicatorRef = useRef<PullIndicatorHandles>({
    root: null,
    inner: null,
    aura: null,
    ringWrap: null,
    arc: null,
    orbWrap: null,
  });
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl || !enabled) return;

    const prefersReduced = () =>
      typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    let phase: PullRefreshPhase = 'idle';
    let pullY = 0;
    let velocityY = 0;
    let targetY = 0;
    let springDurationMs: number = SETTLE_SPRING.durationMs;
    let springDampingRatio: number = SETTLE_SPRING.dampingRatio;
    let springActive = false;

    let armed = false;
    let refreshPending = false;
    let refreshGen = 0;
    let holdTimer: number | null = null;

    // Smooth arc fraction & tactile arm-pulse animation state (all rAF-driven, zero React state).
    let displayArc = 0;
    let arcAnimFrom = 0;
    let arcAnimTo = 0;
    let arcAnimStart = 0;
    let arcAnimDuration = 0;

    let pulseScale = 1;
    let pulseStart = 0;

    // Touch gesture tracking
    let touchActive = false;
    let touchPulling = false;
    let touchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let startRawOffset = 0;
    let lastTouchY = 0;
    let lastTouchTime = 0;
    let touchVelocityY = 0;

    // Deliberate desktop trackpad overscroll tracking
    let atTopSince = scrollEl.scrollTop <= 0 ? performance.now() : 0;
    let wheelPulling = false;
    let wheelRaw = 0;
    let wheelReleaseTimer: number | null = null;

    let rafId = 0;
    let lastFrameTime = 0;

    const setPhase = (next: PullRefreshPhase) => {
      if (phase === next) return;
      phase = next;
      const h = indicatorRef.current;
      if (h.root) h.root.dataset.pullPhase = next;
      if (h.ringWrap) h.ringWrap.classList.toggle('eevee-ptr-ring-spinning', next === 'refreshing');
      if (h.orbWrap) h.orbWrap.classList.toggle('eevee-ptr-orb-refreshing', next === 'refreshing');
    };

    const startArcMorph = (to: number, durationMs: number) => {
      arcAnimFrom = displayArc;
      arcAnimTo = to;
      arcAnimStart = performance.now();
      arcAnimDuration = durationMs;
    };

    const triggerArmPulse = () => {
      if (prefersReduced()) return;
      pulseStart = performance.now();
    };

    const paint = (now: number) => {
      const reduced = prefersReduced();
      const contentEl = contentRef.current;
      if (contentEl) {
        contentEl.style.transform = !reduced && pullY > 0.25 ? `translate3d(0, ${pullY.toFixed(2)}px, 0)` : '';
      }

      // Update arc morph
      if (arcAnimDuration > 0) {
        const t = Math.min(1, (now - arcAnimStart) / arcAnimDuration);
        const eased = 1 - Math.pow(1 - t, 3);
        displayArc = arcAnimFrom + (arcAnimTo - arcAnimFrom) * eased;
        if (t >= 1) arcAnimDuration = 0;
      }

      // Update arm micro-pulse (1 -> 1.06 -> 1 over 280ms)
      if (pulseStart > 0) {
        const dt = now - pulseStart;
        if (dt >= 280) {
          pulseScale = 1;
          pulseStart = 0;
        } else if (dt < 100) {
          const t = dt / 100;
          const eased = 1 - Math.pow(1 - t, 3);
          pulseScale = 1 + (ARM_PULSE_SCALE - 1) * eased;
        } else {
          const t = (dt - 100) / 180;
          const eased = 1 - Math.pow(1 - t, 3);
          pulseScale = ARM_PULSE_SCALE - (ARM_PULSE_SCALE - 1) * eased;
        }
      }

      const tf = pullIndicatorTransform(pullY, phase, reduced);
      const effectiveArc =
        phase === 'pulling'
          ? tf.arcFraction
          : phase === 'refreshing'
            ? arcAnimDuration > 0
              ? displayArc
              : SPINNER_ARC
            : phase === 'exiting'
              ? tf.arcFraction
              : 0;
      if (phase === 'pulling') displayArc = effectiveArc;

      const h = indicatorRef.current;
      if (h.inner) {
        const s = tf.scale * pulseScale;
        h.inner.style.opacity = tf.opacity.toFixed(3);
        h.inner.style.transform = `translate3d(0, ${tf.translateY.toFixed(2)}px, 0) scale(${s.toFixed(4)})`;
      }
      if (h.orbWrap) {
        h.orbWrap.style.transform = tf.rotateDeg !== 0 ? `rotate(${tf.rotateDeg.toFixed(2)}deg)` : '';
      }
      if (h.arc) {
        const clamped = Math.max(0, Math.min(1, effectiveArc));
        h.arc.style.strokeDashoffset = (RING_CIRCUMFERENCE * (1 - clamped)).toFixed(2);
      }
      if (h.aura) {
        const auraOpacity =
          phase === 'refreshing'
            ? 0.34
            : phase === 'pulling'
              ? armed
                ? 0.38
                : pullProgress(pullY) * 0.14
              : 0;
        h.aura.style.opacity = auraOpacity.toFixed(3);
      }
      if (headerOrbRef?.current) {
        // Gracefully hand off from the centered chat header orb to the pull-to-refresh mark.
        const dim = phase === 'idle' ? 1 : Math.max(0, 1 - tf.opacity * 1.35);
        headerOrbRef.current.style.opacity = dim >= 0.995 ? '' : dim.toFixed(3);
      }
    };

    const ensureLoop = () => {
      if (rafId) return;
      lastFrameTime = performance.now();
      const step = (now: number) => {
        rafId = 0;
        const dt = Math.min(0.032, Math.max(0.001, (now - lastFrameTime) / 1000));
        lastFrameTime = now;

        if (springActive) {
          const omega = (2 * Math.PI) / (springDurationMs / 1000);
          const stiffness = omega * omega;
          const damping = 2 * springDampingRatio * omega;
          const disp = pullY - targetY;
          const accel = -stiffness * disp - damping * velocityY;
          velocityY += accel * dt;
          pullY += velocityY * dt;

          // Prevent overshooting below 0 when collapsing closed.
          if (targetY === 0 && pullY < 0) {
            pullY = 0;
            velocityY = 0;
          }

          if (Math.abs(pullY - targetY) < 0.35 && Math.abs(velocityY) < 6) {
            pullY = targetY;
            velocityY = 0;
            springActive = false;
            if (targetY === 0 && (phase === 'exiting' || phase === 'pulling')) {
              armed = false;
              displayArc = 0;
              setPhase('idle');
            }
          }
        }

        paint(now);

        if (springActive || arcAnimDuration > 0 || pulseStart > 0) {
          rafId = window.requestAnimationFrame(step);
        }
      };
      rafId = window.requestAnimationFrame(step);
    };

    const springTo = (
      nextTarget: number,
      initialVelocity = velocityY,
      durationMs: number = SETTLE_SPRING.durationMs,
      dampingRatio: number = SETTLE_SPRING.dampingRatio,
    ) => {
      targetY = nextTarget;
      velocityY = initialVelocity;
      springDurationMs = durationMs;
      springDampingRatio = dampingRatio;
      springActive = true;
      ensureLoop();
    };

    const finishRefresh = (expectedGen: number) => {
      if (expectedGen !== refreshGen) return;
      refreshPending = false;
      if (touchPulling || wheelPulling) return;
      if (phase !== 'refreshing') return;
      setPhase('exiting');
      springTo(0, 0, 260, 1);
    };

    const commitRefresh = (releaseVelocity = 0) => {
      setPhase('refreshing');
      armed = false;
      refreshPending = true;
      startArcMorph(SPINNER_ARC, 220);
      springTo(HOLD_OFFSET, releaseVelocity, SETTLE_SPRING.durationMs, SETTLE_SPRING.dampingRatio);

      const gen = ++refreshGen;
      const startedAt = performance.now();
      const done = () => {
        const wait = Math.max(0, MIN_HOLD_MS - (performance.now() - startedAt));
        if (wait > 0) {
          if (holdTimer !== null) window.clearTimeout(holdTimer);
          holdTimer = window.setTimeout(() => {
            holdTimer = null;
            finishRefresh(gen);
          }, wait);
        } else {
          finishRefresh(gen);
        }
      };
      Promise.resolve()
        .then(() => onRefreshRef.current())
        .catch(() => undefined)
        .finally(done);
    };

    const releasePull = (releaseVelocity = 0) => {
      if (phase === 'pulling') {
        if (armed || pullY >= THRESHOLD) {
          commitRefresh(releaseVelocity);
        } else {
          armed = false;
          setPhase(pullY > 0.5 ? 'exiting' : 'idle');
          springTo(0, releaseVelocity, 280, 1);
        }
      } else if (phase === 'refreshing') {
        if (!refreshPending) {
          setPhase('exiting');
          springTo(0, releaseVelocity, 260, 1);
        } else {
          springTo(HOLD_OFFSET, releaseVelocity, SETTLE_SPRING.durationMs, SETTLE_SPRING.dampingRatio);
        }
      }
    };

    const updatePullFromRaw = (raw: number) => {
      const nextY = pullRubberband(raw, MAX_PULL);
      pullY = nextY;
      if (phase === 'pulling') {
        const nowArmed = nextY >= THRESHOLD;
        if (nowArmed !== armed) {
          armed = nowArmed;
          if (nowArmed) triggerArmPulse();
        }
      }
      paint(performance.now());
      if (pulseStart > 0) ensureLoop();
    };

    const onScroll = () => {
      const top = scrollEl.scrollTop;
      if (top <= 0) {
        if (atTopSince === 0) atTopSince = performance.now();
      } else {
        atTopSince = 0;
        // User scrolled down into content: yield any held refresh indicator immediately.
        if ((phase === 'refreshing' || phase === 'exiting') && pullY > 0.5) {
          setPhase('exiting');
          springTo(0, 0, 220, 1);
        }
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        touchActive = false;
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest('[role="dialog"], [data-ptr-ignore]')) return;

      const t = e.touches[0]!;
      touchActive = true;
      touchPulling = false;
      touchId = t.identifier;
      startX = t.clientX;
      startY = t.clientY;
      lastTouchY = t.clientY;
      lastTouchTime = performance.now();
      touchVelocityY = 0;

      // Interrupt an in-flight spring right where the eye sees it.
      if (pullY > 0.5 && scrollEl.scrollTop <= 0) {
        springActive = false;
        startRawOffset = invertPullRubberband(pullY, MAX_PULL);
        if (phase === 'exiting') setPhase('pulling');
      } else {
        startRawOffset = 0;
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!touchActive) return;
      const t = Array.from(e.touches).find((item) => item.identifier === touchId);
      if (!t) return;

      const now = performance.now();
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      const dt = Math.max(4, now - lastTouchTime);
      const instVel = ((t.clientY - lastTouchY) / dt) * 1000;
      touchVelocityY = touchVelocityY * 0.4 + instVel * 0.6;
      lastTouchY = t.clientY;
      lastTouchTime = now;

      if (!touchPulling) {
        // Require downward vertical intent when sitting at the top of the scroll view.
        if (scrollEl.scrollTop > 0) {
          touchActive = false;
          return;
        }
        if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 8) {
          touchActive = false;
          return;
        }
        if (dy > 4 || (startRawOffset > 0 && Math.abs(dy) > 4)) {
          touchPulling = true;
          springActive = false;
          if (phase === 'idle' || phase === 'exiting') setPhase('pulling');
        } else if (dy < -6) {
          // User is scrolling down into content; release any held space immediately.
          touchActive = false;
          if (pullY > 0.5) {
            setPhase('exiting');
            springTo(0, 0, 220, 1);
          }
          return;
        } else {
          return;
        }
      }

      const raw = startRawOffset + dy;
      if (raw <= 0) {
        // Dragged back to top: hand back cleanly to native scroll.
        touchPulling = false;
        pullY = 0;
        armed = false;
        setPhase('idle');
        paint(now);
        return;
      }

      if (e.cancelable) e.preventDefault();
      updatePullFromRaw(raw);
    };

    const onTouchEnd = () => {
      if (!touchActive && !touchPulling) return;
      const wasPulling = touchPulling;
      touchActive = false;
      touchPulling = false;
      touchId = null;
      if (wasPulling) {
        releasePull(Math.max(-900, Math.min(900, touchVelocityY * 0.35)));
      }
    };

    const onWheel = (e: WheelEvent) => {
      // Ignore browser pinch-zoom or horizontal trackpad pans.
      if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const now = performance.now();

      if (scrollEl.scrollTop > 0) {
        atTopSince = 0;
        if (wheelPulling) {
          wheelPulling = false;
          wheelRaw = 0;
          if (wheelReleaseTimer !== null) {
            window.clearTimeout(wheelReleaseTimer);
            wheelReleaseTimer = null;
          }
          setPhase('exiting');
          springTo(0, 0, 220, 1);
        }
        return;
      }

      if (atTopSince === 0) atTopSince = now;

      // Pulling up past top on trackpad (`deltaY < 0`) after settling at the top edge.
      if (e.deltaY < 0) {
        if (!wheelPulling && now - atTopSince < WHEEL_TOP_SETTLE_MS && pullY <= 0.5) {
          return;
        }
        if (!wheelPulling) {
          wheelPulling = true;
          springActive = false;
          wheelRaw = invertPullRubberband(pullY, MAX_PULL);
          if (phase === 'idle' || phase === 'exiting') setPhase('pulling');
        }
        wheelRaw = Math.max(0, wheelRaw + Math.min(48, -e.deltaY * 0.65));
        updatePullFromRaw(wheelRaw);
        if (wheelReleaseTimer !== null) window.clearTimeout(wheelReleaseTimer);
        wheelReleaseTimer = window.setTimeout(() => {
          wheelReleaseTimer = null;
          wheelPulling = false;
          wheelRaw = 0;
          releasePull(0);
        }, WHEEL_RELEASE_MS);
      } else if (e.deltaY > 0 && (wheelPulling || pullY > 0.5)) {
        // Scrolling back down immediately interrupts and collapses the indicator.
        if (wheelPulling) {
          wheelRaw = Math.max(0, wheelRaw - e.deltaY * 0.9);
          if (wheelRaw <= 0) {
            wheelPulling = false;
            if (wheelReleaseTimer !== null) {
              window.clearTimeout(wheelReleaseTimer);
              wheelReleaseTimer = null;
            }
            armed = false;
            setPhase('exiting');
            springTo(0, 0, 220, 1);
          } else {
            updatePullFromRaw(wheelRaw);
          }
        } else if (pullY > 0.5) {
          setPhase('exiting');
          springTo(0, 0, 220, 1);
        }
      }
    };

    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    scrollEl.addEventListener('touchstart', onTouchStart, { passive: true });
    scrollEl.addEventListener('touchmove', onTouchMove, { passive: false });
    scrollEl.addEventListener('touchend', onTouchEnd, { passive: true });
    scrollEl.addEventListener('touchcancel', onTouchEnd, { passive: true });
    scrollEl.addEventListener('wheel', onWheel, { passive: true });

    paint(performance.now());

    return () => {
      scrollEl.removeEventListener('scroll', onScroll);
      scrollEl.removeEventListener('touchstart', onTouchStart);
      scrollEl.removeEventListener('touchmove', onTouchMove);
      scrollEl.removeEventListener('touchend', onTouchEnd);
      scrollEl.removeEventListener('touchcancel', onTouchEnd);
      scrollEl.removeEventListener('wheel', onWheel);
      if (rafId) window.cancelAnimationFrame(rafId);
      if (holdTimer !== null) window.clearTimeout(holdTimer);
      if (wheelReleaseTimer !== null) window.clearTimeout(wheelReleaseTimer);
      if (contentRef.current) contentRef.current.style.transform = '';
      if (headerOrbRef?.current) headerOrbRef.current.style.opacity = '';
    };
  }, [contentRef, enabled, headerOrbRef, scrollRef]);

  return { indicatorRef };
}

/**
 * Eevee's on-brand pull-to-refresh mark for web & desktop: the speech orb centered inside a
 * whisper-thin amber-to-cyan orbital progress ring. Driven directly via refs for 120fps motion.
 */
export function PullRefreshIndicator({
  handlesRef,
  topOffset = 12,
  className = '',
}: {
  handlesRef: RefObject<PullIndicatorHandles>;
  topOffset?: number;
  className?: string;
}) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');

  return (
    <div
      ref={(el) => {
        handlesRef.current.root = el;
      }}
      data-pull-phase="idle"
      aria-hidden="true"
      className={`pointer-events-none absolute inset-x-0 z-[7] flex justify-center select-none ${className}`}
      style={{ top: topOffset }}
    >
      <div
        ref={(el) => {
          handlesRef.current.inner = el;
        }}
        className="relative flex items-center justify-center will-change-transform"
        style={{
          width: RING_SIZE,
          height: RING_SIZE,
          opacity: 0,
          transform: `translate3d(0, 0, 0) scale(${PULL_TO_REFRESH.startScale})`,
        }}
      >
        {/* Subtle static ambient aura whose opacity blooms on arming and refresh */}
        <div
          ref={(el) => {
            handlesRef.current.aura = el;
          }}
          className="eevee-ptr-aura pointer-events-none absolute rounded-full"
          style={{
            width: RING_SIZE + 8,
            height: RING_SIZE + 8,
            opacity: 0,
          }}
        />

        {/* Whisper-thin amber-to-cyan orbital progress ring */}
        <div
          ref={(el) => {
            handlesRef.current.ringWrap = el;
          }}
          className="pointer-events-none absolute inset-0"
        >
          <svg
            width={RING_SIZE}
            height={RING_SIZE}
            viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
            className="block -rotate-90"
          >
            <defs>
              <linearGradient id={`${id}-ptr-ring`} x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor={RING_AMBER} />
                <stop offset="55%" stopColor={RING_CYAN} />
                <stop offset="100%" stopColor={RING_AMBER} />
              </linearGradient>
            </defs>
            <circle
              cx={RING_SIZE / 2}
              cy={RING_SIZE / 2}
              r={RING_RADIUS}
              fill="none"
              stroke="var(--ptr-track)"
              strokeWidth={RING_STROKE}
            />
            <circle
              ref={(el) => {
                handlesRef.current.arc = el;
              }}
              cx={RING_SIZE / 2}
              cy={RING_SIZE / 2}
              r={RING_RADIUS}
              fill="none"
              stroke={`url(#${id}-ptr-ring)`}
              strokeWidth={RING_STROKE}
              strokeLinecap="round"
              strokeDasharray={`${RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`}
              strokeDashoffset={RING_CIRCUMFERENCE}
            />
          </svg>
        </div>

        {/* Eevee's signature two-tone speech orb logo mark */}
        <div
          ref={(el) => {
            handlesRef.current.orbWrap = el;
          }}
          className="relative flex items-center justify-center"
        >
          <div className="orb orb-ptr select-none pointer-events-none">
            <div className="orb-orange" />
            <div className="orb-cyan" />
            <div className="orb-rim-inner" />
            <div className="orb-rim-outer" />
          </div>
        </div>
      </div>
    </div>
  );
}
