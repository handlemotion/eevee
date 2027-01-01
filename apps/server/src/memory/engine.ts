import { LIGHT_OPENAI_UTILITY_MODEL, runChatGptTextCompletion, runOpenAiLunaCompletion } from '../openai/responses-chat.js';
import { CACHE_CONTROL_OFF, isGemini4Model, LIGHT_UTILITY_MODEL } from '../chat/constants.js';
import { extractGeminiUsage, logLlmUsage, type GeminiUsageMetadata } from '../telemetry/llm-usage.js';
import {
  cosineSimilarity,
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DEFAULT_OPENAI_EMBEDDING_MODEL,
  deleteMemoryEmbedding,
  embedText,
  hasEmbeddingProvider,
  loadActiveMemoryEmbeddings,
  pruneOrphanedMemoryEmbeddings,
  upsertMemoryEmbedding,
  type EmbeddingConfig,
} from './embeddings.js';
import { formatRelativeAge } from './continuity.js';
import { buildPeopleContextSplit, type PeopleContextSplit } from './people.js';
import {
  MEMORY_ITEM_KINDS,
  type ConsolidationPlan,
  type IngestSessionResult,
  type IngestTaskOutcomeInput,
  type MemoryItem,
  type MemoryItemHit,
  type MemoryItemKind,
  type MemoryItemSource,
  type MemoryItemStatus,
  type MemoryMutationOp,
  type MemoryProfile,
  type SaveMemoryItemInput,
  type SessionTranscriptTurn,
} from './types.js';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const OPENAI_API_BASE = 'https://api.openai.com/v1';
const DEFAULT_CONSOLIDATION_MODEL = LIGHT_UTILITY_MODEL;
const DEFAULT_OPENAI_CONSOLIDATION_MODEL = LIGHT_OPENAI_UTILITY_MODEL;
const SEMANTIC_DEDUP_THRESHOLD = 0.88;
const CROSS_KIND_SEMANTIC_DEDUP_THRESHOLD = 0.93;
const SEMANTIC_MATCH_THRESHOLD = 0.42;
const GEMINI_SEMANTIC_MATCH_THRESHOLD = 0.67;
const RELEVANT_MEMORY_MIN_SCORE = 0.48;
const RRF_K = 20;

/**
 * Gemini embeddings (`gemini-embedding-001` at 256 dims) live in a narrow cosine cone
 * where unrelated English sentences average ~0.58-0.63. Model-aware thresholding and
 * rescaling keep unrelated memories from flooding retrieval while preserving true hits.
 */
function semanticThresholdForModel(model: string): number {
  return model.toLowerCase().includes('gemini-embedding')
    ? GEMINI_SEMANTIC_MATCH_THRESHOLD
    : SEMANTIC_MATCH_THRESHOLD;
}

function calibrateSemanticScore(sim: number, model: string): number {
  if (model.toLowerCase().includes('gemini-embedding')) {
    // Map [0.58, 0.88] -> [0, 1] so unrelated ~0.62 scores ~0.13 and real matches (>=0.70) score >=0.40..1.0.
    return Math.max(0, Math.min(1, (sim - 0.58) / 0.3));
  }
  return Math.max(0, Math.min(1, sim));
}

function tokensMatchStem(a: string, b: string): boolean {
  if (a === b || a.startsWith(b) || b.startsWith(a)) return true;
  if (a.length >= 5 && b.length >= 5 && a.slice(0, 5) === b.slice(0, 5)) return true;
  return false;
}
const MAX_STABLE_MEMORY_CHARS = 2_000;
const MAX_DYNAMIC_MEMORY_CHARS = 700;

const QUERY_STOPWORDS = new Set([
  // English
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'was', 'one', 'our',
  'out', 'has', 'his', 'how', 'its', 'may', 'now', 'see', 'way', 'who', 'did', 'get', 'got', 'let',
  'say', 'she', 'too', 'use', 'that', 'with', 'have', 'this', 'will', 'your', 'from', 'they', 'been',
  'what', 'when', 'where', 'which', 'about', 'would', 'there', 'their', 'could', 'other', 'just',
  'into', 'also', 'than', 'then', 'some', 'more', 'very', 'please', 'hey', 'eevee',
  'like', 'want', 'need', 'make', 'know', 'think', 'good', 'help', 'tell', 'give', 'take', 'look',
  'time', 'today', 'tonight', 'tomorrow', 'yesterday', 'really', 'actually', 'going', 'thing', 'things',
  'something', 'anything', 'should', 'does', 'dont', 'cant', 'wont', 'here', 'still', 'well', 'much',
  'maybe', 'check', 'grab', 'find', 'quick', 'about', 'around',
  // Spanish
  'que', 'los', 'las', 'una', 'uno', 'unos', 'unas', 'por', 'para', 'con', 'sin', 'del', 'como',
  'pero', 'mas', 'muy', 'este', 'esta', 'esto', 'esos', 'esas', 'sobre', 'donde', 'cuando', 'quien',
  'cual', 'hola', 'oye', 'dime', 'puedes', 'quiero', 'necesito', 'puedo', 'hacer', 'algo', 'todo',
  'bien', 'aqui', 'tengo', 'estoy', 'sabes', 'ayuda', 'creo', 'solo', 'ahora', 'hoy', 'dijo',
]);

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ITEM_TEXT_CHARS = 320;
const MAX_PROFILE_CHARS = 1400;
const MAX_MUTATIONS_PER_SESSION = 3;
const MAX_TRANSCRIPT_TURNS = 40;
const MAX_TRANSCRIPT_CHARS = 6000;

const HALF_LIFE_DAYS: Record<MemoryItemKind, number> = {
  episode: 7,
  thread: 21,
  habit: 60,
  preference: 90,
  fact: 120,
};

interface ProfileRow {
  user_id: string;
  enabled: number;
  summary: string;
  revision: number;
  last_consolidated_at: number | null;
  updated_at: number;
}

interface ItemRow {
  id: string;
  user_id: string;
  kind: MemoryItemKind;
  text: string;
  salience: number;
  mention_count: number;
  status: MemoryItemStatus;
  superseded_by: string | null;
  source: MemoryItemSource;
  source_device_id: string | null;
  last_reinforced_at: number;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
  rank?: number;
}

export function isMemoryItemKind(value: unknown): value is MemoryItemKind {
  return typeof value === 'string' && (MEMORY_ITEM_KINDS as readonly string[]).includes(value);
}

/**
 * Maps legacy `MemoryKind` values (`active_task`, `conversation_summary`) onto
 * the five cognitive memory kinds so older callers keep working seamlessly.
 */
export function normalizeMemoryKind(value: unknown): MemoryItemKind {
  if (isMemoryItemKind(value)) return value;
  if (value === 'active_task') return 'thread';
  if (value === 'conversation_summary') return 'episode';
  return 'fact';
}

export function defaultTtlDaysForKind(kind: MemoryItemKind): number | null {
  if (kind === 'episode') return 14;
  if (kind === 'thread') return 30;
  return null;
}

export function clampSalience(value: number | undefined, fallback = 0.5): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0.1, Math.min(1, Math.round(value * 100) / 100));
}

export function cleanMemoryText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_ITEM_TEXT_CHARS);
}

export function cleanProfileSummary(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_PROFILE_CHARS);
}

export function foldAccents(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

export function normalizeForDedup(text: string): string {
  return foldAccents(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractMeaningfulTokens(text: string): Set<string> {
  const norm = foldAccents(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return new Set();
  return new Set(norm.split(' ').filter((w) => w.length >= 3 && !QUERY_STOPWORDS.has(w)));
}

function isCoveredByProfile(itemText: string, profileLower: string, profileTokens: Set<string>): boolean {
  if (!profileLower) return false;
  const itemLower = itemText.toLowerCase();
  if (profileLower.includes(itemLower)) return true;
  const itemTokens = extractMeaningfulTokens(itemText);
  if (itemTokens.size < 2 || profileTokens.size === 0) return false;
  let overlap = 0;
  for (const tok of itemTokens) {
    if (profileTokens.has(tok)) overlap += 1;
  }
  return overlap / itemTokens.size >= 0.75;
}

function formatStableDateCue(atMs: number): string {
  const d = new Date(atMs);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : '';
}

function formatMemoryBullet(item: MemoryItem, nowMs: number, opts?: { stable?: boolean }): string {
  if (opts?.stable) {
    // Stable prompt-cache sections use a fixed date instead of relative age ("2h ago" -> "3h ago")
    // so cached system prefixes are never invalidated every hour.
    const dateCue =
      item.kind === 'episode' || item.kind === 'thread' ? formatStableDateCue(item.lastReinforcedAt) : '';
    return `- [${item.kind}] ${item.text}${dateCue ? ` (${dateCue})` : ''}`;
  }
  const ageMs = Math.max(0, nowMs - item.lastReinforcedAt);
  const needsAgeCue = (item.kind === 'episode' || item.kind === 'thread') && ageMs >= 2 * 60 * 60 * 1000;
  const ageTag = needsAgeCue ? ` (${formatRelativeAge(item.lastReinforcedAt, nowMs)})` : '';
  return `- [${item.kind}] ${item.text}${ageTag}`;
}

function stripMatchingProfileLines(summary: string, queryText: string, archivedTexts: string[]): string {
  const trimmed = summary.trim();
  if (!trimmed) return '';
  const queryTokens = extractMeaningfulTokens(queryText);
  const archivedTokenSets = archivedTexts.map(extractMeaningfulTokens).filter((s) => s.size > 0);
  if (queryTokens.size === 0 && archivedTokenSets.length === 0) return trimmed;

  const lines = trimmed.split('\n');
  const kept: string[] = [];
  for (const line of lines) {
    const lineTokens = extractMeaningfulTokens(line);
    if (lineTokens.size === 0) {
      kept.push(line);
      continue;
    }
    let matchesQuery = false;
    if (queryTokens.size > 0) {
      let overlap = 0;
      for (const tok of queryTokens) {
        if (lineTokens.has(tok)) overlap += 1;
      }
      if (overlap / queryTokens.size >= 0.6 && (queryTokens.size === 1 ? overlap === 1 : overlap >= 2)) {
        matchesQuery = true;
      }
    }
    let matchesArchived = false;
    if (!matchesQuery) {
      for (const arch of archivedTokenSets) {
        let overlap = 0;
        for (const tok of arch) {
          if (lineTokens.has(tok)) overlap += 1;
        }
        const denom = Math.min(arch.size, lineTokens.size);
        if (denom >= 2 && overlap / denom >= 0.65) {
          matchesArchived = true;
          break;
        }
      }
    }
    if (!matchesQuery && !matchesArchived) {
      kept.push(line);
    }
  }
  return cleanProfileSummary(kept.join('\n'));
}

function trimSectionsToCharBudget(sections: string[], maxChars: number): string {
  if (sections.length === 0 || maxChars <= 0) return '';
  const out: string[] = [];
  let used = 0;
  for (const section of sections) {
    const trimmed = section.trim();
    if (!trimmed) continue;
    const sep = out.length > 0 ? 2 : 0;
    if (used + sep + trimmed.length <= maxChars) {
      out.push(trimmed);
      used += sep + trimmed.length;
      continue;
    }
    const remaining = maxChars - used - sep;
    if (remaining < 60) break;
    // Trim line-by-line so we never cut a bullet mid-sentence.
    const lines = trimmed.split('\n');
    const keptLines: string[] = [];
    let lineUsed = 0;
    for (const line of lines) {
      const lSep = keptLines.length > 0 ? 1 : 0;
      if (lineUsed + lSep + line.length > remaining) break;
      keptLines.push(line);
      lineUsed += lSep + line.length;
    }
    // Only include if we kept the header + at least one item line.
    if (keptLines.length >= 2) {
      out.push(keptLines.join('\n'));
      used += sep + lineUsed;
    }
    break;
  }
  return out.join('\n\n');
}

export function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((term) => term.replace(/[^\p{L}\p{N}_-]/gu, ''))
    .filter((term) => term.length >= 2);
  if (tokens.length === 0) return '';

  const filtered = tokens.filter((t) => !QUERY_STOPWORDS.has(foldAccents(t).toLowerCase()));
  const chosen = (filtered.length > 0 ? filtered : tokens).slice(0, 12);

  // Include both original and accent-folded variants so "México" matches "mexico" and vice versa.
  const expanded: string[] = [];
  const seen = new Set<string>();
  for (const term of chosen) {
    for (const variant of [term, foldAccents(term)]) {
      const key = variant.toLowerCase();
      if (variant.length >= 2 && !seen.has(key)) {
        seen.add(key);
        expanded.push(`"${variant}"*`);
      }
    }
  }
  return expanded.slice(0, 16).join(' OR ');
}

/**
 * Computes a decay-weighted relevance score in (0, 1.4] combining:
 * - item salience (0.1..1.0)
 * - exponential recency decay with a kind-appropriate half-life
 * - gentle logarithmic reinforcement boost from repeated mentions
 */
export function computeDecayScore(
  item: Pick<MemoryItem, 'kind' | 'salience' | 'mentionCount' | 'lastReinforcedAt'>,
  nowMs: number,
): number {
  const ageDays = Math.max(0, (nowMs - item.lastReinforcedAt) / DAY_MS);
  const halfLife = HALF_LIFE_DAYS[item.kind] ?? 60;
  const recency = Math.exp((-Math.LN2 * ageDays) / halfLife);
  const reinforcementBoost = Math.min(1.35, 1 + Math.log2(Math.max(1, item.mentionCount)) * 0.12);
  return item.salience * (0.35 + 0.65 * recency) * reinforcementBoost;
}

function rowToProfile(row: ProfileRow): MemoryProfile {
  return {
    userId: row.user_id,
    enabled: row.enabled !== 0,
    summary: row.summary ?? '',
    revision: row.revision ?? 0,
    lastConsolidatedAt: row.last_consolidated_at ?? null,
    updatedAt: row.updated_at,
  };
}

function rowToItem(row: ItemRow): MemoryItem {
  return {
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    text: row.text,
    salience: row.salience,
    mentionCount: row.mention_count,
    status: row.status,
    supersededBy: row.superseded_by ?? null,
    source: row.source,
    sourceDeviceId: row.source_device_id ?? null,
    lastReinforcedAt: row.last_reinforced_at,
    expiresAt: row.expires_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function parseConsolidationResponse(rawText: string): ConsolidationPlan {
  const trimmed = rawText.trim();
  if (!trimmed) return { operations: [], profileSummary: null };

  // Strip optional markdown code fences if the model wrapped its JSON.
  const unwrapped = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(unwrapped);
  } catch {
    return { operations: [], profileSummary: null };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { operations: [], profileSummary: null };
  }

  const obj = parsed as Record<string, unknown>;
  const rawOps = Array.isArray(obj.operations) ? obj.operations : [];
  const operations: MemoryMutationOp[] = [];

  for (const entry of rawOps) {
    if (operations.length >= MAX_MUTATIONS_PER_SESSION) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const op = typeof item.op === 'string' ? item.op.toUpperCase() : '';

    if (op === 'ADD') {
      const text = typeof item.text === 'string' ? cleanMemoryText(item.text) : '';
      if (text.length < 4) continue;
      const kind = normalizeMemoryKind(item.kind);
      const salience = clampSalience(typeof item.salience === 'number' ? item.salience : undefined, 0.5);
      let ttlDays: number | null | undefined;
      if (item.ttlDays === null) {
        ttlDays = null;
      } else if (typeof item.ttlDays === 'number' && Number.isFinite(item.ttlDays) && item.ttlDays > 0) {
        ttlDays = Math.min(365, Math.round(item.ttlDays));
      }
      operations.push({ op: 'ADD', kind, text, salience, ...(ttlDays !== undefined ? { ttlDays } : {}) });
    } else if (op === 'REINFORCE') {
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id) continue;
      const salienceDelta =
        typeof item.salienceDelta === 'number' && Number.isFinite(item.salienceDelta)
          ? Math.max(0, Math.min(0.2, item.salienceDelta))
          : 0.08;
      const text = typeof item.text === 'string' && item.text.trim() ? cleanMemoryText(item.text) : undefined;
      operations.push({ op: 'REINFORCE', id, salienceDelta, ...(text ? { text } : {}) });
    } else if (op === 'UPDATE') {
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const text = typeof item.text === 'string' ? cleanMemoryText(item.text) : '';
      if (!id || text.length < 4) continue;
      const kind = isMemoryItemKind(item.kind) ? item.kind : undefined;
      const salience = typeof item.salience === 'number' ? clampSalience(item.salience) : undefined;
      operations.push({
        op: 'UPDATE',
        id,
        text,
        ...(kind ? { kind } : {}),
        ...(salience !== undefined ? { salience } : {}),
      });
    } else if (op === 'ARCHIVE') {
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id) continue;
      const reason = typeof item.reason === 'string' ? item.reason.trim().slice(0, 140) : undefined;
      operations.push({ op: 'ARCHIVE', id, ...(reason ? { reason } : {}) });
    }
  }

  let profileSummary: string | null = null;
  if (typeof obj.profileSummary === 'string' && obj.profileSummary.trim() !== '') {
    profileSummary = cleanProfileSummary(obj.profileSummary);
  }

  return { operations, profileSummary };
}

function buildConsolidationPrompt(
  profile: MemoryProfile,
  activeItems: MemoryItem[],
  turns: SessionTranscriptTurn[],
  opts?: { channel?: 'voice' | 'chat' | 'task'; nowMs?: number },
): string {
  const existingProfile = profile.summary.trim() || '(empty)';
  const existingItemsBlock =
    activeItems.length > 0
      ? activeItems
          .map(
            (m) =>
              `- [${m.id}] (${m.kind}, salience=${m.salience.toFixed(2)}, mentions=${m.mentionCount}) ${m.text}`,
          )
          .join('\n')
      : '(none)';

  let transcriptText = '';
  for (const turn of turns.slice(-MAX_TRANSCRIPT_TURNS)) {
    const speaker = turn.source === 'user' ? 'User' : 'Eevee';
    const line = `${speaker}: ${turn.text.replace(/\s+/g, ' ').trim()}\n`;
    if (transcriptText.length + line.length > MAX_TRANSCRIPT_CHARS) break;
    transcriptText += line;
  }

  const todayIso = new Date(opts?.nowMs ?? Date.now()).toISOString().slice(0, 10);
  const transcriptHeading =
    opts?.channel === 'chat'
      ? 'RECENT CHAT CONVERSATION:'
      : opts?.channel === 'task'
        ? 'RECENT COMPLETED TASK OUTCOME:'
        : 'RECENT VOICE CALL TRANSCRIPT:';

  return `You are Eevee's lightweight background memory consolidator ("dreaming" layer).
Your job is to lightly, conservatively maintain a clean, accurate, non-redundant memory of the user across devices — NOT to overfit, bloat context, or turn casual remarks into rigid rules.

TODAY: ${todayIso}

STRICT PRINCIPLES:
1. Default to NOOP (empty "operations": [], "profileSummary": null) for pure small talk, one-off factual questions with no personal info, transient tool output/errors, assistant guesses, or info already captured. HOWEVER, even inside a transient lookup (like asking for directions, weather, or nearby places), ALWAYS extract any durable personal fact the user reveals (e.g. where they live, neighborhood, city, workplace, family, preferences) — ignore the transient query itself and save the durable fact.
2. Maximum ${MAX_MUTATIONS_PER_SESSION} operations per pass. Keep every note to ONE short, neutral, descriptive sentence. Anchor relative dates ("tomorrow", "next Friday") to concrete dates using TODAY (${todayIso}) whenever possible.
3. Kinds:
   - "fact": durable personal context (name, location, job, people & relationships like family/co-founders/doctors, pets, devices, tools, key accounts).
   - "preference": stated likes/dislikes, favorite spots ("usual ramen place"), or communication/workflow preferences.
   - "habit": recurring routines or tendencies (ONLY use "habit" if the user explicitly describes a recurring routine or reinforces an existing pattern — never from a one-off event).
   - "thread": ongoing multi-day project, goal, or open loop / waiting-on item ("Waiting on Alex's reply about X", "Working on Fly.io deployment", default TTL 30 days).
   - "episode": notable recent event, completed action, or outcome worth recalling for the next couple weeks (default TTL 14 days).
4. Keep memory clean and contradiction-free:
   - Prefer REINFORCE over ADD when an existing memory already captures the same idea.
   - Use UPDATE when a fact, location, tool, or preference changed so the new truth supersedes the old one (never leave two contradicting facts active).
   - Use ARCHIVE when an open loop ("thread") or episode is resolved, finished, or no longer true.
5. Core Profile ("profileSummary"):
   - Return null UNLESS a key durable personal fact is learned/updated (such as home location/neighborhood/city, workplace, name, family) OR a pattern has been reinforced (mentions >= 2 or explicit user preference/fact) OR a stale/contradicted line in the profile needs removal.
   - When updating, make the SMALLEST light edit to the existing profile. Never rewrite from scratch unless empty.
   - Keep it under 1,000 characters total, concise bullet lines only (no redundant repetition of minor one-off items).
   - Write as gentle descriptive awareness, NEVER as strict rules or commands ("Usually likes brief answers" — NOT "ALWAYS be brief").

EXISTING CORE PROFILE:
${existingProfile}

EXISTING ACTIVE MEMORIES:
${existingItemsBlock}

${transcriptHeading}
${transcriptText.trim()}

Respond ONLY with valid JSON matching this exact shape:
{
  "operations": [
    { "op": "ADD", "kind": "fact|habit|episode|preference|thread", "text": "short neutral note", "salience": 0.5, "ttlDays": 14 },
    { "op": "REINFORCE", "id": "existing-id", "salienceDelta": 0.08 },
    { "op": "UPDATE", "id": "existing-id", "text": "updated note", "kind": "fact" },
    { "op": "ARCHIVE", "id": "existing-id", "reason": "resolved" }
  ],
  "profileSummary": null
}`;
}

export class MemoryEngine {
  private readonly now: () => number;
  private readonly embeddings: EmbeddingConfig | undefined;

  constructor(
    private readonly db: D1Database,
    private readonly userId: string,
    opts?: { now?: () => number; embeddings?: EmbeddingConfig },
  ) {
    this.now = opts?.now ?? (() => Date.now());
    this.embeddings = opts?.embeddings;
  }

  get database(): D1Database {
    return this.db;
  }

  get ownerUserId(): string {
    return this.userId;
  }

  async getProfile(): Promise<MemoryProfile> {
    const row = await this.db
      .prepare(
        'select user_id, enabled, summary, revision, last_consolidated_at, updated_at from memory_profiles where user_id = ?',
      )
      .bind(this.userId)
      .first<ProfileRow>();

    if (row) return rowToProfile(row);
    return {
      userId: this.userId,
      enabled: true,
      summary: '',
      revision: 0,
      lastConsolidatedAt: null,
      updatedAt: this.now(),
    };
  }

  async updateProfile(patch: {
    enabled?: boolean;
    summary?: string;
    lastConsolidatedAt?: number | null;
  }): Promise<MemoryProfile> {
    const current = await this.getProfile();
    const now = this.now();
    const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled;
    const nextSummary =
      typeof patch.summary === 'string' ? cleanProfileSummary(patch.summary) : current.summary;
    const nextConsolidatedAt =
      patch.lastConsolidatedAt !== undefined ? patch.lastConsolidatedAt : current.lastConsolidatedAt;
    const nextRevision =
      nextSummary !== current.summary || nextEnabled !== current.enabled
        ? current.revision + 1
        : current.revision;

    await this.db
      .prepare(
        'insert into memory_profiles (user_id, enabled, summary, revision, last_consolidated_at, updated_at) ' +
          'values (?, ?, ?, ?, ?, ?) ' +
          'on conflict (user_id) do update set ' +
          'enabled = excluded.enabled, summary = excluded.summary, revision = excluded.revision, ' +
          'last_consolidated_at = excluded.last_consolidated_at, updated_at = excluded.updated_at',
      )
      .bind(this.userId, nextEnabled ? 1 : 0, nextSummary, nextRevision, nextConsolidatedAt, now)
      .run();

    return {
      userId: this.userId,
      enabled: nextEnabled,
      summary: nextSummary,
      revision: nextRevision,
      lastConsolidatedAt: nextConsolidatedAt,
      updatedAt: now,
    };
  }

  async saveItem(input: SaveMemoryItemInput): Promise<MemoryItem> {
    const text = cleanMemoryText(input.text);
    if (!text) throw new Error('Memory text is required.');
    const kind = normalizeMemoryKind(input.kind);
    const now = this.now();

    // Cross-kind exact normalized dedup + semantic dedup (cosine >= 0.88 same kind, >= 0.93 cross-kind).
    const normalized = normalizeForDedup(text);
    const recentActive = await this.listActiveItems({ limit: 80 });
    const exactDuplicate = recentActive.find((item) => normalizeForDedup(item.text) === normalized);
    if (exactDuplicate) {
      return (await this.reinforceItem(exactDuplicate.id, { salienceDelta: 0.1 })) ?? exactDuplicate;
    }

    const [embedded, existingVectors] = hasEmbeddingProvider(this.embeddings)
      ? await Promise.all([
          embedText(text, this.embeddings, { taskType: 'RETRIEVAL_DOCUMENT' }),
          recentActive.length > 0
            ? loadActiveMemoryEmbeddings(this.db, this.userId, 200)
            : Promise.resolve(new Map<string, { model: string; vector: number[] }>()),
        ])
      : [null, new Map<string, { model: string; vector: number[] }>()];

    if (embedded && recentActive.length > 0) {
      let bestMatch: { item: MemoryItem; sim: number } | null = null;
      for (const item of recentActive) {
        const vec = existingVectors.get(item.id);
        if (!vec || vec.model !== embedded.model) continue;
        const sim = cosineSimilarity(embedded.vector, vec.vector);
        const threshold = item.kind === kind ? SEMANTIC_DEDUP_THRESHOLD : CROSS_KIND_SEMANTIC_DEDUP_THRESHOLD;
        if (sim >= threshold && (!bestMatch || sim > bestMatch.sim)) {
          bestMatch = { item, sim };
        }
      }
      if (bestMatch) {
        return (await this.reinforceItem(bestMatch.item.id, { salienceDelta: 0.08 })) ?? bestMatch.item;
      }
    }

    const id = crypto.randomUUID();
    const salience = clampSalience(input.salience, input.source === 'explicit' ? 0.8 : 0.5);
    const ttlDays = input.ttlDays === undefined ? defaultTtlDaysForKind(kind) : input.ttlDays;
    const expiresAt = ttlDays !== null && ttlDays > 0 ? now + ttlDays * DAY_MS : null;
    const source: MemoryItemSource = input.source ?? 'auto';
    const sourceDeviceId = input.sourceDeviceId?.trim() || null;

    await this.db
      .prepare(
        'insert into memory_items ' +
          '(id, user_id, kind, text, salience, mention_count, status, superseded_by, source, source_device_id, last_reinforced_at, expires_at, created_at, updated_at) ' +
          'values (?, ?, ?, ?, ?, 1, ?, null, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, this.userId, kind, text, salience, 'active', source, sourceDeviceId, now, expiresAt, now, now)
      .run();

    if (embedded) {
      await upsertMemoryEmbedding(this.db, this.userId, id, embedded.model, embedded.vector, now).catch(() => {});
    }

    return {
      id,
      userId: this.userId,
      kind,
      text,
      salience,
      mentionCount: 1,
      status: 'active',
      supersededBy: null,
      source,
      sourceDeviceId,
      lastReinforcedAt: now,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    };
  }

  async listActiveItems(opts?: { kind?: MemoryItemKind; limit?: number }): Promise<MemoryItem[]> {
    const now = this.now();
    const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
    const sql = opts?.kind
      ? "select * from memory_items where user_id = ? and status = 'active' and kind = ? and (expires_at is null or expires_at > ?) order by last_reinforced_at desc limit ?"
      : "select * from memory_items where user_id = ? and status = 'active' and (expires_at is null or expires_at > ?) order by last_reinforced_at desc limit ?";
    const stmt = opts?.kind
      ? this.db.prepare(sql).bind(this.userId, opts.kind, now, limit)
      : this.db.prepare(sql).bind(this.userId, now, limit);
    const res = await stmt.all<ItemRow>();
    return (res.results ?? []).map(rowToItem);
  }

  async searchItems(input: {
    text: string;
    kind?: MemoryItemKind;
    limit?: number;
    minScore?: number;
    semanticTimeoutMs?: number;
    preloadedActive?: MemoryItem[];
  }): Promise<MemoryItemHit[]> {
    const now = this.now();
    const limit = Math.min(Math.max(input.limit ?? 8, 1), 50);
    const candidateLimit = Math.min(limit * 3, 60);
    const ftsQuery = sanitizeFtsQuery(input.text);
    const queryTokens = extractMeaningfulTokens(input.text);
    const canEmbed = hasEmbeddingProvider(this.embeddings) && input.text.trim().length > 0;

    // Run lexical FTS5, stored embeddings load, and query embedding in parallel (eliminating sequential waterfall).
    const lexicalPromise = (async (): Promise<ItemRow[]> => {
      let rows: ItemRow[] = [];
      if (ftsQuery) {
        const sql = input.kind
          ? "select m.*, bm25(memory_items_fts) as rank from memory_items_fts join memory_items m on m.rowid = memory_items_fts.rowid where memory_items_fts match ? and m.user_id = ? and m.status = 'active' and m.kind = ? and (m.expires_at is null or m.expires_at > ?) order by rank limit ?"
          : "select m.*, bm25(memory_items_fts) as rank from memory_items_fts join memory_items m on m.rowid = memory_items_fts.rowid where memory_items_fts match ? and m.user_id = ? and m.status = 'active' and (m.expires_at is null or m.expires_at > ?) order by rank limit ?";
        const stmt = input.kind
          ? this.db.prepare(sql).bind(ftsQuery, this.userId, input.kind, now, candidateLimit)
          : this.db.prepare(sql).bind(ftsQuery, this.userId, now, candidateLimit);
        const res = await stmt.all<ItemRow>().catch(() => ({ results: [] as ItemRow[] }));
        rows = res.results ?? [];
      }

      // Fallback to LIKE if FTS didn't match (e.g. short 1-char tokens or non-FTS environments).
      if (rows.length === 0 && input.text.trim()) {
        const likeTerm = `%${input.text.trim().slice(0, 80)}%`;
        const sql = input.kind
          ? "select * from memory_items where user_id = ? and status = 'active' and kind = ? and (expires_at is null or expires_at > ?) and text like ? order by last_reinforced_at desc limit ?"
          : "select * from memory_items where user_id = ? and status = 'active' and (expires_at is null or expires_at > ?) and text like ? order by last_reinforced_at desc limit ?";
        const stmt = input.kind
          ? this.db.prepare(sql).bind(this.userId, input.kind, now, likeTerm, candidateLimit)
          : this.db.prepare(sql).bind(this.userId, now, likeTerm, candidateLimit);
        const res = await stmt.all<ItemRow>().catch(() => ({ results: [] as ItemRow[] }));
        rows = res.results ?? [];
      }
      return rows;
    })();

    const [rows, storedVecs] = await Promise.all([
      lexicalPromise,
      canEmbed
        ? loadActiveMemoryEmbeddings(this.db, this.userId, 250)
        : Promise.resolve(new Map<string, { model: string; vector: number[] }>()),
    ]);

    let hasOpenAiVec = false;
    let hasGeminiVec = false;
    if (canEmbed && storedVecs.size > 0) {
      for (const v of storedVecs.values()) {
        if (v.model === DEFAULT_OPENAI_EMBEDDING_MODEL) hasOpenAiVec = true;
        else if (v.model === DEFAULT_GEMINI_EMBEDDING_MODEL) hasGeminiVec = true;
      }
    }

    const queryVecByModel = new Map<string, number[]>();
    if (canEmbed && storedVecs.size > 0) {
      const hasBothKeys =
        Boolean(this.embeddings?.openaiApiKey?.trim()) &&
        Boolean(this.embeddings?.geminiApiKey?.trim()) &&
        !this.embeddings?.embedFn;
      if (hasOpenAiVec && hasGeminiVec && hasBothKeys) {
        // User has mixed legacy Gemini + newer OpenAI vectors: embed both in parallel so older
        // memories stay semantically recallable until hygiene finishes migrating them.
        const [openAiQuery, geminiQuery] = await Promise.all([
          embedText(input.text, this.embeddings, {
            taskType: 'RETRIEVAL_QUERY',
            preferredModel: DEFAULT_OPENAI_EMBEDDING_MODEL,
            ...(input.semanticTimeoutMs !== undefined ? { timeoutMs: input.semanticTimeoutMs } : {}),
          }),
          embedText(input.text, this.embeddings, {
            taskType: 'RETRIEVAL_QUERY',
            preferredModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
            ...(input.semanticTimeoutMs !== undefined ? { timeoutMs: input.semanticTimeoutMs } : {}),
          }),
        ]);
        if (openAiQuery) queryVecByModel.set(openAiQuery.model, openAiQuery.vector);
        if (geminiQuery) queryVecByModel.set(geminiQuery.model, geminiQuery.vector);
      } else {
        const preferredModel =
          !hasOpenAiVec && hasGeminiVec && this.embeddings?.geminiApiKey?.trim()
            ? DEFAULT_GEMINI_EMBEDDING_MODEL
            : undefined;
        const single = await embedText(input.text, this.embeddings, {
          taskType: 'RETRIEVAL_QUERY',
          ...(preferredModel ? { preferredModel } : {}),
          ...(input.semanticTimeoutMs !== undefined ? { timeoutMs: input.semanticTimeoutMs } : {}),
        });
        if (single) queryVecByModel.set(single.model, single.vector);
      }
    }

    // Build lexical candidate ranks. SQLite FTS5 bm25() returns negative values where more negative = stronger match.
    const candidateMap = new Map<
      string,
      { item: MemoryItem; lexRank?: number; lexQuality?: number; semRank?: number; semanticScore?: number }
    >();

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const item = rowToItem(row);
      // SQLite FTS5 bm25() returns negative values where more negative = stronger match;
      // on tiny corpora (e.g. 1-3 rows) IDF collapses near 0, so fall back to a neutral 0.55 prior.
      const absRank = row.rank !== undefined ? Math.abs(row.rank) : 0;
      const bm25Strength =
        row.rank !== undefined ? (absRank > 0.01 ? absRank / (1 + absRank) : 0.55) : 0.6;
      let tokenCoverage = 0.65;
      let matchedCount = 0;
      let longestMatchedLen = 0;
      if (queryTokens.size > 0) {
        const itemTokens = extractMeaningfulTokens(item.text);
        for (const qt of queryTokens) {
          for (const it of itemTokens) {
            if (tokensMatchStem(it, qt)) {
              matchedCount += 1;
              if (qt.length > longestMatchedLen) longestMatchedLen = qt.length;
              break;
            }
          }
        }
        tokenCoverage = matchedCount / queryTokens.size;
      }
      const specificityFloor =
        queryTokens.size === 0
          ? 0.65
          : matchedCount >= 2
            ? 0.85
            : matchedCount === 1 && longestMatchedLen >= 4
              ? 0.6
              : matchedCount === 1
                ? 0.35
                : 0;
      const lexQuality =
        0.35 * bm25Strength + 0.35 * Math.max(tokenCoverage, specificityFloor) + 0.3 * tokenCoverage;
      candidateMap.set(item.id, { item, lexRank: i + 1, lexQuality });
    }

    if (queryVecByModel.size > 0 && storedVecs.size > 0) {
      const activeItems =
        input.preloadedActive !== undefined
          ? input.kind
            ? input.preloadedActive.filter((m) => m.kind === input.kind)
            : input.preloadedActive
          : await this.listActiveItems({ ...(input.kind ? { kind: input.kind } : {}), limit: 200 });

      const semanticScored: Array<{ item: MemoryItem; rawSim: number; calSim: number; matchThreshold: number }> = [];
      for (const item of activeItems) {
        const stored = storedVecs.get(item.id);
        if (!stored) continue;
        const qVec = queryVecByModel.get(stored.model);
        if (!qVec) continue;
        const matchThreshold = semanticThresholdForModel(stored.model);
        const rawSim = cosineSimilarity(qVec, stored.vector);
        if (rawSim >= matchThreshold || candidateMap.has(item.id)) {
          semanticScored.push({
            item,
            rawSim: Math.max(0, rawSim),
            calSim: calibrateSemanticScore(rawSim, stored.model),
            matchThreshold,
          });
        }
      }
      // Rank by calibrated score so Gemini and OpenAI vectors share a comparable [0, 1] scale.
      semanticScored.sort((a, b) => b.calSim - a.calSim || b.rawSim - a.rawSim);
      for (let i = 0; i < semanticScored.length; i += 1) {
        const { item, rawSim, calSim, matchThreshold } = semanticScored[i]!;
        const existing = candidateMap.get(item.id);
        if (existing) {
          if (rawSim >= matchThreshold) {
            existing.semanticScore = calSim;
            existing.semRank = i + 1;
          }
        } else if (rawSim >= matchThreshold) {
          candidateMap.set(item.id, { item, semRank: i + 1, semanticScore: calSim });
        }
      }
    }

    // Reciprocal Rank Fusion (RRF) + direct match quality + gentle decay/salience tie-breaker (15%).
    // Monotonic hybrid guarantee: matching BOTH lexical and semantic always scores >= either signal alone.
    const maxSingleRrf = 1 / (RRF_K + 1);
    const hits: MemoryItemHit[] = [];
    for (const entry of candidateMap.values()) {
      const decayScore = Math.min(1, computeDecayScore(entry.item, now));
      const lexRrfNorm = entry.lexRank !== undefined ? Math.min(1, (1 / (RRF_K + entry.lexRank)) / maxSingleRrf) : 0;
      const semRrfNorm = entry.semRank !== undefined ? Math.min(1, (1 / (RRF_K + entry.semRank)) / maxSingleRrf) : 0;

      const lexOnly =
        entry.lexQuality !== undefined ? 0.7 * entry.lexQuality + 0.3 * lexRrfNorm : 0;
      const semOnly =
        entry.semanticScore !== undefined ? 0.85 * entry.semanticScore + 0.15 * semRrfNorm : 0;

      let relevance: number;
      if (entry.semanticScore !== undefined && entry.lexQuality !== undefined) {
        const consensusBoost = 0.12 * Math.min(lexOnly, semOnly);
        relevance = Math.min(1, Math.max(lexOnly, semOnly) + consensusBoost);
      } else if (entry.semanticScore !== undefined) {
        relevance = semOnly;
      } else {
        relevance = lexOnly;
      }

      const score = relevance * (0.85 + 0.15 * decayScore);
      if (input.minScore !== undefined && score < input.minScore) continue;
      hits.push({ item: entry.item, score: Number(score.toFixed(4)) });
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  async reinforceItem(
    id: string,
    opts?: { salienceDelta?: number; text?: string },
  ): Promise<MemoryItem | null> {
    const existing = await this.db
      .prepare("select * from memory_items where id = ? and user_id = ? and status = 'active'")
      .bind(id, this.userId)
      .first<ItemRow>();
    if (!existing) return null;

    const now = this.now();
    const nextCount = existing.mention_count + 1;
    const delta = opts?.salienceDelta ?? 0.08;
    const nextSalience = clampSalience(existing.salience + delta, existing.salience);
    const nextText = opts?.text ? cleanMemoryText(opts.text) : existing.text;

    // Refresh TTL window on reinforcement if the item has one.
    const ttlDays = defaultTtlDaysForKind(existing.kind);
    const nextExpiresAt =
      existing.expires_at !== null && ttlDays !== null ? now + ttlDays * DAY_MS : existing.expires_at;

    await this.db
      .prepare(
        'update memory_items set text = ?, salience = ?, mention_count = ?, last_reinforced_at = ?, expires_at = ?, updated_at = ? where id = ? and user_id = ?',
      )
      .bind(nextText, nextSalience, nextCount, now, nextExpiresAt, now, id, this.userId)
      .run();

    // Refresh embedding when reinforcement rewrites the memory text.
    if (nextText !== existing.text && hasEmbeddingProvider(this.embeddings)) {
      const embedded = await embedText(nextText, this.embeddings, { taskType: 'RETRIEVAL_DOCUMENT' });
      if (embedded) {
        await upsertMemoryEmbedding(this.db, this.userId, id, embedded.model, embedded.vector, now).catch(() => {});
      }
    }

    return {
      ...rowToItem(existing),
      text: nextText,
      salience: nextSalience,
      mentionCount: nextCount,
      lastReinforcedAt: now,
      expiresAt: nextExpiresAt,
      updatedAt: now,
    };
  }

  async supersedeItem(
    oldId: string,
    next: { text: string; kind?: MemoryItemKind; salience?: number; source?: MemoryItemSource; sourceDeviceId?: string | null },
  ): Promise<MemoryItem | null> {
    const existing = await this.db
      .prepare("select * from memory_items where id = ? and user_id = ? and status = 'active'")
      .bind(oldId, this.userId)
      .first<ItemRow>();
    if (!existing) return null;

    const now = this.now();
    const newId = crypto.randomUUID();
    const kind = next.kind ?? existing.kind;
    const text = cleanMemoryText(next.text);
    const salience = clampSalience(next.salience, Math.min(1, existing.salience + 0.05));
    const ttlDays = defaultTtlDaysForKind(kind);
    const expiresAt = ttlDays !== null ? now + ttlDays * DAY_MS : null;
    const source: MemoryItemSource = next.source ?? 'auto';
    const sourceDeviceId = next.sourceDeviceId ?? existing.source_device_id;

    await this.db
      .prepare(
        'insert into memory_items ' +
          '(id, user_id, kind, text, salience, mention_count, status, superseded_by, source, source_device_id, last_reinforced_at, expires_at, created_at, updated_at) ' +
          'values (?, ?, ?, ?, ?, ?, ?, null, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        newId,
        this.userId,
        kind,
        text,
        salience,
        existing.mention_count + 1,
        'active',
        source,
        sourceDeviceId,
        now,
        expiresAt,
        now,
        now,
      )
      .run();

    await this.db
      .prepare("update memory_items set status = 'superseded', superseded_by = ?, updated_at = ? where id = ? and user_id = ?")
      .bind(newId, now, oldId, this.userId)
      .run();

    await deleteMemoryEmbedding(this.db, this.userId, oldId);
    if (hasEmbeddingProvider(this.embeddings)) {
      const embedded = await embedText(text, this.embeddings, { taskType: 'RETRIEVAL_DOCUMENT' });
      if (embedded) {
        await upsertMemoryEmbedding(this.db, this.userId, newId, embedded.model, embedded.vector, now).catch(() => {});
      }
    }

    return {
      id: newId,
      userId: this.userId,
      kind,
      text,
      salience,
      mentionCount: existing.mention_count + 1,
      status: 'active',
      supersededBy: null,
      source,
      sourceDeviceId,
      lastReinforcedAt: now,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    };
  }

  async archiveItem(id: string): Promise<boolean> {
    const now = this.now();
    const res = await this.db
      .prepare("update memory_items set status = 'archived', updated_at = ? where id = ? and user_id = ? and status = 'active'")
      .bind(now, id, this.userId)
      .run();
    const changed = (res.meta.changes ?? 0) > 0;
    if (changed) await deleteMemoryEmbedding(this.db, this.userId, id);
    return changed;
  }

  async deleteItem(id: string): Promise<boolean> {
    const res = await this.db
      .prepare('delete from memory_items where id = ? and user_id = ?')
      .bind(id, this.userId)
      .run();
    const changed = (res.meta.changes ?? 0) > 0;
    if (changed) await deleteMemoryEmbedding(this.db, this.userId, id);
    return changed;
  }

  async forgetByQuery(queryText: string, limit = 5): Promise<MemoryItem[]> {
    const hits = await this.searchItems({ text: queryText, limit });
    const archived: MemoryItem[] = [];
    for (const hit of hits) {
      if (await this.archiveItem(hit.item.id)) {
        archived.push(hit.item);
      }
    }
    // Also remove matching lines from the Core Profile so forgotten facts never resurface ("shadow history").
    const profile = await this.getProfile();
    if (profile.summary.trim()) {
      const cleaned = stripMatchingProfileLines(
        profile.summary,
        queryText,
        archived.map((m) => m.text),
      );
      if (cleaned !== profile.summary.trim()) {
        await this.updateProfile({ summary: cleaned });
      }
    }
    return archived;
  }

  /**
   * Loads the user's memory profile, active items, known people, and optional query-relevant recall.
   *
   * Separates memory into:
   * - `stableContext`: prompt-cacheable Tier 1 Core Profile, core People, and Open Loops (for `semiStaticSections`)
   * - `dynamicContext`: per-turn query-relevant memories & mentioned contacts above a strict relevance floor (for `volatileSections`)
   * - `context`: combined `<eevee_memory>` block for single-block callers (Voice, Proactive, API)
   *
   * Only the external query embedding call is bounded by `semanticTimeoutMs`, so slow embedding latency
   * degrades cleanly to instant FTS5 lexical recall without ever dropping the Core Profile or People.
   */
  async loadSessionMemorySeed(opts?: {
    maxRecentItems?: number;
    queryText?: string;
    maxRelevantItems?: number;
    maxOpenLoops?: number;
    maxPeople?: number;
    semanticTimeoutMs?: number;
    includeRecentNotes?: boolean;
  }): Promise<{ enabled: boolean; context: string; stableContext: string; dynamicContext: string }> {
    const maxRelevantItems = Math.min(Math.max(opts?.maxRelevantItems ?? 3, 0), 8);
    const queryText = opts?.queryText?.trim() || '';

    const [profile, active, peopleSplit] = await Promise.all([
      this.getProfile(),
      this.listActiveItems({ limit: 60 }).catch(() => [] as MemoryItem[]),
      buildPeopleContextSplit(this.db, this.userId, {
        maxCorePeople: opts?.maxPeople ?? 6,
        ...(queryText ? { queryText } : {}),
      }).catch((): PeopleContextSplit => ({ stableLines: [], relevantLines: [] })),
    ]);

    if (!profile.enabled) {
      return { enabled: false, context: '', stableContext: '', dynamicContext: '' };
    }

    const relevantHits =
      queryText && maxRelevantItems > 0 && active.length > 0
        ? await this.searchItems({
            text: queryText,
            limit: maxRelevantItems,
            minScore: RELEVANT_MEMORY_MIN_SCORE,
            semanticTimeoutMs: opts?.semanticTimeoutMs ?? 220,
            preloadedActive: active,
          }).catch(() => [] as MemoryItemHit[])
        : [];

    const formatted = this.formatSessionMemorySplit(profile, active, relevantHits, peopleSplit, opts);
    return {
      enabled: true,
      context: formatted.combined,
      stableContext: formatted.stableContext,
      dynamicContext: formatted.dynamicContext,
    };
  }

  /**
   * Builds a compact, query-aware silent context block for session start or live turns.
   */
  async buildSessionMemoryContext(opts?: {
    maxRecentItems?: number;
    queryText?: string;
    maxRelevantItems?: number;
    maxOpenLoops?: number;
    maxPeople?: number;
    semanticTimeoutMs?: number;
    includeRecentNotes?: boolean;
    profile?: MemoryProfile;
  }): Promise<string> {
    if (opts?.profile) {
      if (!opts.profile.enabled) return '';
      const maxRelevantItems = Math.min(Math.max(opts.maxRelevantItems ?? 3, 0), 8);
      const queryText = opts.queryText?.trim() || '';
      const [active, peopleSplit] = await Promise.all([
        this.listActiveItems({ limit: 60 }),
        buildPeopleContextSplit(this.db, this.userId, {
          maxCorePeople: opts.maxPeople ?? 6,
          ...(queryText ? { queryText } : {}),
        }).catch((): PeopleContextSplit => ({ stableLines: [], relevantLines: [] })),
      ]);
      const relevantHits =
        queryText && maxRelevantItems > 0 && active.length > 0
          ? await this.searchItems({
              text: queryText,
              limit: maxRelevantItems,
              minScore: RELEVANT_MEMORY_MIN_SCORE,
              semanticTimeoutMs: opts.semanticTimeoutMs ?? 220,
              preloadedActive: active,
            }).catch(() => [] as MemoryItemHit[])
          : [];
      return this.formatSessionMemorySplit(opts.profile, active, relevantHits, peopleSplit, opts).combined;
    }
    const seed = await this.loadSessionMemorySeed(opts);
    return seed.context;
  }

  private formatSessionMemorySplit(
    profile: MemoryProfile,
    active: MemoryItem[],
    relevantHits: MemoryItemHit[],
    peopleSplit: PeopleContextSplit,
    opts?: {
      maxRecentItems?: number;
      maxRelevantItems?: number;
      maxOpenLoops?: number;
      includeRecentNotes?: boolean;
    },
  ): { combined: string; stableContext: string; dynamicContext: string } {
    const now = this.now();
    const maxRecentItems = Math.min(Math.max(opts?.maxRecentItems ?? 4, 0), 12);
    const maxRelevantItems = Math.min(Math.max(opts?.maxRelevantItems ?? 3, 0), 8);
    const maxOpenLoops = Math.min(Math.max(opts?.maxOpenLoops ?? 3, 0), 8);
    const profileTrimmed = profile.summary.trim();
    const profileLower = profileTrimmed.toLowerCase();
    const profileTokens = extractMeaningfulTokens(profileTrimmed);
    const seenIds = new Set<string>();

    const openLoops = active
      .filter((item) => item.kind === 'thread' && !isCoveredByProfile(item.text, profileLower, profileTokens))
      .map((item) => ({ item, score: computeDecayScore(item, now) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, maxOpenLoops);
    for (const { item } of openLoops) seenIds.add(item.id);

    const relevant = relevantHits
      .filter(({ item }) => !seenIds.has(item.id) && !isCoveredByProfile(item.text, profileLower, profileTokens))
      .slice(0, maxRelevantItems);
    for (const { item } of relevant) seenIds.add(item.id);

    // Avoid dumping unrelated "Recent notes" on every turn when the user already has a rich Core Profile,
    // unless the caller explicitly requests them (e.g. voice start / proactive / direct context call).
    const shouldIncludeRecent =
      opts?.includeRecentNotes !== undefined ? opts.includeRecentNotes : profileTrimmed.length < 180;
    const ranked =
      shouldIncludeRecent && maxRecentItems > 0
        ? active
            .filter((item) => !seenIds.has(item.id) && !isCoveredByProfile(item.text, profileLower, profileTokens))
            .map((item) => ({ item, score: computeDecayScore(item, now) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, maxRecentItems)
        : [];

    const stableSections: string[] = [];
    if (profileTrimmed) {
      stableSections.push(`Background awareness:\n${profileTrimmed}`);
    }
    if (peopleSplit.stableLines.length > 0) {
      stableSections.push(`People you know:\n${peopleSplit.stableLines.join('\n')}`);
    }
    if (openLoops.length > 0) {
      stableSections.push(
        `Open loops:\n${openLoops.map(({ item }) => formatMemoryBullet(item, now, { stable: true })).join('\n')}`,
      );
    }
    if (ranked.length > 0) {
      stableSections.push(
        `Recent notes:\n${ranked.map(({ item }) => formatMemoryBullet(item, now, { stable: true })).join('\n')}`,
      );
    }

    const dynamicSections: string[] = [];
    if (relevant.length > 0) {
      dynamicSections.push(
        `Relevant to right now:\n${relevant.map(({ item }) => formatMemoryBullet(item, now)).join('\n')}`,
      );
    }
    if (peopleSplit.relevantLines.length > 0) {
      dynamicSections.push(`People relevant to this message:\n${peopleSplit.relevantLines.join('\n')}`);
    }

    const stableBody = trimSectionsToCharBudget(stableSections, MAX_STABLE_MEMORY_CHARS);
    const dynamicBody = trimSectionsToCharBudget(dynamicSections, MAX_DYNAMIC_MEMORY_CHARS);
    const stableContext = stableBody ? `<eevee_memory>\n${stableBody}\n</eevee_memory>` : '';
    const dynamicContext = dynamicBody ? `<eevee_recall>\n${dynamicBody}\n</eevee_recall>` : '';

    const combinedBody = trimSectionsToCharBudget(
      [...stableSections, ...dynamicSections],
      MAX_STABLE_MEMORY_CHARS + MAX_DYNAMIC_MEMORY_CHARS,
    );
    const combined = combinedBody ? `<eevee_memory>\n${combinedBody}\n</eevee_memory>` : '';

    return { combined, stableContext, dynamicContext };
  }

  private async runConsolidationModel(input: {
    prompt: string;
    chatgptAccessToken?: string;
    chatgptModel?: string;
    apiKey?: string;
    openaiApiKey?: string;
    model?: string;
    fetchImpl?: typeof fetch;
  }): Promise<string | null> {
    const fetchImpl = input.fetchImpl ?? fetch;

    if (input.chatgptAccessToken) {
      return runChatGptTextCompletion({
        accessToken: input.chatgptAccessToken,
        ...(input.chatgptModel ? { model: input.chatgptModel } : {}),
        systemInstruction: 'You are a careful memory consolidation engine. Output strict JSON only.',
        prompt: input.prompt,
        fetchImpl,
      });
    }

    // Prefer OpenAI `gpt-6-luna` ($0.10/$0.50 per 1M, reasoning=none) when available:
    // 3x cheaper input and 5x cheaper output than Gemini Flash-Lite. Falls back to Gemini below.
    if (input.openaiApiKey) {
      const lunaText = await runOpenAiLunaCompletion({
        apiKey: input.openaiApiKey,
        model: DEFAULT_OPENAI_CONSOLIDATION_MODEL,
        systemInstruction: 'You are a careful memory consolidation engine. Output strict JSON only.',
        prompt: input.prompt,
        maxOutputTokens: 900,
        jsonMode: true,
        feature: 'memory_consolidation',
        userId: this.userId,
        fetchImpl,
      });
      if (lunaText) return lunaText;
    }

    if (input.apiKey) {
      const model = input.model?.trim() || DEFAULT_CONSOLIDATION_MODEL;
      const startedAt = Date.now();
      const res = await fetchImpl(
        `${GEMINI_API_BASE}/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': input.apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
            generationConfig: {
              temperature: 0.2,
              maxOutputTokens: 900,
              responseMimeType: 'application/json',
              thinkingConfig: { thinkingLevel: model === LIGHT_UTILITY_MODEL ? 'minimal' : 'low' },
            },
            ...(isGemini4Model(model) ? { cacheControl: CACHE_CONTROL_OFF } : {}),
          }),
        },
      );

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Memory consolidation failed (${res.status}): ${detail.slice(0, 200)}`);
      }

      const payload = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        usageMetadata?: GeminiUsageMetadata;
      };
      if (payload.usageMetadata) {
        logLlmUsage({
          feature: 'memory_consolidation',
          model,
          userId: this.userId,
          usage: extractGeminiUsage(payload.usageMetadata, model),
          latencyMs: Date.now() - startedAt,
        });
      }
      return payload.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    }

    return null;
  }

  /**
   * Loads recent active items plus topic-relevant older items matching the conversation,
   * so background consolidation catches contradictions against older memories and emits UPDATE/ARCHIVE.
   */
  private async loadConflictAwareActiveItems(turns: SessionTranscriptTurn[]): Promise<MemoryItem[]> {
    const recent = await this.listActiveItems({ limit: 20 });
    // If all active memories already fit in the recent window, skip extra search/embedding work.
    if (recent.length < 20) return recent;

    const querySnippet = turns
      .filter((t) => t.source === 'user')
      .slice(-6)
      .map((t) => t.text.trim())
      .join(' ')
      .slice(0, 500);

    if (querySnippet.length < 4) return recent;

    const relatedHits = await this.searchItems({ text: querySnippet, limit: 10 }).catch(
      () => [] as MemoryItemHit[],
    );
    const merged = new Map<string, MemoryItem>();
    for (const item of recent) merged.set(item.id, item);
    for (const hit of relatedHits) {
      if (!merged.has(hit.item.id)) merged.set(hit.item.id, hit.item);
    }
    return [...merged.values()].slice(0, 30);
  }

  /**
   * Runs a lightweight background reflection ("dreaming") pass on a completed voice/chat session.
   * Applies at most 3 conservative mutations and only refreshes the Core Profile when warranted.
   */
  async ingestSession(input: {
    turns: SessionTranscriptTurn[];
    channel?: 'voice' | 'chat';
    deviceId?: string;
    apiKey?: string;
    openaiApiKey?: string;
    chatgptAccessToken?: string;
    chatgptModel?: string;
    model?: string;
    fetchImpl?: typeof fetch;
  }): Promise<IngestSessionResult> {
    const profile = await this.getProfile();
    if (!profile.enabled) {
      return { skipped: true, reason: 'memory_disabled', applied: 0, profileUpdated: false };
    }

    const cleanedTurns = input.turns
      .filter(
        (t): t is SessionTranscriptTurn =>
          (t.source === 'user' || t.source === 'model') && typeof t.text === 'string' && t.text.trim() !== '',
      )
      .slice(-MAX_TRANSCRIPT_TURNS);

    const userTurns = cleanedTurns.filter((t) => t.source === 'user');
    const userCharCount = userTurns.reduce((sum, t) => sum + t.text.trim().length, 0);
    if (cleanedTurns.length < 2 || userTurns.length === 0 || userCharCount < 12) {
      return { skipped: true, reason: 'transcript_too_short', applied: 0, profileUpdated: false };
    }

    const activeItems = await this.loadConflictAwareActiveItems(cleanedTurns);
    const prompt = buildConsolidationPrompt(profile, activeItems, cleanedTurns, {
      channel: input.channel ?? (input.deviceId === 'chat' ? 'chat' : 'voice'),
      nowMs: this.now(),
    });
    const rawText = await this.runConsolidationModel({
      prompt,
      ...(input.chatgptAccessToken ? { chatgptAccessToken: input.chatgptAccessToken } : {}),
      ...(input.chatgptModel ? { chatgptModel: input.chatgptModel } : {}),
      ...(input.apiKey ? { apiKey: input.apiKey } : {}),
      ...(input.openaiApiKey ? { openaiApiKey: input.openaiApiKey } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    });

    if (rawText === null) {
      return { skipped: true, reason: 'no_model_credentials', applied: 0, profileUpdated: false };
    }

    const plan = parseConsolidationResponse(rawText);
    return this.applyConsolidationPlan(plan, input.deviceId);
  }

  /**
   * Distills a completed cloud/computer task outcome into cross-channel memory so
   * voice and web/desktop chat immediately know what Eevee's Machine accomplished.
   */
  async ingestTaskOutcome(input: IngestTaskOutcomeInput): Promise<IngestSessionResult> {
    const profile = await this.getProfile();
    if (!profile.enabled) {
      return { skipped: true, reason: 'memory_disabled', applied: 0, profileUpdated: false };
    }

    const description = input.description.trim();
    const result = input.result.trim();
    if (description.length < 8 || result.length < 20) {
      return { skipped: true, reason: 'task_outcome_too_short', applied: 0, profileUpdated: false };
    }

    const turns: SessionTranscriptTurn[] = [
      { source: 'user', text: `Task requested: ${description.slice(0, 600)}` },
      {
        source: 'model',
        text: `Completed outcome: ${result.slice(0, 2200)}`,
      },
    ];

    const activeItems = await this.loadConflictAwareActiveItems(turns);
    const prompt = buildConsolidationPrompt(profile, activeItems, turns, {
      channel: 'task',
      nowMs: this.now(),
    });
    const rawText = await this.runConsolidationModel({
      prompt,
      ...(input.chatgptAccessToken ? { chatgptAccessToken: input.chatgptAccessToken } : {}),
      ...(input.chatgptModel ? { chatgptModel: input.chatgptModel } : {}),
      ...(input.apiKey ? { apiKey: input.apiKey } : {}),
      ...(input.openaiApiKey ? { openaiApiKey: input.openaiApiKey } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    });

    if (rawText === null) {
      // Deterministic fallback when no LLM credentials are present: save a concise episode note.
      const summaryLine = cleanMemoryText(
        `Completed: ${description.slice(0, 120)} — ${result.replace(/\s+/g, ' ').slice(0, 160)}`,
      );
      await this.saveItem({
        kind: 'episode',
        text: summaryLine,
        salience: 0.55,
        ttlDays: 14,
        source: 'auto',
        sourceDeviceId: input.deviceId ?? 'cloud-worker',
      });
      return { skipped: false, applied: 1, profileUpdated: false };
    }

    const plan = parseConsolidationResponse(rawText);
    return this.applyConsolidationPlan(plan, input.deviceId ?? 'cloud-worker');
  }

  async applyConsolidationPlan(
    plan: ConsolidationPlan,
    deviceId?: string,
  ): Promise<IngestSessionResult> {
    let applied = 0;

    for (const op of plan.operations.slice(0, MAX_MUTATIONS_PER_SESSION)) {
      if (op.op === 'ADD') {
        await this.saveItem({
          kind: op.kind,
          text: op.text,
          ...(op.salience !== undefined ? { salience: op.salience } : {}),
          ...(op.ttlDays !== undefined ? { ttlDays: op.ttlDays } : {}),
          source: 'auto',
          sourceDeviceId: deviceId ?? null,
        });
        applied += 1;
      } else if (op.op === 'REINFORCE') {
        const updated = await this.reinforceItem(op.id, {
          ...(op.salienceDelta !== undefined ? { salienceDelta: op.salienceDelta } : {}),
          ...(op.text ? { text: op.text } : {}),
        });
        if (updated) applied += 1;
      } else if (op.op === 'UPDATE') {
        const replaced = await this.supersedeItem(op.id, {
          text: op.text,
          ...(op.kind ? { kind: op.kind } : {}),
          ...(op.salience !== undefined ? { salience: op.salience } : {}),
          source: 'auto',
          sourceDeviceId: deviceId ?? null,
        });
        if (replaced) applied += 1;
      } else if (op.op === 'ARCHIVE') {
        if (await this.archiveItem(op.id)) {
          applied += 1;
        }
      }
    }

    let profileUpdated = false;
    const now = this.now();
    if (plan.profileSummary !== null) {
      const current = await this.getProfile();
      if (plan.profileSummary !== current.summary) {
        await this.updateProfile({
          summary: plan.profileSummary,
          lastConsolidatedAt: now,
        });
        profileUpdated = true;
      } else {
        await this.updateProfile({ lastConsolidatedAt: now });
      }
    } else if (applied > 0) {
      await this.updateProfile({ lastConsolidatedAt: now });
    }

    // Keep memory clean in the background after mutations (zero LLM cost; skip on pure NOOP).
    if (applied > 0 || profileUpdated) {
      await this.runHygienePass().catch(() => {});
    }

    return {
      skipped: false,
      applied,
      profileUpdated,
    };
  }

  /**
   * Zero-LLM deterministic self-correcting hygiene pass:
   * 1. Archives active items whose `expires_at` TTL has elapsed (single SQL update).
   * 2. Collapses near-duplicate active items (exact normalized text, high token Jaccard >= 0.72,
   *    or high embedding cosine >= 0.88 on the same kind & same embedding model), preserving combined mention counts.
   * 3. Archives heavily decayed, unreinforced auto-captured one-off episodes.
   * 4. Prunes orphaned embedding rows for archived/superseded items.
   */
  async runHygienePass(): Promise<{ expired: number; deduped: number; pruned: number; migratedEmbeddings?: number }> {
    const now = this.now();
    let expired = 0;
    let deduped = 0;
    let pruned = 0;
    let migratedEmbeddings = 0;

    // 1. Archive all expired TTL items in one SQL update instead of N round-trips.
    const expRes = await this.db
      .prepare(
        "update memory_items set status = 'archived', updated_at = ? where user_id = ? and status = 'active' and expires_at is not null and expires_at <= ?",
      )
      .bind(now, this.userId, now)
      .run();
    expired = expRes.meta.changes ?? 0;

    // 2. Collapse near-duplicate active items (keeping highest-signal item first).
    const activeRows = await this.db
      .prepare(
        "select id, user_id, kind, text, salience, mention_count, status, superseded_by, source, source_device_id, last_reinforced_at, expires_at, created_at, updated_at from memory_items where user_id = ? and status = 'active' order by mention_count desc, salience desc, last_reinforced_at desc limit 200",
      )
      .bind(this.userId)
      .all<ItemRow>();

    const active = (activeRows.results ?? []).map(rowToItem);
    const embeddings = await loadActiveMemoryEmbeddings(this.db, this.userId).catch(
      () => new Map<string, { model: string; vector: number[] }>(),
    );

    const normalize = (s: string): string =>
      foldAccents(s)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const tokenSet = (norm: string): Set<string> =>
      new Set(norm.split(' ').filter((w) => w.length >= 3 && !QUERY_STOPWORDS.has(w)));

    const jaccard = (a: Set<string>, b: Set<string>): number => {
      if (a.size < 3 || b.size < 3) return 0;
      let intersection = 0;
      for (const tok of a) {
        if (b.has(tok)) intersection += 1;
      }
      const union = a.size + b.size - intersection;
      return union === 0 ? 0 : intersection / union;
    };

    const kept: Array<{ item: MemoryItem; norm: string; tokens: Set<string> }> = [];
    const surviving: MemoryItem[] = [];

    for (const candidate of active) {
      const candNorm = normalize(candidate.text);
      const candTokens = tokenSet(candNorm);
      const candEmb = embeddings.get(candidate.id);

      let matchedKeeper: { item: MemoryItem; norm: string; tokens: Set<string> } | null = null;
      for (const k of kept) {
        if (candNorm && candNorm === k.norm) {
          matchedKeeper = k;
          break;
        }
        if (jaccard(candTokens, k.tokens) >= 0.72) {
          matchedKeeper = k;
          break;
        }
        if (candEmb && candidate.kind === k.item.kind) {
          const keepEmb = embeddings.get(k.item.id);
          if (
            keepEmb &&
            keepEmb.model === candEmb.model &&
            cosineSimilarity(candEmb.vector, keepEmb.vector) >= SEMANTIC_DEDUP_THRESHOLD
          ) {
            matchedKeeper = k;
            break;
          }
        }
      }

      if (matchedKeeper) {
        const mergedMentions = matchedKeeper.item.mentionCount + candidate.mentionCount;
        const mergedSalience = Math.min(
          1,
          Math.max(matchedKeeper.item.salience, candidate.salience) + 0.04,
        );
        const mergedReinforced = Math.max(
          matchedKeeper.item.lastReinforcedAt,
          candidate.lastReinforcedAt,
        );

        await this.db
          .prepare(
            'update memory_items set mention_count = ?, salience = ?, last_reinforced_at = ?, updated_at = ? where id = ? and user_id = ?',
          )
          .bind(mergedMentions, mergedSalience, mergedReinforced, now, matchedKeeper.item.id, this.userId)
          .run();

        await this.db
          .prepare(
            "update memory_items set status = 'superseded', superseded_by = ?, updated_at = ? where id = ? and user_id = ? and status = 'active'",
          )
          .bind(matchedKeeper.item.id, now, candidate.id, this.userId)
          .run();

        await deleteMemoryEmbedding(this.db, this.userId, candidate.id);
        matchedKeeper.item = {
          ...matchedKeeper.item,
          mentionCount: mergedMentions,
          salience: mergedSalience,
          lastReinforcedAt: mergedReinforced,
          updatedAt: now,
        };
        deduped += 1;
      } else {
        kept.push({ item: candidate, norm: candNorm, tokens: candTokens });
        surviving.push(candidate);
      }
    }

    // 3. Prune heavily decayed, unreinforced auto-captured one-off episodes.
    const prunedIds = new Set<string>();
    for (const item of surviving) {
      if (item.kind !== 'episode') continue;
      if (item.source === 'explicit' || item.mentionCount > 1) continue;
      if (computeDecayScore(item, now) < 0.08) {
        const changed = await this.archiveItem(item.id);
        if (changed) {
          pruned += 1;
          prunedIds.add(item.id);
        }
      }
    }

    // 4. Clean up any orphaned embeddings whose items were expired, archived, or superseded.
    if (expired > 0 || deduped > 0 || pruned > 0) {
      await pruneOrphanedMemoryEmbeddings(this.db, this.userId).catch(() => 0);
    }

    // 5. Lazily migrate legacy embedding vectors (e.g. gemini-embedding-001 -> text-embedding-3-small)
    // in bounded batches so mixed-model users converge to one embedding space automatically.
    if (hasEmbeddingProvider(this.embeddings) && !this.embeddings?.embedFn) {
      const targetModel = this.embeddings?.openaiApiKey?.trim()
        ? DEFAULT_OPENAI_EMBEDDING_MODEL
        : DEFAULT_GEMINI_EMBEDDING_MODEL;
      const toMigrate = surviving
        .filter((item) => {
          if (prunedIds.has(item.id)) return false;
          const emb = embeddings.get(item.id);
          return Boolean(emb && emb.model !== targetModel);
        })
        .slice(0, 15);
      for (let i = 0; i < toMigrate.length; i += 5) {
        const chunk = toMigrate.slice(i, i + 5);
        const results = await Promise.all(
          chunk.map(async (item) => {
            const embedded = await embedText(item.text, this.embeddings, {
              taskType: 'RETRIEVAL_DOCUMENT',
              preferredModel: targetModel,
              timeoutMs: 1_500,
            });
            if (!embedded || embedded.model !== targetModel) return false;
            await upsertMemoryEmbedding(this.db, this.userId, item.id, embedded.model, embedded.vector, now).catch(
              () => {},
            );
            return true;
          }),
        );
        for (const ok of results) {
          if (ok) migratedEmbeddings += 1;
        }
      }
    }

    return { expired, deduped, pruned, ...(migratedEmbeddings > 0 ? { migratedEmbeddings } : {}) };
  }
}
