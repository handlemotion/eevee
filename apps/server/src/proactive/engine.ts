/**
 * Provider-agnostic, MCP-agnostic ambient intelligence engine for Eevee.
 *
 * Cheap, high-signal pipeline:
 * - Direct Watches & Conditional Follow-Through: evaluates due user/assistant
 *   watches ("let me know if Alex replies by Thursday", "keep an eye on this
 *   flight / package / PR / price", "remind me before my 6pm event if it rains")
 *   with live web search, ambient weather, memory, and connected read-only MCP
 *   tools; auto-retires once triggered, expired, or explicitly resolved.
 * - Stage 0 (0 LLM tokens): polls cached read-only MCP calls, hashes/diffs
 *   results, skips unchanged payloads and previously seen items.
 * - Stage 1 (`effort: 'low'`, JSON): cross-source triage over new deltas,
 *   approaching deadlines, ambient weather, user memory, recent alerts, and
 *   recent chat to find genuinely high-signal items.
 * - Stage 2 (`effort: 'medium'`, read-only tools): verifies facts across any
 *   connected MCP server, suppresses false alarms or already-handled items
 *   (`[NO_REPLY]`), and drafts a concise, natural plain-text message.
 * - Ambient Pulses (once per morning / evening window): crisp optional heads-up
 *   for today's tight schedule/weather/urgent threads or tomorrow's early prep,
 *   staying completely silent (`[NO_REPLY]`) whenever nothing warrants interrupting.
 */

import { EEVEE_CORE_STYLE_RULES, EEVEE_TEXTING_RULES, stripChatMarkdown } from '@eevee/shared';
import { isNoReplySentinel, NO_REPLY_SENTINEL } from '../chat/constants.js';
import type { CloudMcpDiscoveredTool } from '../mcp/types.js';
import {
  buildTemplateContext,
  computeToolsHash,
  extractSourceDeltas,
  planSourcePolling,
  substituteTemplateArgs,
} from './mcp-generic.js';
import {
  evaluateLeaveNowNudge,
  isPhysicalEventLocation,
  type EvaluateLeaveNowInput,
  type LeaveNowEvent,
  type LeaveNowNudge,
  type LeaveNowTravelEstimate,
  type LeaveNowWeather,
} from './leave-now.js';
import {
  DEFAULT_PROACTIVE_SETTINGS,
  type ProactiveAlertRecord,
  type ProactiveCandidate,
  type ProactiveDeliveryPayload,
  type ProactiveItemDelta,
  type ProactiveModelAdapter,
  type ProactiveModelToolDecl,
  type ProactiveRunSummary,
  type ProactiveSettings,
  type ProactiveStorage,
  type ProactiveTriageDecision,
  type ProactiveUrgency,
  type ProactiveWatchRecord,
} from './types.js';

export {
  DEFAULT_PROACTIVE_SETTINGS,
  evaluateLeaveNowNudge,
  isPhysicalEventLocation,
  type EvaluateLeaveNowInput,
  type LeaveNowEvent,
  type LeaveNowNudge,
  type LeaveNowTravelEstimate,
  type LeaveNowWeather,
};

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const MINUTE_MS = 60_000;
const SOURCE_CALL_TIMEOUT_MS = 8_000;
const MAX_DUE_WATCHES_PER_RUN = 4;
const MAX_VERIFY_CANDIDATES_PER_RUN = 2;
const WATCH_NUDGE_WINDOW_MS = 6 * HOUR_MS;
const PLAN_FAILURE_BACKOFF_BASE_MS = HOUR_MS;
const MAX_PLAN_FAILURES_BEFORE_REPLAN = 3;
const FAILED_WATCH_RETRY_MS = 2 * MINUTE_MS;
const MAX_WATCH_WEB_SEARCHES = 3;

const DIRECT_WATCH_KINDS = new Set([
  'timer',
  'reminder',
  'task',
  'check_in',
  'watch',
  'reply',
  'flight',
  'package',
  'pr',
  'price',
  'weather',
  'deadline',
  'briefing',
]);

const DEDUPE_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'you', 'have', 'has',
  'was', 'were', 'are', 'not', 'but', 'about', 'into', 'just', 'still', 'want', 'should',
  'will', 'can', 'could', 'would', 'been', 'being', 'there', 'their', 'they', 'them',
  'before', 'after', 'today', 'tomorrow', 'now', 'here', 'heads', 'quick', 'update',
]);

export interface ConnectedMcpSource {
  id: string;
  name: string;
  enabledTools: CloudMcpDiscoveredTool[];
  readOnlyTools: CloudMcpDiscoveredTool[];
}

export function normalizeProactiveSettings(
  raw: Partial<Record<string, unknown>> | null | undefined,
  base: ProactiveSettings = DEFAULT_PROACTIVE_SETTINGS,
): ProactiveSettings {
  const input = raw ?? {};
  const enabled = typeof input.enabled === 'boolean' ? input.enabled : base.enabled;
  const maxRaw = typeof input.maxDailyAlerts === 'number' ? input.maxDailyAlerts : Number(input.maxDailyAlerts);
  const maxDailyAlerts = Number.isFinite(maxRaw)
    ? Math.max(1, Math.min(20, Math.round(maxRaw)))
    : base.maxDailyAlerts;
  const quietStartRaw =
    typeof input.quietHoursStart === 'number' ? input.quietHoursStart : Number(input.quietHoursStart);
  const quietHoursStart =
    Number.isFinite(quietStartRaw) && quietStartRaw >= -1 && quietStartRaw <= 23
      ? Math.trunc(quietStartRaw)
      : base.quietHoursStart;
  const quietEndRaw =
    typeof input.quietHoursEnd === 'number' ? input.quietHoursEnd : Number(input.quietHoursEnd);
  const quietHoursEnd =
    Number.isFinite(quietEndRaw) && quietEndRaw >= -1 && quietEndRaw <= 23
      ? Math.trunc(quietEndRaw)
      : base.quietHoursEnd;
  const intervalRaw =
    typeof input.pollIntervalMinutes === 'number'
      ? input.pollIntervalMinutes
      : Number(input.pollIntervalMinutes);
  const pollIntervalMinutes = Number.isFinite(intervalRaw)
    ? Math.max(5, Math.min(120, Math.round(intervalRaw)))
    : base.pollIntervalMinutes;
  const disabledConnectionIds = Array.isArray(input.disabledConnectionIds)
    ? [...new Set(input.disabledConnectionIds.filter((x): x is string => typeof x === 'string' && x.trim() !== ''))].slice(0, 50)
    : base.disabledConnectionIds;

  return {
    enabled,
    maxDailyAlerts,
    quietHoursStart,
    quietHoursEnd,
    pollIntervalMinutes,
    disabledConnectionIds,
  };
}

export function getLocalHour(nowMs: number, timeZone?: string): number {
  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      hour: '2-digit',
      hour12: false,
      ...(timeZone ? { timeZone } : {}),
    }).format(new Date(nowMs));
    const parsed = Number.parseInt(formatted, 10);
    if (Number.isFinite(parsed)) return parsed === 24 ? 0 : parsed;
  } catch {
    // Fall back to UTC hour below.
  }
  return new Date(nowMs).getUTCHours();
}

export function formatLocalDateYmd(nowMs: number, timeZone?: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    }).formatToParts(new Date(nowMs));
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fall back to UTC date below.
  }
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Identifies natural morning (8-9 AM local) and evening (7-8 PM local) ambient
 * pulse windows. Each window evaluates at most once per local day and defaults
 * to silence (`[NO_REPLY]`) when nothing actually warrants interrupting.
 */
export function detectAmbientPulseWindow(nowMs: number, timeZone?: string): 'morning' | 'evening' | null {
  const hour = getLocalHour(nowMs, timeZone);
  if (hour >= 8 && hour < 10) return 'morning';
  if (hour >= 19 && hour < 21) return 'evening';
  return null;
}

export function isWithinQuietHours(nowMs: number, settings: ProactiveSettings, timeZone?: string): boolean {
  const start = settings.quietHoursStart;
  const end = settings.quietHoursEnd;
  if (start < 0 || end < 0 || start === end) return false;
  const hour = getLocalHour(nowMs, timeZone);
  if (start < end) {
    return hour >= start && hour < end;
  }
  // Wraps midnight (e.g. 22 -> 7).
  return hour >= start || hour < end;
}

export function isDirectWatch(watch: ProactiveWatchRecord): boolean {
  return DIRECT_WATCH_KINDS.has(watch.kind) || Boolean(watch.condition && watch.condition.trim());
}

function isDirectReminderKind(kind: string): boolean {
  return kind === 'reminder' || kind === 'timer';
}

export function getWatchRepeatMs(watch: ProactiveWatchRecord): number | null {
  if (typeof watch.repeatEveryMinutes === 'number' && Number.isFinite(watch.repeatEveryMinutes) && watch.repeatEveryMinutes >= 15) {
    return Math.round(watch.repeatEveryMinutes) * MINUTE_MS;
  }
  if (typeof watch.repeatEveryHours === 'number' && Number.isFinite(watch.repeatEveryHours) && watch.repeatEveryHours >= 1) {
    return Math.round(watch.repeatEveryHours) * HOUR_MS;
  }
  return null;
}

export function computeNextCheckDelayMs(
  settings: ProactiveSettings,
  activeWatches: ProactiveWatchRecord[],
  nowMs: number,
  timeZone?: string,
): number {
  const upcomingDirectDelays: number[] = [];
  let hasUpcomingTimerOrReminder = false;
  for (const w of activeWatches) {
    if (!isDirectWatch(w)) continue;
    if (w.dueAt > nowMs) {
      upcomingDirectDelays.push(w.dueAt - nowMs);
      if (isDirectReminderKind(w.kind)) hasUpcomingTimerOrReminder = true;
    } else if (w.dueAt <= nowMs) {
      upcomingDirectDelays.push(0);
      if (isDirectReminderKind(w.kind)) hasUpcomingTimerOrReminder = true;
    } else if (w.notifyOnExpiry && w.expiresAt && w.expiresAt > nowMs) {
      upcomingDirectDelays.push(w.expiresAt - nowMs);
    }
  }
  const earliestDirect = upcomingDirectDelays.length > 0 ? Math.min(...upcomingDirectDelays) : null;
  const minDelayMs = hasUpcomingTimerOrReminder ? 10_000 : 30_000;

  if (!settings.enabled) {
    return earliestDirect !== null ? Math.max(minDelayMs, earliestDirect) : 0;
  }

  const hasImminentWatch = activeWatches.some(
    (w) => !isDirectWatch(w) && w.dueAt > nowMs && w.dueAt - nowMs <= WATCH_NUDGE_WINDOW_MS,
  );
  let baseDelay: number;
  if (isWithinQuietHours(nowMs, settings, timeZone) && !hasImminentWatch) {
    baseDelay = 2 * HOUR_MS;
  } else if (hasImminentWatch) {
    baseDelay = Math.min(settings.pollIntervalMinutes, 5) * MINUTE_MS;
  } else {
    baseDelay = settings.pollIntervalMinutes * MINUTE_MS;
  }

  if (earliestDirect !== null) {
    return Math.max(minDelayMs, Math.min(baseDelay, earliestDirect));
  }
  return baseDelay;
}

export function normalizeFingerprint(fp: string): string {
  return fp
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

function extractSignificantTokens(text: string): Set<string> {
  const cleaned = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const tokens = new Set<string>();
  for (const part of cleaned.split(/\s+/)) {
    if (part.length < 3 || DEDUPE_STOP_WORDS.has(part)) continue;
    tokens.add(part);
  }
  return tokens;
}

export function tokenOverlapRatio(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const tok of a) {
    if (b.has(tok)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function isDuplicateCandidate(
  candidate: { fingerprint: string; urgency: ProactiveUrgency; title: string; summary: string },
  recentAlerts: ProactiveAlertRecord[],
  storage: ProactiveStorage,
  nowMs: number,
): boolean {
  const normFp = normalizeFingerprint(candidate.fingerprint);
  const existingExact =
    storage.findAlertByFingerprint(candidate.fingerprint) ??
    recentAlerts.find((a) => normalizeFingerprint(a.fingerprint) === normFp) ??
    null;

  if (existingExact) {
    if (existingExact.status === 'dismissed') return true;
    if (!(candidate.urgency === 'critical' && existingExact.urgency !== 'critical')) return true;
  }

  const dayAgo = nowMs - DAY_MS;
  const candTokens = extractSignificantTokens(`${candidate.title} ${candidate.summary}`);
  if (candTokens.size < 3) return false;

  for (const alert of recentAlerts) {
    if (alert.sentAt < dayAgo || alert.status === 'resolved') continue;
    const alertTokens = extractSignificantTokens(`${alert.title} ${alert.text}`);
    const overlap = tokenOverlapRatio(candTokens, alertTokens);
    if (overlap >= 0.6) {
      if (alert.status === 'dismissed') return true;
      if (!(candidate.urgency === 'critical' && alert.urgency !== 'critical')) return true;
    }
  }
  return false;
}

export function isDuplicateDeliveryText(
  cleanText: string,
  recentAlerts: ProactiveAlertRecord[],
  nowMs: number,
): boolean {
  const normalized = cleanText.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!normalized) return true;
  const dayAgo = nowMs - DAY_MS;
  const tokens = extractSignificantTokens(normalized);
  for (const alert of recentAlerts) {
    if (alert.sentAt < dayAgo || alert.status === 'resolved') continue;
    const prevNorm = alert.text.toLowerCase().replace(/\s+/g, ' ').trim();
    if (prevNorm === normalized) return true;
    if (tokens.size >= 4) {
      const prevTokens = extractSignificantTokens(prevNorm);
      if (tokenOverlapRatio(tokens, prevTokens) >= 0.78) return true;
    }
  }
  return false;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function normalizeUrgency(raw: unknown): ProactiveUrgency {
  if (raw === 'critical' || raw === 'timely') return raw;
  return 'fyi';
}

function parseOptionalDueAt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.trunc(raw);
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function formatRecentChatTimestamp(createdAt: number, now: number, timeZone?: string): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return '';
  const diffMs = Math.max(0, now - createdAt);
  const diffMin = Math.round(diffMs / MINUTE_MS);
  const age =
    diffMin < 1
      ? 'just now'
      : diffMin < 60
        ? `${diffMin}m ago`
        : diffMin < 24 * 60
          ? `${Math.round(diffMin / 60)}h ago`
          : `${Math.round(diffMin / (24 * 60))}d ago`;
  try {
    const clock = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    }).format(new Date(createdAt));
    return `[${clock}, ${age}] `;
  } catch {
    return `[${age}] `;
  }
}

function formatRecentChatBlock(
  messages: Array<{ role: string; text: string; createdAt: number }>,
  now?: number,
  timeZone?: string,
): string {
  if (messages.length === 0) return '';
  return `Recent conversation (do NOT repeat anything the user already saw, acknowledged, or handled):\n${messages
    .slice(-10)
    .map((m) => {
      const ts = typeof now === 'number' ? formatRecentChatTimestamp(m.createdAt, now, timeZone) : '';
      return `- ${ts}${m.role}: ${m.text.replace(/\s+/g, ' ').trim().slice(0, 220)}`;
    })
    .join('\n')}`;
}

function formatRecentAlertsBlock(alerts: ProactiveAlertRecord[]): string {
  if (alerts.length === 0) return '';
  return `Recent messages you already sent (do NOT repeat unless something materially changed or escalated):\n${alerts
    .slice(0, 12)
    .map((a) => `- [${a.status}/${a.urgency}] ${a.title} (fp: ${a.fingerprint}): ${a.text.replace(/\s+/g, ' ').trim().slice(0, 140)}`)
    .join('\n')}`;
}

const WEB_SEARCH_TOOL: ProactiveModelToolDecl = {
  name: 'web_search',
  description:
    'Search the live web for current prices (trains, flights, hotels, tickets), flight/package statuses, weather, availability, schedules, or updates needed to verify an alert or watch.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Concise search query' },
    },
    required: ['query'],
  },
};

const TRACK_WATCH_TOOL: ProactiveModelToolDecl = {
  name: 'track_watch',
  description:
    'Save a time-sensitive upcoming deadline (such as a 24-hour free cancellation window, payment due date, flight check-in, or reply deadline) or conditional watch so Eevee checks back automatically.',
  parameters: {
    type: 'object',
    properties: {
      kind: { type: 'string', description: 'Short category like watch, check_in, cancellation, flight, deadline, billing, reply, weather, pr, package, or price' },
      title: { type: 'string', description: 'Concise label for the follow-up or deadline' },
      details: { type: 'string', description: 'One short sentence explaining what to check' },
      condition: { type: 'string', description: 'Optional trigger condition (e.g. "flight delayed", "Alex replies")' },
      dueAtIso: { type: 'string', description: 'When to check in ISO-8601 format' },
      repeatEveryMinutes: { type: 'integer', description: 'Optional repeat interval in minutes (15 to 43200)' },
      repeatEveryHours: { type: 'integer', description: 'Optional repeat interval in hours (1 to 720)' },
      expiresAtIso: { type: 'string', description: 'Optional ISO-8601 expiry time' },
      resolveOnTrigger: { type: 'boolean', description: 'Auto-resolve once triggered (default true)' },
      notifyOnExpiry: { type: 'boolean', description: 'Notify if expiry arrives without triggering (default false)' },
      sourceRef: { type: 'string', description: 'Optional link or identifier from the tool output' },
    },
    required: ['kind', 'title', 'details', 'dueAtIso'],
  },
};

const RESOLVE_WATCH_TOOL: ProactiveModelToolDecl = {
  name: 'resolve_watch',
  description:
    'Retire the current watch immediately when its goal is finished, the user already handled it, the deadline/event passed, or no further checks are needed (you can call this and still reply [NO_REPLY] for silent retirement).',
  parameters: {
    type: 'object',
    properties: {
      reason: { type: 'string', description: 'Short internal reason for retiring this watch.' },
    },
  },
};

const UPDATE_WATCH_NOTE_TOOL: ProactiveModelToolDecl = {
  name: 'update_watch_note',
  description:
    'Save a concise 1-line factual baseline of what you observed right now (e.g. "Hotel is $195/night", "PR #142 open, CI pending", "Flight UA123 on time, Gate B14") so future checks can detect real status flips and stay silent when unchanged.',
  parameters: {
    type: 'object',
    properties: {
      observation: { type: 'string', description: 'Short factual snapshot of current status (max 240 chars).' },
    },
    required: ['observation'],
  },
};

const DELEGATE_TASK_TOOL: ProactiveModelToolDecl = {
  name: 'delegate_task',
  description:
    'Start a hidden background browser/shell worker right now for scheduled work that needs a real browser or multi-step execution (e.g. searching shopping sites like Amazon or Mercado Libre for exact product links/prices, interactive web pages, bookings, or deep research). When this succeeds, the live task pill appears in chat on its own, so reply with [NO_REPLY] unless you have something else to add.',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Short 3-6 word title for the live task pill.' },
      task: { type: 'string', description: 'Complete instructions for the background worker.' },
      target: {
        type: 'string',
        enum: ['cloud', 'computer'],
        description: 'Defaults to "cloud". Only use "computer" if the user explicitly asked to run it on their computer.',
      },
    },
    required: ['title', 'task'],
  },
};

export interface RunProactiveCheckInput {
  adapter: ProactiveModelAdapter;
  storage: ProactiveStorage;
  settings: ProactiveSettings;
  sources: ConnectedMcpSource[];
  callMcpTool: (qualifiedName: string, args: Record<string, unknown>) => Promise<{ isError?: boolean; result: unknown } | null>;
  delegateTask?: (args: { title?: string; task: string; target?: 'cloud' | 'computer' }) => Promise<Record<string, unknown>>;
  memoryTools?: ProactiveModelToolDecl[];
  executeMemoryTool?: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  memoryContext: string;
  timeContext: string;
  /** Optional local location + current weather/rain summary (from buildAmbientContextStrings). */
  ambientContext?: string;
  timeZone?: string;
  recentChatMessages: Array<{ role: string; text: string; createdAt: number }>;
  /** Optional physical-event "leave now" micro-nudge inputs (0 LLM tokens). */
  leaveNow?: {
    events: LeaveNowEvent[];
    weather?: LeaveNowWeather | null;
    getTravelMinutes: (destination: string) => Promise<LeaveNowTravelEstimate | null>;
  };
  onDeliver: (payload: ProactiveDeliveryPayload) => Promise<void>;
  force?: boolean;
  now?: number;
}

/** True for plain timers and reminders, which ring at their time without any model call. */
export function isZeroLlmReminder(watch: ProactiveWatchRecord): boolean {
  return isDirectReminderKind(watch.kind) && !watch.condition?.trim();
}

function formatFallbackReminderText(title: string, detail: string): string {
  const cleanTitle = title.replace(/^reminder\s*:\s*/i, '').trim();
  const cleanDetail = detail.replace(/^reminder\s*:\s*/i, '').trim();
  if (cleanDetail && cleanDetail.toLowerCase() !== cleanTitle.toLowerCase()) {
    return cleanDetail;
  }
  return cleanTitle ? `heads up: ${cleanTitle}` : 'heads up: reminder';
}

/**
 * Delivers one due timer ("time's up: pasta") or fallback reminder with zero
 * LLM latency, then retires it or schedules its next repeat.
 */
export async function deliverDirectReminder(
  watch: ProactiveWatchRecord,
  ctx: Pick<RunProactiveCheckInput, 'storage' | 'onDeliver'> & { now: number },
): Promise<ProactiveAlertRecord> {
  const { now } = ctx;
  const repeatMs = getWatchRepeatMs(watch);
  const nextDueAt = repeatMs ? now + repeatMs : null;
  if (nextDueAt && (!watch.expiresAt || nextDueAt <= watch.expiresAt)) {
    ctx.storage.upsertWatch({ ...watch, dueAt: nextDueAt, lastCheckedAt: now, state: 'active', updatedAt: now });
  } else {
    ctx.storage.markWatchState(watch.id, 'resolved', now);
  }

  const detail = watch.details.trim();
  const title = watch.title.trim();
  const bodyText =
    watch.kind === 'timer'
      ? // Timer details only restate the label and duration; the title says it all.
        `time's up: ${title}`
      : formatFallbackReminderText(title, detail);

  const alert: ProactiveAlertRecord = {
    id: `checkin-${crypto.randomUUID()}`,
    fingerprint: `${watch.kind}:${watch.id}:${Math.floor(now / MINUTE_MS)}`,
    category: watch.kind,
    urgency: 'timely',
    title: watch.title,
    text: stripChatMarkdown(bodyText, { preserveLinks: true }).trim(),
    status: 'sent',
    sentAt: now,
    expiresAt: watch.expiresAt ?? null,
  };
  ctx.storage.saveAlert(alert);
  await ctx.onDeliver({
    alertId: alert.id,
    text: alert.text,
    urgency: alert.urgency,
    category: alert.category,
    title: alert.title,
    createdAt: alert.sentAt,
  });

  return alert;
}

/**
 * Rings every due timer and plain reminder. Used when no model key is available,
 * so timers never depend on the proactive model.
 */
export async function deliverDueDirectReminders(
  ctx: Pick<RunProactiveCheckInput, 'storage' | 'onDeliver'> & { now?: number; limit?: number },
): Promise<ProactiveAlertRecord[]> {
  const now = ctx.now ?? Date.now();
  const due = ctx.storage
    .listActiveWatches(now)
    .filter((w) => isZeroLlmReminder(w) && w.dueAt <= now)
    .sort((a, b) => a.dueAt - b.dueAt)
    .slice(0, ctx.limit ?? 10);
  const delivered: ProactiveAlertRecord[] = [];
  for (const watch of due) {
    delivered.push(await deliverDirectReminder(watch, { storage: ctx.storage, onDeliver: ctx.onDeliver, now }));
  }
  return delivered;
}

const MAX_WATCH_EVIDENCE_CHARS = 12_000;
/** At or below this, `judgeWatch` sees no sign that what the user waits for has happened. */
const WATCH_NOT_HAPPENED_MAX = 0.15;
/** From here up, a first look checked the right place, so finding nothing there means nothing. */
const WATCH_LOOKED_MIN = 0.6;

type CheckInput = Parameters<ProactiveModelAdapter['runWithTools']>[0];

/** Runs a watch check and keeps the raw tool results, so they can be judged apart from the model's reply. */
async function runCheckWithEvidence(adapter: ProactiveModelAdapter, input: CheckInput) {
  const evidence: string[] = [];
  let toolFailed = false;
  const res = await adapter.runWithTools({
    ...input,
    executeTool: async (name, args) => {
      const result = await input.executeTool(name, args);
      if (WATCH_BOOKKEEPING_TOOLS.has(name)) return result;
      if (result.error || result.isError) toolFailed = true;
      evidence.push(`${name}(${JSON.stringify(args)}):\n${JSON.stringify(result).slice(0, MAX_WATCH_EVIDENCE_CHARS)}`);
      return result;
    },
  });
  return { res, evidence: evidence.join('\n\n'), toolFailed };
}

const WATCH_BOOKKEEPING_TOOLS: ReadonlySet<string> = new Set(['resolve_watch', 'track_watch', 'update_watch_note']);

export async function runProactiveCheck(input: RunProactiveCheckInput): Promise<ProactiveRunSummary> {
  const now = input.now ?? Date.now();
  const summary: ProactiveRunSummary = {
    ok: true,
    modelId: input.adapter.id,
    checkedSources: 0,
    plannedSources: 0,
    newDeltas: 0,
    dueWatches: 0,
    ambientPulse: null,
    triaged: false,
    candidates: 0,
    sent: 0,
    alerts: [],
    errors: [],
  };

  const disabledSet = new Set(input.settings.disabledConnectionIds);
  const eligibleSources = input.sources.filter(
    (s) => !disabledSet.has(s.id) && s.readOnlyTools.length > 0,
  );

  const activeWatches = input.storage.listActiveWatches(now);
  const dueDirectWatches = activeWatches.filter(
    (w) =>
      isDirectWatch(w) &&
      (w.dueAt <= now || (w.notifyOnExpiry === true && typeof w.expiresAt === 'number' && w.expiresAt <= now)),
  );
  const dueDeadlineWatches = activeWatches.filter(
    (w) => !isDirectWatch(w) && w.dueAt <= now + WATCH_NUDGE_WINDOW_MS && w.dueAt > now - 2 * HOUR_MS,
  );
  summary.dueWatches = dueDeadlineWatches.length + dueDirectWatches.length;

  const allReadOnlyTools = new Map<string, CloudMcpDiscoveredTool>();
  for (const s of eligibleSources) {
    for (const t of s.readOnlyTools) {
      allReadOnlyTools.set(t.qualifiedName, t);
    }
  }

  const baseReadOnlyToolDecls: ProactiveModelToolDecl[] = [
    ...Array.from(allReadOnlyTools.values()).map((t) => ({
      name: t.qualifiedName,
      description: t.description.slice(0, 600),
      parameters: t.inputSchema,
    })),
    ...(input.adapter.webSearch ? [WEB_SEARCH_TOOL] : []),
    ...(input.memoryTools ?? []),
    TRACK_WATCH_TOOL,
  ];
  const watchToolDecls: ProactiveModelToolDecl[] = [
    ...baseReadOnlyToolDecls,
    ...(input.delegateTask ? [DELEGATE_TASK_TOOL] : []),
    RESOLVE_WATCH_TOOL,
    UPDATE_WATCH_NOTE_TOOL,
  ];
  const memoryToolNames = new Set((input.memoryTools ?? []).map((t) => t.name));

  const runReadOnlyTool = async (
    name: string,
    args: Record<string, unknown>,
    parentKey: string,
    watchHooks?: {
      onResolve: (reason?: string) => void;
      onUpdateNote: (observation: string) => void;
      onSearchCount?: () => number;
    },
  ): Promise<Record<string, unknown>> => {
    if (name === 'resolve_watch' && watchHooks) {
      const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 180) : undefined;
      watchHooks.onResolve(reason);
      return { ok: true, resolved: true };
    }

    if (name === 'update_watch_note' && watchHooks) {
      const obs = typeof args.observation === 'string' ? args.observation.trim().slice(0, 240) : '';
      if (!obs) return { error: 'observation is required' };
      watchHooks.onUpdateNote(obs);
      return { ok: true, saved: obs };
    }

    if (name === 'delegate_task' && watchHooks && input.delegateTask) {
      const task = typeof args.task === 'string' ? args.task.trim() : '';
      if (!task) return { error: 'task is required' };
      const title = typeof args.title === 'string' ? args.title.trim() : undefined;
      const target = args.target === 'computer' ? 'computer' : 'cloud';
      return input.delegateTask({ ...(title ? { title } : {}), task, target }).catch((err) => ({
        error: err instanceof Error ? err.message : String(err),
      }));
    }

    if (name === 'web_search' && input.adapter.webSearch) {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) return { error: 'query is required' };
      if (watchHooks?.onSearchCount && watchHooks.onSearchCount() > MAX_WATCH_WEB_SEARCHES) {
        return {
          error: input.delegateTask
            ? 'Search limit reached for this check-in. Answer now from what you already found, or call delegate_task if this needs a real browser.'
            : 'Search limit reached for this check-in. Answer now from what you already found.',
        };
      }
      return input.adapter.webSearch(query).catch((err) => ({
        error: err instanceof Error ? err.message : String(err),
      }));
    }

    if (name === 'track_watch') {
      const dueAt = parseOptionalDueAt(args.dueAtIso);
      const title = typeof args.title === 'string' ? args.title.trim().slice(0, 140) : '';
      const details = typeof args.details === 'string' ? args.details.trim().slice(0, 280) : '';
      if (!dueAt || !title || !details) return { error: 'title, details, and valid dueAtIso are required' };
      const repeatMinRaw =
        typeof args.repeatEveryMinutes === 'number' ? args.repeatEveryMinutes : Number(args.repeatEveryMinutes);
      const repeatEveryMinutes =
        Number.isFinite(repeatMinRaw) && repeatMinRaw >= 15 ? Math.min(43_200, Math.round(repeatMinRaw)) : null;
      const repeatHourRaw =
        typeof args.repeatEveryHours === 'number' ? args.repeatEveryHours : Number(args.repeatEveryHours);
      const repeatEveryHours =
        repeatEveryMinutes === null && Number.isFinite(repeatHourRaw) && repeatHourRaw >= 1
          ? Math.min(720, Math.round(repeatHourRaw))
          : null;
      const condition =
        typeof args.condition === 'string' && args.condition.trim() ? args.condition.trim().slice(0, 300) : null;
      const expiresAt = parseOptionalDueAt(args.expiresAtIso);
      const id = `${parentKey}:watch`;
      input.storage.upsertWatch({
        id,
        kind: typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim().slice(0, 40) : 'check_in',
        title,
        details,
        condition,
        dueAt,
        sourceRef: typeof args.sourceRef === 'string' ? args.sourceRef.trim().slice(0, 300) : null,
        repeatEveryMinutes,
        repeatEveryHours,
        expiresAt,
        resolveOnTrigger: typeof args.resolveOnTrigger === 'boolean' ? args.resolveOnTrigger : true,
        notifyOnExpiry: typeof args.notifyOnExpiry === 'boolean' ? args.notifyOnExpiry : false,
        lastObservation: null,
        lastCheckedAt: null,
        state: 'active',
        createdAt: now,
        updatedAt: now,
      });
      return {
        ok: true,
        trackedUntil: new Date(dueAt).toISOString(),
        ...(repeatEveryMinutes ? { repeatEveryMinutes } : {}),
        ...(repeatEveryHours ? { repeatEveryHours } : {}),
      };
    }

    if (memoryToolNames.has(name) && input.executeMemoryTool) {
      return input.executeMemoryTool(name, args);
    }

    if (!allReadOnlyTools.has(name)) {
      return { error: `Tool "${name}" is not allowed during read-only proactive checks.` };
    }

    const res = await withTimeout(
      input.callMcpTool(name, args),
      SOURCE_CALL_TIMEOUT_MS,
      name,
    ).catch((err) => ({ isError: true, result: { error: err instanceof Error ? err.message : String(err) } }));
    if (!res) return { error: 'Tool returned no response.' };
    const payload =
      typeof res.result === 'object' && res.result !== null && !Array.isArray(res.result)
        ? (res.result as Record<string, unknown>)
        : { result: res.result };
    return res.isError ? { isError: true, ...payload } : payload;
  };

  let recentAlerts = input.storage.listRecentAlerts(now - 3 * DAY_MS, 20);

  // 1. Run due direct watches, timers, reminders & scheduled follow-ups immediately
  //    (works even with 0 MCPs or while passive polling is paused).
  for (const watch of dueDirectWatches.slice(0, MAX_DUE_WATCHES_PER_RUN)) {
    const repeatMs = getWatchRepeatMs(watch);
    const isExpiryCheck = typeof watch.expiresAt === 'number' && watch.expiresAt <= now;

    // Fast-path unconditional countdown timers with zero LLM latency.
    // Reminders wake Eevee up so they are written naturally in Eevee's voice.
    if (watch.kind === 'timer' && !watch.condition?.trim()) {
      const alert = await deliverDirectReminder(watch, { storage: input.storage, now, onDeliver: input.onDeliver });
      recentAlerts = [alert, ...recentAlerts];
      summary.sent += 1;
      summary.alerts.push(alert);
      continue;
    }

    const isPlainReminder = watch.kind === 'reminder' && !watch.condition?.trim();
    let explicitlyResolved = false;
    let updatedObservation: string | null = watch.lastObservation ?? null;
    let watchSearchCalls = 0;

    const checkInput: Parameters<ProactiveModelAdapter['runWithTools']>[0] = {
      effort: isPlainReminder ? 'low' : 'medium',
      ...(isPlainReminder ? { light: true } : {}),
      maxRounds: isPlainReminder ? 3 : 4,
      timeoutMs: isPlainReminder ? 25_000 : 45_000,
      answerByMs: isPlainReminder ? 15_000 : 30_000,
      tools: watchToolDecls,
      systemInstruction: isPlainReminder
        ? [
            'You are Eevee, sending a reminder the user asked you to deliver right now.',
            EEVEE_CORE_STYLE_RULES,
            EEVEE_TEXTING_RULES,
            'Rules (strict):',
            '- Check the recent conversation first: if the user already handled, cancelled, or just resolved this in chat, call resolve_watch and reply with exactly [NO_REPLY].',
            '- Otherwise write a natural, concise 1 to 2 line plain-text message in your own voice, like a sharp friend texting (e.g. "heads up, your Crossway clients meeting starts in 15 min").',
            '- Do NOT start with "reminder:" or stitch the title and details together mechanically.',
            '- Only call read-only tools if you genuinely need a live detail (like a meeting link or updated status); otherwise reply directly.',
            '- Plain text only: NO **bold**, *italics*, # headings, `inline code`, or em-dashes.',
            '- NEVER mention "watch", "check-in", "scheduled", "proactive", "alert", or internal tool names.',
          ].join('\n')
        : [
            'You are Eevee, quietly following up on something the user asked you to keep an eye on or run right now.',
            EEVEE_CORE_STYLE_RULES,
            EEVEE_TEXTING_RULES,
            'Rules (strict):',
            input.delegateTask
              ? '- If this is a scheduled task or needs a real browser / shopping site listings (e.g. Amazon, Mercado Libre, exact product links/prices, interactive sites, or multi-step work), call delegate_task immediately instead of looping on web_search. Once delegate_task starts, its live pill speaks for itself in chat, so reply with exactly [NO_REPLY].'
              : '',
            '- Otherwise use web_search, ambient weather context, and any connected read-only MCP tools to verify the current status.',
            '- Check the recent conversation first: if the user already handled, replied to, or cancelled this in chat, call resolve_watch and reply with exactly [NO_REPLY].',
            '- If there is a trigger condition and it is NOT met right now (and this is not a final expiry check), save a brief factual baseline via update_watch_note if helpful and reply with exactly [NO_REPLY].',
            '- If this is a recurring check and nothing meaningful changed since the previous check observation, reply with exactly [NO_REPLY].',
            '- If the condition is permanently finished, irrelevant, or already past, call resolve_watch.',
            '- When you DO message the user, write like a sharp friend texting: 1 to 3 crisp plain-text lines with exact facts (names, times, prices, status) and clickable [label](https://...) links ONLY for real URLs returned by tools.',
            '- Plain text only: NO **bold**, *italics*, # headings, `inline code`, or em-dashes.',
            '- NEVER mention "watch", "check-in", "scheduled", "proactive", "alert", "polling", or internal tool names.',
            '- If there is an obvious next step you can handle, end with a brief natural offer (e.g. "want me to reply?" or "want me to pull it up?").',
          ]
            .filter(Boolean)
            .join('\n'),
      prompt: [
        input.timeContext,
        input.ambientContext?.trim() ? input.ambientContext.trim() : '',
        `Item to check: [${watch.kind}] ${watch.title}`,
        `Details: ${watch.details}`,
        watch.condition ? `Trigger condition (stay silent with [NO_REPLY] unless met): ${watch.condition}` : '',
        watch.sourceRef ? `Reference: ${watch.sourceRef}` : '',
        isExpiryCheck
          ? 'Status: FINAL EXPIRY CHECK — the deadline arrived. Check one last time: if the condition happened, share it; if it still did not happen and notifyOnExpiry is active, let the user know briefly and offer next steps.'
          : repeatMs
            ? `Cadence: recurring check (every ${watch.repeatEveryMinutes ? `${watch.repeatEveryMinutes}m` : `${watch.repeatEveryHours}h`}${watch.expiresAt ? `, until ${new Date(watch.expiresAt).toISOString()}` : ''})`
            : 'Cadence: one-shot check',
        watch.lastObservation
          ? `Previous check observation (${watch.lastCheckedAt ? new Date(watch.lastCheckedAt).toISOString() : 'earlier'}): ${watch.lastObservation}`
          : '',
        input.memoryContext.trim() ? `User memory:\n${input.memoryContext.trim()}` : '',
        formatRecentAlertsBlock(recentAlerts),
        formatRecentChatBlock(input.recentChatMessages, now, input.timeZone),
      ]
        .filter(Boolean)
        .join('\n\n'),
      executeTool: (name, args) =>
        runReadOnlyTool(name, args, watch.id, {
          onResolve: () => {
            explicitlyResolved = true;
          },
          onUpdateNote: (obs) => {
            updatedObservation = obs;
          },
          onSearchCount: () => {
            watchSearchCalls += 1;
            return watchSearchCalls;
          },
        }),
    };
    const judge = (evidence: string) =>
      input.adapter.judgeWatch && evidence
        ? input.adapter
            .judgeWatch({
              watch: [watch.title, watch.details, `Waiting for: ${watch.condition}`].join('\n'),
              previous: watch.lastObservation ?? null,
              timeContext: input.timeContext,
              evidence,
            })
            .catch(() => null)
        : Promise.resolve(null);
    const waitsForCondition = Boolean(watch.condition?.trim()) && !isExpiryCheck;

    let verifyRes: Awaited<ReturnType<ProactiveModelAdapter['runWithTools']>> | undefined;
    // A message such as "your Gmail session expired" is worth sending, but is not the end of the watch.
    let couldNotLook = false;
    // Recurring checks nearly always find nothing. The light model only gathers the results and
    // the decision model judges them. Unless they clearly show nothing, the full check runs.
    if (waitsForCondition && repeatMs && input.adapter.judgeWatch) {
      const look = await runCheckWithEvidence(input.adapter, {
        ...checkInput,
        effort: 'low',
        light: true,
        tools: baseReadOnlyToolDecls.filter((t) => !WATCH_BOOKKEEPING_TOOLS.has(t.name)),
      }).catch(() => null);
      const verdict = look?.res.ok && !look.toolFailed ? await judge(look.evidence) : null;
      if (verdict && verdict.happened <= WATCH_NOT_HAPPENED_MAX && verdict.looked >= WATCH_LOOKED_MIN) {
        verifyRes = { ok: true, text: NO_REPLY_SENTINEL, suppressed: true, toolCallsUsed: look!.res.toolCallsUsed };
      }
    }
    if (!verifyRes) {
      const full = await runCheckWithEvidence(input.adapter, checkInput);
      verifyRes = full.res;
      // The user asked to hear about it when it happens, not that it has not happened yet.
      if (waitsForCondition && full.res.ok && !full.res.suppressed && !full.toolFailed) {
        const verdict = await judge(full.evidence);
        couldNotLook = Boolean(verdict && verdict.looked < WATCH_LOOKED_MIN);
        if (verdict && !couldNotLook && verdict.happened <= WATCH_NOT_HAPPENED_MAX) {
          verifyRes = { ...full.res, text: NO_REPLY_SENTINEL, suppressed: true };
        }
      }
    }

    if (!verifyRes.ok) {
      summary.errors.push(`Check-in failed for ${watch.title}: ${verifyRes.error ?? 'unknown'}`);
      if (isPlainReminder) {
        // Don't delay a time-sensitive reminder by 30 minutes if the model call fails.
        const alert = await deliverDirectReminder(watch, { storage: input.storage, now, onDeliver: input.onDeliver });
        recentAlerts = [alert, ...recentAlerts];
        summary.sent += 1;
        summary.alerts.push(alert);
        continue;
      }
      // Keep active and retry gently unless already expired so a transient error doesn't drop a user's watch.
      const retryDueAt = now + FAILED_WATCH_RETRY_MS;
      if (!isExpiryCheck && (!watch.expiresAt || retryDueAt <= watch.expiresAt)) {
        input.storage.upsertWatch({
          ...watch,
          dueAt: retryDueAt,
          lastCheckedAt: now,
          lastObservation: updatedObservation,
          state: 'active',
          updatedAt: now,
        });
      } else {
        input.storage.markWatchState(watch.id, 'resolved', now);
      }
      continue;
    }

    const suppressed = verifyRes.suppressed || isNoReplySentinel(verifyRes.text);
    const cleanText = suppressed ? '' : stripChatMarkdown(verifyRes.text, { preserveLinks: true }).trim();
    const isDuplicateText = cleanText ? isDuplicateDeliveryText(cleanText, recentAlerts, now) : false;
    const willDeliver = Boolean(cleanText && !isDuplicateText);

    // Decide whether this watch should auto-retire or reschedule cleanly.
    const shouldResolveOnTrigger =
      watch.resolveOnTrigger !== false && (Boolean(watch.condition) || !repeatMs) && !couldNotLook;

    if (explicitlyResolved || isExpiryCheck || (willDeliver && shouldResolveOnTrigger) || !repeatMs) {
      input.storage.upsertWatch({
        ...watch,
        lastCheckedAt: now,
        lastObservation: updatedObservation ?? (willDeliver ? cleanText.slice(0, 220) : watch.lastObservation ?? null),
        state: 'resolved',
        updatedAt: now,
      });
    } else {
      const nextDueAt = now + repeatMs;
      if (!watch.expiresAt || nextDueAt <= watch.expiresAt) {
        input.storage.upsertWatch({
          ...watch,
          dueAt: nextDueAt,
          lastCheckedAt: now,
          lastObservation: updatedObservation ?? (willDeliver ? cleanText.slice(0, 220) : watch.lastObservation ?? null),
          state: 'active',
          updatedAt: now,
        });
      } else if (watch.notifyOnExpiry && watch.expiresAt > now) {
        input.storage.upsertWatch({
          ...watch,
          dueAt: watch.expiresAt,
          lastCheckedAt: now,
          lastObservation: updatedObservation,
          state: 'active',
          updatedAt: now,
        });
      } else {
        input.storage.upsertWatch({
          ...watch,
          lastCheckedAt: now,
          lastObservation: updatedObservation,
          state: 'resolved',
          updatedAt: now,
        });
      }
    }

    if (!willDeliver) {
      continue;
    }

    const alert: ProactiveAlertRecord = {
      id: `checkin-${crypto.randomUUID()}`,
      fingerprint: `watch:${watch.id}:${Math.floor(now / MINUTE_MS)}`,
      category: watch.kind || 'check_in',
      urgency: 'timely',
      title: watch.title,
      text: cleanText,
      status: 'sent',
      sentAt: now,
      expiresAt: watch.expiresAt ?? null,
    };
    input.storage.saveAlert(alert);
    recentAlerts = [alert, ...recentAlerts];
    await input.onDeliver({
      alertId: alert.id,
      text: alert.text,
      urgency: alert.urgency,
      category: alert.category,
      title: alert.title,
      sourceRef: watch.sourceRef,
      watchId: watch.id,
      createdAt: alert.sentAt,
    });
    summary.sent += 1;
    summary.alerts.push(alert);
  }

  if (!input.settings.enabled && !input.force) {
    return { ...summary, skippedReason: dueDirectWatches.length > 0 ? undefined : 'disabled' };
  }

  // 1b. "Leave Now" micro-nudge for imminent physical calendar events (0 LLM tokens).
  let leaveNowSent = false;
  if (input.leaveNow && input.leaveNow.events.length > 0) {
    const alreadyNotifiedEventIds = new Set<string>();
    for (const alert of recentAlerts) {
      if (alert.fingerprint.startsWith('leave-now:')) {
        alreadyNotifiedEventIds.add(alert.fingerprint.slice('leave-now:'.length));
      }
    }
    try {
      const nudge = await evaluateLeaveNowNudge({
        events: input.leaveNow.events,
        nowMs: now,
        weather: input.leaveNow.weather,
        getTravelMinutes: input.leaveNow.getTravelMinutes,
        alreadyNotifiedEventIds,
        timeZone: input.timeZone,
      });
      if (nudge && !input.storage.findAlertByFingerprint(nudge.dedupKey)) {
        const alert: ProactiveAlertRecord = {
          id: `leave-now-${crypto.randomUUID()}`,
          fingerprint: nudge.dedupKey,
          category: 'leave_now',
          urgency: 'timely',
          title: 'Leave now',
          text: nudge.message,
          status: 'sent',
          sentAt: now,
          expiresAt: nudge.leaveByMs + 30 * MINUTE_MS,
        };
        input.storage.saveAlert(alert);
        recentAlerts = [alert, ...recentAlerts];
        await input.onDeliver({
          alertId: alert.id,
          text: alert.text,
          urgency: alert.urgency,
          category: alert.category,
          title: alert.title,
          createdAt: alert.sentAt,
        });
        summary.sent += 1;
        summary.alerts.push(alert);
        leaveNowSent = true;
      }
    } catch (err) {
      summary.errors.push(
        `Leave-now evaluation failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (eligibleSources.length === 0 && dueDeadlineWatches.length === 0) {
    return {
      ...summary,
      skippedReason: dueDirectWatches.length > 0 || leaveNowSent ? undefined : 'no_sources',
    };
  }

  // Stage 0: Generic MCP polling with cached per-server plans + hash diffing ($0 LLM cost when unchanged).
  const newDeltas: ProactiveItemDelta[] = [];
  const pendingSeenBySource = new Map<string, string[]>();

  for (const source of eligibleSources) {
    const toolsHash = await computeToolsHash(source.readOnlyTools);
    let plan = input.storage.getSourcePlan(source.id);

    if (plan && plan.backoffUntil && plan.backoffUntil > now && !input.force) {
      continue;
    }

    const needsPlan =
      !plan ||
      plan.toolsHash !== toolsHash ||
      plan.failureCount >= MAX_PLAN_FAILURES_BEFORE_REPLAN;

    if (needsPlan) {
      const planned = await planSourcePolling({
        adapter: input.adapter,
        serverName: source.name,
        readOnlyTools: source.readOnlyTools,
        timeContext: input.timeContext,
      });
      if (!planned) {
        summary.errors.push(`Could not plan polling for ${source.name}`);
        continue;
      }
      plan = {
        connectionId: source.id,
        serverName: source.name,
        toolsHash,
        enabled: planned.enabled,
        calls: planned.calls,
        failureCount: 0,
        backoffUntil: null,
        updatedAt: now,
      };
      input.storage.saveSourcePlan(plan);
      summary.plannedSources += 1;
    }

    if (!plan || !plan.enabled || plan.calls.length === 0) continue;
    const activePlan = plan;
    summary.checkedSources += 1;

    let sourceHadFailure = false;
    await Promise.all(
      activePlan.calls.map(async (call, idx) => {
        const sourceKey = `${source.id}:${idx}:${call.toolName}`;
        const cursor = input.storage.getCursor(sourceKey);
        const templateCtx = buildTemplateContext(now, cursor?.lastPolledAt ?? null, input.timeZone);
        const resolvedArgs = substituteTemplateArgs(call.args, templateCtx);

        try {
          const res = await withTimeout(
            input.callMcpTool(call.toolName, resolvedArgs),
            SOURCE_CALL_TIMEOUT_MS,
            `${source.name}:${call.toolName}`,
          );
          if (!res || res.isError) {
            sourceHadFailure = true;
            summary.errors.push(`${source.name}:${call.toolName} returned error`);
            return;
          }

          const extracted = await extractSourceDeltas({
            sourceKey,
            connectionId: source.id,
            serverName: source.name,
            toolName: call.toolName,
            rawResult: res.result,
            previousHash: cursor?.lastHash ?? null,
          });

          input.storage.saveCursor({
            sourceKey,
            lastHash: extracted.payloadHash,
            lastPolledAt: now,
          });

          if (!extracted.changed) return;

          const seenHere: string[] = [];
          for (const item of extracted.items) {
            if (!input.force && input.storage.hasSeenItem(sourceKey, item.fingerprint)) continue;
            seenHere.push(item.fingerprint);
            newDeltas.push(item);
          }
          if (seenHere.length > 0) {
            pendingSeenBySource.set(sourceKey, [
              ...(pendingSeenBySource.get(sourceKey) ?? []),
              ...seenHere,
            ]);
          }
        } catch (err) {
          sourceHadFailure = true;
          summary.errors.push(
            `${source.name}:${call.toolName}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }),
    );

    if (sourceHadFailure) {
      const nextFailures = activePlan.failureCount + 1;
      const backoffMs = PLAN_FAILURE_BACKOFF_BASE_MS * Math.min(24, 2 ** Math.max(0, nextFailures - 1));
      input.storage.saveSourcePlan({
        ...activePlan,
        failureCount: nextFailures,
        backoffUntil: now + backoffMs,
        updatedAt: now,
      });
    } else if (activePlan.failureCount > 0 || activePlan.backoffUntil !== null) {
      input.storage.saveSourcePlan({
        ...activePlan,
        failureCount: 0,
        backoffUntil: null,
        updatedAt: now,
      });
    }
  }

  summary.newDeltas = newDeltas.length;

  // Mark items seen right after reading them so repeated failed triage never retries the same payload endlessly.
  for (const [sourceKey, fingerprints] of pendingSeenBySource) {
    input.storage.markItemsSeen(sourceKey, fingerprints, now);
  }

  // Stage 1 + Stage 2: Cross-source triage & verification whenever new deltas or approaching deadline watches exist.
  if (newDeltas.length > 0 || dueDeadlineWatches.length > 0) {
    const triagePromptParts: string[] = [input.timeContext];
    if (input.ambientContext?.trim()) {
      triagePromptParts.push(input.ambientContext.trim());
    }
    if (input.memoryContext.trim()) {
      triagePromptParts.push(`User memory:\n${input.memoryContext.trim()}`);
    }
    if (dueDeadlineWatches.length > 0) {
      triagePromptParts.push(
        `Approaching tracked deadlines:\n${dueDeadlineWatches
          .map((w) => `- [id=${w.id}, ${w.kind}] ${w.title} (due ${new Date(w.dueAt).toISOString()}): ${w.details}`)
          .join('\n')}`,
      );
    }
    if (newDeltas.length > 0) {
      triagePromptParts.push(
        `New updates across connected services:\n${newDeltas
          .slice(0, 24)
          .map((d) => `- [${d.serverName} / ${d.toolName}] ${d.snippet}`)
          .join('\n')}`,
      );
    }
    const alertsBlock = formatRecentAlertsBlock(recentAlerts);
    if (alertsBlock) triagePromptParts.push(alertsBlock);
    const chatBlock = formatRecentChatBlock(input.recentChatMessages, now, input.timeZone);
    if (chatBlock) triagePromptParts.push(chatBlock);

    let triagePrompt = triagePromptParts.join('\n\n');

    // Stage 0: Canonical Decision 2 triage (`gemini-decision-2`, $0.10/1M input, $0 output).
    // Evaluates overall worthiness AND classifies each individual delta (notify/urgency/category)
    // in a single forward pass:
    // - If nothing is worth notifying (and no due deadline watches), skips Stage 1 completely.
    // - If Decision 2 returns structured per-delta classifications, builds candidates directly
    //   and skips Stage 1 generative triage completely.
    let skipGenerativeTriage = false;
    let directCandidates: ProactiveCandidate[] | null = null;
    if (dueDeadlineWatches.length === 0 && input.adapter.shouldNotify) {
      const slicedDeltas = newDeltas.slice(0, 24);
      const gate = await input.adapter
        .shouldNotify({
          prompt: triagePrompt,
          deltas: slicedDeltas.map((d, index) => ({
            index,
            summary: `[${d.serverName} / ${d.toolName}] ${d.snippet}`,
          })),
        })
        .catch(() => null);
      if (gate && !gate.notify) {
        skipGenerativeTriage = true;
        summary.gatedSilent = true;
      } else if (gate && Array.isArray(gate.deltas) && gate.deltas.length > 0 && slicedDeltas.length > 0) {
        skipGenerativeTriage = true;
        const ranked = gate.deltas
          .filter((d) => d.notify && d.urgency !== 'fyi' && slicedDeltas[d.index])
          .sort((a, b) => b.probability - a.probability);
        directCandidates = ranked.map((d) => {
          const item = slicedDeltas[d.index]!;
          const urgency: ProactiveUrgency = d.urgency === 'critical' ? 'critical' : 'timely';
          const title = `[${item.serverName}] ${item.snippet.replace(/\s+/g, ' ').trim()}`.slice(0, 120);
          const summaryText = item.snippet.replace(/\s+/g, ' ').trim().slice(0, 320);
          return {
            fingerprint: item.fingerprint.slice(0, 120),
            urgency,
            category: d.category || 'other',
            title,
            summary: summaryText,
            sourceHints: [`${item.serverName} / ${item.toolName}`],
            dueAt: null,
            watchId: null,
          };
        });
        if (directCandidates.length === 0) {
          summary.gatedSilent = true;
        }
      } else if (gate && Array.isArray(gate.keepDeltaIndices) && slicedDeltas.length > 0) {
        const kept = gate.keepDeltaIndices
          .map((idx) => slicedDeltas[idx])
          .filter((d): d is ProactiveItemDelta => Boolean(d));
        if (kept.length > 0 && kept.length < slicedDeltas.length) {
          const filteredParts = triagePromptParts.map((part) =>
            part.startsWith('New updates across connected services:\n')
              ? `New updates across connected services:\n${kept
                  .map((d) => `- [${d.serverName} / ${d.toolName}] ${d.snippet}`)
                  .join('\n')}`
              : part,
          );
          triagePrompt = filteredParts.join('\n\n');
        }
      }
    }

    let triage: ProactiveTriageDecision | null =
      directCandidates !== null
        ? directCandidates.length > 0
          ? { decision: 'notify', candidates: directCandidates }
          : { decision: 'silent', candidates: [] }
        : null;
    if (!skipGenerativeTriage) {
      summary.triaged = true;
      triage = await input.adapter.generateJson<ProactiveTriageDecision>({
      feature: 'proactive_triage',
      effort: 'low',
      temperature: 0.1,
      maxOutputTokens: 1000,
      systemInstruction: [
        'You are the quiet ambient triage brain for Eevee, a sharp personal assistant.',
        'Your job is to decide whether any new update, weather/schedule interaction, or approaching deadline genuinely deserves interrupting the user right now.',
        'DEFAULT to {"decision": "silent", "candidates": []} for newsletters, marketing, routine receipts with no issue, upcoming auto-renewals with no payment failure, automated vendor reminders weeks before any deadline, trial/upgrade nags, routine sign-in/new-IP/new-device/OTP notifications matching the user\'s current or home location/metro area or a service they were just discussing in recent chat, normal chatter, spam, automated info emails, already-handled items, or anything the user can safely ignore.',
        'Interrupt ONLY for genuinely high-signal, concrete, actionable changes:',
        '- Urgent emails or messages from real people waiting on the user',
        '- Schedule conflicts, double-bookings, last-minute reschedules, or missing travel legs',
        '- Weather directly impacting an upcoming plan, outdoor event, commute, or flight',
        '- Imminent deadlines or billing failures (24h free cancellation ending, overdue bill, failing charge, domain/token/auth expiring within a few days without auto-renew)',
        '- Status flips on tracked items (flight delay/gate change, package delivery exception, PR review/CI failure, broken deploy, outage, or genuinely suspicious security alert such as a login from an unexpected city/country or an unauthorized password/email/2FA/account change)',
        '- Time-sensitive updates directly connected to the user\'s active memory or recent conversation',
        'Assign urgency:',
        '- "critical": imminent loss/risk, conflict with <24h cancel window, outage, genuinely suspicious security alert (unexpected location/country or unauthorized account change), missed flight/deadline',
        '- "timely": concrete change worth flagging today, real consequence or clear help if surfaced now',
        '- "fyi": low urgency (do NOT include)',
        'Respond strictly with JSON:',
        '{"decision": "silent" | "notify", "candidates": [{"fingerprint": "stable-short-key", "urgency": "critical" | "timely", "category": "travel|calendar|email|weather|billing|dev|security|other", "title": "short title", "summary": "1 sentence why it matters", "sourceHints": ["what to double-check"], "dueAt": "ISO timestamp or null", "watchId": "matching deadline watch id or null"}]}',
      ].join('\n'),
      prompt: triagePrompt,
    });
    }

    if (triage && triage.decision === 'notify' && Array.isArray(triage.candidates) && triage.candidates.length > 0) {
      // Dedupe candidates (no quiet-hours or daily-cap blocks — if it matters, let Eevee chat).
      const filtered: ProactiveCandidate[] = [];
      for (const raw of triage.candidates) {
        if (filtered.length >= MAX_VERIFY_CANDIDATES_PER_RUN) break;
        const title = typeof raw?.title === 'string' ? raw.title.trim().slice(0, 120) : '';
        const summaryText = typeof raw?.summary === 'string' ? raw.summary.trim().slice(0, 320) : '';
        const fingerprint =
          typeof raw?.fingerprint === 'string' && raw.fingerprint.trim()
            ? raw.fingerprint.trim().slice(0, 120)
            : '';
        if (!title || !summaryText || !fingerprint) continue;

        const urgency = normalizeUrgency(raw.urgency);
        if (urgency === 'fyi') continue;

        if (isDuplicateCandidate({ fingerprint, urgency, title, summary: summaryText }, recentAlerts, input.storage, now)) {
          continue;
        }

        filtered.push({
          fingerprint,
          urgency,
          category: typeof raw.category === 'string' && raw.category.trim() ? raw.category.trim().slice(0, 40) : 'other',
          title,
          summary: summaryText,
          sourceHints: Array.isArray(raw.sourceHints)
            ? raw.sourceHints.filter((h): h is string => typeof h === 'string' && h.trim() !== '').slice(0, 4)
            : [],
          dueAt: parseOptionalDueAt(raw.dueAt),
          watchId: typeof raw.watchId === 'string' && raw.watchId.trim() ? raw.watchId.trim() : null,
        });
      }

      summary.candidates = filtered.length;

      // Stage 2: Read-only cross-check & draft short plain-text message (`effort: 'medium'`).
      for (const candidate of filtered) {
        const matchedDeadlineWatch = dueDeadlineWatches.find(
          (w) =>
            (candidate.watchId && w.id === candidate.watchId) ||
            candidate.fingerprint.includes(w.id) ||
            w.title.toLowerCase() === candidate.title.toLowerCase(),
        );
        let explicitlyResolved = false;

        const verifyRes = await input.adapter.runWithTools({
          effort: 'medium',
          maxRounds: 4,
          timeoutMs: 30_000,
          tools: matchedDeadlineWatch ? watchToolDecls : baseReadOnlyToolDecls,
          systemInstruction: [
            'You are Eevee, texting the user proactively about something important you just noticed.',
            EEVEE_CORE_STYLE_RULES,
            EEVEE_TEXTING_RULES,
            'Rules (strict):',
            '- Read-only verification first: use your connected read-only tools when helpful to double-check dates, conflicts, full email/thread details, weather, or deadlines before messaging.',
            '- Check the recent conversation and recent messages you already sent: if checking reveals this is a false alarm, already handled by the user, or already flagged with no material change, reply with exactly [NO_REPLY] (and call resolve_watch if an approaching deadline is already handled).',
            '- Also reply with [NO_REPLY] if reading the full email or context shows it is routine automated noise that does not need action soon (such as an upcoming auto-renewal with no failed payment, a vendor notice weeks before any deadline, or a trial/plan upsell).',
            '- For login, new-IP, new-device, or sign-in alert emails: cross-check the full email against the user\'s approximate location, memory (home city/travel), and recent conversation. If the login comes from the user\'s current or home city/metro area (same city or neighboring metro municipality/region) or matches a service they were just talking about in recent chat, assume it was the user and reply with exactly [NO_REPLY]. Never ask "was that you?" for a normal local sign-in or routine IP rotation; only alert on sign-ins from an unexpected city/country or on unauthorized high-risk changes (password, email, 2FA, recovery, or account compromise).',
            '- Sound like a sharp friend texting: 1 to 3 crisp plain-text lines max. NO **bold**, *italics*, # headings, `inline code`, or em-dashes. At most 2–3 short `- ` lines if flagging two distinct issues.',
            '- Include clickable markdown links like [SAN→DEN](https://...) ONLY when a real URL was returned by a tool. Never invent or guess URLs.',
            '- Lead directly with the exact issue + deadline/time, then finish with one brief natural offer to handle it (e.g. "free 24h cancel runs until tomorrow morning, want me to pull it up or help cancel?").',
            '- NEVER mention polling, watchers, watches, check-ins, cron, triage, proactive engine, sandboxes, or internal tool names.',
            '- If there is a concrete upcoming deadline (like a free-cancellation window), call track_watch once so you can check back before expiry.',
          ].join('\n'),
          prompt: [
            input.timeContext,
            input.ambientContext?.trim() ? input.ambientContext.trim() : '',
            `Candidate heads-up: [${candidate.urgency}] ${candidate.title}`,
            `Why it stood out: ${candidate.summary}`,
            candidate.dueAt ? `Possible deadline: ${new Date(candidate.dueAt).toISOString()}` : '',
            candidate.sourceHints.length > 0 ? `Cross-check hints: ${candidate.sourceHints.join('; ')}` : '',
            newDeltas.length > 0
              ? `New snippets:\n${newDeltas
                  .slice(0, 12)
                  .map((d) => `- [${d.serverName}] ${d.snippet}`)
                  .join('\n')}`
              : '',
            input.memoryContext.trim() ? `User memory:\n${input.memoryContext.trim()}` : '',
            formatRecentAlertsBlock(recentAlerts),
            formatRecentChatBlock(input.recentChatMessages, now, input.timeZone),
          ]
            .filter(Boolean)
            .join('\n\n'),
          executeTool: (name, args) =>
            runReadOnlyTool(
              name,
              args,
              candidate.fingerprint,
              matchedDeadlineWatch
                ? {
                    onResolve: () => {
                      explicitlyResolved = true;
                    },
                    onUpdateNote: () => {},
                  }
                : undefined,
            ),
        });

        if (explicitlyResolved && matchedDeadlineWatch) {
          input.storage.markWatchState(matchedDeadlineWatch.id, 'resolved', now);
        }

        if (!verifyRes.ok) {
          summary.errors.push(`Verify failed for ${candidate.title}: ${verifyRes.error ?? 'unknown'}`);
          continue;
        }
        if (verifyRes.suppressed || isNoReplySentinel(verifyRes.text)) {
          continue;
        }
        const cleanText = stripChatMarkdown(verifyRes.text, { preserveLinks: true }).trim();
        if (!cleanText || isDuplicateDeliveryText(cleanText, recentAlerts, now)) continue;

        const alert: ProactiveAlertRecord = {
          id: `proactive-${crypto.randomUUID()}`,
          fingerprint: candidate.fingerprint,
          category: candidate.category,
          urgency: candidate.urgency,
          title: candidate.title,
          text: cleanText,
          status: 'sent',
          sentAt: now,
          expiresAt: candidate.dueAt,
        };

        input.storage.saveAlert(alert);
        recentAlerts = [alert, ...recentAlerts];
        if (matchedDeadlineWatch && !explicitlyResolved) {
          input.storage.markWatchState(matchedDeadlineWatch.id, 'nudged', now);
        }

        await input.onDeliver({
          alertId: alert.id,
          text: alert.text,
          urgency: alert.urgency,
          category: alert.category,
          title: alert.title,
          watchId: matchedDeadlineWatch?.id ?? null,
          createdAt: alert.sentAt,
        });

        summary.sent += 1;
        summary.alerts.push(alert);
      }
    }
  }

  // Stage 3: Natural morning / evening ambient pulse (at most once per window per local day; silent when nothing warrants interrupting).
  const pulseWindow = detectAmbientPulseWindow(now, input.timeZone);
  if (
    pulseWindow &&
    input.settings.enabled &&
    (eligibleSources.length > 0 || activeWatches.length > 0)
  ) {
    const localDate = formatLocalDateYmd(now, input.timeZone);
    const pulseCursorKey = `pulse:${pulseWindow}:${localDate}`;
    const alreadyRan = input.storage.getCursor(pulseCursorKey);

    if (!alreadyRan) {
      input.storage.saveCursor({
        sourceKey: pulseCursorKey,
        lastHash: 'checked',
        lastPolledAt: now,
      });
      summary.ambientPulse = pulseWindow;

      const isMorning = pulseWindow === 'morning';
      const pulseInput: CheckInput = {
        effort: 'medium',
        maxRounds: 4,
        timeoutMs: 30_000,
        tools: baseReadOnlyToolDecls,
        systemInstruction: [
          isMorning
            ? 'You are Eevee, doing a quiet morning glance across the user\'s day.'
            : 'You are Eevee, doing a quiet evening glance at tomorrow and any unresolved open loops from today.',
          EEVEE_CORE_STYLE_RULES,
          EEVEE_TEXTING_RULES,
          'Rules (strict):',
          '- Use connected read-only tools (calendar, email, tasks/issues) and ambient weather context to check if anything genuinely warrants a quick heads-up.',
          '- DEFAULT TO [NO_REPLY]. Stay completely silent if the schedule is light/routine, there are no urgent messages or conflicts, weather does not disrupt plans, and nothing needs prep.',
          isMorning
            ? '- Speak up ONLY if today actually has something worth flagging early: back-to-back crunch or conflicts, an urgent human thread waiting on them, an expiring deadline today, or weather impacting a specific plan.'
            : '- Speak up ONLY if tomorrow has something that needs prep tonight (early flight, early high-stakes meeting, conflict, deadline) or a genuinely urgent open loop from today.',
          '- Do NOT repeat anything already sent in recent messages or already handled in recent chat.',
          '- If speaking up, text like a sharp friend: 2 to 4 crisp plain-text lines, zero fluff or generic "good morning / here is your briefing" intros, no **bold**, *italics*, # headings, `inline code`, or em-dashes.',
          '- NEVER mention "watches", "check-ins", "briefing", "proactive engine", "polling", or internal tool names.',
        ].join('\n'),
        prompt: [
          input.timeContext,
          input.ambientContext?.trim() ? input.ambientContext.trim() : '',
          activeWatches.length > 0
            ? `Active tracked items:\n${activeWatches
                .slice(0, 8)
                .map((w) => `- [${w.kind}] ${w.title} (due ${new Date(w.dueAt).toISOString()}): ${w.details}`)
                .join('\n')}`
            : '',
          input.memoryContext.trim() ? `User memory:\n${input.memoryContext.trim()}` : '',
          formatRecentAlertsBlock(recentAlerts),
          formatRecentChatBlock(input.recentChatMessages, now, input.timeZone),
        ]
          .filter(Boolean)
          .join('\n\n'),
        executeTool: (name, args) => runReadOnlyTool(name, args, pulseCursorKey),
      };

      let pulseRes: Awaited<ReturnType<ProactiveModelAdapter['runWithTools']>> | undefined;
      if (input.adapter.judgePulse) {
        const look = await runCheckWithEvidence(input.adapter, {
          ...pulseInput,
          effort: 'low',
          light: true,
        }).catch(() => null);
        const verdict =
          look?.res.ok && !look.toolFailed && look.evidence
            ? await input.adapter
                .judgePulse({ window: pulseWindow, timeContext: input.timeContext, evidence: look.evidence })
                .catch(() => null)
            : null;
        if (verdict && verdict.worthNotifying <= 0.25 && verdict.looked >= WATCH_LOOKED_MIN) {
          summary.gatedSilent = true;
          pulseRes = { ok: true, text: NO_REPLY_SENTINEL, suppressed: true, toolCallsUsed: look!.res.toolCallsUsed };
        }
      }
      if (!pulseRes) {
        pulseRes = await input.adapter.runWithTools(pulseInput);
      }

      if (!pulseRes.ok) {
        summary.errors.push(`Ambient ${pulseWindow} pulse failed: ${pulseRes.error ?? 'unknown'}`);
      } else if (!pulseRes.suppressed && !isNoReplySentinel(pulseRes.text)) {
        const cleanText = stripChatMarkdown(pulseRes.text, { preserveLinks: true }).trim();
        if (cleanText && !isDuplicateDeliveryText(cleanText, recentAlerts, now)) {
          const alert: ProactiveAlertRecord = {
            id: `pulse-${crypto.randomUUID()}`,
            fingerprint: pulseCursorKey,
            category: pulseWindow === 'morning' ? 'morning_pulse' : 'evening_pulse',
            urgency: 'timely',
            title: isMorning ? 'Morning heads-up' : 'Evening wrap-up',
            text: cleanText,
            status: 'sent',
            sentAt: now,
            expiresAt: now + 12 * HOUR_MS,
          };
          input.storage.saveAlert(alert);
          await input.onDeliver({
            alertId: alert.id,
            text: alert.text,
            urgency: alert.urgency,
            category: alert.category,
            title: alert.title,
            createdAt: alert.sentAt,
          });
          summary.sent += 1;
          summary.alerts.push(alert);
        }
      }
    }
  }

  const adapterUsage = input.adapter.getUsageSummary?.();
  if (adapterUsage && (adapterUsage.inputTokens > 0 || adapterUsage.outputTokens > 0)) {
    summary.usage = adapterUsage;
  }

  return summary;
}
