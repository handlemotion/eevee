/**
 * Inline Paused Task card shown in Chat when a task halts waiting on
 * an external user action (e.g. "I need you to click Yes on Gmail") or user-initiated pause.
 * Clicking Continue wakes the persistent cloud worker and resumes without losing progress.
 */

import { useState } from 'react';
import { deriveTaskTitle, type TaskPauseKind } from '@eevee/shared';
import { PlayIcon } from '../icons.js';
import { Button, RowDivider, StatusDot, TextInput } from './SettingsKit.js';
import { CHAT_CARD_SURFACE_CLASS, CHAT_CARD_WIDTH_CLASS, SmoothHeight } from './SmoothHeight.js';

export interface PausedTaskCardProps {
  taskId: string;
  title?: string;
  description: string;
  pauseKind?: TaskPauseKind | null;
  pauseMessage?: string | null;
  onResume: (message?: string) => Promise<void> | void;
  onCancel?: () => Promise<void> | void;
  /** Opens Eevee's screen, for a task that has one. */
  onView?: () => void;
}

export function PausedTaskCard({
  title,
  description,
  pauseKind,
  pauseMessage,
  onResume,
  onCancel,
  onView,
}: PausedTaskCardProps) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const displayTitle = deriveTaskTitle(description, title);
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
    <SmoothHeight className={`${CHAT_CARD_WIDTH_CLASS} ${CHAT_CARD_SURFACE_CLASS} min-w-0`}>
      <form
        role="region"
        aria-label={displayTitle}
        data-testid="paused-task-card"
        onSubmit={(e) => void submitResume(e)}
      >
        <div className="flex items-center justify-between gap-3 px-3.5 py-3">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex items-center gap-2 min-w-0">
              <StatusDot tone="signing_in" />
              <span className="truncate text-[14px] font-medium leading-[1.3] text-[var(--ink)]">
                {displayTitle}
              </span>
            </div>
            <p className="m-0 text-[12.5px] leading-[1.35] text-[var(--muted)]">{bodyText}</p>
          </div>
          {onView ? (
            <Button type="button" onClick={onView}>
              View
            </Button>
          ) : null}
        </div>

        <RowDivider />

        <div className="flex flex-col gap-3 px-3.5 py-3">
          <TextInput
            type="text"
            value={note}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Optional note (e.g. Clicked yes on Gmail)"
            aria-label="Optional continuation message"
          />

          <div className="flex items-center justify-between gap-2 pt-0.5">
            <span className="text-[11.5px] text-[var(--muted)]">Progress saved</span>
            <div className="flex items-center gap-2">
              {onCancel ? (
                <Button type="button" disabled={busy} onClick={() => void onCancel()}>
                  Cancel
                </Button>
              ) : null}
              <Button type="submit" variant="primary" disabled={busy}>
                <PlayIcon />
                <span>{busy ? 'Resuming…' : 'Continue'}</span>
              </Button>
            </div>
          </div>
        </div>
      </form>
    </SmoothHeight>
  );
}
