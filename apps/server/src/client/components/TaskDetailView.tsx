import { useEffect, useMemo, useState, type RefObject } from 'react';
import {
  deriveTaskTitle,
  type InputRequestView,
  type TaskArtifact,
  type TaskArtifactKind,
  type TaskArtifactSummary,
  type TaskPauseKind,
  type TaskStep,
  type TaskUpdateItem,
  type TaskUsage,
} from '@eevee/shared';
import { api } from '../api.js';
import { PauseIcon } from '../icons.js';
import { renderChatMarkdown } from '../lib/chat-markdown.js';
import { InputRequestCard } from './InputRequestCard.js';
import { PausedTaskCard } from './PausedTaskCard.js';
import { Button } from './Primitives.js';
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

type DetailTab = 'overview' | 'artifacts' | 'logs';

function isTaskActive(status: TaskViewStatus): boolean {
  return status === 'queued' || status === 'provisioning' || status === 'running' || status === 'paused';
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
      return pauseKind === 'user' ? 'Paused' : 'Waiting';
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
      return 'bg-[var(--muted)]';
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

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

const ARTIFACT_KIND_LABEL: Record<TaskArtifactKind, string> = {
  doc: 'Document',
  table: 'Table',
  image: 'Image',
  file: 'File',
};

function StepIcon({ status }: { status: TaskStep['status'] }) {
  if (status === 'completed') {
    return (
      <svg
        aria-label="Completed"
        className="mt-[2px] size-4 shrink-0 text-[var(--ok)]"
        viewBox="0 0 16 16"
        fill="none"
      >
        <circle cx="8" cy="8" r="7" fill="currentColor" fillOpacity="0.16" />
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.4" />
        <path
          d="M5.2 8.2L7.1 10.1L10.9 6.1"
          stroke="currentColor"
          strokeWidth="1.5"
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
        strokeWidth="1.4"
        strokeDasharray="2.6 2.4"
      />
    </svg>
  );
}

function ArtifactKindIcon({ kind }: { kind: TaskArtifactKind }) {
  if (kind === 'table') {
    return (
      <svg aria-hidden="true" className="size-4" viewBox="0 0 16 16" fill="none">
        <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.4" />
        <path d="M2 6H14M6.5 6V13.5M10.5 6V13.5M2 9.75H14" stroke="currentColor" strokeWidth="1.2" />
      </svg>
    );
  }
  if (kind === 'image') {
    return (
      <svg aria-hidden="true" className="size-4" viewBox="0 0 16 16" fill="none">
        <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.4" />
        <circle cx="5.5" cy="6" r="1.2" fill="currentColor" />
        <path
          d="M2.5 11.5L6 8.3L8.6 10.6L10.8 8.7L13.5 11.5"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" className="size-4" viewBox="0 0 16 16" fill="none">
      <path
        d="M4.2 2H9.6L12.5 4.9V13C12.5 13.55 12.05 14 11.5 14H4.2C3.65 14 3.2 13.55 3.2 13V3C3.2 2.45 3.65 2 4.2 2Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M5.5 7.5H10.2M5.5 10.2H8.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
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
      className="inline-flex items-center gap-1.5 rounded-[9px] border border-[var(--card-border)] bg-[var(--card-bg)] px-2.5 py-[5px] text-[12.5px] leading-none font-medium text-[var(--text)]"
    >
      {icon}
      <span>{children}</span>
    </span>
  );
}

function TabPill({
  active,
  onClick,
  children,
  badge,
  dotError,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  badge?: number;
  dotError?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={[
        'inline-flex cursor-pointer items-center gap-1.5 rounded-[9px] border px-2.5 py-[5px] text-[12.5px] leading-none font-medium transition-colors',
        active
          ? 'border-[var(--composer-border-focus)] bg-[var(--sidebar-item-active)] text-[var(--ink)]'
          : 'border-[var(--card-border)] bg-[var(--card-bg)] text-[var(--muted)] hover:bg-[var(--row-hover)] hover:text-[var(--text)]',
      ].join(' ')}
    >
      {dotError ? <span className="size-1.5 rounded-full bg-[var(--err)]" aria-hidden="true" /> : null}
      <span>{children}</span>
      {typeof badge === 'number' && badge > 0 ? (
        <span className="rounded-full bg-[var(--icon-bg)] px-1.5 py-[1px] text-[11px] tabular-nums text-[var(--muted)]">
          {badge}
        </span>
      ) : null}
    </button>
  );
}

export interface TaskDetailViewProps {
  task: TaskDetailModel;
  taskInputs?: InputRequestView[];
  onPause?: (task: TaskDetailModel) => Promise<void> | void;
  onResume?: (task: TaskDetailModel, message?: string) => Promise<void> | void;
  onInputResolved?: (res: { request: InputRequestView; status: 'provided' | 'dismissed'; names: string[]; resumed?: boolean }) => void;
  onCancel?: (task: TaskDetailModel) => void;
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
  onOpenExternal,
  onBack,
  scrollRef,
  onScrollTopChange,
  computerTargetLabel = 'Computer',
}: TaskDetailViewProps) {
  const [activeTab, setActiveTab] = useState<DetailTab>('overview');
  const [showFullPrompt, setShowFullPrompt] = useState(false);
  const [stepsExpanded, setStepsExpanded] = useState(true);
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [loadedArtifacts, setLoadedArtifacts] = useState<Record<string, TaskArtifact>>({});
  const [artifactLoading, setArtifactLoading] = useState(false);
  const [artifactError, setArtifactError] = useState<string | null>(null);
  const [pausing, setPausing] = useState(false);
  const [hydratedTask, setHydratedTask] = useState<TaskDetailModel | null>(null);
  const [taskUpdates, setTaskUpdates] = useState<TaskUpdateItem[]>(task.updates ?? []);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const effectiveTask = hydratedTask && hydratedTask.taskId === task.taskId ? { ...task, ...hydratedTask } : task;
  const active = isTaskActive(effectiveTask.status);
  const running = effectiveTask.status === 'running';
  const paused = effectiveTask.status === 'paused';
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
  const promptDiffersFromTitle = effectiveTask.description.trim() !== displayTitle.trim();
  const steps = effectiveTask.steps ?? [];
  const completedSteps = useMemo(() => steps.filter((s) => s.status === 'completed').length, [steps]);
  const artifacts = effectiveTask.artifacts ?? [];
  const toolsUsed = effectiveTask.toolsUsed ?? [];
  const resultText = (effectiveTask.result ?? effectiveTask.output ?? '').trim();

  // Reset per-task view state when switching tasks.
  useEffect(() => {
    setActiveTab('overview');
    setShowFullPrompt(false);
    setStepsExpanded(true);
    setSelectedArtifactId(null);
    setArtifactError(null);
    setHydratedTask(null);
    setTaskUpdates(task.updates ?? []);
  }, [task.taskId]);

  // Fetch full task details (status, result, stdout, stderr, steps, updates, inputs) and
  // poll every 3s while active so live progress is always visible instead of opaque.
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

  // Auto-select the first artifact when entering the Artifacts tab.
  useEffect(() => {
    if (activeTab === 'artifacts' && !selectedArtifactId && artifacts.length > 0) {
      setSelectedArtifactId(artifacts[0]!.id);
    }
  }, [activeTab, selectedArtifactId, artifacts]);

  // Lazily fetch the selected artifact's full content from `/v1/tasks/:id/artifacts/:artifactId`.
  useEffect(() => {
    if (!selectedArtifactId || loadedArtifacts[selectedArtifactId]) return;
    let cancelled = false;
    setArtifactLoading(true);
    setArtifactError(null);
    api<{ artifact?: TaskArtifact }>(
      `/v1/tasks/${encodeURIComponent(task.taskId)}/artifacts/${encodeURIComponent(selectedArtifactId)}`,
    )
      .then((res) => {
        if (cancelled) return;
        if (res.artifact) {
          setLoadedArtifacts((prev) => ({ ...prev, [selectedArtifactId]: res.artifact! }));
        } else {
          setArtifactError('Artifact not found.');
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setArtifactError(err instanceof Error ? err.message : 'Could not load artifact.');
      })
      .finally(() => {
        if (!cancelled) setArtifactLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedArtifactId, task.taskId, loadedArtifacts]);

  const durationMs = useMemo(() => {
    if (typeof task.durationMs === 'number' && task.durationMs > 0) return task.durationMs;
    const start = task.startedAt ?? task.createdAt;
    if (active) return Math.max(0, nowTick - start);
    if (task.finishedAt) return Math.max(0, task.finishedAt - start);
    return null;
  }, [task.durationMs, task.startedAt, task.createdAt, task.finishedAt, active, nowTick]);

  const renderedResultHtml = useMemo(
    () => (resultText ? renderChatMarkdown(resultText) : ''),
    [resultText],
  );

  const selectedArtifact = selectedArtifactId ? loadedArtifacts[selectedArtifactId] : undefined;
  const selectedArtifactSummary = selectedArtifactId
    ? artifacts.find((a) => a.id === selectedArtifactId)
    : undefined;

  const renderedArtifactHtml = useMemo(() => {
    if (!selectedArtifact) return '';
    if (selectedArtifact.kind === 'doc' || selectedArtifact.kind === 'table') {
      return renderChatMarkdown(selectedArtifact.content);
    }
    return '';
  }, [selectedArtifact]);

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

  const openArtifactInTab = (artifactId: string) => {
    setSelectedArtifactId(artifactId);
    setActiveTab('artifacts');
  };

  const hasLogs = Boolean(
    effectiveTask.stderr ||
      (effectiveTask.output && effectiveTask.output !== resultText) ||
      toolsUsed.length > 0 ||
      effectiveTask.usage,
  );

  return (
    <div
      ref={scrollRef}
      onScroll={(e) => onScrollTopChange?.(e.currentTarget.scrollTop)}
      className="mx-auto flex min-h-0 w-full max-w-[720px] flex-1 flex-col overflow-y-auto px-3.5 pt-[88px] pb-8 sm:px-6 sm:pt-[104px]"
    >
      {onBack ? (
        <button
          type="button"
          onClick={onBack}
          className="mb-4 inline-flex w-fit cursor-pointer items-center gap-1.5 rounded-[7px] border-0 bg-transparent px-1.5 py-1 -ml-1.5 text-[13px] font-normal text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--ink)]"
        >
          <svg aria-hidden="true" className="size-3.5" viewBox="0 0 16 16" fill="none">
            <path
              d="M10 3.5L5.5 8L10 12.5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>Tasks</span>
        </button>
      ) : null}
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="m-0 text-[20px] leading-snug font-medium tracking-[-0.01em] text-[var(--ink)]">
            {displayTitle}
          </h1>
          {promptDiffersFromTitle ? (
            <div className="mt-1.5">
              <button
                type="button"
                onClick={() => setShowFullPrompt((v) => !v)}
                className="group inline-flex max-w-full cursor-pointer items-center gap-1.5 text-left text-[12.5px] text-[var(--muted)] transition-colors hover:text-[var(--text)]"
              >
                <span className={showFullPrompt ? 'whitespace-pre-wrap break-words' : 'truncate'}>
                  {task.description}
                </span>
                <span className="shrink-0 text-[11.5px] opacity-70 group-hover:opacity-100">
                  {showFullPrompt ? 'Hide' : 'Prompt'}
                </span>
              </button>
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {running && onPause ? (
            <Button
              disabled={pausing}
              onClick={() => {
                setPausing(true);
                void Promise.resolve(onPause(task)).finally(() => setPausing(false));
              }}
            >
              <PauseIcon />
              <span>{pausing ? 'Pausing…' : 'Pause'}</span>
            </Button>
          ) : null}
          {active && onCancel ? <Button onClick={() => onCancel(task)}>Cancel</Button> : null}
        </div>
      </div>

      {/* Row 1: Image-2 style metadata pills */}
      <div className="mt-4 flex flex-wrap items-center gap-1.5" data-testid="task-metadata-pills">
        <MetadataPill
          icon={<span className={`size-2 rounded-full ${statusDotClass(effectiveTask.status)}`} aria-hidden="true" />}
        >
          {taskStatusLabel(effectiveTask.status, effectiveTask.pauseKind)}
        </MetadataPill>

        <MetadataPill
          icon={
            effectiveTask.target === 'computer' ? (
              <svg aria-hidden="true" className="size-3.5 text-[var(--muted)]" viewBox="0 0 16 16" fill="none">
                <rect x="2" y="3" width="12" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
                <path d="M1 12.5H15" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            ) : (
              <svg aria-hidden="true" className="size-3.5 text-[var(--muted)]" viewBox="0 0 16 16" fill="none">
                <path
                  d="M4.5 12H11.8C13.3 12 14.5 10.9 14.5 9.5C14.5 8.2 13.5 7.1 12.2 7C11.8 4.9 10 3.5 7.9 3.5C5.6 3.5 3.8 5.2 3.6 7.4C2.4 7.7 1.5 8.7 1.5 9.9C1.5 11.1 2.8 12 4.5 12Z"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinejoin="round"
                />
              </svg>
            )
          }
        >
          {effectiveTask.target === 'computer' ? computerTargetLabel : 'Cloud'}
        </MetadataPill>

        {task.model ? (
          <MetadataPill
            icon={
              <svg aria-hidden="true" className="size-3.5 text-[var(--muted)]" viewBox="0 0 16 16" fill="none">
                <path
                  d="M8 2L9.5 6.5L14 8L9.5 9.5L8 14L6.5 9.5L2 8L6.5 6.5L8 2Z"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinejoin="round"
                />
              </svg>
            }
          >
            {formatModelLabel(task.model)}
          </MetadataPill>
        ) : null}

        {durationMs !== null ? (
          <MetadataPill
            icon={
              <svg aria-hidden="true" className="size-3.5 text-[var(--muted)]" viewBox="0 0 16 16" fill="none">
                <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.35" />
                <path d="M8 4.8V8.2L10.3 9.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
              </svg>
            }
          >
            <span className="tabular-nums">{formatDurationMs(durationMs)}</span>
          </MetadataPill>
        ) : null}

        <MetadataPill>{formatDateLabel(task.createdAt)}</MetadataPill>

        {toolsUsed.length > 0 ? (
          <MetadataPill title={toolsUsed.join(', ')}>
            {toolsUsed.length <= 2 ? toolsUsed.join(' · ') : `${toolsUsed.slice(0, 2).join(' · ')} +${toolsUsed.length - 2}`}
          </MetadataPill>
        ) : null}
      </div>

      {/* Row 2: Section pill tabs */}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Task sections">
        <TabPill active={activeTab === 'overview'} onClick={() => setActiveTab('overview')}>
          Overview
        </TabPill>
        {artifacts.length > 0 ? (
          <TabPill
            active={activeTab === 'artifacts'}
            onClick={() => setActiveTab('artifacts')}
            badge={artifacts.length}
          >
            Artifacts
          </TabPill>
        ) : null}
        {hasLogs ? (
          <TabPill
            active={activeTab === 'logs'}
            onClick={() => setActiveTab('logs')}
            dotError={task.status === 'failed'}
          >
            Logs
          </TabPill>
        ) : null}
      </div>

      {/* OVERVIEW TAB */}
      {activeTab === 'overview' ? (
        <div className="mt-5 flex flex-col gap-5">
          {paused && !pendingInputForPause && onResume ? (
            <PausedTaskCard
              taskId={task.taskId}
              title={task.title}
              description={task.description}
              pauseKind={task.pauseKind}
              pauseMessage={task.pauseMessage}
              onResume={(msg) => onResume(task, msg)}
            />
          ) : null}

          {inputsForTask.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              {inputsForTask.map((req) => (
                <InputRequestCard
                  key={req.id}
                  request={req}
                  onResolved={onInputResolved}
                  onOpenExternal={onOpenExternal}
                />
              ))}
            </div>
          ) : null}

          {effectiveTask.error ? (
            <div
              data-selectable
              className="flex items-start justify-between gap-3 rounded-[12px] bg-[var(--error-bubble-bg)] px-4 py-3 text-[13.5px] leading-[1.45] text-[var(--err)]"
            >
              <span className="min-w-0 break-words">{effectiveTask.error}</span>
              {hasLogs ? (
                <button
                  type="button"
                  onClick={() => setActiveTab('logs')}
                  className="shrink-0 cursor-pointer rounded-[7px] bg-[var(--btn-bg)] px-2.5 py-1 text-[12px] font-medium text-[var(--text)] hover:bg-[var(--btn-hover)]"
                >
                  View logs
                </button>
              ) : null}
            </div>
          ) : null}

          {/* Steps card (handlemotion/dorks TodoCard abstraction) */}
          {steps.length > 0 ? (
            <section
              aria-label={`Steps, ${completedSteps} of ${steps.length} done`}
              data-testid="task-steps"
              className="flex flex-col gap-2.5 rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] px-4 py-3.5"
            >
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setStepsExpanded((v) => !v)}
                  className="inline-flex cursor-pointer items-center gap-2 text-[12.5px] font-medium text-[var(--muted)] hover:text-[var(--text)]"
                >
                  <span>Steps</span>
                  <span className="tabular-nums text-[var(--text)]">
                    {completedSteps}/{steps.length}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setStepsExpanded((v) => !v)}
                  className="cursor-pointer text-[12px] text-[var(--muted)] hover:text-[var(--text)]"
                >
                  {stepsExpanded ? 'Hide' : 'Show'}
                </button>
              </div>
              <StepProgressBar done={completedSteps} total={steps.length} />
              {stepsExpanded ? (
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0 pt-0.5">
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
                            ? 'text-[var(--muted)] line-through decoration-[var(--muted)]/55'
                            : 'text-[var(--text)]',
                        ].join(' ')}
                      >
                        {step.content}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          ) : null}

          {/* Result (rendered Markdown) */}
          {resultText ? (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-medium text-[var(--muted)]">Result</span>
                <button
                  type="button"
                  onClick={() => copyText(resultText, 'Result')}
                  className="cursor-pointer rounded-[6px] px-2 py-0.5 text-[12px] text-[var(--muted)] hover:bg-[var(--row-hover)] hover:text-[var(--text)]"
                >
                  Copy
                </button>
              </div>
              <div
                data-selectable
                onClick={handleMarkdownClick}
                className="eevee-md rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] px-4 py-3.5 text-[14px] leading-[1.55] text-[var(--text)]"
                dangerouslySetInnerHTML={{ __html: renderedResultHtml }}
              />
            </section>
          ) : active && !paused ? (
            <div className="flex flex-col gap-2 rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] px-4 py-3.5 text-[13.5px] text-[var(--muted)]">
              <div className="flex items-center gap-2.5">
                <span className="size-2 shrink-0 rounded-full bg-[var(--warn)] animate-pulse" aria-hidden="true" />
                <span>
                  {effectiveTask.status === 'queued'
                    ? effectiveTask.target === 'computer'
                      ? nowTick - effectiveTask.createdAt > 20_000
                        ? `Still queued — waiting for ${computerTargetLabel} to come online and claim this task.`
                        : `Waiting for ${computerTargetLabel} to pick up this task…`
                      : nowTick - effectiveTask.createdAt > 20_000
                        ? 'Still queued — waking cloud worker…'
                        : 'Waiting for cloud worker to claim this task…'
                    : effectiveTask.status === 'provisioning'
                      ? 'Starting worker environment…'
                      : taskUpdates.length > 0
                        ? taskUpdates[taskUpdates.length - 1]!.message
                        : steps.find((s) => s.status === 'in_progress')?.content ?? 'Running…'}
                </span>
              </div>
              {effectiveTask.output && effectiveTask.output.trim() ? (
                <pre className="m-0 max-h-[140px] overflow-auto rounded-[8px] bg-[var(--input-bg)] px-3 py-2 font-mono text-[11.5px] leading-[1.45] text-[var(--text)] whitespace-pre-wrap break-words">
                  {effectiveTask.output.trim().split('\n').slice(-6).join('\n')}
                </pre>
              ) : null}
            </div>
          ) : !effectiveTask.error && !paused ? (
            <div className="rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] px-4 py-3.5 text-[13.5px] text-[var(--muted)]">
              No final output recorded.
            </div>
          ) : null}

          {taskUpdates.length > 0 ? (
            <section className="flex flex-col gap-2" data-testid="task-updates">
              <span className="text-[12px] font-medium text-[var(--muted)]">Updates</span>
              <div className="flex flex-col gap-1.5 rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] px-4 py-3">
                {taskUpdates.map((u) => (
                  <div key={u.id} className="flex items-start justify-between gap-3 text-[13px] leading-[1.45]">
                    <span className="min-w-0 break-words text-[var(--text)]">{u.message}</span>
                    <span className="shrink-0 text-[11.5px] text-[var(--muted)] tabular-nums">
                      {formatDateLabel(u.createdAt)}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Artifacts preview cards (handlemotion/dorks ArtifactCard abstraction) */}
          {artifacts.length > 0 ? (
            <section className="flex flex-col gap-2" data-testid="task-artifacts-preview">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-medium text-[var(--muted)]">
                  Artifacts ({artifacts.length})
                </span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {artifacts.map((art) => (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => openArtifactInTab(art.id)}
                    className="flex min-w-0 cursor-pointer items-center gap-3 rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] px-3 py-2.5 text-left transition-colors hover:bg-[var(--row-hover)]"
                  >
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-[8px] bg-[var(--icon-bg)] text-[var(--muted)]">
                      <ArtifactKindIcon kind={art.kind} />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-[13.5px] font-medium text-[var(--ink)]">
                        {art.title}
                      </span>
                      <span className="truncate text-[12px] text-[var(--muted)]">
                        {ARTIFACT_KIND_LABEL[art.kind]}
                        {art.summary ? ` · ${art.summary}` : ''}
                      </span>
                    </span>
                    <svg
                      aria-hidden="true"
                      className="size-4 shrink-0 text-[var(--muted)]"
                      viewBox="0 0 16 16"
                      fill="none"
                    >
                      <path
                        d="M6 3.5L10.5 8L6 12.5"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                ))}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      {/* ARTIFACTS TAB */}
      {activeTab === 'artifacts' ? (
        <div className="mt-5 flex flex-col gap-4">
          {artifacts.length > 1 ? (
            <div className="flex flex-wrap gap-1.5">
              {artifacts.map((art) => (
                <button
                  key={art.id}
                  type="button"
                  onClick={() => setSelectedArtifactId(art.id)}
                  className={[
                    'inline-flex cursor-pointer items-center gap-1.5 rounded-[9px] border px-2.5 py-1.5 text-[12.5px] font-medium transition-colors',
                    selectedArtifactId === art.id
                      ? 'border-[var(--composer-border-focus)] bg-[var(--sidebar-item-active)] text-[var(--ink)]'
                      : 'border-[var(--card-border)] bg-[var(--card-bg)] text-[var(--muted)] hover:bg-[var(--row-hover)] hover:text-[var(--text)]',
                  ].join(' ')}
                >
                  <ArtifactKindIcon kind={art.kind} />
                  <span className="max-w-[200px] truncate">{art.title}</span>
                </button>
              ))}
            </div>
          ) : null}

          {selectedArtifactSummary ? (
            <div className="rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)]">
              <div className="flex items-center justify-between gap-3 border-b border-[var(--row-divider)] px-4 py-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-[7px] bg-[var(--icon-bg)] text-[var(--muted)]">
                    <ArtifactKindIcon kind={selectedArtifactSummary.kind} />
                  </span>
                  <div className="min-w-0">
                    <div className="truncate text-[14px] font-medium text-[var(--ink)]">
                      {selectedArtifactSummary.title}
                    </div>
                    <div className="text-[11.5px] text-[var(--muted)]">
                      {ARTIFACT_KIND_LABEL[selectedArtifactSummary.kind]}
                    </div>
                  </div>
                </div>
                {selectedArtifact && selectedArtifact.kind !== 'image' ? (
                  <button
                    type="button"
                    onClick={() => copyText(selectedArtifact.content, selectedArtifact.title)}
                    className="cursor-pointer rounded-[7px] bg-[var(--btn-bg)] px-2.5 py-1 text-[12px] font-medium text-[var(--text)] hover:bg-[var(--btn-hover)]"
                  >
                    Copy
                  </button>
                ) : null}
              </div>

              <div className="p-4">
                {artifactLoading && !selectedArtifact ? (
                  <div className="text-[13px] text-[var(--muted)]">Loading artifact…</div>
                ) : artifactError ? (
                  <div className="text-[13px] text-[var(--err)]">{artifactError}</div>
                ) : selectedArtifact ? (
                  selectedArtifact.kind === 'image' ? (
                    selectedArtifact.content.startsWith('data:image/') ||
                    /^https?:\/\//i.test(selectedArtifact.content) ? (
                      <img
                        src={selectedArtifact.content}
                        alt={selectedArtifact.title}
                        className="max-h-[540px] w-auto max-w-full rounded-[8px] border border-[var(--card-border)]"
                      />
                    ) : (
                      <div className="text-[13px] text-[var(--muted)]">Unsupported image format.</div>
                    )
                  ) : selectedArtifact.kind === 'doc' || selectedArtifact.kind === 'table' ? (
                    <div
                      data-selectable
                      onClick={handleMarkdownClick}
                      className="eevee-md text-[14px] leading-[1.55] text-[var(--text)]"
                      dangerouslySetInnerHTML={{ __html: renderedArtifactHtml }}
                    />
                  ) : (
                    <pre
                      data-selectable
                      className="m-0 overflow-x-auto whitespace-pre-wrap break-words rounded-[8px] bg-[var(--dork-bubble)] p-3 font-mono text-[12px] leading-[1.5] text-[var(--text)]"
                    >
                      {selectedArtifact.content}
                    </pre>
                  )
                ) : null}
              </div>
            </div>
          ) : (
            <div className="rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] px-4 py-3.5 text-[13.5px] text-[var(--muted)]">
              No artifacts saved for this task.
            </div>
          )}
        </div>
      ) : null}

      {/* LOGS TAB */}
      {activeTab === 'logs' ? (
        <div className="mt-5 flex flex-col gap-4">
          {toolsUsed.length > 0 || effectiveTask.usage ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {toolsUsed.map((tool) => (
                <MetadataPill key={tool}>{tool}</MetadataPill>
              ))}
              {effectiveTask.usage?.totalTokens ? (
                <MetadataPill>{formatTokens(effectiveTask.usage.totalTokens)} tokens</MetadataPill>
              ) : null}
            </div>
          ) : null}

          {effectiveTask.stderr ? (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-medium text-[var(--muted)]">Stderr</span>
                <button
                  type="button"
                  onClick={() => copyText(effectiveTask.stderr!, 'Logs')}
                  className="cursor-pointer rounded-[6px] px-2 py-0.5 text-[12px] text-[var(--muted)] hover:bg-[var(--row-hover)] hover:text-[var(--text)]"
                >
                  Copy
                </button>
              </div>
              <pre
                data-selectable
                className="m-0 max-h-[380px] overflow-auto whitespace-pre-wrap break-words rounded-[12px] border border-[var(--card-border)] bg-[var(--dork-bubble)] px-4 py-3 font-mono text-[12px] leading-[1.5] text-[var(--muted)]"
              >
                {effectiveTask.stderr}
              </pre>
            </section>
          ) : null}

          {effectiveTask.output && effectiveTask.output !== resultText ? (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-medium text-[var(--muted)]">Raw stream output</span>
                <button
                  type="button"
                  onClick={() => copyText(effectiveTask.output!, 'Raw output')}
                  className="cursor-pointer rounded-[6px] px-2 py-0.5 text-[12px] text-[var(--muted)] hover:bg-[var(--row-hover)] hover:text-[var(--text)]"
                >
                  Copy
                </button>
              </div>
              <pre
                data-selectable
                className="m-0 max-h-[320px] overflow-auto whitespace-pre-wrap break-words rounded-[12px] border border-[var(--card-border)] bg-[var(--dork-bubble)] px-4 py-3 font-mono text-[11.5px] leading-[1.5] text-[var(--muted)]"
              >
                {effectiveTask.output}
              </pre>
            </section>
          ) : null}

          {!effectiveTask.stderr && !(effectiveTask.output && effectiveTask.output !== resultText) ? (
            <div className="rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] px-4 py-3.5 text-[13.5px] text-[var(--muted)]">
              No stderr or raw logs for this task.
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
