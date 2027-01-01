/**
 * Unified per-turn context builder, prompt-cache-friendly prompt assembler,
 * and zero-LLM deterministic entity capture fallback shared across Chat and Voice.
 *
 * Kept strictly free of `cloudflare:workers` imports so Node unit tests can import it directly.
 */

import { inferDeviceKind, parseTaskStream, type AmbientWeather, type BillingSummary, type UserLocation } from '@eevee/shared';
import { formatPlanAwarenessContext } from '../billing/context.js';
import { getBillingSummary } from '../billing/store.js';
import { buildAmbientContextStrings, fetchFastWeather, loadUserLocation } from '../context/ambient.js';
import type { Env } from '../env.js';
import { listAvailableInputNames, listInputRequests } from '../inputs/store.js';
import { getCloudMcpLiveToolset } from '../mcp/store.js';
import { buildCrossChannelContinuityContext, formatRelativeAge } from '../memory/continuity.js';
import { MemoryEngine } from '../memory/engine.js';
import { upsertPerson, type PersonRecord } from '../memory/people.js';
import { listTaskRuntimeStatesByTaskIds, resolveEffectiveTaskStatus } from '../tasks/runtime-state.js';
import { getCloudTaskSetup } from '../tasks/cloud-worker.js';
import { listVault } from '../vault/store.js';
import { formatPassiveWorldContext, listPassiveWorldContextForUser } from '../world/store.js';
import {
  formatRecentInboundEmailsContext,
  getUserEmailHandle,
  listRecentInboundEmails,
} from '../email/handles.js';

export type EeveeTurnChannel = 'chat' | 'voice';

export interface DesktopComputerSummary {
  id: string;
  name: string;
  platform?: string;
  capabilities: string[];
  lastSeenAt: number;
}

export interface RegisteredTvSummary {
  id: string;
  name: string;
  ip?: string;
  mac?: string;
  paired: boolean;
}

export interface ActiveTaskRow {
  id: string;
  title: string | null;
  description: string;
  status: string;
  target: string;
}

export interface RecentCompletedTaskRow {
  id: string;
  title: string | null;
  description: string;
  status: string;
  result: string | null;
  stdout?: string | null;
  error: string | null;
  finishedAt: number | null;
  updatedAt: number;
}

export type CloudMcpToolset = Awaited<ReturnType<typeof getCloudMcpLiveToolset>>;
export type TaskRuntimeStateMap = Awaited<ReturnType<typeof listTaskRuntimeStatesByTaskIds>>;
export type AvailableInputList = Awaited<ReturnType<typeof listAvailableInputNames>>;
export type RecentInputRequestList = Awaited<ReturnType<typeof listInputRequests>>;
export type VaultItemList = Awaited<ReturnType<typeof listVault>>;

export interface BuildEeveeTurnContextOptions {
  env: Env;
  userId: string;
  channel: EeveeTurnChannel;
  memoryEngine?: MemoryEngine;
  queryText?: string;
  maxRecentItems?: number;
  timeZone?: string;
  /** Optional pre-resolved location (e.g. from Cloudflare `request.cf` or settings) to skip a D1 round-trip. */
  location?: UserLocation | null;
  weatherTimeoutMs?: number;
  memoryTimeoutMs?: number;
  includeTasks?: boolean;
  includeAvailableInputs?: boolean;
  includeVault?: boolean;
  /** When true, only return a desktop computer seen within the last 5 minutes with CUA capabilities. */
  onlineDesktopOnly?: boolean;
  maxRunningTasks?: number;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface EeveeTurnContext {
  mcpToolset: CloudMcpToolset;
  memorySeed: { enabled: boolean; context: string; stableContext: string; dynamicContext: string };
  crossChannelContinuity: string;
  location: UserLocation | null;
  weather: AmbientWeather | null;
  timeContext: string;
  ambientContext: string;
  desktopComputer: DesktopComputerSummary | null;
  tvDevices: RegisteredTvSummary[];
  runningTasks: ActiveTaskRow[];
  recentCompletedTasks: RecentCompletedTaskRow[];
  runtimeByTask: TaskRuntimeStateMap;
  availableInputs: AvailableInputList;
  recentInputRequests: RecentInputRequestList;
  vaultItems: VaultItemList;
  billingSummary: BillingSummary | null;
  planAwarenessContext: string;
  /** Says what to connect when no browser work can start; empty when it can. */
  taskSetupContext: string;
  /** Recent background world events affecting the user's tools/location (passive context). */
  passiveWorldContext: string;
  /** User's Eevee email handle context (semi-static) and recent received emails (volatile). */
  eeveeEmailContext: string;
  recentInboundEmailsContext: string;
}

export interface AssemblePromptSectionsInput {
  staticSections: ReadonlyArray<string | null | undefined | false>;
  semiStaticSections?: ReadonlyArray<string | null | undefined | false>;
  volatileSections?: ReadonlyArray<string | null | undefined | false>;
  separator?: string;
}

/**
 * Assembles system prompt sections in strict prompt-cache-friendly order:
 * 1. Static rules (persona, proactivity, clarification policy, memory guidance)
 * 2. Semi-static context (MCP hints, desktop availability, Vault metadata, sealed inputs)
 * 3. Volatile per-turn context (time, weather, memory seed, continuity, watches, active tasks)
 */
export function assemblePromptSections(input: AssemblePromptSectionsInput): string {
  const separator = input.separator ?? '\n\n';
  const ordered = [
    ...input.staticSections,
    ...(input.semiStaticSections ?? []),
    ...(input.volatileSections ?? []),
  ];
  const cleaned: string[] = [];
  for (const section of ordered) {
    if (typeof section !== 'string') continue;
    const trimmed = section.trim();
    if (trimmed) cleaned.push(trimmed);
  }
  return cleaned.join(separator);
}

export function formatVaultMetadataContext(vaultItems: VaultItemList): string {
  if (vaultItems.length === 0) return '';
  const vaultLines = vaultItems
    .slice(0, 20)
    .map((v) => `- ${v.title} (${v.kind}, ref: ${v.name}${v.url ? `, ${v.url}` : ''})`)
    .join('\n');
  return `Saved Vault items available to delegated work (metadata only, never ask the user for these again unless missing):\n${vaultLines}`;
}

export function formatRecentInputRequestsContext(
  requests: RecentInputRequestList,
  nowMs = Date.now(),
): string {
  const cutoff = nowMs - 30 * 60_000;
  const recent = requests.filter((r) => r.status === 'pending' || r.createdAt >= cutoff).slice(0, 5);
  if (recent.length === 0) return '';
  const lines = recent.map((r) => {
    const age = formatRelativeAge(r.createdAt, nowMs);
    const kind = r.payment ? `payment card (${r.payment.merchant}, ${r.payment.amount})` : `secure input card "${r.title}"`;
    const fields = r.fields.length > 0 ? ` [${r.fields.map((f) => f.label).join(', ')}]` : '';
    return `- [${r.status}, id=${r.id}, ${age}] ${kind}${fields}`;
  });
  return `Inline cards already shown in chat (internal only — these had no text bubble, so do not duplicate them; if one is pending and the user moved on to a different request, focus on their latest message):\n${lines.join('\n')}`;
}

export function formatActiveTasksContext(
  runningTasks: ActiveTaskRow[],
  runtimeByTask: TaskRuntimeStateMap,
): string {
  if (runningTasks.length === 0) return '';
  const taskLines = runningTasks
    .map((t) => {
      const rt = runtimeByTask.get(t.id);
      const effStatus = resolveEffectiveTaskStatus(t.status, rt);
      const label = t.title || t.description.slice(0, 80);
      if (effStatus === 'paused') {
        return `- [PAUSED, id=${t.id}] ${label} — waiting on user: "${rt?.pauseMessage ?? 'paused'}"`;
      }
      return `- [${effStatus}, id=${t.id}] ${label}`;
    })
    .join('\n');

  return `Active/paused background work (internal only — never cite raw IDs or sandbox jargon to the user; if a task is PAUSED and the user says they completed the action or answers what it is waiting on, call resume_task immediately and put their answer word for word in message):\n${taskLines}`;
}

/** So Eevee knows before she promises anything that the account that does browser work is not connected. */
export function formatTaskSetupContext(missingName: string | undefined): string {
  if (!missingName) return '';
  return `Browser and shell work cannot run right now: ${missingName} is not connected. If a request needs delegate_task (unless target is "computer"), do not call it, do not say you are checking, and never send a link or tell the user to look themselves instead. Say in one short line that you need ${missingName} connected in Settings to do it. This is live: when it is connected, this note is gone, whatever was said earlier in the chat.`;
}

const RECENT_COMPLETED_TASK_WINDOW_MS = 2 * 60 * 60 * 1000;
const MAX_RECENT_COMPLETED_TASKS = 4;
const MAX_RECENT_TASK_RESULT_CHARS = 1_400;
const MAX_RECENT_TASKS_BLOCK_CHARS = 3_200;

export function formatRecentCompletedTasksContext(
  recentCompletedTasks: RecentCompletedTaskRow[],
  nowMs = Date.now(),
): string {
  if (recentCompletedTasks.length === 0) return '';
  const blocks: string[] = [];
  let remaining = MAX_RECENT_TASKS_BLOCK_CHARS;

  for (const t of recentCompletedTasks) {
    if (remaining <= 120) break;
    const label = (t.title || t.description).replace(/\s+/g, ' ').trim().slice(0, 100);
    const age = formatRelativeAge(t.finishedAt ?? t.updatedAt, nowMs);
    const resolvedResult =
      (t.result || '').trim() ||
      (t.stdout ? parseTaskStream(t.stdout).result.trim() || t.stdout.trim() : '');
    const detail =
      t.status === 'failed'
        ? `Failed (${(t.error || 'unknown error').replace(/\s+/g, ' ').trim().slice(0, 240)})`
        : resolvedResult;
    if (!detail) continue;
    const clipped = detail.slice(0, Math.min(MAX_RECENT_TASK_RESULT_CHARS, remaining - 80)).trim();
    const entry = `- [${t.status}, id=${t.id}, ${age}] ${label}:\n${clipped}`;
    blocks.push(entry);
    remaining -= entry.length + 1;
  }

  if (blocks.length === 0) return '';
  return `Recently finished background work (internal only — never mention tasks, sandboxes, or internal IDs; use these exact findings directly if the user asks a follow-up, and if the user wants to continue or act on one of these — e.g. "yes buy those tickets", "grab F5-F7", "try 8pm instead" — call resume_task with its id instead of starting a new delegate_task so it re-wakes right on the same browser page and session):\n${blocks.join('\n')}`;
}

export function formatTvDevicesContext(input: {
  tvDevices: RegisteredTvSummary[];
  hasTvControlTool: boolean;
}): string {
  if (input.tvDevices.length === 0) return '';
  const names = input.tvDevices.map((t) => `"${t.name}"`).join(', ');
  if (input.hasTvControlTool) {
    return `Connected LG webOS TV available via tv_control: ${names}. Call tv_control directly for TV power, apps, HDMI inputs, volume, mute, playback, or toasts without using delegate_task.`;
  }
  const hasPairedTv = input.tvDevices.some((t) => t.paired);
  if (!hasPairedTv) {
    return `The user has an LG webOS TV (${names}) added in Settings, but it hasn't finished pairing yet (no pairing key saved). If they ask about controlling the TV, tell them it's added in Settings but needs pairing: open Settings → Devices → click Pair next to the TV (on a computer running Eevee Desktop on the same Wi-Fi) and accept the prompt on the TV.`;
  }
  return `The user has a paired LG webOS TV (${names}) in Settings, but this session isn't connected to a local Eevee Desktop on the same Wi-Fi (required for direct LAN TV control). If they ask to control the TV, tell them to open Eevee Desktop on a computer on the same Wi-Fi to control it directly.`;
}


async function resolveDesktopAndTvDevices(
  db: D1Database,
  userId: string,
  onlineOnly: boolean,
): Promise<{ desktopComputer: DesktopComputerSummary | null; tvDevices: RegisteredTvSummary[] }> {
  const { results } = await db
    .prepare(
      'select id, name, platform, capabilities, settings_json as settingsJson, last_seen_at as lastSeenAt from computers where user_id = ? order by last_seen_at desc limit 15',
    )
    .bind(userId)
    .all<{
      id: string;
      name: string;
      platform: string | null;
      capabilities: string;
      settingsJson: string | null;
      lastSeenAt: number;
    }>()
    .catch(() => ({ results: [] }));

  const computerRows: DesktopComputerSummary[] = [];
  const tvDevices: RegisteredTvSummary[] = [];

  for (const r of results ?? []) {
    const kind = inferDeviceKind(r.platform);
    if (kind === 'tv') {
      let parsedSettings: Record<string, unknown> = {};
      try {
        const raw = r.settingsJson ? (JSON.parse(r.settingsJson) as unknown) : null;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          parsedSettings = raw as Record<string, unknown>;
        }
      } catch {
        // Ignore malformed settings
      }
      const ip = typeof parsedSettings.tvIp === 'string' && parsedSettings.tvIp.trim() ? parsedSettings.tvIp.trim() : undefined;
      const mac = typeof parsedSettings.tvMac === 'string' && parsedSettings.tvMac.trim() ? parsedSettings.tvMac.trim() : undefined;
      if (ip) {
        tvDevices.push({
          id: r.id,
          name: r.name,
          ip,
          ...(mac ? { mac } : {}),
          paired: parsedSettings.tvPaired === true,
        });
      }
      continue;
    }
    if (kind === 'mobile') continue;

    let capabilities: string[] = [];
    try {
      const parsed = JSON.parse(r.capabilities) as unknown;
      if (Array.isArray(parsed)) capabilities = parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      // Ignore malformed capabilities
    }
    if (capabilities.includes('cloud-worker')) continue;
    computerRows.push({
      id: r.id,
      name: r.name,
      ...(r.platform ? { platform: r.platform } : {}),
      capabilities,
      lastSeenAt: r.lastSeenAt,
    });
  }

  let desktopComputer: DesktopComputerSummary | null = null;
  if (computerRows.length > 0) {
    const onlineThreshold = Date.now() - 5 * 60_000;
    const onlineCua = computerRows.find(
      (r) => r.lastSeenAt > onlineThreshold && (r.capabilities.includes('cua') || r.capabilities.includes('computer-tasks')),
    );
    if (onlineCua) {
      desktopComputer = onlineCua;
    } else if (!onlineOnly) {
      desktopComputer =
        computerRows.find((r) => r.capabilities.includes('cua') || r.capabilities.includes('computer-tasks')) ??
        computerRows[0] ??
        null;
    }
  }

  return { desktopComputer, tvDevices };
}

const TRIVIAL_QUERY_RE =
  /^(?:hi|hey|hello|yo|hola|sup|gm|good\s+(?:morning|afternoon|evening|night)|thanks|thank\s+you|ty|gracias|ok|okay|k|cool|nice|sounds\s+good|yep|yes|yeah|si|sí|no|nope|bye|adios|adiós|jaja+|haha+|lol|lmao|got\s+it|perfect|awesome|great|sure|alright|bet|dale|va|listo|perfecto)[!?. ]*$/i;

function shouldEmbedQueryForMemory(queryText: string | undefined): string | undefined {
  const trimmed = queryText?.trim();
  if (!trimmed || trimmed.length < 3) return undefined;
  if (trimmed.length <= 28 && TRIVIAL_QUERY_RE.test(trimmed)) return undefined;
  // Skip pure punctuation/emoji/number replies that carry no semantic topic.
  if (!/\p{L}{2,}/u.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Fetches all per-turn context for Chat or Voice in a single parallel wave
 * (zero sequential waterfalls) with bounded timeouts on weather and memory seeding.
 */
export async function buildEeveeTurnContext(opts: BuildEeveeTurnContextOptions): Promise<EeveeTurnContext> {
  const { env, userId, channel } = opts;
  const memoryEngine = opts.memoryEngine ?? new MemoryEngine(env.DB, userId);
  const weatherTimeoutMs = opts.weatherTimeoutMs ?? 280;
  const memoryTimeoutMs = opts.memoryTimeoutMs ?? 500;
  const includeTasks = opts.includeTasks ?? channel !== 'voice';
  const includeAvailableInputs = opts.includeAvailableInputs ?? channel !== 'voice';
  const includeVault = opts.includeVault ?? channel !== 'voice';
  const onlineDesktopOnly = opts.onlineDesktopOnly ?? channel !== 'chat';
  const maxRunningTasks = opts.maxRunningTasks ?? 6;

  const locationAndWeatherPromise = (async () => {
    const loc =
      opts.location !== undefined
        ? opts.location
        : await loadUserLocation(env.DB, userId).catch(() => null);
    const wx = loc
      ? await fetchFastWeather(loc, {
          timeoutMs: weatherTimeoutMs,
          ...(opts.waitUntil ? { waitUntil: opts.waitUntil } : {}),
        }).catch(() => null)
      : null;
    return { location: loc, weather: wx };
  })();

  const runningTasksWithRuntimePromise = includeTasks
    ? (async () => {
        const runningTasks = await env.DB.prepare(
          "select id, title, description, status, target from tasks where user_id = ? and status in ('queued', 'provisioning', 'running', 'paused') order by updated_at desc limit ?",
        )
          .bind(userId, maxRunningTasks)
          .all<ActiveTaskRow>()
          .then((r) => r.results ?? [])
          .catch(() => []);
        if (runningTasks.length === 0) {
          return { runningTasks, runtimeByTask: new Map() as TaskRuntimeStateMap };
        }
        const runtimeByTask = await listTaskRuntimeStatesByTaskIds(
          env,
          userId,
          runningTasks.map((t) => t.id),
        ).catch(() => new Map() as TaskRuntimeStateMap);
        return { runningTasks, runtimeByTask };
      })()
    : Promise.resolve({ runningTasks: [] as ActiveTaskRow[], runtimeByTask: new Map() as TaskRuntimeStateMap });

  const recentCompletedTasksPromise = includeTasks
    ? (async () => {
        const cutoff = Date.now() - RECENT_COMPLETED_TASK_WINDOW_MS;
        try {
          const r = await env.DB.prepare(
            "select id, title, description, status, result, stdout, error, finished_at as finishedAt, updated_at as updatedAt from tasks where user_id = ? and status in ('completed', 'failed') and updated_at >= ? order by updated_at desc limit ?",
          )
            .bind(userId, cutoff, MAX_RECENT_COMPLETED_TASKS)
            .all<RecentCompletedTaskRow>();
          return r.results ?? [];
        } catch {
          return env.DB.prepare(
            "select id, null as title, description, status, null as result, stdout, error, finished_at as finishedAt, updated_at as updatedAt from tasks where user_id = ? and status in ('completed', 'failed') and updated_at >= ? order by updated_at desc limit ?",
          )
            .bind(userId, cutoff, MAX_RECENT_COMPLETED_TASKS)
            .all<RecentCompletedTaskRow>()
            .then((r) => r.results ?? [])
            .catch(() => [] as RecentCompletedTaskRow[]);
        }
      })()
    : Promise.resolve([] as RecentCompletedTaskRow[]);

  const [
    mcpToolset,
    memorySeed,
    crossChannelContinuity,
    { location, weather },
    { desktopComputer, tvDevices },
    { runningTasks, runtimeByTask },
    recentCompletedTasks,
    availableInputs,
    recentInputRequests,
    vaultItems,
    billingSummary,
    taskSetup,
    passiveWorldEvents,
    emailHandle,
    recentInboundEmails,
  ] = await Promise.all([
    getCloudMcpLiveToolset(env, userId).catch(
      (): CloudMcpToolset => ({
        declarations: [],
        contextHint: '',
        connectedServerCount: 0,
        enabledToolCount: 0,
      }),
    ),
    Promise.race([
      memoryEngine
        .loadSessionMemorySeed({
          ...(() => {
            const q = shouldEmbedQueryForMemory(opts.queryText);
            return q ? { queryText: q } : {};
          })(),
          ...(typeof opts.maxRecentItems === 'number' ? { maxRecentItems: opts.maxRecentItems } : {}),
          semanticTimeoutMs: 220,
          ...(channel === 'voice' ? { includeRecentNotes: true } : {}),
        })
        .catch(() => ({ enabled: false, context: '', stableContext: '', dynamicContext: '' })),
      new Promise<{ enabled: boolean; context: string; stableContext: string; dynamicContext: string }>((resolve) =>
        setTimeout(() => resolve({ enabled: true, context: '', stableContext: '', dynamicContext: '' }), memoryTimeoutMs),
      ),
    ]),
    buildCrossChannelContinuityContext(env.DB, userId, { currentChannel: channel }).catch(() => ''),
    locationAndWeatherPromise,
    resolveDesktopAndTvDevices(env.DB, userId, onlineDesktopOnly).catch(() => ({
      desktopComputer: null,
      tvDevices: [] as RegisteredTvSummary[],
    })),
    runningTasksWithRuntimePromise,
    recentCompletedTasksPromise,
    includeAvailableInputs ? listAvailableInputNames(env, userId).catch(() => []) : Promise.resolve([]),
    includeAvailableInputs ? listInputRequests(env, userId, { limit: 6 }).catch(() => []) : Promise.resolve([]),
    includeVault ? listVault(env, userId).catch(() => []) : Promise.resolve([]),
    getBillingSummary(env.DB, userId).catch(() => null),
    getCloudTaskSetup(env, userId).catch(() => null),
    listPassiveWorldContextForUser(env.DB, userId, Date.now(), 5).catch(() => []),
    getUserEmailHandle(env.DB, userId).catch(() => null),
    listRecentInboundEmails(env.DB, userId, { sinceMs: Date.now() - 48 * 60 * 60_000, limit: 4 }).catch(() => []),
  ]);

  const { timeContext, ambientContext } = buildAmbientContextStrings({
    location,
    weather,
    ...(opts.timeZone?.trim() ? { timeZone: opts.timeZone.trim() } : {}),
  });

  // Only emit compact plan awareness when the user actually has a billing row (keeps stub unit tests clean).
  const planAwarenessContext =
    billingSummary && (billingSummary.status !== 'none' || billingSummary.hasCustomer)
      ? formatPlanAwarenessContext(billingSummary)
      : '';

  return {
    mcpToolset,
    memorySeed,
    crossChannelContinuity,
    location,
    weather,
    timeContext,
    ambientContext,
    desktopComputer,
    tvDevices,
    runningTasks,
    recentCompletedTasks,
    runtimeByTask,
    availableInputs,
    recentInputRequests,
    vaultItems,
    billingSummary,
    planAwarenessContext,
    taskSetupContext: formatTaskSetupContext(taskSetup?.missing?.name),
    passiveWorldContext: formatPassiveWorldContext(passiveWorldEvents),
    eeveeEmailContext: emailHandle
      ? `User's Eevee email address: ${emailHandle.address} (they can forward emails or CC this address to send things straight to you).`
      : '',
    recentInboundEmailsContext: formatRecentInboundEmailsContext(recentInboundEmails),
  };
}

// ---------------------------------------------------------------------------
// Zero-LLM Deterministic Post-Turn Contact / Entity Capture Fallback
// ---------------------------------------------------------------------------

const RELATIONSHIP_CANONICAL: Record<string, string> = {
  mom: 'mom',
  mother: 'mom',
  mama: 'mom',
  mamá: 'mom',
  dad: 'dad',
  father: 'dad',
  papa: 'dad',
  papá: 'dad',
  wife: 'wife',
  esposa: 'wife',
  husband: 'husband',
  esposo: 'husband',
  partner: 'partner',
  girlfriend: 'girlfriend',
  novia: 'girlfriend',
  boyfriend: 'boyfriend',
  novio: 'boyfriend',
  sister: 'sister',
  hermana: 'sister',
  brother: 'brother',
  hermano: 'brother',
  son: 'son',
  hijo: 'son',
  daughter: 'daughter',
  hija: 'daughter',
  boss: 'boss',
  jefe: 'boss',
  manager: 'manager',
  'co-founder': 'co-founder',
  cofounder: 'co-founder',
  assistant: 'assistant',
  dentist: 'dentist',
  dentista: 'dentist',
  doctor: 'doctor',
  lawyer: 'lawyer',
  accountant: 'accountant',
  therapist: 'therapist',
  landlord: 'landlord',
};

const RELATIONSHIP_PATTERN = Object.keys(RELATIONSHIP_CANONICAL)
  .sort((a, b) => b.length - a.length)
  .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');

const GENERIC_EMAIL_LOCAL_PARTS = new Set([
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'notifications',
  'notification',
  'mailer-daemon',
  'support',
  'help',
  'info',
  'sales',
  'billing',
  'admin',
  'contact',
  'team',
  'hello',
  'office',
  'privacy',
  'security',
  'postmaster',
]);

const NON_NAME_WORDS = new Set([
  'my',
  'her',
  'his',
  'their',
  'the',
  'this',
  'that',
  'our',
  'your',
  'email',
  'mail',
  'phone',
  'number',
  'cell',
  'mobile',
  'contact',
  'whatsapp',
  'text',
  'call',
  'order',
  'tracking',
  'invoice',
  'account',
  'ticket',
  'flight',
  'confirmation',
  'code',
  'pin',
  'otp',
  'password',
  'here',
  'there',
  'yes',
  'yeah',
  'yep',
  'sure',
  'ok',
  'okay',
  'thanks',
  'please',
  'el',
  'la',
  'su',
  'mi',
  'correo',
  'numero',
  'número',
  'telefono',
  'teléfono',
  'cel',
  'celular',
]);

const CONTACT_CUE_RE =
  /\b(email|e-mail|mail|phone|number|cell|mobile|tel|whatsapp|contact|correo|tel[eé]fono|n[uú]mero|cel|celular)\b/i;

const EMAIL_RE = /\b([a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,120}\.[a-zA-Z]{2,12})\b/;

// International phone (+CC ...) or clearly formatted phone with separators/parens (never bare 10-digit order IDs).
const INTL_PHONE_RE = /(?<!\w)(\+\d{1,3}[\s.-]?(?:\(?\d{2,4}\)?[\s.-]?){2,4}\d{2,4})(?!\w)/;
const FORMATTED_PHONE_RE = /(?<!\w)(\(\d{2,4}\)\s*\d{3,4}[\s.-]\d{4}|\d{2,3}[\s.-]\d{3,4}[\s.-]\d{4})(?!\w)/;
const DATE_LIKE_RE = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$|^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}$/;

function titleCase(word: string): string {
  if (!word) return '';
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

function cleanPhoneCandidate(raw: string): string | null {
  const trimmed = raw.trim().replace(/[.,;:!?]+$/, '');
  if (!trimmed || DATE_LIKE_RE.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return null;
  return trimmed;
}

function extractHumanNameFromEmail(email: string): string | null {
  const local = (email.split('@')[0] ?? '').toLowerCase();
  if (!local || GENERIC_EMAIL_LOCAL_PARTS.has(local)) return null;
  // Only infer a name when the local part is clean alphabetic tokens like "maria" or "alex.rivera".
  if (!/^[a-z]{2,20}([._-][a-z]{2,20})?$/.test(local)) return null;
  const parts = local.split(/[._-]/).filter(Boolean);
  if (parts.length === 0 || parts.some((p) => GENERIC_EMAIL_LOCAL_PARTS.has(p) || NON_NAME_WORDS.has(p))) {
    return null;
  }
  return parts.map(titleCase).join(' ');
}

function isPlausiblePersonName(candidate: string): boolean {
  const cleaned = candidate.trim();
  if (cleaned.length < 2 || cleaned.length > 60) return false;
  const words = cleaned.split(/\s+/);
  if (words.length > 3) return false;
  for (const w of words) {
    const bare = w.replace(/\.$/, '').toLowerCase();
    if (!bare || NON_NAME_WORDS.has(bare) || RELATIONSHIP_CANONICAL[bare]) return false;
    if (!/^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ'.-]*$/.test(w)) return false;
  }
  return true;
}

export interface ExtractedContactEntity {
  name: string;
  relationship?: string;
  aliases?: string[];
  email?: string;
  phone?: string;
}

export function extractObviousContactEntity(userText: string): ExtractedContactEntity | null {
  const raw = userText.trim();
  if (!raw || raw.length > 600) return null;

  // Strip URLs so numeric IDs or tokens inside links never trigger false positives.
  const withoutUrls = raw.replace(/https?:\/\/\S+/gi, ' ').trim();
  if (!withoutUrls) return null;

  const emailMatch = EMAIL_RE.exec(withoutUrls);
  const rawEmail = emailMatch?.[1]?.toLowerCase() ?? null;
  const emailLocal = rawEmail ? rawEmail.split('@')[0] ?? '' : '';
  const email = rawEmail && !GENERIC_EMAIL_LOCAL_PARTS.has(emailLocal) ? rawEmail : null;

  const intlPhoneMatch = INTL_PHONE_RE.exec(withoutUrls);
  const formattedPhoneMatch = intlPhoneMatch ? null : FORMATTED_PHONE_RE.exec(withoutUrls);
  const rawPhone = intlPhoneMatch?.[1] ?? formattedPhoneMatch?.[1] ?? null;
  const phone = rawPhone ? cleanPhoneCandidate(rawPhone) : null;

  if (!email && !phone) return null;

  const hasContactCue = CONTACT_CUE_RE.test(withoutUrls);

  // 1. Check for a known relationship keyword (e.g. "mom", "my dentist", "co-founder", "mamá").
  const relRe = new RegExp(`\\b(${RELATIONSHIP_PATTERN})\\b`, 'i');
  const relMatch = relRe.exec(withoutUrls);
  if (relMatch) {
    const rawRel = relMatch[1]!.toLowerCase();
    const relationship = RELATIONSHIP_CANONICAL[rawRel] ?? rawRel;

    // Look for an explicit proper name paired with the relationship:
    // e.g. "mom is Maria, +52...", "my mom Maria's email is...", "my dentist Dr. Morales is..."
    let explicitName: string | null = null;
    const afterRelPatterns = [
      new RegExp(
        `\\b${rawRel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(?:is|es|se llama)\\s+((?:Dr\\.?\\s+)?[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+(?:\\s+[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+)?)`,
      ),
      new RegExp(
        `\\b${rawRel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+((?:Dr\\.?\\s+)?[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+(?:\\s+[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+)?)(?:'s|\\b)`,
      ),
    ];
    for (const pat of afterRelPatterns) {
      const m = pat.exec(withoutUrls);
      if (m?.[1] && isPlausiblePersonName(m[1])) {
        explicitName = m[1].trim();
        break;
      }
    }

    const name = explicitName ?? titleCase(relationship);
    const aliases = explicitName ? [relationship] : undefined;
    return {
      name,
      relationship,
      ...(aliases ? { aliases } : {}),
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
    };
  }

  // 2. Explicit person name + contact cue:
  // e.g. "Alex's email is alex@acme.co", "Maria's number is +52...", "email for Alex is ...", "el correo de Maria es ..."
  const explicitNamePatterns = [
    /\b((?:Dr\.?\s+)?[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+(?:\s+[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+)?)'s\s+(?:email|e-mail|phone|number|cell|mobile|whatsapp|contact)\b/,
    /\b(?:email|e-mail|phone|number|cell|mobile|contact)\s+(?:for|of)\s+((?:Dr\.?\s+)?[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+(?:\s+[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+)?)\b/i,
    /\b(?:correo|tel[eé]fono|n[uú]mero|cel(?:ular)?)\s+de\s+((?:Dr\.?\s+)?[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+(?:\s+[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+)?)\b/i,
  ];
  for (const pat of explicitNamePatterns) {
    const m = pat.exec(withoutUrls);
    if (m?.[1] && isPlausiblePersonName(m[1])) {
      return {
        name: m[1].trim(),
        ...(email ? { email } : {}),
        ...(phone ? { phone } : {}),
      };
    }
  }

  // 3. Casual clarifying answer with possessive pronoun + contact cue + human-looking email:
  // e.g. "her email is maria@example.com", "his email is alex.rivera@acme.com", "su correo es maria@example.com"
  if (email && hasContactCue && /\b(her|his|their|su)\s+(?:email|e-mail|mail|correo)\b/i.test(withoutUrls)) {
    const inferredName = extractHumanNameFromEmail(email);
    if (inferredName) {
      return {
        name: inferredName,
        email,
        ...(phone ? { phone } : {}),
      };
    }
  }

  return null;
}

/**
 * Lightweight, zero-LLM post-turn fallback that saves obvious contact details
 * supplied by the user when the model forgot to call `save_person`.
 */
export async function captureObviousEntitiesFromTurn(
  db: D1Database,
  userId: string,
  userText: string,
  toolNamesUsed: Iterable<string>,
): Promise<PersonRecord | null> {
  for (const name of toolNamesUsed) {
    if (name === 'save_person') return null;
  }

  const entity = extractObviousContactEntity(userText);
  if (!entity) return null;

  return upsertPerson(db, userId, {
    name: entity.name,
    ...(entity.relationship ? { relationship: entity.relationship } : {}),
    ...(entity.aliases ? { aliases: entity.aliases } : {}),
    ...(entity.email ? { email: entity.email } : {}),
    ...(entity.phone ? { phone: entity.phone } : {}),
  });
}
