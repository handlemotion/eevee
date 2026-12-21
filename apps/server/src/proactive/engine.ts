/**
 * Provider-agnostic, MCP-agnostic proactive assistant engine for Eevee.
 *
 * Cheap 3-stage pipeline:
 * - Stage 0 (0 LLM tokens): poll cached read-only MCP calls, hash/diff results,
 *   skip unchanged payloads and previously seen items.
 * - Stage 1 (`effort: 'low'`, JSON): triage new cross-source deltas + active
 *   watches + user memory + recent alerts/chat to find genuinely important items.
 * - Stage 2 (`effort: 'medium'`, read-only tools): verify facts across any
 *   connected MCP server, skip false alarms (`[NO_REPLY]`), and draft a short,
 *   plain-text warning with clickable source links for web chat.
 */

import { EEVEE_CORE_STYLE_RULES, stripChatMarkdown } from '@eevee/shared';
import { isNoReplySentinel } from '../imessage/persona.js';
import type { CloudMcpDiscoveredTool } from '../mcp/types.js';
import {
  buildTemplateContext,
  computeToolsHash,
  extractSourceDeltas,
  planSourcePolling,
  substituteTemplateArgs,
} from './mcp-generic.js';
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

export { DEFAULT_PROACTIVE_SETTINGS };

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const MINUTE_MS = 60_000;
const SOURCE_CALL_TIMEOUT_MS = 8_000;
const MAX_VERIFY_CANDIDATES_PER_RUN = 2;
const WATCH_NUDGE_WINDOW_MS = 6 * HOUR_MS;
const PLAN_FAILURE_BACKOFF_BASE_MS = HOUR_MS;
const MAX_PLAN_FAILURES_BEFORE_REPLAN = 3;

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

export function computeNextCheckDelayMs(
  settings: ProactiveSettings,
  activeWatches: ProactiveWatchRecord[],
  nowMs: number,
  timeZone?: string,
): number {
  if (!settings.enabled) return 0;
  const hasImminentWatch = activeWatches.some((w) => w.dueAt > nowMs && w.dueAt - nowMs <= WATCH_NUDGE_WINDOW_MS);
  if (isWithinQuietHours(nowMs, settings, timeZone) && !hasImminentWatch) {
    return 2 * HOUR_MS;
  }
  if (hasImminentWatch) {
    return Math.min(settings.pollIntervalMinutes, 5) * MINUTE_MS;
  }
  return settings.pollIntervalMinutes * MINUTE_MS;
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

const TRACK_WATCH_TOOL: ProactiveModelToolDecl = {
  name: 'track_watch',
  description:
    'Save a time-sensitive upcoming deadline (such as a 24-hour free cancellation window, payment due date, flight check-in, or reply deadline) so Eevee can check back once before it expires if still unresolved.',
  parameters: {
    type: 'object',
    properties: {
      kind: { type: 'string', description: 'Short category like cancellation, flight, deadline, billing, or reply' },
      title: { type: 'string', description: 'Concise label for the deadline' },
      details: { type: 'string', description: 'One short sentence explaining what needs checking' },
      dueAtIso: { type: 'string', description: 'Deadline timestamp in ISO-8601 format' },
      sourceRef: { type: 'string', description: 'Optional link or identifier from the tool output' },
    },
    required: ['kind', 'title', 'details', 'dueAtIso'],
  },
};

export interface RunProactiveCheckInput {
  adapter: ProactiveModelAdapter;
  storage: ProactiveStorage;
  settings: ProactiveSettings;
  sources: ConnectedMcpSource[];
  callMcpTool: (qualifiedName: string, args: Record<string, unknown>) => Promise<{ isError?: boolean; result: unknown } | null>;
  memoryTools?: ProactiveModelToolDecl[];
  executeMemoryTool?: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  memoryContext: string;
  timeContext: string;
  timeZone?: string;
  recentChatMessages: Array<{ role: string; text: string; createdAt: number }>;
  onDeliver: (payload: ProactiveDeliveryPayload) => Promise<void>;
  force?: boolean;
  now?: number;
}

export async function runProactiveCheck(input: RunProactiveCheckInput): Promise<ProactiveRunSummary> {
  const now = input.now ?? Date.now();
  const summary: ProactiveRunSummary = {
    ok: true,
    modelId: input.adapter.id,
    checkedSources: 0,
    plannedSources: 0,
    newDeltas: 0,
    dueWatches: 0,
    triaged: false,
    candidates: 0,
    sent: 0,
    alerts: [],
    errors: [],
  };

  if (!input.settings.enabled && !input.force) {
    return { ...summary, skippedReason: 'disabled' };
  }

  const disabledSet = new Set(input.settings.disabledConnectionIds);
  const eligibleSources = input.sources.filter(
    (s) => !disabledSet.has(s.id) && s.readOnlyTools.length > 0,
  );

  const activeWatches = input.storage.listActiveWatches(now);
  const dueWatches = activeWatches.filter((w) => w.dueAt <= now + WATCH_NUDGE_WINDOW_MS && w.dueAt > now - 2 * HOUR_MS);
  summary.dueWatches = dueWatches.length;

  const inQuietHours = isWithinQuietHours(now, input.settings, input.timeZone);
  if (inQuietHours && !input.force && dueWatches.length === 0) {
    return { ...summary, skippedReason: 'quiet_hours' };
  }

  if (eligibleSources.length === 0 && dueWatches.length === 0) {
    return { ...summary, skippedReason: 'no_sources' };
  }

  const allReadOnlyTools = new Map<string, CloudMcpDiscoveredTool>();
  for (const s of eligibleSources) {
    for (const t of s.readOnlyTools) {
      allReadOnlyTools.set(t.qualifiedName, t);
    }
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

  // Zero-token exit when nothing changed and no deadline watch is approaching.
  if (newDeltas.length === 0 && dueWatches.length === 0) {
    return summary;
  }

  // Stage 1: Cheap cross-source triage (`effort: 'low'`).
  const recentAlerts = input.storage.listRecentAlerts(now - 3 * DAY_MS, 20);
  const sentNonCriticalToday = input.storage.countSentAlertsSince(now - DAY_MS, true);
  const remainingNonCriticalBudget = Math.max(0, input.settings.maxDailyAlerts - sentNonCriticalToday);

  const triagePromptParts: string[] = [input.timeContext];
  if (input.memoryContext.trim()) {
    triagePromptParts.push(`User memory:\n${input.memoryContext.trim()}`);
  }
  if (dueWatches.length > 0) {
    triagePromptParts.push(
      `Approaching tracked deadlines:\n${dueWatches
        .map((w) => `- [${w.kind}] ${w.title} (due ${new Date(w.dueAt).toISOString()}): ${w.details}`)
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
  if (recentAlerts.length > 0) {
    triagePromptParts.push(
      `Recent alerts already sent or dismissed (do NOT repeat unless materially escalated):\n${recentAlerts
        .map((a) => `- [${a.status}/${a.urgency}] ${a.title} (fp: ${a.fingerprint})`)
        .join('\n')}`,
    );
  }
  if (input.recentChatMessages.length > 0) {
    triagePromptParts.push(
      `Recent web chat (do NOT warn about anything the user already handled):\n${input.recentChatMessages
        .slice(-8)
        .map((m) => `- ${m.role}: ${m.text.replace(/\s+/g, ' ').trim().slice(0, 200)}`)
        .join('\n')}`,
    );
  }

  summary.triaged = true;
  const triage = await input.adapter.generateJson<ProactiveTriageDecision>({
    effort: 'low',
    temperature: 0.1,
    maxOutputTokens: 1000,
    systemInstruction: [
      'You are the quiet triage brain for Eevee, a sharp personal assistant.',
      'Your job is to decide whether any new update or approaching deadline genuinely deserves interrupting the user right now.',
      'DEFAULT to {"decision": "silent", "candidates": []} for newsletters, marketing, routine receipts with no issue, normal chatter, spam, automated info emails, or anything the user can safely ignore.',
      'Interrupt ONLY for genuinely important, actionable, or surprising things:',
      '- Conflicts or mistakes (double-booked flights/meetings, wrong date, missing leg, overlapping reservations)',
      '- Expiring deadlines or windows (24h free cancellation ending, overdue bill, failing charge, expiring domain/token/auth)',
      '- Urgent messages or blockers awaiting the user',
      '- Broken production deploys, outages, security warnings, or critical CI/PR issues',
      '- Time-sensitive updates directly connected to the user\'s active memory/threads',
      'Assign urgency:',
      '- "critical": imminent loss/risk, conflict with <24h cancel window, outage, security alert, missed flight/deadline',
      '- "timely": worth flagging today, real consequence if missed',
      '- "fyi": low urgency (do NOT include unless clearly useful)',
      'Respond strictly with JSON:',
      '{"decision": "silent" | "notify", "candidates": [{"fingerprint": "stable-short-key", "urgency": "critical" | "timely", "category": "travel|calendar|email|billing|dev|security|other", "title": "short title", "summary": "1 sentence why it matters", "sourceHints": ["what to double-check"], "dueAt": "ISO timestamp or null"}]}',
    ].join('\n'),
    prompt: triagePromptParts.join('\n\n'),
  });

  if (!triage || triage.decision !== 'notify' || !Array.isArray(triage.candidates) || triage.candidates.length === 0) {
    return summary;
  }

  // Dedupe & enforce quiet-hours / daily interrupt budget.
  const filtered: ProactiveCandidate[] = [];
  let nonCriticalUsed = 0;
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
    if (inQuietHours && urgency !== 'critical' && !input.force) continue;
    if (urgency !== 'critical' && !input.force && nonCriticalUsed >= remainingNonCriticalBudget) continue;

    const existing = input.storage.findAlertByFingerprint(fingerprint);
    if (existing) {
      if (existing.status === 'dismissed') continue;
      if (!(urgency === 'critical' && existing.urgency !== 'critical')) continue;
    }

    if (urgency !== 'critical') nonCriticalUsed += 1;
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
    });
  }

  summary.candidates = filtered.length;
  if (filtered.length === 0) return summary;

  // Stage 2: Read-only cross-check & draft short plain-text warning (`effort: 'medium'`).
  const readOnlyToolDecls: ProactiveModelToolDecl[] = [
    ...Array.from(allReadOnlyTools.values()).map((t) => ({
      name: t.qualifiedName,
      description: t.description.slice(0, 600),
      parameters: t.inputSchema,
    })),
    ...(input.memoryTools ?? []),
    TRACK_WATCH_TOOL,
  ];
  const memoryToolNames = new Set((input.memoryTools ?? []).map((t) => t.name));

  for (const candidate of filtered) {
    const verifyRes = await input.adapter.runWithTools({
      effort: 'medium',
      maxRounds: 4,
      timeoutMs: 30_000,
      tools: readOnlyToolDecls,
      systemInstruction: [
        'You are Eevee, proactively warning the user in their web chat about something important you just noticed.',
        EEVEE_CORE_STYLE_RULES,
        'Rules (strict):',
        '- Read-only verification first: use your connected read-only tools when helpful to double-check dates, conflicts, full email/thread details, or deadlines before warning.',
        '- If checking reveals this is a false alarm, already handled, or not worth interrupting, reply with exactly [NO_REPLY].',
        '- Write 1 short, direct, plain-text message (2 to 4 crisp lines max). No **bold**, *italics*, # headings, or `inline code`. At most 2–3 short `- ` lines if flagging two distinct conflicts.',
        '- Include clickable markdown links like [SAN→DEN](https://...) ONLY when a real URL was returned by a tool. Never invent or guess URLs.',
        '- Lead with the exact issue + deadline, then finish with one brief offer to handle it (e.g. "free 24h cancel runs until tomorrow morning, want me to pull it up or help cancel?").',
        '- Never mention polling, watchers, cron, triage, sandboxes, or internal tool names.',
        '- If there is a concrete upcoming deadline (like a free-cancellation window), call track_watch once so you can check back before expiry.',
      ].join('\n'),
      prompt: [
        input.timeContext,
        `Candidate warning: [${candidate.urgency}] ${candidate.title}`,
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
      ]
        .filter(Boolean)
        .join('\n\n'),
      executeTool: async (name, args) => {
        if (name === 'track_watch') {
          const dueAt = parseOptionalDueAt(args.dueAtIso);
          const title = typeof args.title === 'string' ? args.title.trim().slice(0, 140) : '';
          const details = typeof args.details === 'string' ? args.details.trim().slice(0, 280) : '';
          if (!dueAt || !title || !details) return { error: 'title, details, and valid dueAtIso are required' };
          const id = `${candidate.fingerprint}:watch`;
          input.storage.upsertWatch({
            id,
            kind: typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim().slice(0, 40) : candidate.category,
            title,
            details,
            dueAt,
            sourceRef: typeof args.sourceRef === 'string' ? args.sourceRef.trim().slice(0, 300) : null,
            state: 'active',
            createdAt: now,
            updatedAt: now,
          });
          return { ok: true, trackedUntil: new Date(dueAt).toISOString() };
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
      },
    });

    if (!verifyRes.ok) {
      summary.errors.push(`Verify failed for ${candidate.title}: ${verifyRes.error ?? 'unknown'}`);
      continue;
    }
    if (verifyRes.suppressed || isNoReplySentinel(verifyRes.text)) {
      continue;
    }
    const cleanText = stripChatMarkdown(verifyRes.text, { preserveLinks: true }).trim();
    if (!cleanText) continue;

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
    for (const w of dueWatches) {
      if (candidate.fingerprint.includes(w.id) || w.title.toLowerCase() === candidate.title.toLowerCase()) {
        input.storage.markWatchState(w.id, 'nudged', now);
      }
    }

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

  return summary;
}
