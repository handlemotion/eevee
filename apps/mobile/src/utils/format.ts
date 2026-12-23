import { daysAgo, formatClock, formatMonthDay } from '@eevee/shared';

/** List timestamp: "4:10 PM", "Yesterday", "Monday", "Dec 14". */
export function formatListDate(ms: number, now = Date.now()): string {
  const days = daysAgo(ms, now);
  if (days === 0) return formatClock(ms);
  if (days === 1) return 'Yesterday';
  const date = new Date(ms);
  if (days > 1 && days < 7) return date.toLocaleDateString([], { weekday: 'long' });
  return formatMonthDay(ms);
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
