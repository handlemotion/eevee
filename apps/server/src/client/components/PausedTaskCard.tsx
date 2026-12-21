/**
 * Inline Paused Task card shown in Chat and TaskDetailView when a task halts waiting on
 * an external user action (e.g. "I need you to click Yes on Gmail") or user-initiated pause.
 * Clicking Continue wakes the preserved Boat.dev sandbox and resumes without losing progress.
 */

import { useState } from 'react';
import { deriveTaskTitle, type TaskPauseKind } from '@eevee/shared';
import { PlayIcon } from '../icons.js';
import { Button } from './SettingsKit.js';

export interface PausedTaskCardProps {
  taskId: string;
  title?: string;
  description: string;
  pauseKind?: TaskPauseKind | null;
  pauseMessage?: string | null;
  onResume: (message?: string) => Promise<void> | void;
  onCancel?: () => Promise<void> | void;
  onOpenTask?: () => void;
}

export function PausedTaskCard({
  title,
  description,
  pauseKind,
  pauseMessage,
  onResume,
  onCancel,
  onOpenTask,
}: PausedTaskCardProps) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const displayTitle = deriveTaskTitle(description, title);
  const badgeText = pauseKind === 'user' ? 'Paused' : 'Waiting on you';
  const bodyText =
    pauseMessage?.trim() ||
    (pauseKind === 'user'
      ? 'This task is paused. Continue whenever you are ready.'
      : 'Waiting on your confirmation to continue.');

  const submitResume = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await onResume(note.trim() || undefined);
      setNote('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      role="alert"
      data-testid="paused-task-card"
      onSubmit={(e) => void submitResume(e)}
      className="animate-rise-in my-2 flex min-w-0 flex-col gap-3 rounded-[14px] border border-[var(--card-border)] bg-[var(--card-bg)] p-3.5"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="size-2 shrink-0 rounded-full bg-[var(--warn)]" aria-hidden="true" />
            <span className="text-[11.5px] font-medium text-[var(--warn)]">{badgeText}</span>
            <span className="text-[11.5px] text-[var(--muted)]">·</span>
            <span className="truncate text-[12.5px] text-[var(--muted)]">{displayTitle}</span>
          </div>
          <p className="m-0 mt-1.5 text-[13.5px] leading-[1.45] font-medium text-[var(--ink)]">{bodyText}</p>
        </div>
        {onOpenTask ? (
          <button
            type="button"
            onClick={onOpenTask}
            className="shrink-0 cursor-pointer rounded-[6px] border-0 bg-transparent px-2 py-1 text-[12px] text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--ink)]"
          >
            View task
          </button>
        ) : null}
      </div>

      <input
        type="text"
        value={note}
        disabled={busy}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Optional note (e.g. Clicked yes on Gmail)"
        aria-label="Optional continuation message"
        className="h-8 w-full rounded-[8px] border border-transparent bg-[var(--input-bg)] px-2.5 text-[13px] text-[var(--text)] placeholder:text-[var(--muted)] outline-none transition-[border-color] duration-150 focus:border-[var(--accent-ring)]"
      />

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" disabled={busy}>
          <PlayIcon />
          <span>{busy ? 'Resuming…' : 'Continue'}</span>
        </Button>
        {onCancel ? (
          <Button type="button" disabled={busy} onClick={() => void onCancel()}>
            Cancel
          </Button>
        ) : null}
        <span className="ml-auto text-[11.5px] text-[var(--muted)]">Progress &amp; session saved</span>
      </div>
    </form>
  );
}
