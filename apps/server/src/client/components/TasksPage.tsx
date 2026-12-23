import { useMemo, type RefObject } from 'react';
import { IconMagnifyingGlass2 } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconMagnifyingGlass2';
import { deriveTaskTitle, type TaskPauseKind } from '@eevee/shared';
import { Button } from './Primitives.js';
import type { TaskViewStatus } from './TaskDetailView.js';

export interface TaskListItem {
  id: string;
  taskId: string;
  title?: string;
  description: string;
  target: 'cloud' | 'computer' | 'boat';
  status: TaskViewStatus;
  error?: string;
  pauseKind?: TaskPauseKind | null;
  pauseMessage?: string | null;
  durationMs?: number;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

function isTaskActive(status: TaskViewStatus): boolean {
  return status === 'queued' || status === 'provisioning' || status === 'running' || status === 'paused';
}

function statusLabel(status: TaskViewStatus, pauseKind?: TaskPauseKind | null): string {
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
      return 'bg-[var(--muted)]/50';
    case 'paused':
      return 'bg-[var(--warn)]';
    case 'queued':
    case 'provisioning':
    case 'running':
      return 'bg-[var(--warn)] animate-pulse';
  }
}

function formatTaskDate(ms: number): string {
  const date = new Date(ms);
  const now = new Date();
  const diffSec = Math.max(0, Math.floor((now.getTime() - ms) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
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

function TaskRow({
  task,
  computerTargetLabel,
  onSelect,
  onResume,
  onCancel,
}: {
  task: TaskListItem;
  computerTargetLabel: string;
  onSelect: () => void;
  onResume?: () => void;
  onCancel?: () => void;
}) {
  const active = isTaskActive(task.status);
  const title = deriveTaskTitle(task.description, task.title);
  const timestamp = active ? task.createdAt : (task.finishedAt ?? task.updatedAt);

  return (
    <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 transition-colors hover:bg-[var(--row-hover)]">
      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 border-0 bg-transparent p-0 text-left"
      >
        <div className="flex items-center gap-2">
          <span className={`size-1.5 shrink-0 rounded-full ${statusDotClass(task.status)}`} aria-hidden="true" />
          <span className="truncate text-[13.5px] font-medium text-[var(--ink)]">{title}</span>
        </div>
        <span className="truncate text-[12px] text-[var(--muted)]">
          {statusLabel(task.status, task.pauseKind)}
          {task.status === 'paused' && task.pauseMessage ? ` · ${task.pauseMessage}` : ''} ·{' '}
          {formatTaskDate(timestamp)} · {task.target === 'computer' ? computerTargetLabel : 'Cloud'}
        </span>
      </button>

      {active && (onResume || onCancel) ? (
        <div className="flex shrink-0 items-center gap-1.5">
          {task.status === 'paused' && onResume ? (
            <Button variant="primary" onClick={onResume}>
              Continue
            </Button>
          ) : null}
          {onCancel ? <Button onClick={onCancel}>Cancel</Button> : null}
        </div>
      ) : null}
    </div>
  );
}

export interface TasksPageProps {
  tasks: readonly TaskListItem[];
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  computerTargetLabel: string;
  onSelectTask: (taskId: string) => void;
  onResumeTask: (task: TaskListItem) => void;
  onCancelTask: (task: TaskListItem) => void;
  scrollRef?: RefObject<HTMLDivElement | null>;
  onScrollTopChange?: (scrollTop: number) => void;
}

export function TasksPage({
  tasks,
  searchQuery,
  onSearchQueryChange,
  computerTargetLabel,
  onSelectTask,
  onResumeTask,
  onCancelTask,
  scrollRef,
  onScrollTopChange,
}: TasksPageProps) {
  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return tasks;
    return tasks.filter(
      (t) =>
        t.description.toLowerCase().includes(q) ||
        (t.title ?? '').toLowerCase().includes(q) ||
        t.status.toLowerCase().includes(q),
    );
  }, [tasks, searchQuery]);

  const activeTasks = useMemo(() => filteredTasks.filter((t) => isTaskActive(t.status)), [filteredTasks]);
  const pastTasks = useMemo(() => filteredTasks.filter((t) => !isTaskActive(t.status)), [filteredTasks]);

  return (
    <div
      ref={scrollRef}
      onScroll={(e) => onScrollTopChange?.(e.currentTarget.scrollTop)}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 pt-[76px] pb-8 sm:px-6 sm:pt-[84px] sm:pb-12"
    >
      <div className="mx-auto flex w-full max-w-[540px] flex-col gap-5">
        <label className="flex h-9 w-full cursor-text items-center gap-2 rounded-[10px] border border-[var(--card-border)] bg-[var(--card-bg)] px-3 text-[13.5px] text-[var(--muted)] transition-colors focus-within:border-[var(--composer-border-focus)]">
          <IconMagnifyingGlass2 size={15} aria-hidden="true" className="shrink-0" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            placeholder="Search tasks"
            aria-label="Search tasks"
            className="w-full cursor-text border-0 bg-transparent p-0 text-[13.5px] text-[var(--ink)] placeholder:text-[var(--muted)] outline-none"
          />
        </label>

        {filteredTasks.length === 0 ? (
          <div className="rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)] px-4 py-8 text-center">
            <div className="text-[13.5px] font-medium text-[var(--ink)]">
              {searchQuery.trim() ? 'No matching tasks' : 'No tasks yet'}
            </div>
            <div className="mt-1 text-[12.5px] text-[var(--muted)]">
              {searchQuery.trim()
                ? 'Try a different search term.'
                : 'Ask Eevee to run a background task on your Mac or in the cloud.'}
            </div>
          </div>
        ) : (
          <>
            {activeTasks.length > 0 ? (
              <section className="flex flex-col gap-2">
                <h2 className="m-0 px-1 text-[13px] font-normal text-[var(--muted)]">Active</h2>
                <div className="divide-y divide-[var(--row-divider)] overflow-hidden rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)]">
                  {activeTasks.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      computerTargetLabel={computerTargetLabel}
                      onSelect={() => onSelectTask(task.id)}
                      onResume={() => onResumeTask(task)}
                      onCancel={() => onCancelTask(task)}
                    />
                  ))}
                </div>
              </section>
            ) : null}

            {pastTasks.length > 0 ? (
              <section className="flex flex-col gap-2">
                <h2 className="m-0 px-1 text-[13px] font-normal text-[var(--muted)]">
                  {activeTasks.length > 0 ? 'History' : 'Tasks'}
                </h2>
                <div className="divide-y divide-[var(--row-divider)] overflow-hidden rounded-[12px] border border-[var(--card-border)] bg-[var(--card-bg)]">
                  {pastTasks.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      computerTargetLabel={computerTargetLabel}
                      onSelect={() => onSelectTask(task.id)}
                    />
                  ))}
                </div>
              </section>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
