import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  deriveTaskTitle,
  type TaskArtifact,
  type TaskArtifactSummary,
  type TaskStep,
  type TaskUpdateItem,
} from '@eevee/shared';
import { api } from '../api.js';
import { renderChatMarkdown } from '../lib/chat-markdown.js';
import { TaskStatusIcon, type TaskBubbleEntry } from './ChatBubbles.js';
import { EeveeOrb } from './Orb.js';
import { TaskPillShader } from './TaskPillShader.js';

type VncConnectionState = 'connecting' | 'connected' | 'disconnected';

function isTaskActive(status: TaskBubbleEntry['status']): boolean {
  return status === 'queued' || status === 'provisioning' || status === 'running' || status === 'paused';
}

function isCloudTarget(target: TaskBubbleEntry['target']): boolean {
  return target === 'cloud' || target === 'boat';
}

export interface TaskPreviewModalProps {
  task: TaskBubbleEntry;
  onClose: () => void;
  onOpenDetails: (task: TaskBubbleEntry) => void;
  onOpenExternal?: (url: string) => void;
}

export function TaskPreviewModal({
  task,
  onClose,
  onOpenDetails,
  onOpenExternal,
}: TaskPreviewModalProps) {
  const [hydrated, setHydrated] = useState<Partial<TaskBubbleEntry> | null>(null);
  const [artifacts, setArtifacts] = useState<TaskArtifactSummary[]>([]);
  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [frameAlt, setFrameAlt] = useState<string>('');
  const [frameLoading, setFrameLoading] = useState(false);
  const [vncState, setVncState] = useState<VncConnectionState>('connecting');
  const [interactive, setInteractive] = useState(false);
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [stepsHovered, setStepsHovered] = useState(false);
  const [pillWidth, setPillWidth] = useState<number | null>(null);
  const [expandedHeight, setExpandedHeight] = useState<number>(34);

  const vncContainerRef = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<{ viewOnly: boolean; disconnect: () => void } | null>(null);
  const stepMeasureRef = useRef<HTMLSpanElement | null>(null);
  const stepsBodyRef = useRef<HTMLDivElement | null>(null);

  const effectiveTask = useMemo<TaskBubbleEntry>(
    () => (hydrated ? { ...task, ...hydrated } : task),
    [task, hydrated],
  );

  const active = isTaskActive(effectiveTask.status);
  const isCloud = isCloudTarget(effectiveTask.target);
  const showLiveVnc = active && isCloud;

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

  // Hydrate and poll live task progress (steps, updates, status, result) while open.
  useEffect(() => {
    let cancelled = false;
    let pollTimer: number | null = null;

    const load = async () => {
      try {
        const res = await api<{
          task?: {
            title?: string | null;
            status?: TaskBubbleEntry['status'];
            result?: string | null;
            error?: string | null;
            steps?: TaskStep[];
            updates?: TaskUpdateItem[];
            artifacts?: TaskArtifactSummary[];
            pauseMessage?: string | null;
          };
        }>(`/v1/tasks/${encodeURIComponent(task.taskId)}`);
        if (cancelled || !res.task) return;
        const full = res.task;
        if (Array.isArray(full.artifacts)) {
          setArtifacts(full.artifacts);
        }
        setHydrated({
          ...(full.title ? { title: full.title } : {}),
          ...(full.status ? { status: full.status } : {}),
          ...(full.result ? { result: full.result } : {}),
          ...(full.error !== undefined ? { error: full.error ?? undefined } : {}),
          ...(Array.isArray(full.steps) ? { steps: full.steps } : {}),
          ...(Array.isArray(full.updates) ? { updates: full.updates } : {}),
          ...(full.pauseMessage !== undefined ? { pauseMessage: full.pauseMessage } : {}),
        });
        const nextStatus = full.status ?? task.status;
        if (isTaskActive(nextStatus)) {
          pollTimer = window.setTimeout(() => void load(), 2_500);
        }
      } catch {
        if (!cancelled && isTaskActive(task.status)) {
          pollTimer = window.setTimeout(() => void load(), 4_000);
        }
      }
    };

    setHydrated(null);
    setArtifacts([]);
    setFrameSrc(null);
    setFrameAlt('');
    void load();
    return () => {
      cancelled = true;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
    };
  }, [task.taskId, task.status]);

  // Pick the last (most recent) image artifact so completed/paused tasks show the agent's
  // last captured screen frame instead of a markdown wall of text.
  const latestImageArtifact = useMemo(() => {
    for (let i = artifacts.length - 1; i >= 0; i -= 1) {
      if (artifacts[i]!.kind === 'image') return artifacts[i]!;
    }
    return null;
  }, [artifacts]);

  useEffect(() => {
    if (showLiveVnc || !latestImageArtifact) {
      setFrameSrc(null);
      setFrameLoading(false);
      return;
    }
    let cancelled = false;
    setFrameLoading(true);
    api<{ artifact?: TaskArtifact }>(
      `/v1/tasks/${encodeURIComponent(task.taskId)}/artifacts/${encodeURIComponent(latestImageArtifact.id)}`,
    )
      .then((res) => {
        if (cancelled) return;
        const content = res.artifact?.content ?? '';
        if (content.startsWith('data:image/') || /^https?:\/\//i.test(content)) {
          setFrameSrc(content);
          setFrameAlt(res.artifact?.title || displayTitle);
        } else {
          setFrameSrc(null);
        }
      })
      .catch(() => {
        if (!cancelled) setFrameSrc(null);
      })
      .finally(() => {
        if (!cancelled) setFrameLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showLiveVnc, latestImageArtifact, task.taskId, displayTitle]);

  // Connect live noVNC RFB stream for active cloud tasks.
  useEffect(() => {
    if (!showLiveVnc) {
      setVncState('disconnected');
      return;
    }
    const container = vncContainerRef.current;
    if (!container) return;

    let disposed = false;
    let rfbDisconnected = false;
    let retryTimer: number | null = null;
    setVncState('connecting');

    void import('@novnc/novnc')
      .then(({ default: RFB }) => {
        if (disposed || !vncContainerRef.current) return;
        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${wsProto}//${window.location.host}/v1/tasks/${encodeURIComponent(task.taskId)}/vnc/ws`;

        const rfb = new RFB(vncContainerRef.current, wsUrl, {
          wsProtocols: ['binary'],
        });
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.viewOnly = !interactive;
        rfb.background = '#0d0d0f';
        rfb.qualityLevel = 7;
        rfb.compressionLevel = 2;
        rfbRef.current = rfb;

        const onConnect = () => {
          if (!disposed) setVncState('connected');
        };
        const onDisconnect = () => {
          rfbDisconnected = true;
          if (disposed) return;
          setVncState('connecting');
          retryTimer = window.setTimeout(() => {
            if (!disposed) setReconnectSeq((n) => n + 1);
          }, 2_500);
        };

        rfb.addEventListener('connect', onConnect);
        rfb.addEventListener('disconnect', onDisconnect);
      })
      .catch(() => {
        if (!disposed) setVncState('disconnected');
      });

    return () => {
      disposed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      const current = rfbRef.current;
      rfbRef.current = null;
      if (current && !rfbDisconnected) {
        try {
          current.disconnect();
        } catch {}
      }
    };
  }, [showLiveVnc, task.taskId, reconnectSeq]);

  // Sync interactive toggle onto live RFB instance without reconnecting.
  useEffect(() => {
    if (rfbRef.current) {
      rfbRef.current.viewOnly = !interactive;
    }
  }, [interactive]);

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
  const expanded = stepsHovered && canExpand;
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
      const w = Math.ceil(el.offsetWidth) + 2;
      if (w > 2) setPillWidth(w);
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

  const resultHtml = useMemo(() => {
    const text = (effectiveTask.result ?? '').trim();
    return text ? renderChatMarkdown(text) : '';
  }, [effectiveTask.result]);

  const handleMarkdownClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      const link = target?.closest<HTMLAnchorElement>('a[data-external-href]');
      if (!link) return;
      event.preventDefault();
      const href = link.getAttribute('data-external-href');
      if (href) {
        if (onOpenExternal) onOpenExternal(href);
        else window.open(href, '_blank', 'noopener,noreferrer');
      }
    },
    [onOpenExternal],
  );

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
        {showLiveVnc ? (
          <>
            <div
              ref={vncContainerRef}
              className={`h-full w-full ${interactive ? 'cursor-default' : 'pointer-events-none'}`}
            />
            {vncState !== 'connected' ? (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#0d0d0f] px-6 text-center">
                <EeveeOrb size="sm" dark />
                <div className="text-[13.5px] font-medium text-white/85">
                  {effectiveTask.status === 'queued' || effectiveTask.status === 'provisioning'
                    ? "Waking Eevee's Machine…"
                    : vncState === 'disconnected'
                      ? 'Live screen disconnected'
                      : "Connecting to Eevee's Machine…"}
                </div>
                {vncState === 'disconnected' ? (
                  <button
                    type="button"
                    onClick={() => setReconnectSeq((n) => n + 1)}
                    className="mt-1 cursor-pointer rounded-full bg-white/[0.08] px-3 py-1 text-[12px] font-medium text-white/90 transition-colors hover:bg-white/[0.14]"
                  >
                    Reconnect
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        ) : frameSrc ? (
          <img
            src={frameSrc}
            alt={frameAlt || displayTitle}
            draggable={false}
            className="h-full w-full bg-[#0d0d0f] object-contain"
          />
        ) : frameLoading ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-[#0d0d0f] px-6 text-center">
            <EeveeOrb size="sm" dark />
          </div>
        ) : (
          <div className="flex h-full w-full flex-col overflow-y-auto px-6 py-5 text-white/90">
            {effectiveTask.error ? (
              <div className="mb-4 rounded-[12px] bg-[#ff453a]/12 px-4 py-3 text-[13.5px] leading-relaxed text-[#ff6961]">
                {effectiveTask.error}
              </div>
            ) : null}

            {resultHtml ? (
              <div
                data-selectable
                className="eevee-md text-[14px] leading-[1.55] text-white/90"
                onClick={handleMarkdownClick}
                dangerouslySetInnerHTML={{ __html: resultHtml }}
              />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-white/55">
                <TaskStatusIcon status={effectiveTask.status} size={28} />
                <p className="max-w-[380px] text-[13.5px]">{effectiveTask.description}</p>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Morphing step pill underneath (expands upward into checklist card on hover) */}
      <div className="eevee-preview-dialog relative mt-3 flex max-w-[min(78vw,680px)] max-sm:max-w-[92vw] items-center gap-2">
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
            onMouseEnter={() => canExpand && setStepsHovered(true)}
            onMouseLeave={() => setStepsHovered(false)}
            onFocus={() => canExpand && setStepsHovered(true)}
            onBlur={() => setStepsHovered(false)}
            onClick={() => {
              onClose();
              onOpenDetails(effectiveTask);
            }}
            title={canExpand ? undefined : 'Open task details'}
            style={{
              width: expanded ? expandedWidth : (pillWidth ?? undefined),
              height: expanded ? expandedHeight : 34,
              borderRadius: expanded ? 16 : 17,
            }}
            className={`eevee-task-pill absolute bottom-0 left-1/2 z-20 flex -translate-x-1/2 cursor-pointer flex-col justify-end overflow-hidden text-left text-[12.5px] font-medium text-white backdrop-blur-xl transition-[width,height,border-radius,background-color,border-color] duration-250 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none ${
              active && !expanded ? '' : 'border border-white/[0.1]'
            }`}
          >
            {active ? (
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute inset-0 transition-opacity duration-200 motion-reduce:transition-none ${
                  expanded ? 'opacity-0' : 'opacity-100'
                }`}
              >
                <TaskPillShader />
              </span>
            ) : null}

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
                <ol className="m-0 flex list-none flex-col gap-2 p-0">
                  {steps.map((step, idx) => (
                    <li
                      key={`${idx}-${step.content}`}
                      className="flex items-start gap-2.5 text-[13px] leading-[1.35]"
                    >
                      {step.status === 'completed' ? (
                        <svg
                          aria-hidden="true"
                          className="mt-[1.5px] size-3.5 shrink-0 text-[#30d158]"
                          viewBox="0 0 16 16"
                          fill="none"
                        >
                          <circle cx="8" cy="8" r="7" fill="currentColor" />
                          <path
                            d="M5.1 8.2L7.1 10.2L11 6.1"
                            stroke="#ffffff"
                            strokeWidth="1.65"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      ) : step.status === 'in_progress' ? (
                        <span
                          aria-hidden="true"
                          className="mt-[4.5px] ml-[3px] mr-[3px] size-2 shrink-0 rounded-full bg-[#ff9f0a] shadow-[0_0_6px_rgba(255,159,10,0.7)]"
                        />
                      ) : (
                        <svg
                          aria-hidden="true"
                          className="mt-[1.5px] size-3.5 shrink-0 text-white/30"
                          viewBox="0 0 16 16"
                          fill="none"
                        >
                          <circle
                            cx="8"
                            cy="8"
                            r="5.5"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            strokeDasharray="2.4 2.2"
                          />
                        </svg>
                      )}
                      <span
                        className={
                          step.status === 'in_progress'
                            ? 'font-medium text-white/95'
                            : step.status === 'completed'
                              ? 'text-white/55'
                              : 'text-white/45'
                        }
                      >
                        {step.content}
                      </span>
                    </li>
                  ))}
                </ol>
              </div>
            ) : null}

            {/* Collapsed summary bar — cross-fades out cleanly when expanded so counter & text never duplicate */}
            <div
              aria-hidden={expanded}
              className={`absolute inset-x-0 bottom-0 z-10 flex h-[34px] w-full items-center justify-center gap-2 px-4 leading-none transition-opacity duration-150 motion-reduce:transition-none ${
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

        {showLiveVnc && vncState === 'connected' ? (
          <button
            type="button"
            onClick={() => setInteractive((v) => !v)}
            className={`shrink-0 cursor-pointer rounded-full px-3 py-[7px] text-[12px] leading-none font-medium ring-1 transition-colors ${
              interactive
                ? 'bg-[#30d158]/20 text-[#30d158] ring-[#30d158]/35'
                : 'bg-[#161618]/92 text-white/70 ring-white/[0.08] hover:bg-[#1f1f23] hover:text-white'
            }`}
          >
            {interactive ? 'Interactive' : 'Take control'}
          </button>
        ) : null}
      </div>
    </div>
  );
}
