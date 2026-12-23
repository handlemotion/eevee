const DAY_MS = 86_400_000;

function daysAgo(ms: number, now: number): number {
  const startOfDay = (value: number) => {
    const d = new Date(value);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  return Math.round((startOfDay(now) - startOfDay(ms)) / DAY_MS);
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** "Today 7:53 AM", "Yesterday 4:10 PM", "Monday 9:02 AM", then "Dec 14, 3:00 PM". */
export function formatSessionDivider(ms: number, now = Date.now()): string {
  const days = daysAgo(ms, now);
  if (days === 0) return `Today ${clock(ms)}`;
  if (days === 1) return `Yesterday ${clock(ms)}`;
  const date = new Date(ms);
  if (days > 1 && days < 7) {
    return `${date.toLocaleDateString([], { weekday: 'long' })} ${clock(ms)}`;
  }
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  const day = date.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
  return `${day}, ${clock(ms)}`;
}

/** List timestamp: "4:10 PM", "Yesterday", "Monday", "Dec 14". */
export function formatListDate(ms: number, now = Date.now()): string {
  const days = daysAgo(ms, now);
  if (days === 0) return clock(ms);
  if (days === 1) return 'Yesterday';
  const date = new Date(ms);
  if (days > 1 && days < 7) return date.toLocaleDateString([], { weekday: 'long' });
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function formatDuration(durationMs: number): string {
  const secs = Math.max(0, Math.round(durationMs / 1000));
  if (secs < 60) return `${secs} ${secs === 1 ? 'sec' : 'secs'}`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  const label = `${mins} ${mins === 1 ? 'min' : 'mins'}`;
  return rem > 0 ? `${label} ${rem}s` : label;
}

export function formatLastSeen(ms?: number, now = Date.now()): string {
  if (!ms) return 'Offline';
  const secs = Math.max(0, Math.floor((now - ms) / 1000));
  if (secs < 60) return 'Active now';
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

export function hostOf(rawUrl: string): string {
  try {
    const url = new URL(rawUrl.includes('://') ? rawUrl : `https://${rawUrl}`);
    return url.hostname.replace(/^www\./, '');
  } catch {
    return rawUrl;
  }
}
