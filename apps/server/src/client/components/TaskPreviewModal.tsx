import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { deriveTaskTitle } from '@eevee/shared';
import { TaskStatusIcon, type TaskBubbleEntry } from './ChatBubbles.js';
import { isTaskActive, useTaskProgress } from '../lib/use-task-progress.js';
import { StopTaskButton } from './StopTaskButton.js';
import { TaskScreen } from './TaskScreen.js';
import { TaskSteps } from './TaskSteps.js';

export interface TaskPreviewModalProps {
  task: TaskBubbleEntry;
  onClose: () => void;
  onStop: (task: TaskBubbleEntry) => Promise<void> | void;
}

export function TaskPreviewModal({
  task,
  onClose,
  onStop,
}: TaskPreviewModalProps) {
  const { task: effectiveTask, artifacts } = useTaskProgress(task);
  const [live, setLive] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const [stepsHovered, setStepsHovered] = useState(false);
  /** Opened by a tap, click or key, so it stays without a mouse over it. */
  const [stepsPinned, setStepsPinned] = useState(false);
  const [pillWidth, setPillWidth] = useState<number | null>(null);
  const [expandedHeight, setExpandedHeight] = useState<number>(34);

  const stepMeasureRef = useRef<HTMLSpanElement | null>(null);
  const stepsBodyRef = useRef<HTMLDivElement | null>(null);

  const active = isTaskActive(effectiveTask.status);

  const displayTitle = useMemo(
    () => deriveTaskTitle(effectiveTask.description, effectiveTask.title),
    [effectiveTask.description, effectiveTask.title],
  );

  // Close on Escape key.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  // Control ends with the stream.
  useEffect(() => {
    if (!live) setInteractive(false);
  }, [live]);

  // Compute current step text + counter for the small pill underneath the screen.
  const stepSummary = useMemo(() => {
    const steps = effectiveTask.steps ?? [];
    const total = steps.length;
    const completedCount = steps.filter((s) => s.status === 'completed').length;
    const inProgressIdx = steps.findIndex((s) => s.status === 'in_progress');

    if (effectiveTask.status === 'completed') {
      return {
        label: total > 0 ? `Completed all ${total} steps` : displayTitle,
        counter: total > 0 ? `${total} / ${total}` : null,
      };
    }
    if (effectiveTask.status === 'failed') {
      return {
        label: effectiveTask.error || 'Task failed',
        counter: total > 0 ? `${completedCount} / ${total}` : null,
      };
    }
    if (effectiveTask.status === 'cancelled') {
      return { label: 'Task cancelled', counter: null };
    }
    if (effectiveTask.status === 'paused') {
      return {
        label: effectiveTask.pauseMessage || 'Paused — waiting for you',
        counter: total > 0 ? `${Math.min(completedCount + 1, total)} / ${total}` : null,
      };
    }
    if (inProgressIdx !== -1) {
      return {
        label: steps[inProgressIdx]!.content,
        counter: `${inProgressIdx + 1} / ${total}`,
      };
    }
    const updates = effectiveTask.updates ?? [];
    const latestUpdate = updates.length > 0 ? updates[updates.length - 1] : null;
    if (latestUpdate?.message) {
      return {
        label: latestUpdate.message,
        counter: total > 0 ? `${Math.min(completedCount + 1, total)} / ${total}` : null,
      };
    }
    if (effectiveTask.status === 'queued' || effectiveTask.status === 'provisioning') {
      return { label: "Waking Eevee's Machine…", counter: null };
    }
    return {
      label: displayTitle,
      counter: total > 0 ? `${Math.min(completedCount + 1, total)} / ${total}` : null,
    };
  }, [effectiveTask, displayTitle]);

  const steps = effectiveTask.steps ?? [];
  const canExpand = steps.length > 0;
  const expanded = (stepsHovered || stepsPinned) && canExpand;
  const expandedWidth = useMemo(() => {
    const maxW = typeof window !== 'undefined' ? Math.min(360, Math.floor(window.innerWidth * 0.86)) : 360;
    return Math.max(pillWidth ?? 240, maxW);
  }, [pillWidth]);

  // Measure the step pill's natural content width so width transitions smoothly as step text changes.
  useLayoutEffect(() => {
    const el = stepMeasureRef.current;
    if (!el) return;
    const update = () => {
      // Use offsetWidth (unscaled layout width) so parent entry scale transforms never under-measure.
      // It rounds, so 1px on top of the 2px border keeps the label from ending in an ellipsis.
      const w = el.offsetWidth + 3;
      if (w > 3) setPillWidth(w);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [stepSummary.label, stepSummary.counter, active]);

  // Measure the expandable checklist body height so the pill morphs smoothly to exact pixel height.
  useLayoutEffect(() => {
    const body = stepsBodyRef.current;
    if (!body || !canExpand) {
      setExpandedHeight(34);
      return;
    }
    const update = () => {
      const h = Math.ceil(body.offsetHeight);
      setExpandedHeight(Math.max(34, h));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(body);
    return () => ro.disconnect();
  }, [canExpand, steps, displayTitle, expandedWidth]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={displayTitle}
      className="eevee-preview-backdrop fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/45 p-4 backdrop-blur-md sm:p-8"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* Pure 16:10 cloud machine screen (matches 1440x900 DISPLAY=:99), no window chrome */}
      <div className="eevee-preview-dialog relative aspect-[16/10] w-[min(78vw,1080px,calc(74vh*1.6))] max-sm:w-[92vw] overflow-hidden rounded-[16px] bg-[#0d0d0f] ring-1 ring-white/[0.08]">
        <TaskScreen
          task={effectiveTask}
          {...(artifacts.length > 0 ? { artifacts } : {})}
          interactive={interactive}
          onLiveChange={setLive}
        />
      </div>

      {/* Morphing step pill underneath (expands upward into checklist card on hover) */}
      <div className="eevee-preview-dialog relative mt-3 flex max-w-[min(78vw,680px)] max-sm:max-w-[92vw] items-center gap-2 max-sm:flex-col max-sm:gap-3">
        {/* Invisible natural-width sizer so collapsed pill width animates cleanly */}
        <span
          ref={stepMeasureRef}
          aria-hidden="true"
          className="pointer-events-none invisible fixed -top-[9999px] left-0 inline-flex h-[34px] items-center gap-2 whitespace-nowrap px-4 text-[12.5px] leading-none font-medium"
        >
          {!active ? <span className="inline-block size-[15px] shrink-0" /> : null}
          <span>{stepSummary.label}</span>
          {stepSummary.counter ? (
            <span className="tabular-nums text-[11.5px]">{stepSummary.counter}</span>
          ) : null}
        </span>

        {/* Fixed-height anchor slot so expanding upward never shifts the screen above */}
        <div
          className="relative h-[34px] shrink-0"
          style={pillWidth ? { width: pillWidth } : { minWidth: 160 }}
        >
          <button
            type="button"
            data-testid="task-preview-step-pill"
            aria-expanded={canExpand ? expanded : undefined}
            disabled={!canExpand}
            onPointerEnter={(e) => e.pointerType === 'mouse' && setStepsHovered(true)}
            onPointerLeave={() => setStepsHovered(false)}
            onClick={() => setStepsPinned((v) => !v)}
            style={{
              width: expanded ? expandedWidth : (pillWidth ?? undefined),
              height: expanded ? expandedHeight : 34,
              borderRadius: expanded ? 16 : 17,
            }}
            className="eevee-task-pill absolute bottom-0 z-20 flex cursor-pointer max-sm:left-1/2 max-sm:-translate-x-1/2 sm:right-0 flex-col disabled:cursor-default justify-end overflow-hidden text-left text-[12.5px] font-medium text-white backdrop-blur-xl transition-[width,height,border-radius,background-color,border-color] duration-250 ease-[cubic-bezier(0.23,1,0.32,1)] border border-white/[0.1] motion-reduce:transition-none"
          >
            {/* Expanded checklist view (balanced padding & gaps, single counter) */}
            {canExpand ? (
              <div
                ref={stepsBodyRef}
                data-testid="task-preview-steps-popover"
                style={{ width: expandedWidth }}
                aria-hidden={!expanded}
                className={`relative z-10 flex shrink-0 flex-col gap-2.5 p-3.5 transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none ${
                  expanded
                    ? 'translate-y-0 opacity-100'
                    : 'pointer-events-none translate-y-1 opacity-0'
                }`}
              >
                <div className="flex items-center justify-between gap-3 text-[11.5px] font-medium text-white/45">
                  <span className="truncate">{displayTitle}</span>
                  <span className="shrink-0 tabular-nums">
                    {steps.filter((s) => s.status === 'completed').length} / {steps.length}
                  </span>
                </div>
                <TaskSteps steps={steps} active={active} />
              </div>
            ) : null}

            {/* Collapsed summary bar: 32px, the pill's 34 without its border — cross-fades out cleanly when expanded so counter & text never duplicate */}
            <div
              aria-hidden={expanded}
              className={`absolute inset-x-0 bottom-0 z-10 flex h-[32px] w-full items-center justify-center gap-2 px-4 leading-[18px] transition-opacity duration-150 motion-reduce:transition-none ${
                expanded ? 'pointer-events-none opacity-0' : 'opacity-100'
              }`}
            >
              {!active ? <TaskStatusIcon status={effectiveTask.status} size={15} /> : null}
              <span
                key={stepSummary.label}
                className={`animate-text-in min-w-0 truncate ${
                  effectiveTask.status === 'queued' ||
                  effectiveTask.status === 'provisioning' ||
                  effectiveTask.status === 'running'
                    ? 'eevee-task-shimmer'
                    : 'text-white/90'
                }`}
              >
                {stepSummary.label}
              </span>
              {stepSummary.counter ? (
                <span className="shrink-0 tabular-nums text-[11.5px] text-white/45">
                  {stepSummary.counter}
                </span>
              ) : null}
            </div>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-2 empty:hidden">
          {live ? (
            <button
              type="button"
              onClick={() => setInteractive((v) => !v)}
              className={`h-[34px] shrink-0 cursor-pointer whitespace-nowrap rounded-full border px-4 text-[12.5px] leading-none font-medium backdrop-blur-md transition-colors ${
                interactive
                  ? 'border-[#30d158]/35 bg-[#30d158]/20 text-[#30d158]'
                  : 'border-white/[0.1] bg-[#161618]/95 text-white/85 hover:bg-[#222226] hover:text-white'
              }`}
            >
              {interactive ? 'Interactive' : 'Take control'}
            </button>
          ) : null}
          {active ? <StopTaskButton size={34} onStop={() => onStop(effectiveTask)} /> : null}
        </div>
      </div>
    </div>
  );
}
