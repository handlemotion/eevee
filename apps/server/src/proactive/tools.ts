/**
 * Shared live tool definitions, payload parsers, and hidden context formatters
 * for Eevee's natural follow-through & conditional watch plumbing.
 *
 * Used identically across Web/Desktop Chat and Live Voice so the user
 * can naturally ask Eevee to watch anything ("let me know if Alex replies by
 * Thursday", "keep an eye on this flight / package / PR / price", "remind me
 * before my 6pm event if it's going to rain") on any surface.
 */

import type { ProactiveAlertRecord, ProactiveWatchRecord } from './types.js';

export interface ProactiveLiveToolSpec {
  type: 'function';
  name: 'schedule_check_in' | 'list_check_ins' | 'cancel_check_in';
  description: string;
  parameters: Record<string, unknown>;
}

export const PROACTIVE_TOOL_NAMES = new Set<string>([
  'schedule_check_in',
  'list_check_ins',
  'cancel_check_in',
]);

export function isProactiveToolName(name: string): boolean {
  return PROACTIVE_TOOL_NAMES.has(name);
}

export const PROACTIVE_LIVE_TOOLS: ProactiveLiveToolSpec[] = [
  {
    type: 'function',
    name: 'schedule_check_in',
    description:
      'Quietly register a conditional watch, reminder, delayed task, or follow-up (e.g. "in 30 minutes start searching Amazon and Mercado Libre for the pieces", "let me know if Alex replies by Thursday", "keep an eye on flight UA123 / package / PR #142 / hotel price", "remind me before my 6pm dinner if it is going to rain", or a scheduled briefing). When due, Eevee wakes up, checks live web search, local weather, connected read-only apps, or launches a background task via delegate_task if browser/multi-step work is needed. NEVER mention "watches", "check-ins", or internal scheduling to the user — just confirm naturally ("got it, i\'ll ping you if he replies").',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Concise internal label (e.g. "Alex reply on Q4 deck", "Rain before 6pm dinner", "Flight UA123 status", "PR #142 review").',
        },
        details: {
          type: 'string',
          description: 'Exact instructions for what to check (sender/thread, flight number, tracking number, PR/repo, route/target price, event time/place).',
        },
        condition: {
          type: 'string',
          description:
            'Optional concrete trigger condition for when to message the user (e.g. "Alex replies to the Q4 thread", "rain chance >= 40% around 6pm", "flight is delayed or gate changes", "price drops below $180", "PR gets reviewed, merged, or CI fails"). When set, Eevee stays silent unless this condition is met and auto-retires once triggered.',
        },
        kind: {
          type: 'string',
          enum: ['timer', 'reminder', 'task', 'watch', 'check_in', 'reply', 'flight', 'package', 'pr', 'price', 'weather', 'deadline', 'briefing'],
          description: 'Category of follow-up. Use timer or reminder for quick countdown timers and direct reminders; use task when the user asks you to run a background/browser task later ("in 30 minutes search Amazon and Mercado Libre"); use reply, flight, package, pr, price, weather, deadline, briefing, or watch for conditional/live checks.',
        },
        inMinutes: {
          type: 'number',
          description: 'Optional relative delay in minutes from now (e.g. 5, 15, 0.5). Prefer this over ISO math for relative timers/reminders like "in 10 minutes".',
        },
        inSeconds: {
          type: 'number',
          description: 'Optional relative delay in seconds from now (minimum 10 seconds) for short timers.',
        },
        dueAtIso: {
          type: 'string',
          description:
            'ISO-8601 timestamp for when to first check (omit when using inMinutes/inSeconds). For conditional waits ("let me know if Alex replies by Thursday"), start checking soon (e.g. 30-60 minutes from now) with repeatEveryMinutes/repeatEveryHours and expiresAtIso set to Thursday. For pre-event checks ("before my 6pm event if it rains"), set dueAtIso 1-2 hours before the event.',
        },
        repeatEveryMinutes: {
          type: 'integer',
          description: 'Optional repeat cadence in minutes (15..43200) for time-sensitive watches like flights (30), urgent replies (60), or PRs (30-60).',
        },
        repeatEveryHours: {
          type: 'integer',
          description: 'Optional repeat cadence in hours (1..720) for slower ongoing watches like packages (6) or prices (12-24).',
        },
        expiresAtIso: {
          type: 'string',
          description: 'Optional ISO-8601 deadline/end time when the watch should retire (e.g. Thursday EOD, departure time, trip date).',
        },
        resolveOnTrigger: {
          type: 'boolean',
          description:
            'Auto-retire once Eevee notifies the user. Defaults to true for conditional watches and one-shots; set false only for ongoing multi-update tracking (e.g. daily briefings or tracking both flight delay and gate/boarding changes).',
        },
        notifyOnExpiry: {
          type: 'boolean',
          description:
            'When true and the watch reaches expiresAtIso without triggering, run one final check and let the user know it did not happen (great for "let me know if Alex replies by Thursday"). Defaults to false.',
        },
        sourceRef: {
          type: 'string',
          description: 'Optional URL, email thread ID, flight number, PR URL, tracking number, or calendar event reference.',
        },
      },
      required: ['title'],
    },
  },
  {
    type: 'function',
    name: 'list_check_ins',
    description:
      'Internal lookup of active follow-ups and watches so Eevee can answer what it is keeping an eye on or find an ID to cancel. Never expose raw IDs or internal terminology to the user.',
    parameters: { type: 'object', properties: {} },
  },
  {
    type: 'function',
    name: 'cancel_check_in',
    description:
      'Quietly cancel/retire an active follow-up or watch by internal id when the user says never mind, already handled it, or no longer needs updates.',
    parameters: {
      type: 'object',
      properties: {
        checkInId: { type: 'string', description: 'Internal watch ID from active context or list_check_ins.' },
      },
      required: ['checkInId'],
    },
  },
];

export const PROACTIVE_FOLLOW_THROUGH_GUIDANCE = [
  'Natural follow-through & ambient watches (hidden internal plumbing — never say "watch", "check-in", "proactive engine", "cron", or tool names to the user):',
  '- Whenever the user asks you to follow up later, wait on someone, monitor something, or remind them conditionally ("let me know if Alex replies by Thursday", "keep an eye on this flight / package / PR / price", "remind me before my 6pm dinner if it\'s going to rain"), call schedule_check_in immediately and confirm in 1 short casual line (e.g. "got it, i\'ll ping you if he replies" or "on it, i\'ll give you a heads up before 6 if it looks like rain").',
  '- For conditional waits with a deadline ("if X happens by Thursday"), set condition, dueAtIso soon (30-60 min from now), repeatEveryMinutes/repeatEveryHours, expiresAtIso to the deadline, resolveOnTrigger: true, and notifyOnExpiry: true when knowing it did NOT happen by the deadline matters.',
  '- For pre-event conditional reminders ("before my 6pm event if it rains"), set dueAtIso 1-2 hours before the event, condition, and leave repeat unset so it checks once and stays silent if clear.',
  '- If the user says they already handled something you are quietly tracking ("Alex just texted me, never mind"), call cancel_check_in silently.',
  '- If the user replies directly to a recent heads-up you sent ("yeah reply to him saying...", "move my 2pm", "cancel that"), treat it as one seamless conversation and act right away using the context from that message (and use request_payment_approval before spending money).',
].join('\n');

export interface WatchCreateRawInput {
  title?: unknown;
  details?: unknown;
  condition?: unknown;
  dueAtIso?: unknown;
  inMinutes?: unknown;
  inSeconds?: unknown;
  kind?: unknown;
  repeatEveryMinutes?: unknown;
  repeatEveryHours?: unknown;
  expiresAtIso?: unknown;
  resolveOnTrigger?: unknown;
  notifyOnExpiry?: unknown;
  sourceRef?: unknown;
}

export function buildWatchRecordFromInput(
  input: WatchCreateRawInput,
  now = Date.now(),
  idPrefix = 'watch',
): { ok: true; watch: ProactiveWatchRecord } | { ok: false; error: string } {
  const title = typeof input.title === 'string' ? input.title.trim().slice(0, 140) : '';
  const detailsRaw = typeof input.details === 'string' ? input.details.trim().slice(0, 500) : '';
  const inSeconds =
    typeof input.inSeconds === 'number' && Number.isFinite(input.inSeconds) && input.inSeconds > 0
      ? input.inSeconds
      : undefined;
  const inMinutes =
    typeof input.inMinutes === 'number' && Number.isFinite(input.inMinutes) && input.inMinutes > 0
      ? input.inMinutes
      : undefined;
  const hasRelativeOffset = inSeconds !== undefined || inMinutes !== undefined;
  const details = detailsRaw || (hasRelativeOffset ? title : '');

  let dueAt = typeof input.dueAtIso === 'string' ? Date.parse(input.dueAtIso.trim()) : NaN;
  if (hasRelativeOffset) {
    const offsetMs = Math.max(10_000, Math.round(((inMinutes ?? 0) * 60 + (inSeconds ?? 0)) * 1000));
    dueAt = now + offsetMs;
  }
  if (!title || !details || !Number.isFinite(dueAt)) {
    return { ok: false, error: 'title, details, and a valid ISO-8601 dueAtIso (or inMinutes/inSeconds) are required.' };
  }

  const condition =
    typeof input.condition === 'string' && input.condition.trim()
      ? input.condition.trim().slice(0, 300)
      : null;

  const repeatMinRaw =
    typeof input.repeatEveryMinutes === 'number'
      ? input.repeatEveryMinutes
      : typeof input.repeatEveryMinutes === 'string' && input.repeatEveryMinutes.trim() !== ''
        ? Number(input.repeatEveryMinutes)
        : NaN;
  const repeatEveryMinutes =
    Number.isFinite(repeatMinRaw) && repeatMinRaw >= 15
      ? Math.min(43_200, Math.round(repeatMinRaw))
      : null;

  const repeatHourRaw =
    typeof input.repeatEveryHours === 'number'
      ? input.repeatEveryHours
      : typeof input.repeatEveryHours === 'string' && input.repeatEveryHours.trim() !== ''
        ? Number(input.repeatEveryHours)
        : NaN;
  const repeatEveryHours =
    repeatEveryMinutes === null && Number.isFinite(repeatHourRaw) && repeatHourRaw >= 1
      ? Math.min(720, Math.round(repeatHourRaw))
      : null;

  const rawKind = typeof input.kind === 'string' ? input.kind.trim().slice(0, 40) : '';
  const inferredRelativeKind =
    hasRelativeOffset && !condition
      ? /\btimer\b/i.test(`${title} ${details}`)
        ? 'timer'
        : 'reminder'
      : '';
  const kind = rawKind || inferredRelativeKind || (condition ? 'watch' : 'check_in');

  const minDelayMs = kind === 'timer' || kind === 'reminder' ? 10_000 : 30_000;
  const clampedDueAt = Math.max(now + minDelayMs, Math.trunc(dueAt));
  const expiresParsed =
    typeof input.expiresAtIso === 'string' && input.expiresAtIso.trim()
      ? Date.parse(input.expiresAtIso.trim())
      : NaN;
  const expiresAt =
    Number.isFinite(expiresParsed) && expiresParsed > now
      ? Math.max(clampedDueAt, Math.trunc(expiresParsed))
      : null;

  const isRecurring = repeatEveryMinutes !== null || repeatEveryHours !== null;
  const defaultResolveOnTrigger = condition !== null || !isRecurring;
  const resolveOnTrigger =
    typeof input.resolveOnTrigger === 'boolean'
      ? input.resolveOnTrigger
      : kind === 'briefing' && isRecurring
        ? false
        : defaultResolveOnTrigger;

  const notifyOnExpiry =
    typeof input.notifyOnExpiry === 'boolean' ? input.notifyOnExpiry : false;

  const sourceRef =
    typeof input.sourceRef === 'string' && input.sourceRef.trim()
      ? input.sourceRef.trim().slice(0, 300)
      : null;

  return {
    ok: true,
    watch: {
      id: `${idPrefix}-${crypto.randomUUID()}`,
      kind,
      title,
      details,
      condition,
      dueAt: clampedDueAt,
      sourceRef,
      repeatEveryMinutes,
      repeatEveryHours,
      expiresAt,
      resolveOnTrigger,
      notifyOnExpiry,
      lastObservation: null,
      lastCheckedAt: null,
      state: 'active',
      createdAt: now,
      updatedAt: now,
    },
  };
}

/**
 * Formats active watches as hidden internal context for Chat so Eevee
 * can seamlessly cancel or update them when the user says "never mind about Alex".
 */
export function formatActiveWatchesContext(watches: ProactiveWatchRecord[]): string {
  if (watches.length === 0) return '';
  const lines = watches.slice(0, 12).map((w) => {
    const parts = [`[id=${w.id}, kind=${w.kind}] ${w.title}`];
    if (w.condition) parts.push(`if: ${w.condition}`);
    parts.push(`next check: ${new Date(w.dueAt).toISOString()}`);
    if (w.expiresAt) parts.push(`until: ${new Date(w.expiresAt).toISOString()}`);
    if (w.sourceRef) parts.push(`ref: ${w.sourceRef}`);
    return `- ${parts.join(' | ')}`;
  });
  return [
    'Items you are quietly keeping an eye on (hidden internal context — NEVER expose IDs or call them "watches"/"check-ins"; call cancel_check_in silently if the user says they already handled one or wants to stop):',
    ...lines,
  ].join('\n');
}

/**
 * Formats recent proactive alerts as hidden context so replying to a proactive nudge
 * ("yeah reply to him saying...", "cancel it") always has full context and source links.
 */
export function formatRecentProactiveContext(alerts: ProactiveAlertRecord[], now = Date.now()): string {
  const cutoff = now - 24 * 60 * 60_000;
  const recent = alerts.filter((a) => a.sentAt >= cutoff && a.status !== 'dismissed').slice(0, 5);
  if (recent.length === 0) return '';
  const lines = recent.map((a) => {
    const minsAgo = Math.max(1, Math.round((now - a.sentAt) / 60_000));
    const age = minsAgo < 60 ? `${minsAgo}m ago` : `${Math.round(minsAgo / 60)}h ago`;
    return `- (${age}, ${a.category}) ${a.title}: ${a.text.replace(/\s+/g, ' ').trim().slice(0, 220)}`;
  });
  return [
    'Recent heads-ups you sent the user (internal context so follow-up replies like "yeah reply to him" continue seamlessly):',
    ...lines,
  ].join('\n');
}
