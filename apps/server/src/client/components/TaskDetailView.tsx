import { IconClock } from '@central-icons-react/round-filled-radius-2-stroke-2/IconClock';
import { IconCloud } from '@central-icons-react/round-filled-radius-2-stroke-2/IconCloud';
import { IconMacbook } from '@central-icons-react/round-filled-radius-2-stroke-2/IconMacbook';
import { IconPause } from '@central-icons-react/round-filled-radius-2-stroke-2/IconPause';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  deriveTaskTitle,
  type InputRequestView,
  type TaskArtifact,
  type TaskPauseKind,
  type TaskStep,
  type TaskUpdateItem,
  type TaskUsage,
} from '@eevee/shared';
import { api } from '../api.js';
import { renderChatMarkdown } from '../lib/chat-markdown.js';
import { InputRequestCard } from './InputRequestCard.js';
import { PausedTaskCard } from './PausedTaskCard.js';
import { Button } from './Primitives.js';
import { TaskAttachmentGrid } from './TaskAttachmentCard.js';
import { notify } from './Toast.js';

export type TaskViewStatus = 'queued' | 'provisioning' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface TaskDetailModel {
  id: string;
  taskId: string;
  title?: string;
  description: string;
  target: 'cloud' | 'computer' | 'boat';
  status: TaskViewStatus;
  model?: string;
  result?: string;
  output?: string;
  stderr?: string;
  error?: string;
  steps?: TaskStep[];
  toolsUsed?: string[];
  artifacts?: TaskArtifactSummary[];
  pauseKind?: TaskPauseKind | null;
  pauseMessage?: string | null;
  pauseInputRequestId?: string | null;
  pausedAt?: number | null;
  resumeCount?: number;
  updates?: TaskUpdateItem[];
  inputs?: InputRequestView[];
  durationMs?: number;
  usage?: TaskUsage;
  createdAt: number;
  startedAt?: number;
  updatedAt: number;
  finishedAt?: number;
}

type VncConnectionState = 'connecting' | 'connected' | 'disconnected';

function isTaskActive(status: TaskViewStatus): boolean {
  return status === 'queued' || status === 'provisioning' || status === 'running' || status === 'paused';
}

function isCloudTarget(target: TaskDetailModel['target']): boolean {
  return target === 'cloud' || target === 'boat';
}

function taskStatusLabel(status: TaskViewStatus, pauseKind?: TaskPauseKind | null): string {
  switch (status) {
    case 'queued':
      return 'Queued';
    case 'provisioning':
      return 'Starting';
    case 'running':
      return 'Running';
    case 'paused':
      return pauseKind === 'user' ? 'Paused' : 'Needs input';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
  }
}

function statusDotClass(status: TaskViewStatus): string {
  switch (status) {
    case 'completed':
      return 'bg-[var(--ok)]';
    case 'failed':
      return 'bg-[var(--err)]';
    case 'cancelled':
      return 'bg-[var(--muted)]/55';
    case 'paused':
      return 'bg-[var(--warn)]';
    case 'queued':
    case 'provisioning':
    case 'running':
      return 'bg-[var(--warn)] animate-pulse';
  }
}

function formatDurationMs(durationMs: number): string {
  const secs = Math.max(0, Math.round(durationMs / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function formatDateLabel(ms: number): string {
  const date = new Date(ms);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return 'Yesterday';
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function formatModelLabel(model: string): string {
  return model
    .replace(/^gemini-/, 'Gemini ')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

import type { TaskArtifactSummary } from '@eevee/shared';

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function downloadArtifact(artifact: TaskArtifact): void {
  const hasExt = /\.[a-z0-9]{2,5}$/i.test(artifact.title.trim());
  const defaultExt =
    artifact.kind === 'doc'
      ? '.md'
      : artifact.kind === 'table'
        ? '.csv'
        : artifact.kind === 'image'
          ? '.png'
          : '.txt';
  const filename = hasExt ? artifact.title.trim() : `${artifact.title.trim()}${defaultExt}`;

  const a = document.createElement('a');
  a.download = filename;

  if (artifact.content.startsWith('data:')) {
    a.href = artifact.content;
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }

  if (/^https?:\/\//i.test(artifact.content)) {
    a.href = artifact.content;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }

  const blob = new Blob([artifact.content], {
    type: artifact.mimeType || 'text/plain;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  a.href = url;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function StepIcon({ status }: { status: TaskStep['status'] }) {
  if (status === 'completed') {
    return (
      <svg
        aria-label="Completed"
        className="mt-[2px] size-4 shrink-0 text-[var(--ok)]"
        viewBox="0 0 16 16"
        fill="none"
      >
        <circle cx="8" cy="8" r="7" fill="currentColor" />
        <path
          d="M5.1 8.2L7.1 10.2L11 6.1"
          stroke="#ffffff"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (status === 'in_progress') {
    return (
      <svg
        aria-label="In progress"
        className="mt-[2px] size-4 shrink-0 text-[var(--ink)]"
        viewBox="0 0 16 16"
        fill="none"
      >
        <circle cx="8" cy="8" r="7" fill="currentColor" />
        <path
          d="M6.2 8H10.1M10.1 8L8.3 6.2M10.1 8L8.3 9.8"
          stroke="var(--canvas-bg)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg
      aria-label="Pending"
      className="mt-[2px] size-4 shrink-0 text-[var(--muted)]"
      viewBox="0 0 16 16"
      fill="none"
    >
      <circle
        cx="8"
        cy="8"
        r="6.25"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeDasharray="2.6 2.4"
      />
    </svg>
  );
}

function StepProgressBar({ done, total }: { done: number; total: number }) {
  const pct = Math.round((Math.min(done, total) / Math.max(total, 1)) * 100);
  return (
    <div
      role="progressbar"
      aria-label={`Completed ${done} of ${total} steps`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      className="h-1 w-full overflow-hidden rounded-full bg-[var(--row-divider)]"
    >
      <div
        className="h-full rounded-full bg-[var(--ok)] transition-[width] duration-300 ease-out"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

function MetadataPill({
  children,
  icon,
  title,
}: {
  children: React.ReactNode;
  icon?: React.ReactNode;
  title?: string;
}) {
  return (
    <span
      title={title}
      className="inline-flex h-[28px] items-center gap-1.5 rounded-full border border-[var(--card-border)] bg-[var(--card-bg)] px-3 text-[13px] leading-none font-normal text-[var(--text)]"
    >
      {icon}
      <span>{children}</span>
    </span>
  );
}

function SectionHeading({
  title,
  meta,
  action,
}: {
  title: string;
  meta?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-2 px-1">
      <div className="flex items-baseline gap-2">
        <h2 className="m-0 text-[13px] font-normal text-[var(--muted)]">{title}</h2>
        {meta ? <span className="text-[12px] tabular-nums text-[var(--muted)]/80">{meta}</span> : null}
      </div>
      {action ?? null}
    </div>
  );
}

function InlineDesktopStream({
  taskId,
  status,
  onExpand,
}: {
  taskId: string;
  status: TaskViewStatus;
  onExpand?: () => void;
}) {
  const [vncState, setVncState] = useState<VncConnectionState>('connecting');
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<{ viewOnly: boolean; disconnect: () => void } | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let retryTimer: number | null = null;
    setVncState('connecting');

    void import('@novnc/novnc')
      .then(({ default: RFB }) => {
        if (disposed || !containerRef.current) return;
        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${wsProto}//${window.location.host}/v1/tasks/${encodeURIComponent(taskId)}/vnc/ws`;

        const rfb = new RFB(containerRef.current, wsUrl, {
          wsProtocols: ['binary'],
        });
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.viewOnly = true;
        rfb.background = '#09090b';
        rfb.qualityLevel = 7;
        rfb.compressionLevel = 2;
        rfbRef.current = rfb;

        const onConnect = () => {
          if (!disposed) setVncState('connected');
        };
        const onDisconnect = () => {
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
      try {
        rfbRef.current?.disconnect();
      } catch {}
      rfbRef.current = null;
    };
  }, [taskId, reconnectSeq]);

  return (
    <div
      role={onExpand ? 'button' : undefined}
      tabIndex={onExpand ? 0 : undefined}
      aria-label={onExpand ? 'Open live desktop preview' : undefined}
      onClick={onExpand}
      onKeyDown={
        onExpand
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onExpand();
              }
            }
          : undefined
      }
      className={`relative aspect-[16/10] w-full overflow-hidden rounded-[8px] border border-[var(--card-border)] bg-[#09090b] ${
        onExpand ? 'cursor-pointer' : ''
      }`}
      data-testid="task-live-desktop"
    >
      <div ref={containerRef} className="pointer-events-none h-full w-full" />

      {vncState !== 'connected' ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
          <span className="size-2 rounded-full bg-[#ff9f0a] animate-pulse" aria-hidden="true" />
          <div className="text-[13px] font-medium text-white/85">
            {status === 'queued' || status === 'provisioning'
              ? "Waking Eevee's Machine…"
              : vncState === 'disconnected'
                ? 'Live screen unavailable'
                : 'Connecting to live desktop…'}
          </div>
          {vncState === 'disconnected' ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setReconnectSeq((n) => n + 1);
              }}
              className="mt-1 cursor-pointer rounded-full border border-white/[0.14] bg-white/[0.08] px-3 py-1 text-[12px] font-medium text-white transition-colors hover:bg-white/[0.14]"
            >
              Reconnect
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface TaskDetailViewProps {
  task: TaskDetailModel;
  taskInputs?: InputRequestView[];
  onPause?: (task: TaskDetailModel) => Promise<void> | void;
  onResume?: (task: TaskDetailModel, message?: string) => Promise<void> | void;
  onInputResolved?: (res: { request: InputRequestView; status: 'provided' | 'dismissed'; names: string[]; resumed?: boolean }) => void;
  onCancel?: (task: TaskDetailModel) => void;
  onOpenPreview?: (task: TaskDetailModel) => void;
  onOpenExternal?: (url: string) => void;
  onBack?: () => void;
  scrollRef?: RefObject<HTMLDivElement | null>;
  onScrollTopChange?: (scrollTop: number) => void;
  /** Platform-aware label for `target === 'computer'` (e.g. "This PC", "This Mac", or "Computer"). */
  computerTargetLabel?: string;
}

export function TaskDetailView({
  task,
  taskInputs,
  onPause,
  onResume,
  onInputResolved,
  onCancel,
  onOpenPreview,
  onOpenExternal,
  onBack,
  scrollRef,
  onScrollTopChange,
  computerTargetLabel = 'Computer',
}: TaskDetailViewProps) {
  const [showFullDescription, setShowFullDescription] = useState(false);
  const [loadedArtifacts, setLoadedArtifacts] = useState<Record<string, TaskArtifact>>({});
  const [pausing, setPausing] = useState(false);
  const [hydratedTask, setHydratedTask] = useState<TaskDetailModel | null>(null);
  const [taskUpdates, setTaskUpdates] = useState<TaskUpdateItem[]>(task.updates ?? []);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const effectiveTask = hydratedTask && hydratedTask.taskId === task.taskId ? { ...task, ...hydratedTask } : task;
  const active = isTaskActive(effectiveTask.status);
  const running = effectiveTask.status === 'running';
  const paused = effectiveTask.status === 'paused';
  const showLiveStream = active && isCloudTarget(effectiveTask.target);

  const inputsForTask = useMemo(() => {
    const merged = new Map<string, InputRequestView>();
    for (const r of effectiveTask.inputs ?? []) merged.set(r.id, r);
    for (const r of taskInputs ?? []) {
      if (r.taskId === effectiveTask.taskId) merged.set(r.id, r);
    }
    return Array.from(merged.values()).sort((a, b) => a.createdAt - b.createdAt);
  }, [effectiveTask.inputs, taskInputs, effectiveTask.taskId]);
  const pendingInputForPause = useMemo(
    () =>
      inputsForTask.find(
        (r) => r.status === 'pending' && (!effectiveTask.pauseInputRequestId || r.id === effectiveTask.pauseInputRequestId),
      ) ?? null,
    [inputsForTask, effectiveTask.pauseInputRequestId],
  );
  const displayTitle = useMemo(
    () => deriveTaskTitle(effectiveTask.description, effectiveTask.title),
    [effectiveTask.description, effectiveTask.title],
  );
  const descriptionText = effectiveTask.description.trim();
  const descriptionDiffers = descriptionText.length > 0 && descriptionText !== displayTitle.trim();
  const descriptionIsLong = descriptionText.length > 160 || descriptionText.includes('\n');
  const steps = effectiveTask.steps ?? [];
  const completedSteps = useMemo(() => steps.filter((s) => s.status === 'completed').length, [steps]);
  const artifacts = effectiveTask.artifacts ?? [];
  const resultText = (effectiveTask.result ?? effectiveTask.output ?? '').trim();

  // Reset per-task view state when switching tasks.
  useEffect(() => {
    setShowFullDescription(false);
    setHydratedTask(null);
    setTaskUpdates(task.updates ?? []);
  }, [task.taskId]);

  // Fetch full task details (status, result, steps, updates, inputs) and
  // poll every 3s while active so live progress stays up to date.
  useEffect(() => {
    let cancelled = false;
    let pollTimer: number | null = null;

    const loadDetails = async () => {
      try {
        const res = await api<{
          task?: {
            status?: TaskViewStatus;
            target?: 'cloud' | 'computer' | 'boat';
            model?: string | null;
            result?: string | null;
            stdout?: string | null;
            stderr?: string | null;
            error?: string | null;
            steps?: TaskStep[];
            toolsUsed?: string[];
            artifacts?: TaskArtifactSummary[];
            updates?: TaskUpdateItem[];
            inputs?: InputRequestView[];
            pauseKind?: TaskPauseKind | null;
            pauseMessage?: string | null;
            pauseInputRequestId?: string | null;
            durationMs?: number | null;
            usage?: TaskUsage | null;
            startedAt?: number | null;
            finishedAt?: number | null;
            updatedAt?: number | null;
          };
        }>(`/v1/tasks/${encodeURIComponent(task.taskId)}`);
        if (cancelled || !res.task) return;
        const full = res.task;
        if (Array.isArray(full.updates)) setTaskUpdates(full.updates);
        setHydratedTask((prev) => ({
          ...task,
          ...(prev && prev.taskId === task.taskId ? prev : {}),
          ...(full.status ? { status: full.status } : {}),
          ...(full.target ? { target: full.target } : {}),
          ...(full.model ? { model: full.model } : {}),
          ...(full.result ? { result: full.result } : {}),
          ...(full.stdout ? { output: full.stdout } : {}),
          ...(full.stderr ? { stderr: full.stderr } : {}),
          ...(full.error !== undefined ? { error: full.error ?? undefined } : {}),
          ...(full.steps && full.steps.length > 0 ? { steps: full.steps } : {}),
          ...(full.toolsUsed && full.toolsUsed.length > 0 ? { toolsUsed: full.toolsUsed } : {}),
          ...(full.artifacts && full.artifacts.length > 0 ? { artifacts: full.artifacts } : {}),
          ...(full.inputs && full.inputs.length > 0 ? { inputs: full.inputs } : {}),
          ...(full.pauseKind !== undefined ? { pauseKind: full.pauseKind } : {}),
          ...(full.pauseMessage !== undefined ? { pauseMessage: full.pauseMessage } : {}),
          ...(full.pauseInputRequestId !== undefined ? { pauseInputRequestId: full.pauseInputRequestId } : {}),
          ...(typeof full.durationMs === 'number' ? { durationMs: full.durationMs } : {}),
          ...(full.usage ? { usage: full.usage } : {}),
          ...(typeof full.startedAt === 'number' ? { startedAt: full.startedAt } : {}),
          ...(typeof full.finishedAt === 'number' ? { finishedAt: full.finishedAt } : {}),
          ...(typeof full.updatedAt === 'number' ? { updatedAt: full.updatedAt } : {}),
        }));
        const nextStatus = full.status ?? task.status;
        if (isTaskActive(nextStatus)) {
          pollTimer = window.setTimeout(() => {
            void loadDetails();
          }, 3_000);
        }
      } catch {
        if (!cancelled && isTaskActive(task.status)) {
          pollTimer = window.setTimeout(() => {
            void loadDetails();
          }, 5_000);
        }
      }
    };

    void loadDetails();
    return () => {
      cancelled = true;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
    };
  }, [task.taskId, task.status, task.updatedAt]);

  // Live duration ticker while a task is running.
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  const durationMs = useMemo(() => {
    if (typeof effectiveTask.durationMs === 'number' && effectiveTask.durationMs > 0) return effectiveTask.durationMs;
    const start = effectiveTask.startedAt ?? effectiveTask.createdAt;
    if (active) return Math.max(0, nowTick - start);
    if (effectiveTask.finishedAt) return Math.max(0, effectiveTask.finishedAt - start);
    return null;
  }, [effectiveTask.durationMs, effectiveTask.startedAt, effectiveTask.createdAt, effectiveTask.finishedAt, active, nowTick]);

  const renderedResultHtml = useMemo(
    () => (resultText ? renderChatMarkdown(resultText) : ''),
    [resultText],
  );

  const handleMarkdownClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const link = target.closest<HTMLAnchorElement>('a[data-external-href]');
    if (link) {
      event.preventDefault();
      const href = link.getAttribute('data-external-href');
      if (href) {
        if (onOpenExternal) onOpenExternal(href);
        else window.open(href, '_blank', 'noopener,noreferrer');
      }
      return;
    }
    const copyBtn = target.closest<HTMLButtonElement>('button[data-copy-code]');
    if (copyBtn) {
      const codeEl = copyBtn.closest('.md-code-block')?.querySelector('pre code');
      if (codeEl?.textContent) {
        void navigator.clipboard.writeText(codeEl.textContent);
        copyBtn.textContent = 'Copied';
        window.setTimeout(() => {
          copyBtn.textContent = 'Copy';
        }, 1200);
      }
    }
  };

  const copyText = (text: string, label: string) => {
    void navigator.clipboard.writeText(text);
    notify.success(`${label} copied`);
  };

  const handleDownloadAttachment = async (artifactId: string) => {
    const cached = loadedArtifacts[artifactId];
    if (cached) {
      downloadArtifact(cached);
      return;
    }
    try {
      const res = await api<{ artifact?: TaskArtifact }>(
        `/v1/tasks/${encodeURIComponent(effectiveTask.taskId)}/artifacts/${encodeURIComponent(artifactId)}`,
      );
      if (res.artifact) {
        setLoadedArtifacts((prev) => ({ ...prev, [artifactId]: res.artifact! }));
        downloadArtifact(res.artifact);
      } else {
        notify.error('Could not download attachment');
      }
    } catch (err) {
      notify.error('Could not download attachment', {
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    }
  };

  const showProgressSection = showLiveStream || steps.length > 0 || (active && !paused);

  const waitingStatusText =
    effectiveTask.status === 'queued'
      ? effectiveTask.target === 'computer'
        ? nowTick - effectiveTask.createdAt > 20_000
          ? `Waiting for ${computerTargetLabel} to come online and pick up this task…`
          : `Waiting for ${computerTargetLabel} to pick up this task…`
        : nowTick - effectiveTask.createdAt > 20_000
          ? "Waking Eevee's Machine…"
          : 'Waiting for cloud worker…'
      : effectiveTask.status === 'provisioning'
        ? 'Starting worker environment…'
        : taskUpdates.length > 0
          ? taskUpdates[taskUpdates.length - 1]!.message
          : 'Working on this task…';

  return (
    <div
      ref={scrollRef}
      onScroll={(e) => onScrollTopChange?.(e.currentTarget.scrollTop)}
      className="mx-auto flex min-h-0 w-full max-w-[680px] flex-1 flex-col overflow-y-auto px-4 pt-[78px] pb-12 sm:px-6 sm:pt-[88px]"
    >
      {/* Header: inline back chevron + medium title */}
      <div className="flex items-center gap-1.5 min-w-0">
        {onBack ? (
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to tasks"
            title="Back to tasks"
            className="-ml-1.5 inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--ink)]"
          >
            <svg aria-hidden="true" className="size-4" viewBox="0 0 16 16" fill="none">
              <path
                d="M10 3.5L5.5 8L10 12.5"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        ) : null}
        <h1 className="m-0 min-w-0 truncate text-[20px] leading-snug font-medium tracking-[-0.01em] text-[var(--ink)]">
          {displayTitle}
        </h1>
      </div>

      {/* Task description island above metadata pills */}
      {descriptionDiffers ? (
        <div className="mt-3 rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] px-4 py-3">
          <p
            className={`m-0 text-[13.5px] leading-[1.55] text-[var(--text)] whitespace-pre-wrap break-words ${
              descriptionIsLong && !showFullDescription ? 'line-clamp-3' : ''
            }`}
          >
            {descriptionText}
          </p>
          {descriptionIsLong ? (
            <button
              type="button"
              onClick={() => setShowFullDescription((v) => !v)}
              className="mt-1.5 cursor-pointer border-0 bg-transparent p-0 text-[12px] font-medium text-[var(--muted)] transition-colors hover:text-[var(--ink)]"
            >
              {showFullDescription ? 'Show less' : 'More'}
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Metadata pills (left) and action pills (right) on the same row, same height */}
      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5" data-testid="task-metadata-pills">
          <MetadataPill
            icon={<span className={`size-[7px] rounded-full ${statusDotClass(effectiveTask.status)}`} aria-hidden="true" />}
          >
            {taskStatusLabel(effectiveTask.status, effectiveTask.pauseKind)}
          </MetadataPill>

          <MetadataPill
            icon={
              effectiveTask.target === 'computer' ? (
                <IconMacbook size={14} aria-hidden="true" className="shrink-0 text-[var(--muted)]" />
              ) : (
                <IconCloud size={14} aria-hidden="true" className="shrink-0 text-[var(--muted)]" />
              )
            }
          >
            {effectiveTask.target === 'computer' ? computerTargetLabel : 'Cloud'}
          </MetadataPill>

          {durationMs !== null ? (
            <MetadataPill
              icon={<IconClock size={14} aria-hidden="true" className="shrink-0 text-[var(--muted)]" />}
            >
              <span className="tabular-nums">{formatDurationMs(durationMs)}</span>
            </MetadataPill>
          ) : null}

          <MetadataPill>{formatDateLabel(effectiveTask.createdAt)}</MetadataPill>

          {effectiveTask.model ? (
            <MetadataPill>{formatModelLabel(effectiveTask.model)}</MetadataPill>
          ) : null}

          {effectiveTask.usage?.totalTokens ? (
            <MetadataPill>
              <span className="tabular-nums">{formatTokens(effectiveTask.usage.totalTokens)} tokens</span>
            </MetadataPill>
          ) : null}
        </div>

        {(running && onPause) || (active && onCancel) ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {running && onPause ? (
              <Button
                disabled={pausing}
                onClick={() => {
                  setPausing(true);
                  void Promise.resolve(onPause(effectiveTask)).finally(() => setPausing(false));
                }}
              >
                <IconPause size={13} aria-hidden="true" className="shrink-0" />
                <span>{pausing ? 'Pausing…' : 'Pause'}</span>
              </Button>
            ) : null}
            {active && onCancel ? (
              <Button variant="danger" onClick={() => onCancel(effectiveTask)}>
                Cancel
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Main content sections */}
      <div className="mt-6 flex flex-col gap-6">
          {paused && !pendingInputForPause && onResume ? (
            <PausedTaskCard
              taskId={effectiveTask.taskId}
              title={effectiveTask.title}
              description={effectiveTask.description}
              pauseKind={effectiveTask.pauseKind}
              pauseMessage={effectiveTask.pauseMessage}
              onResume={(msg) => onResume(effectiveTask, msg)}
            />
          ) : null}

          {inputsForTask.length > 0 ? (
            <section className="flex flex-col gap-2">
              <SectionHeading title="Needs input" />
              <div className="flex flex-col gap-2">
                {inputsForTask.map((req) => (
                  <InputRequestCard
                    key={req.id}
                    request={req}
                    onResolved={onInputResolved}
                    onOpenExternal={onOpenExternal}
                  />
                ))}
              </div>
            </section>
          ) : null}

          {effectiveTask.error ? (
            <section className="flex flex-col gap-2">
              <SectionHeading title="Error" />
              <div
                data-selectable
                className="rounded-[12px] border border-[var(--err)]/20 bg-[var(--error-bubble-bg)] px-4 py-3 text-[13.5px] leading-[1.45] text-[var(--err)] break-words"
              >
                {effectiveTask.error}
              </div>
            </section>
          ) : null}

          {/* Progress section: title outside the island, live desktop stream + steps inside */}
          {showProgressSection ? (
            <section
              aria-label={steps.length > 0 ? `Progress, ${completedSteps} of ${steps.length} done` : 'Progress'}
              data-testid="task-steps"
              className="flex flex-col gap-2"
            >
              <SectionHeading
                title="Progress"
                meta={steps.length > 0 ? `${completedSteps} of ${steps.length}` : undefined}
              />

              <div className="flex flex-col gap-3.5 rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] p-4">
                {showLiveStream ? (
                  <InlineDesktopStream
                    taskId={effectiveTask.taskId}
                    status={effectiveTask.status}
                    onExpand={onOpenPreview ? () => onOpenPreview(effectiveTask) : undefined}
                  />
                ) : null}

                {steps.length > 0 ? (
                  <div className="flex flex-col gap-3">
                    <StepProgressBar done={completedSteps} total={steps.length} />
                    <ul className="m-0 flex list-none flex-col gap-1 p-0 pt-0.5">
                      {steps.map((step, i) => (
                        <li
                          key={`${i}-${step.content}`}
                          data-step-status={step.status}
                          className="flex min-w-0 items-start gap-2.5 py-1 text-[13.5px] leading-[1.45]"
                        >
                          <StepIcon status={step.status} />
                          <span
                            className={[
                              'min-w-0 break-words',
                              step.status === 'completed'
                                ? 'text-[var(--muted)] line-through decoration-[var(--muted)]/50'
                                : 'text-[var(--text)]',
                            ].join(' ')}
                          >
                            {step.content}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : active && !paused ? (
                  <div className="flex items-center gap-2.5 text-[13px] text-[var(--muted)]">
                    <span className="size-1.5 shrink-0 rounded-full bg-[var(--warn)] animate-pulse" aria-hidden="true" />
                    <span>{waitingStatusText}</span>
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}

          {/* Result section */}
          {resultText ? (
            <section className="flex flex-col gap-2">
              <SectionHeading
                title="Result"
                action={
                  <button
                    type="button"
                    onClick={() => copyText(resultText, 'Result')}
                    className="cursor-pointer border-0 bg-transparent p-0 text-[12px] text-[var(--muted)] transition-colors hover:text-[var(--ink)]"
                  >
                    Copy
                  </button>
                }
              />
              <div
                data-selectable
                onClick={handleMarkdownClick}
                className="eevee-md rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] px-4 py-3.5 text-[14px] leading-[1.6] text-[var(--text)]"
                dangerouslySetInnerHTML={{ __html: renderedResultHtml }}
              />
            </section>
          ) : !active && !effectiveTask.error && !paused ? (
            <section className="flex flex-col gap-2">
              <SectionHeading title="Result" />
              <div className="rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] px-4 py-3.5 text-[13.5px] text-[var(--muted)]">
                No final output recorded.
              </div>
            </section>
          ) : null}

          {taskUpdates.length > 0 ? (
            <section className="flex flex-col gap-2" data-testid="task-updates">
              <SectionHeading title="Updates" />
              <div className="divide-y divide-[var(--row-divider)] rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)]">
                {taskUpdates.map((u) => (
                  <div key={u.id} className="flex items-start justify-between gap-3 px-4 py-2.5 text-[13px] leading-[1.45]">
                    <span className="min-w-0 break-words text-[var(--text)]">{u.message}</span>
                    <span className="shrink-0 text-[11.5px] tabular-nums text-[var(--muted)]">
                      {formatDateLabel(u.createdAt)}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Drive-style attachments grid */}
          {artifacts.length > 0 ? (
            <section className="flex flex-col gap-2" data-testid="task-artifacts-preview">
              <SectionHeading title="Attachments" meta={artifacts.length} />
              <TaskAttachmentGrid
                taskId={effectiveTask.taskId}
                artifacts={artifacts}
                loadedArtifacts={loadedArtifacts}
                onArtifactLoaded={(artifact) =>
                  setLoadedArtifacts((prev) => (prev[artifact.id] ? prev : { ...prev, [artifact.id]: artifact }))
                }
                onSelectArtifact={(id) => void handleDownloadAttachment(id)}
              />
            </section>
          ) : null}
      </div>
    </div>
  );
}
