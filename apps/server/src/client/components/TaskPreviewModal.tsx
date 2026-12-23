import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deriveTaskTitle,
  type TaskStep,
  type TaskUpdateItem,
} from '@eevee/shared';
import { api } from '../api.js';
import { renderChatMarkdown } from '../lib/chat-markdown.js';
import { TaskStatusIcon, type TaskBubbleEntry } from './ChatBubbles.js';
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
  const [vncState, setVncState] = useState<VncConnectionState>('connecting');
  const [interactive, setInteractive] = useState(false);
  const [reconnectSeq, setReconnectSeq] = useState(0);

  const vncContainerRef = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<{ viewOnly: boolean; disconnect: () => void } | null>(null);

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
            pauseMessage?: string | null;
          };
        }>(`/v1/tasks/${encodeURIComponent(task.taskId)}`);
        if (cancelled || !res.task) return;
        const full = res.task;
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
    void load();
    return () => {
      cancelled = true;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
    };
  }, [task.taskId, task.status]);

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
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[#0d0d0f] px-6 text-center">
                <TaskStatusIcon status={effectiveTask.status} size={28} />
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

      {/* Small step pill underneath */}
      <div className="eevee-preview-dialog mt-3 flex max-w-[min(78vw,680px)] max-sm:max-w-[92vw] items-center gap-2">
        <button
          type="button"
          data-testid="task-preview-step-pill"
          onClick={() => {
            onClose();
            onOpenDetails(effectiveTask);
          }}
          title="Open task details"
          className={`eevee-task-pill relative inline-flex min-w-0 cursor-pointer items-center gap-2 overflow-hidden rounded-full px-4 py-[8px] text-[12.5px] leading-none font-medium text-white transition-colors ${
            active ? '' : 'border border-white/[0.08]'
          }`}
        >
          {active ? <TaskPillShader /> : null}
          {!active ? <TaskStatusIcon status={effectiveTask.status} size={15} /> : null}
          <span
            className={`relative z-10 min-w-0 truncate ${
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
            <span className="relative z-10 shrink-0 tabular-nums text-[11.5px] text-white/45">
              {stepSummary.counter}
            </span>
          ) : null}
        </button>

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
