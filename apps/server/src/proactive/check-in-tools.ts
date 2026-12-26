/**
 * Shared quick timer, reminder, and proactive check-in tool definitions +
 * argument normalization used across Chat and Live Voice.
 *
 * Allows Eevee to set Alexa-fast timers and reminders (`inSeconds` / `inMinutes`
 * or `dueAtIso`) inline in a single live turn without timezone math errors or
 * slow background task delegation.
 */

import type { Env } from '../env.js';

export const CHECK_IN_TOOL_NAMES = new Set(['schedule_check_in', 'list_check_ins', 'cancel_check_in']);

export function isCheckInToolName(name: string): boolean {
  return CHECK_IN_TOOL_NAMES.has(name);
}

export const CHECK_IN_LIVE_TOOLS: Array<Record<string, unknown>> = [
  {
    type: 'function',
    name: 'schedule_check_in',
    description:
      'Set an instant timer, reminder, or future proactive check-in/watch (for example: "remind me in 15 minutes to check the pasta", "set a 5 minute timer", "recheck flight prices tomorrow"). Supports relative offsets (`inMinutes` or `inSeconds`) or an ISO-8601 `dueAtIso`. Use `kind: "timer"` or `"reminder"` for direct reminders, or `"check_in"` when Eevee should re-check live web/apps when due.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Short human-readable label (e.g. "Pasta timer", "Call mom", "Recheck BOS-NYC prices").',
        },
        details: {
          type: 'string',
          description: 'What to remind the user about or what to check when it fires.',
        },
        kind: {
          type: 'string',
          enum: ['reminder', 'timer', 'task', 'check_in'],
          description: 'Use "timer" for countdown timers, "reminder" for reminders, "task" for delayed background/browser tasks, or "check_in" for live web/app rechecks (default).',
        },
        inMinutes: {
          type: 'number',
          description: 'Optional relative delay in minutes from now (e.g. 5, 15, 0.5). Prefer this over ISO math for relative requests like "in 10 minutes".',
        },
        inSeconds: {
          type: 'number',
          description: 'Optional relative delay in seconds from now (minimum 10 seconds) for short timers.',
        },
        dueAtIso: {
          type: 'string',
          description: 'Optional ISO-8601 timestamp for absolute times (e.g. 2026-12-28T15:00:00Z). Omit when using inMinutes/inSeconds.',
        },
        repeatEveryHours: {
          type: 'integer',
          description: 'Optional repeat cadence in hours (1..720) for ongoing watches.',
        },
        expiresAtIso: {
          type: 'string',
          description: 'Optional ISO-8601 end date for recurring watches.',
        },
        sourceRef: {
          type: 'string',
          description: 'Optional URL or reference.',
        },
      },
      required: ['title'],
    },
  },
  {
    type: 'function',
    name: 'list_check_ins',
    description: 'List active timers, reminders, and scheduled proactive check-ins for the user.',
    parameters: { type: 'object', properties: {} },
  },
  {
    type: 'function',
    name: 'cancel_check_in',
    description: 'Cancel an active timer, reminder, or scheduled check-in by id.',
    parameters: {
      type: 'object',
      properties: {
        checkInId: { type: 'string', description: 'Check-in / timer / reminder ID from list_check_ins.' },
      },
      required: ['checkInId'],
    },
  },
];

export interface NormalizedCheckInPayload {
  title: string;
  details: string;
  dueAtIso: string;
  kind: string;
  repeatEveryHours?: number;
  expiresAtIso?: string;
  sourceRef?: string;
}

/**
 * Normalizes `schedule_check_in` arguments, computing `dueAtIso` from relative
 * `inSeconds` / `inMinutes` when provided so models never trip over timezone math.
 */
export function normalizeCheckInArgs(
  args: Record<string, unknown>,
  nowMs = Date.now(),
): { ok: true; payload: NormalizedCheckInPayload } | { ok: false; error: string } {
  const title = typeof args.title === 'string' ? args.title.trim().slice(0, 140) : '';
  const detailsRaw = typeof args.details === 'string' ? args.details.trim().slice(0, 400) : '';
  const details = detailsRaw || title;

  if (!title) {
    return { ok: false, error: 'title is required' };
  }

  const inSeconds =
    typeof args.inSeconds === 'number' && Number.isFinite(args.inSeconds) && args.inSeconds > 0
      ? args.inSeconds
      : undefined;
  const inMinutes =
    typeof args.inMinutes === 'number' && Number.isFinite(args.inMinutes) && args.inMinutes > 0
      ? args.inMinutes
      : undefined;

  let dueAtIso = typeof args.dueAtIso === 'string' ? args.dueAtIso.trim() : '';
  if (inSeconds !== undefined || inMinutes !== undefined) {
    const offsetMs = Math.max(10_000, Math.round(((inMinutes ?? 0) * 60 + (inSeconds ?? 0)) * 1000));
    dueAtIso = new Date(nowMs + offsetMs).toISOString();
  }

  if (!dueAtIso || !Number.isFinite(Date.parse(dueAtIso))) {
    return { ok: false, error: 'Provide either inMinutes, inSeconds, or a valid ISO-8601 dueAtIso.' };
  }

  const rawKind = typeof args.kind === 'string' ? args.kind.trim().toLowerCase().slice(0, 40) : '';
  const hasCondition = typeof args.condition === 'string' && args.condition.trim().length > 0;
  const inferredKind: string =
    rawKind ||
    (!hasCondition && (inSeconds !== undefined || (inMinutes !== undefined && inMinutes <= 180))
      ? /\btimer\b/i.test(`${title} ${details}`)
        ? 'timer'
        : 'reminder'
      : hasCondition
        ? 'watch'
        : 'check_in');

  return {
    ok: true,
    payload: {
      title,
      details,
      dueAtIso,
      kind: inferredKind,
      ...(typeof args.repeatEveryHours === 'number' && Number.isFinite(args.repeatEveryHours)
        ? { repeatEveryHours: args.repeatEveryHours }
        : {}),
      ...(typeof args.expiresAtIso === 'string' && args.expiresAtIso.trim()
        ? { expiresAtIso: args.expiresAtIso.trim() }
        : {}),
      ...(typeof args.sourceRef === 'string' && args.sourceRef.trim()
        ? { sourceRef: args.sourceRef.trim() }
        : {}),
    },
  };
}

/** Executes `schedule_check_in`, `list_check_ins`, or `cancel_check_in` against the user's TextSession DO. */
export async function executeCheckInTool(
  env: Env,
  userId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!env.TEXT_SESSIONS) {
    return name === 'list_check_ins' ? { watches: [] } : { error: 'Reminders and scheduled check-ins are unavailable.' };
  }
  const tsStub = env.TEXT_SESSIONS.get(env.TEXT_SESSIONS.idFromName(`user:${userId}`));

  if (name === 'schedule_check_in') {
    const normalized = normalizeCheckInArgs(args);
    if (!normalized.ok) {
      return { error: normalized.error };
    }
    const res = await tsStub.fetch('https://text-session/proactive/watches', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userId,
        ...normalized.payload,
        ...(args.condition !== undefined ? { condition: args.condition } : {}),
        ...(args.repeatEveryMinutes !== undefined ? { repeatEveryMinutes: args.repeatEveryMinutes } : {}),
        ...(args.resolveOnTrigger !== undefined ? { resolveOnTrigger: args.resolveOnTrigger } : {}),
        ...(args.notifyOnExpiry !== undefined ? { notifyOnExpiry: args.notifyOnExpiry } : {}),
        ...(args.inMinutes !== undefined ? { inMinutes: args.inMinutes } : {}),
        ...(args.inSeconds !== undefined ? { inSeconds: args.inSeconds } : {}),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, ...data };
  }

  if (name === 'list_check_ins') {
    const res = await tsStub.fetch('https://text-session/proactive/watches');
    const data = (await res.json().catch(() => ({ watches: [] }))) as Record<string, unknown>;
    return data;
  }

  if (name === 'cancel_check_in') {
    const checkInId = typeof args.checkInId === 'string' ? args.checkInId.trim() : '';
    if (!checkInId) return { error: 'checkInId is required' };
    const url = new URL(`https://text-session/proactive/watches/${encodeURIComponent(checkInId)}`);
    url.searchParams.set('userId', userId);
    const res = await tsStub.fetch(url.toString(), { method: 'DELETE' });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, ...data };
  }

  return { error: `Unknown check-in tool: ${name}` };
}
