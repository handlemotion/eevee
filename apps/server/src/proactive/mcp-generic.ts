/**
 * Generic, MCP-agnostic read-only tool selection, delta extraction, and hashing.
 *
 * Works with any connected MCP server (Gmail, Calendar, Linear, Notion, GitHub,
 * Vercel, Cloudflare, Slack, Sentry, custom servers) without hardcoded schemas:
 * - Filters strictly to safe read-only tools.
 * - Uses the active `ProactiveModelAdapter` ONCE per server (cached by tools hash)
 *   to pick up to 2 lightweight polling calls with template date tokens.
 * - Deterministically hashes & diffs subsequent responses at $0 LLM cost.
 */

import type { CloudMcpDiscoveredTool } from '../mcp/types.js';
import type { ProactiveItemDelta, ProactiveModelAdapter, ProactivePlannedCall } from './types.js';

const MAX_ITEMS_PER_CALL = 12;
const MAX_SNIPPET_CHARS = 380;
const MAX_PLANNED_CALLS = 2;

const MUTATING_VERB_RE =
  /(^|[_-])(send|create|update|delete|remove|drop|post|put|patch|cancel|reply|archive|trash|modify|write|execute|run|deploy|approve|reject|merge|close|reopen|invite|share|pay|charge|refund|submit|add|set|toggle|enable|disable|mark|move|rename|copy|upload|revoke|disconnect|reset|purge|publish|unpublish|assign|unassign|comment|react|label|unlabel|star|unstar|follow|unfollow|subscribe|unsubscribe|book|reserve|purchase|buy)([_-]|$)/i;

const READ_HINT_RE =
  /(^|[_-])(list|get|search|find|fetch|read|query|check|status|recent|inbox|upcoming|events|notifications|alerts|issues|pulls|prs|deployments|logs|threads|messages|emails|tasks|items|updates|activity|feed|commits|runs|builds|incidents)([_-]|$)/i;

const VOLATILE_KEYS = new Set([
  'etag',
  'requestid',
  'request_id',
  'nextpagetoken',
  'next_page_token',
  'pagetoken',
  'page_token',
  'cursor',
  'synctoken',
  'sync_token',
  'fetchedat',
  'fetched_at',
  'latencyms',
  'latency_ms',
  'cachehit',
  'cache_hit',
  'traceid',
  'trace_id',
  'queriedat',
  'queried_at',
  'generatedat',
  'generated_at',
]);

const PREFERRED_ID_KEYS = ['id', 'threadId', 'thread_id', 'messageId', 'message_id', 'eventId', 'event_id', 'uid', 'key', 'number', 'sha', 'url', 'html_url', 'link'];
const ARRAY_CONTAINER_KEYS = ['items', 'messages', 'threads', 'events', 'results', 'issues', 'pull_requests', 'pullRequests', 'prs', 'deployments', 'notifications', 'alerts', 'records', 'entries', 'data', 'list', 'files', 'tasks', 'updates', 'runs', 'incidents', 'pages', 'emails'];

export function isReadOnlyCandidate(tool: CloudMcpDiscoveredTool): boolean {
  if (!tool.enabled) return false;
  if (tool.destructiveHint === true) return false;
  if (tool.readOnlyHint === true) return true;
  if (MUTATING_VERB_RE.test(tool.name)) return false;
  return READ_HINT_RE.test(tool.name);
}

export async function sha256Short(input: string, length = 16): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, length);
}

export async function computeToolsHash(tools: CloudMcpDiscoveredTool[]): Promise<string> {
  const signature = tools
    .map((t) => `${t.qualifiedName}:${t.description.slice(0, 120)}`)
    .sort()
    .join('|');
  return sha256Short(signature, 16);
}

function formatDateYmd(date: Date, timeZone?: string, sep = '-'): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    }).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}${sep}${m}${sep}${d}`;
  } catch {
    // Fall back to UTC below.
  }
  const iso = date.toISOString().slice(0, 10);
  return sep === '-' ? iso : iso.replace(/-/g, sep);
}

export function buildTemplateContext(nowMs: number, lastPolledAt: number | null, timeZone?: string): Record<string, string> {
  const now = new Date(nowMs);
  const sinceMs = lastPolledAt && lastPolledAt > 0 ? lastPolledAt : nowMs - 24 * 60 * 60_000;
  const since = new Date(sinceMs);
  const weekAhead = new Date(nowMs + 14 * 24 * 60 * 60_000);
  return {
    now_iso: now.toISOString(),
    since_iso: since.toISOString(),
    week_ahead_iso: weekAhead.toISOString(),
    today_date: formatDateYmd(now, timeZone, '-'),
    since_date: formatDateYmd(since, timeZone, '-'),
    week_ahead_date: formatDateYmd(weekAhead, timeZone, '-'),
    since_slash_date: formatDateYmd(since, timeZone, '/'),
    since_unix: String(Math.floor(sinceMs / 1000)),
  };
}

export function substituteTemplateArgs(
  args: Record<string, unknown>,
  ctx: Record<string, string>,
): Record<string, unknown> {
  const replace = (val: unknown): unknown => {
    if (typeof val === 'string') {
      return val.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (match, key: string) => {
        const lower = key.toLowerCase();
        return Object.prototype.hasOwnProperty.call(ctx, lower) ? ctx[lower]! : match;
      });
    }
    if (Array.isArray(val)) return val.map(replace);
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = replace(v);
      }
      return out;
    }
    return val;
  };
  return replace(args) as Record<string, unknown>;
}

/**
 * Uses the configured model adapter ONCE per server (cached by toolsHash) to
 * choose up to 2 cheap, read-only polling calls for any arbitrary MCP server.
 */
export async function planSourcePolling(input: {
  adapter: ProactiveModelAdapter;
  serverName: string;
  readOnlyTools: CloudMcpDiscoveredTool[];
  timeContext: string;
}): Promise<{ enabled: boolean; calls: ProactivePlannedCall[] } | null> {
  if (input.readOnlyTools.length === 0) {
    return { enabled: false, calls: [] };
  }

  const allowedNames = new Set(input.readOnlyTools.map((t) => t.qualifiedName));
  const catalog = input.readOnlyTools.slice(0, 35).map((t) => ({
    name: t.qualifiedName,
    description: t.description.slice(0, 220),
    parameters: t.inputSchema,
  }));

  const raw = await input.adapter.generateJson<{
    enabled?: boolean;
    calls?: Array<{ toolName?: string; args?: Record<string, unknown>; description?: string }>;
  }>({
    feature: 'proactive_plan',
    effort: 'low',
    temperature: 0,
    maxOutputTokens: 900,
    systemInstruction: [
      'You configure lightweight background polling for a connected MCP server so a personal assistant can notice important new updates, conflicts, deadlines, urgent messages, or failures.',
      'Pick ONLY from the provided read-only tool catalog.',
      'Choose at most 2 cheap list/search/recent calls (small limits like 5 to 15) that surface new activity or upcoming time-sensitive items.',
      'If this server has no useful inbox/feed/schedule/issue/status concept (e.g. a pure utility or lookup-by-id tool requiring unknown IDs), return {"enabled": false, "calls": []}.',
      'Use these template placeholders inside string args when helpful (they are filled in dynamically on every poll):',
      '- {{since_iso}} (last check ISO timestamp)',
      '- {{now_iso}} (current ISO timestamp)',
      '- {{week_ahead_iso}} (14 days ahead ISO timestamp)',
      '- {{today_date}} (YYYY-MM-DD)',
      '- {{since_date}} (YYYY-MM-DD)',
      '- {{week_ahead_date}} (YYYY-MM-DD)',
      '- {{since_slash_date}} (YYYY/MM/DD, e.g. for Gmail after:{{since_slash_date}})',
      '- {{since_unix}} (unix seconds)',
      'Respond strictly with JSON: {"enabled": boolean, "calls": [{"toolName": string, "args": object, "description": string}]}',
    ].join('\n'),
    prompt: `Server: ${input.serverName}\n${input.timeContext}\n\nRead-only tools:\n${JSON.stringify(catalog)}`,
  });

  if (!raw || typeof raw !== 'object') return null;
  if (raw.enabled === false || !Array.isArray(raw.calls)) {
    return { enabled: false, calls: [] };
  }

  const calls: ProactivePlannedCall[] = [];
  for (const c of raw.calls) {
    if (calls.length >= MAX_PLANNED_CALLS) break;
    const toolName = typeof c?.toolName === 'string' ? c.toolName.trim() : '';
    if (!toolName || !allowedNames.has(toolName)) continue;
    const args = c.args && typeof c.args === 'object' && !Array.isArray(c.args) ? c.args : {};
    const description =
      typeof c.description === 'string' && c.description.trim()
        ? c.description.trim().slice(0, 140)
        : `Check ${input.serverName}`;
    calls.push({ toolName, args, description });
  }

  return { enabled: calls.length > 0, calls };
}

function stripVolatile(value: unknown, depth = 0): unknown {
  if (depth > 6) return null;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 30).map((item) => stripVolatile(item, depth + 1));
  if (typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (VOLATILE_KEYS.has(key.toLowerCase())) continue;
      sorted[key] = stripVolatile((value as Record<string, unknown>)[key], depth + 1);
    }
    return sorted;
  }
  return String(value);
}

/** Unwraps standard MCP `{ content: [{ type: 'text', text: '...' }] }` JSON payloads. */
function unwrapMcpPayload(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const rec = raw as Record<string, unknown>;
  if (Array.isArray(rec.content) && rec.content.length > 0) {
    const textParts = rec.content
      .filter(
        (p): p is { type: string; text: string } =>
          Boolean(p) && typeof p === 'object' && (p as { type?: unknown }).type === 'text' && typeof (p as { text?: unknown }).text === 'string',
      )
      .map((p) => p.text.trim())
      .filter(Boolean);
    if (textParts.length === 1) {
      const text = textParts[0]!;
      if (text.startsWith('{') || text.startsWith('[')) {
        try {
          return JSON.parse(text) as unknown;
        } catch {
          return text;
        }
      }
      return text;
    }
    if (textParts.length > 1) return textParts.join('\n');
  }
  return raw;
}

function findPrimaryList(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return null;
  const rec = value as Record<string, unknown>;
  for (const key of ARRAY_CONTAINER_KEYS) {
    if (Array.isArray(rec[key])) return rec[key] as unknown[];
  }
  for (const v of Object.values(rec)) {
    if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'object') return v;
  }
  return null;
}

function compactSnippet(item: unknown): string {
  const raw = typeof item === 'string' ? item : JSON.stringify(item);
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET_CHARS);
}

function extractItemStableKey(item: unknown): string | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const rec = item as Record<string, unknown>;
  for (const key of PREFERRED_ID_KEYS) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) return `${key}:${v.trim().slice(0, 120)}`;
    if (typeof v === 'number' && Number.isFinite(v)) return `${key}:${v}`;
  }
  return null;
}

export async function extractSourceDeltas(input: {
  sourceKey: string;
  connectionId: string;
  serverName: string;
  toolName: string;
  rawResult: unknown;
  previousHash: string | null;
}): Promise<{ payloadHash: string; changed: boolean; items: ProactiveItemDelta[] }> {
  const unwrapped = unwrapMcpPayload(input.rawResult);
  const cleaned = stripVolatile(unwrapped);
  const serialized = typeof cleaned === 'string' ? cleaned : JSON.stringify(cleaned);
  const payloadHash = await sha256Short(serialized, 20);

  if (input.previousHash && input.previousHash === payloadHash) {
    return { payloadHash, changed: false, items: [] };
  }

  const list = findPrimaryList(cleaned);
  const items: ProactiveItemDelta[] = [];

  if (list && list.length > 0) {
    for (const entry of list.slice(0, MAX_ITEMS_PER_CALL)) {
      const snippet = compactSnippet(entry);
      if (!snippet || snippet === '{}' || snippet === '[]') continue;
      const stableKey = extractItemStableKey(entry);
      const fingerprint = await sha256Short(
        `${input.sourceKey}|${stableKey ?? ''}|${snippet}`,
        20,
      );
      items.push({
        sourceKey: input.sourceKey,
        connectionId: input.connectionId,
        serverName: input.serverName,
        toolName: input.toolName,
        fingerprint,
        snippet,
      });
    }
  } else {
    const snippet = compactSnippet(cleaned);
    if (snippet && snippet !== '{}' && snippet !== '[]' && snippet !== 'null') {
      items.push({
        sourceKey: input.sourceKey,
        connectionId: input.connectionId,
        serverName: input.serverName,
        toolName: input.toolName,
        fingerprint: payloadHash,
        snippet,
      });
    }
  }

  return { payloadHash, changed: true, items };
}
