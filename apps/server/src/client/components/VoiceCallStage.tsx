import {
  callChatOpacity,
  computeCallStageMetrics,
  rubberbandCallProgress,
  shouldExpandCallStage,
  VOICE_CALL_UI,
} from '@eevee/shared';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MiniOrb } from './MiniOrb.js';

const TOP_BOUNDARY_PX = 56;
const CLICK_SLOP_PX = 6;

export interface VoiceCallStageProps {
  active: boolean;
  live: boolean;
  muted: boolean;
  expanded: boolean;
  onExpandedChange: (next: boolean) => void;
  composerHeight: number;
  isMobileWeb: boolean;
  /** Scroll container holding the chat stream; translated up in lockstep with the orb. */
  chatViewportRef: React.RefObject<HTMLDivElement | null>;
  /** Chat column root used to measure available viewport height. */
  containerRef: React.RefObject<HTMLDivElement | null>;
}

interface DragSession {
  pointerId: number;
  startY: number;
  startProgress: number;
  wasExpanded: boolean;
  moved: boolean;
  lastY: number;
  lastTime: number;
  velocityY: number;
  fromOrb: boolean;
}

/**
 * Floating live voice orb above the composer, expandable to take over the screen as a large centered
 * orb when clicked or dragged upward, and collapsible back into the chat by scrolling up or dragging down.
 *
 * Uses direct GPU-composited `transform` and `opacity` writes during pointer drags so neither the
 * orb nor the chat thread re-renders per frame.
 */
export function VoiceCallStage({
  active,
  live,
  muted,
  expanded,
  onExpandedChange,
  composerHeight,
  isMobileWeb,
  chatViewportRef,
  containerRef,
}: VoiceCallStageProps) {
  const floatingSize = isMobileWeb ? VOICE_CALL_UI.floatingSize.phone : VOICE_CALL_UI.floatingSize.desktop;
  const expandedSize = isMobileWeb ? VOICE_CALL_UI.expandedSize.phone : VOICE_CALL_UI.expandedSize.desktop;
  const floatingGap = isMobileWeb ? VOICE_CALL_UI.floatingGap.phone : VOICE_CALL_UI.floatingGap.desktop;

  const [viewportHeight, setViewportHeight] = useState(() =>
    typeof window !== 'undefined' ? window.innerHeight : 800,
  );
  const [dragging, setDragging] = useState(false);

  const orbWrapRef = useRef<HTMLButtonElement | null>(null);
  const progressRef = useRef(expanded ? 1 : 0);
  const dragRef = useRef<DragSession | null>(null);
  const wheelLockRef = useRef(0);

  const getMetrics = useCallback(
    (vh = viewportHeight) =>
      computeCallStageMetrics({
        viewportHeight: vh,
        topBoundary: TOP_BOUNDARY_PX,
        composerTopFromBottom: composerHeight,
        floatingSize,
        expandedSize,
        floatingGap,
      }),
    [composerHeight, expandedSize, floatingGap, floatingSize, viewportHeight],
  );

  const isReducedMotion = () =>
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  const applyProgress = useCallback(
    (progress: number, animate: boolean) => {
      progressRef.current = progress;
      const reduced = isReducedMotion();
      const metrics = getMetrics();
      const orbEl = orbWrapRef.current;
      if (orbEl) {
        const centerY = metrics.floatingCenterY + progress * (metrics.expandedCenterY - metrics.floatingCenterY);
        const scale = Math.max(0.2, metrics.floatingScale + progress * (metrics.expandedScale - metrics.floatingScale));
        orbEl.style.transition = animate && !reduced ? 'transform 380ms var(--ease-drawer)' : 'none';
        orbEl.style.transform = `translate3d(0, ${-centerY}px, 0) scale(${scale})`;
      }

      const chatEl = chatViewportRef.current;
      if (chatEl) {
        const clamped = Math.min(1.14, Math.max(0, progress));
        if (clamped <= 0.001 && !animate) {
          chatEl.style.transition = '';
          chatEl.style.transform = '';
          chatEl.style.opacity = '';
        } else {
          const opacity = reduced ? Math.max(0, 1 - clamped) : callChatOpacity(clamped);
          chatEl.style.transition =
            animate && !reduced ? 'transform 380ms var(--ease-drawer), opacity 240ms var(--ease-out)' : 'none';
          chatEl.style.transform = reduced || clamped <= 0.001 ? '' : `translate3d(0, ${-clamped * metrics.stageHeight}px, 0)`;
          chatEl.style.opacity = clamped <= 0.001 ? '' : String(opacity);
        }
      }
    },
    [chatViewportRef, getMetrics],
  );

  // Measure the chat container height via ResizeObserver so centering stays exact on resize.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const h = Math.round(el.getBoundingClientRect().height);
      if (h > 0) setViewportHeight(h);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerRef]);

  // Keep DOM transforms synced whenever active / expanded / layout geometry changes (outside drag).
  useLayoutEffect(() => {
    if (dragRef.current) return;
    if (!active) {
      applyProgress(0, true);
      const timer = window.setTimeout(() => {
        const chatEl = chatViewportRef.current;
        if (chatEl && !dragRef.current && progressRef.current <= 0.001) {
          chatEl.style.transition = '';
          chatEl.style.transform = '';
          chatEl.style.opacity = '';
        }
      }, 400);
      return () => window.clearTimeout(timer);
    }
    applyProgress(expanded ? 1 : 0, true);
    return undefined;
  }, [active, expanded, composerHeight, viewportHeight, applyProgress, chatViewportRef]);

  // Clear inline chat transforms on unmount.
  useEffect(() => {
    return () => {
      const chatEl = chatViewportRef.current;
      if (chatEl) {
        chatEl.style.transition = '';
        chatEl.style.transform = '';
        chatEl.style.opacity = '';
      }
    };
  }, [chatViewportRef]);

  // Escape collapses the expanded full-screen orb back to chat.
  useEffect(() => {
    if (!active || !expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onExpandedChange(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, expanded, onExpandedChange]);

  const startDrag = (e: React.PointerEvent<HTMLElement>, fromOrb: boolean) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (!fromOrb && !expanded) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const now = performance.now();
    dragRef.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      startProgress: progressRef.current,
      wasExpanded: expanded,
      moved: false,
      lastY: e.clientY,
      lastTime: now,
      velocityY: 0,
      fromOrb,
    };
    setDragging(true);
  };

  const moveDrag = (e: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.abs(dy) >= CLICK_SLOP_PX) {
      drag.moved = true;
    }
    if (!drag.moved) return;

    const now = performance.now();
    const dt = Math.max(1, now - drag.lastTime);
    const instVel = ((e.clientY - drag.lastY) / dt) * 1000;
    drag.velocityY = drag.velocityY * 0.4 + instVel * 0.6;
    drag.lastY = e.clientY;
    drag.lastTime = now;

    const metrics = getMetrics();
    const raw = drag.startProgress - dy / metrics.travelY;
    applyProgress(rubberbandCallProgress(raw), false);
  };

  const endDrag = (e: React.PointerEvent<HTMLElement>, cancelled = false) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);

    if (cancelled) {
      applyProgress(drag.wasExpanded ? 1 : 0, true);
      return;
    }

    if (!drag.moved) {
      // Plain click/tap on the floating orb expands it into full screen.
      if (drag.fromOrb && !drag.wasExpanded) {
        applyProgress(1, true);
        onExpandedChange(true);
      } else {
        applyProgress(drag.wasExpanded ? 1 : 0, true);
      }
      return;
    }

    const metrics = getMetrics();
    const raw = drag.startProgress - (e.clientY - drag.startY) / metrics.travelY;
    const next = shouldExpandCallStage(raw, drag.velocityY, drag.wasExpanded);
    applyProgress(next ? 1 : 0, true);
    if (next !== drag.wasExpanded) {
      onExpandedChange(next);
    }
  };

  const handleStageWheel = (e: React.WheelEvent<HTMLElement>) => {
    if (!expanded) return;
    // Scrolling back up (negative deltaY) brings the chat right back into view.
    if (e.deltaY < -4) {
      const now = performance.now();
      if (now - wheelLockRef.current < 260) return;
      wheelLockRef.current = now;
      onExpandedChange(false);
    }
  };

  const orbLabel = !live && !muted
    ? 'Connecting'
    : muted
      ? expanded
        ? 'On a call, muted. Scroll up or drag down to show chat'
        : 'On a call, muted. Click or drag up to expand'
      : expanded
        ? 'On a call. Scroll up or drag down to show chat'
        : 'On a call. Click or drag up to expand';

  return (
    <>
      {/* Full-screen gesture catcher when expanded; sits below header & composer so both stay interactive. */}
      <div
        data-testid="voice-call-stage-backdrop"
        aria-hidden={!active || !expanded}
        onPointerDown={(e) => startDrag(e, false)}
        onPointerMove={moveDrag}
        onPointerUp={(e) => endDrag(e, false)}
        onPointerCancel={(e) => endDrag(e, true)}
        onWheel={handleStageWheel}
        className={`absolute inset-x-0 top-[56px] bottom-0 z-[8] touch-none select-none ${
          active && expanded ? 'pointer-events-auto cursor-grab active:cursor-grabbing' : 'pointer-events-none'
        }`}
      />

      {/* Floating / expandable orb layer — sits above bottom fade so its glow stays crisp. */}
      <div
        aria-hidden={!active}
        className={`pointer-events-none absolute inset-0 z-[12] overflow-hidden transition-opacity duration-200 ease-[var(--ease-out)] motion-reduce:transition-none ${
          active ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <button
          ref={orbWrapRef}
          type="button"
          data-testid="voice-call-orb"
          data-expanded={expanded ? 'true' : 'false'}
          tabIndex={active ? 0 : -1}
          aria-label={orbLabel}
          title={expanded ? 'Scroll up or drag down for chat' : 'Click or drag up to expand'}
          onPointerDown={(e) => startDrag(e, true)}
          onPointerMove={moveDrag}
          onPointerUp={(e) => endDrag(e, false)}
          onPointerCancel={(e) => endDrag(e, true)}
          onWheel={handleStageWheel}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onExpandedChange(!expanded);
            }
          }}
          style={{
            width: expandedSize,
            height: expandedSize,
            marginLeft: -expandedSize / 2,
            bottom: -expandedSize / 2,
          }}
          className={`voice-orb-trigger absolute left-1/2 flex touch-none select-none items-center justify-center rounded-full border-0 bg-transparent p-0 outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] ${
            active ? 'pointer-events-auto' : 'pointer-events-none'
          } ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
        >
          <div
            className={`size-full transition-[opacity,transform] duration-200 ease-[var(--ease-out)] motion-reduce:transition-none ${
              active ? 'scale-100' : 'scale-90'
            } ${live && !muted ? 'opacity-100' : 'opacity-60'}`}
          >
            <MiniOrb size="call-stage" live={active && live && !muted} />
          </div>
        </button>
      </div>
    </>
  );
}
