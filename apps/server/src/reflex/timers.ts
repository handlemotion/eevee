/**
 * Server-side inline countdown timer executor (`set_timer`, `list_timers`, `cancel_timer`).
 *
 * Used by Web/Desktop Chat and Cloud Voice (when desktop local timers aren't
 * intercepting). Backed by the user's `TEXT_SESSIONS` Durable Object watch
 * store (`kind: "timer"`), which delivers finished timers with zero LLM calls
 * as plain chat bubbles.
 */

import { formatTimerDuration, parseTimerDurationSeconds } from '@eevee/shared';
import type { Env } from '../env.js';

interface WatchLike {
  id: string;
  kind?: string;
  title?: string;
  details?: string;
  dueAt?: number;
  createdAt?: number;
}

export async function executeServerTimerTool(
  env: Env,
  userId: string,
  name: string,
  args: Record<string, unknown>,
  nowMs = Date.now(),
): Promise<Record<string, unknown>> {
  if (!env.TEXT_SESSIONS) {
    return name === 'list_timers'
      ? { ok: true, count: 0, timers: [] }
      : { error: 'Timers are temporarily unavailable.' };
  }

  const stub = env.TEXT_SESSIONS.get(env.TEXT_SESSIONS.idFromName(`user:${userId}`));

  if (name === 'set_timer') {
    const durationSeconds = parseTimerDurationSeconds(args);
    if (durationSeconds === null) {
      return { error: 'Provide a positive duration (durationSeconds, durationMinutes, or duration string).' };
    }
    const label = typeof args.label === 'string' ? args.label.trim().slice(0, 80) : '';
    const formattedDuration = formatTimerDuration(durationSeconds);
    const title = label ? `${label} timer` : `${formattedDuration} timer`;
    const details = label ? `${label} (${formattedDuration}) timer is done.` : `${formattedDuration} timer is done.`;
    const dueAtIso = new Date(nowMs + durationSeconds * 1000).toISOString();

    const res = await stub.fetch('https://text-session/proactive/watches', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userId,
        title,
        details,
        kind: 'timer',
        inSeconds: durationSeconds,
        dueAtIso,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; watch?: WatchLike; error?: string };
    if (!res.ok || data.ok === false) {
      return { error: data.error || 'Could not set timer.' };
    }
    return {
      ok: true,
      timer: {
        id: data.watch?.id ?? `tmr_${crypto.randomUUID().slice(0, 8)}`,
        label,
        durationSeconds,
        remainingSeconds: durationSeconds,
        remainingHuman: formattedDuration,
        endsAtIso: dueAtIso,
      },
      formattedDuration,
    };
  }

  if (name === 'list_timers') {
    const res = await stub.fetch('https://text-session/proactive/watches');
    const data = (await res.json().catch(() => ({ watches: [] }))) as { watches?: WatchLike[] };
    const timers = (data.watches ?? [])
      .filter((w) => w.kind === 'timer')
      .map((w) => {
        const dueAt = typeof w.dueAt === 'number' ? w.dueAt : nowMs;
        const remainingSeconds = Math.max(0, Math.ceil((dueAt - nowMs) / 1000));
        return {
          id: w.id,
          label: (w.title ?? '').replace(/\s+timer$/i, ''),
          title: w.title ?? 'Timer',
          remainingSeconds,
          remainingHuman: formatTimerDuration(remainingSeconds),
          endsAtIso: new Date(dueAt).toISOString(),
        };
      })
      .sort((a, b) => a.remainingSeconds - b.remainingSeconds);

    return {
      ok: true,
      count: timers.length,
      timers,
    };
  }

  if (name === 'cancel_timer') {
    const timerId = typeof args.timerId === 'string' ? args.timerId.trim() : '';
    const label = typeof args.label === 'string' ? args.label.trim().toLowerCase() : '';
    const all = args.all === true;

    const listRes = await stub.fetch('https://text-session/proactive/watches');
    const listData = (await listRes.json().catch(() => ({ watches: [] }))) as { watches?: WatchLike[] };
    const activeTimers = (listData.watches ?? []).filter((w) => w.kind === 'timer');

    let toCancel: WatchLike[] = [];
    if (all) {
      toCancel = activeTimers;
    } else if (timerId) {
      toCancel = activeTimers.filter((w) => w.id === timerId);
    } else if (label) {
      toCancel = activeTimers.filter((w) => (w.title ?? '').toLowerCase().includes(label));
    } else if (activeTimers.length === 1) {
      toCancel = [activeTimers[0]!];
    } else if (activeTimers.length > 1) {
      return {
        ok: false,
        error: 'Multiple timers are active. Specify timerId, label, or all: true.',
        activeTimers: activeTimers.map((w) => ({ id: w.id, title: w.title })),
      };
    }

    if (toCancel.length === 0) {
      return { ok: false, error: 'No matching active timer found.' };
    }

    await Promise.all(
      toCancel.map((w) => {
        const delUrl = new URL(`https://text-session/proactive/watches/${encodeURIComponent(w.id)}`);
        delUrl.searchParams.set('userId', userId);
        return stub.fetch(delUrl.toString(), { method: 'DELETE' });
      }),
    );

    return {
      ok: true,
      cancelled: toCancel.map((w) => ({ id: w.id, title: w.title })),
      remainingCount: Math.max(0, activeTimers.length - toCancel.length),
    };
  }

  return { error: `Unknown timer tool: ${name}` };
}
