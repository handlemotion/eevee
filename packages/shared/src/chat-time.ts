const DAY_MS = 86_400_000;

/** A pause this long between messages starts a new conversation (gets a time divider). */
export const SESSION_GAP_MS = 60 * 60_000;

/** Spoken turns this close together belong to one call, for calls stored before call rows existed. */
export const LEGACY_VOICE_CALL_GAP_MS = 3 * 60_000;

/** Whole calendar days between `ms` and `now`, in the reader's time zone. */
export function daysAgo(ms: number, now: number): number {
  const startOfDay = (value: number) => {
    const d = new Date(value);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  return Math.round((startOfDay(now) - startOfDay(ms)) / DAY_MS);
}

/** "7:53 AM" */
export function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** "Dec 14" */
export function formatMonthDay(ms: number): string {
  return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** "Today 7:53 AM", "Yesterday 4:10 PM", "Monday 9:02 AM", then "Dec 14, 3:00 PM". */
export function formatSessionDivider(ms: number, now = Date.now()): string {
  const days = daysAgo(ms, now);
  if (days === 0) return `Today ${formatClock(ms)}`;
  if (days === 1) return `Yesterday ${formatClock(ms)}`;
  const date = new Date(ms);
  if (days > 1 && days < 7) return `${date.toLocaleDateString([], { weekday: 'long' })} ${formatClock(ms)}`;
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  const day = sameYear
    ? formatMonthDay(ms)
    : date.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  return `${day}, ${formatClock(ms)}`;
}

/** "42 secs", "3 mins", "3 mins 5s" */
export function formatDuration(durationMs: number): string {
  const secs = Math.max(0, Math.round(durationMs / 1000));
  if (secs < 60) return `${secs} ${secs === 1 ? 'sec' : 'secs'}`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  const label = `${mins} ${mins === 1 ? 'min' : 'mins'}`;
  return rem > 0 ? `${label} ${rem}s` : label;
}
