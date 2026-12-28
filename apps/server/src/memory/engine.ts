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
  upsertMemoryEmbedding,
  type EmbeddingConfig,
} from './embeddings.js';
import { buildPeopleContextSection } from './people.js';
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
const SEMANTIC_MATCH_THRESHOLD = 0.38;

const QUERY_STOPWORDS = new Set([
  // English
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'was', 'one', 'our',
  'out', 'has', 'his', 'how', 'its', 'may', 'now', 'see', 'way', 'who', 'did', 'get', 'got', 'let',
  'say', 'she', 'too', 'use', 'that', 'with', 'have', 'this', 'will', 'your', 'from', 'they', 'been',
  'what', 'when', 'where', 'which', 'about', 'would', 'there', 'their', 'could', 'other', 'just',
  'into', 'also', 'than', 'then', 'some', 'more', 'very', 'please', 'hey', 'eevee',
  // Spanish
  'que', 'los', 'las', 'una', 'uno', 'unos', 'unas', 'por', 'para', 'con', 'sin', 'del', 'como',
  'pero', 'mas', 'muy', 'este', 'esta', 'esto', 'esos', 'esas', 'sobre', 'donde', 'cuando', 'quien',
  'cual', 'hola', 'oye', 'dime', 'puedes',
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

  return `You are Eevee's lightweight background memory consolidator.
Your job is to lightly, conservatively maintain a helpful background memory of the user across devices — NOT to overfit, over-record, or turn casual remarks into rigid rules.

STRICT PRINCIPLES:
1. Default to NOOP (empty "operations": [], "profileSummary": null) for pure small talk, one-off factual questions with no personal info, or info already captured. HOWEVER, even inside a transient lookup (like asking for directions, weather, or nearby places), ALWAYS extract any durable personal fact the user reveals (e.g. where they live, neighborhood, city, workplace, family, preferences) — ignore the transient query itself and save the durable fact.
2. Maximum ${MAX_MUTATIONS_PER_SESSION} operations per session. Keep every note to ONE short, neutral, descriptive sentence.
3. Kinds:
   - "fact": durable personal context (name, location, job, people & relationships like family/co-founders/doctors, pets, devices, tools, key accounts).
   - "preference": stated likes/dislikes, favorite spots ("usual ramen place"), or communication/workflow preferences.
   - "habit": recurring routines or tendencies (ONLY use "habit" if the user explicitly describes a recurring routine or reinforces an existing pattern — never from a one-off event).
   - "thread": ongoing multi-day project, goal, or open loop / waiting-on item ("Waiting on Alex's reply about X", "Working on Fly.io deployment", default TTL 30 days).
   - "episode": notable recent event, completed action, or outcome worth recalling for the next couple weeks (default TTL 14 days).
4. Prefer REINFORCE over ADD when an existing memory already captures the same idea. Use UPDATE when a fact/preference clearly changed (superseding the old one). Use ARCHIVE when an old open loop ("thread") or episode is clearly resolved, finished, or no longer true.
5. Core Profile ("profileSummary"):
   - Return null UNLESS a key durable personal fact is learned/updated (such as home location/neighborhood/city, workplace, name, family) OR a pattern has been reinforced (mentions >= 2 or explicit user preference/fact).
   - When updating, make the SMALLEST light edit to the existing profile. Never rewrite from scratch unless empty.
   - Keep it under 1,100 characters total, organized loosely into short bullet lines (Context, Habits & Rhythms, Preferences, Current Threads).
   - Write as gentle descriptive awareness, NEVER as strict rules or commands ("Usually likes brief answers" — NOT "ALWAYS be brief").

EXISTING CORE PROFILE:
${existingProfile}

EXISTING ACTIVE MEMORIES:
${existingItemsBlock}

RECENT VOICE SESSION TRANSCRIPT:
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

    // Light deduplication: exact normalized match OR high semantic similarity (cosine >= 0.88).
    const normalized = normalizeForDedup(text);
    const recentActive = await this.listActiveItems({ kind, limit: 40 });
    const exactDuplicate = recentActive.find((item) => normalizeForDedup(item.text) === normalized);
    if (exactDuplicate) {
      return (await this.reinforceItem(exactDuplicate.id, { salienceDelta: 0.1 })) ?? exactDuplicate;
    }

    const embedded = hasEmbeddingProvider(this.embeddings)
      ? await embedText(text, this.embeddings)
      : null;

    if (embedded && recentActive.length > 0) {
      const existingVectors = await loadActiveMemoryEmbeddings(this.db, this.userId, 200);
      let bestMatch: { item: MemoryItem; sim: number } | null = null;
      for (const item of recentActive) {
        const vec = existingVectors.get(item.id);
        if (!vec || vec.model !== embedded.model) continue;
        const sim = cosineSimilarity(embedded.vector, vec.vector);
        if (sim >= SEMANTIC_DEDUP_THRESHOLD && (!bestMatch || sim > bestMatch.sim)) {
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
  }): Promise<MemoryItemHit[]> {
    const now = this.now();
    const limit = Math.min(Math.max(input.limit ?? 8, 1), 50);
    const candidateLimit = Math.min(limit * 3, 60);
    const ftsQuery = sanitizeFtsQuery(input.text);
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

    // Blend lexical BM25 + optional semantic cosine similarity + decay-weighted salience.
    const candidateMap = new Map<string, { item: MemoryItem; bm25Score?: number; semanticScore?: number }>();
    for (const row of rows) {
      const item = rowToItem(row);
      const bm25Score = row.rank !== undefined ? 1 / (1 + Math.abs(row.rank)) : 0.45;
      candidateMap.set(item.id, { item, bm25Score });
    }

    if (hasEmbeddingProvider(this.embeddings) && input.text.trim()) {
      const storedVecs = await loadActiveMemoryEmbeddings(this.db, this.userId, 250);
      if (storedVecs.size > 0) {
        let hasOpenAiVec = false;
        let hasGeminiVec = false;
        for (const v of storedVecs.values()) {
          if (v.model === DEFAULT_OPENAI_EMBEDDING_MODEL) hasOpenAiVec = true;
          else if (v.model === DEFAULT_GEMINI_EMBEDDING_MODEL) hasGeminiVec = true;
        }
        const preferredModel =
          !hasOpenAiVec && hasGeminiVec && this.embeddings?.geminiApiKey?.trim()
            ? DEFAULT_GEMINI_EMBEDDING_MODEL
            : undefined;
        const queryVec = await embedText(
          input.text,
          this.embeddings,
          preferredModel ? { preferredModel } : undefined,
        );
        if (queryVec) {
          const activeItems = await this.listActiveItems({ ...(input.kind ? { kind: input.kind } : {}), limit: 200 });
          for (const item of activeItems) {
            const stored = storedVecs.get(item.id);
            if (!stored || stored.model !== queryVec.model) continue;
            const sim = cosineSimilarity(queryVec.vector, stored.vector);
            const existing = candidateMap.get(item.id);
            if (existing) {
              existing.semanticScore = Math.max(0, sim);
            } else if (sim >= SEMANTIC_MATCH_THRESHOLD) {
              candidateMap.set(item.id, { item, semanticScore: sim });
            }
          }
        }
      }
    }

    const hits: MemoryItemHit[] = [];
    for (const entry of candidateMap.values()) {
      const decayScore = Math.min(1, computeDecayScore(entry.item, now));
      let score: number;
      if (entry.semanticScore !== undefined && entry.bm25Score !== undefined) {
        score = 0.45 * entry.semanticScore + 0.25 * entry.bm25Score + 0.3 * decayScore;
      } else if (entry.semanticScore !== undefined) {
        score = 0.65 * entry.semanticScore + 0.35 * decayScore;
      } else {
        score = 0.6 * (entry.bm25Score ?? 0.45) + 0.4 * decayScore;
      }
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
      const embedded = await embedText(text, this.embeddings);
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
    return archived;
  }

  /**
   * Loads the user's memory profile, active items, and optional query-relevant recall
   * in a single parallel round-trip (eliminating sequential getProfile + buildSessionMemoryContext calls).
   */
  async loadSessionMemorySeed(opts?: {
    maxRecentItems?: number;
    queryText?: string;
    maxRelevantItems?: number;
    maxOpenLoops?: number;
  }): Promise<{ enabled: boolean; context: string }> {
    const maxRelevantItems = Math.min(Math.max(opts?.maxRelevantItems ?? 4, 0), 8);
    const [profile, active, relevantHits, peopleSection] = await Promise.all([
      this.getProfile(),
      this.listActiveItems({ limit: 50 }).catch(() => [] as MemoryItem[]),
      opts?.queryText?.trim() && maxRelevantItems > 0
        ? this.searchItems({ text: opts.queryText.trim(), limit: maxRelevantItems }).catch(() => [] as MemoryItemHit[])
        : Promise.resolve([] as MemoryItemHit[]),
      buildPeopleContextSection(this.db, this.userId, 10).catch(() => ''),
    ]);
    if (!profile.enabled) return { enabled: false, context: '' };
    const context = this.formatSessionMemoryContext(profile, active, relevantHits, opts, peopleSection);
    return { enabled: true, context };
  }

  /**
   * Builds a compact, query-aware silent context block for session start or live turns.
   * Combines:
   * - Tier 1 Core Profile (Background awareness)
   * - Known People / Contacts (People you know)
   * - Active Open Loops (`thread` items: ongoing projects, waiting-on follow-ups)
   * - Query-Relevant memories (when `queryText` is provided, via hybrid semantic + FTS5 recall)
   * - Top decay-scored Recent notes
   */
  async buildSessionMemoryContext(opts?: {
    maxRecentItems?: number;
    queryText?: string;
    maxRelevantItems?: number;
    maxOpenLoops?: number;
    profile?: MemoryProfile;
  }): Promise<string> {
    if (opts?.profile) {
      if (!opts.profile.enabled) return '';
      const maxRelevantItems = Math.min(Math.max(opts.maxRelevantItems ?? 4, 0), 8);
      const [active, relevantHits, peopleSection] = await Promise.all([
        this.listActiveItems({ limit: 50 }),
        opts.queryText?.trim() && maxRelevantItems > 0
          ? this.searchItems({ text: opts.queryText.trim(), limit: maxRelevantItems }).catch(() => [] as MemoryItemHit[])
          : Promise.resolve([] as MemoryItemHit[]),
        buildPeopleContextSection(this.db, this.userId, 10).catch(() => ''),
      ]);
      return this.formatSessionMemoryContext(opts.profile, active, relevantHits, opts, peopleSection);
    }
    const seed = await this.loadSessionMemorySeed(opts);
    return seed.context;
  }

  private formatSessionMemoryContext(
    profile: MemoryProfile,
    active: MemoryItem[],
    relevantHits: MemoryItemHit[],
    opts?: {
      maxRecentItems?: number;
      maxRelevantItems?: number;
      maxOpenLoops?: number;
    },
    peopleSection = '',
  ): string {
    const now = this.now();
    const maxRecentItems = Math.min(Math.max(opts?.maxRecentItems ?? 5, 0), 12);
    const maxRelevantItems = Math.min(Math.max(opts?.maxRelevantItems ?? 4, 0), 8);
    const maxOpenLoops = Math.min(Math.max(opts?.maxOpenLoops ?? 4, 0), 8);
    const profileLower = profile.summary.toLowerCase();
    const seenIds = new Set<string>();

    const openLoops = active
      .filter((item) => item.kind === 'thread' && !profileLower.includes(item.text.toLowerCase()))
      .map((item) => ({ item, score: computeDecayScore(item, now) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, maxOpenLoops);
    for (const { item } of openLoops) seenIds.add(item.id);

    const relevant = relevantHits
      .filter(({ item }) => !seenIds.has(item.id) && !profileLower.includes(item.text.toLowerCase()))
      .slice(0, maxRelevantItems);
    for (const { item } of relevant) seenIds.add(item.id);

    const ranked = active
      .filter((item) => !seenIds.has(item.id) && !profileLower.includes(item.text.toLowerCase()))
      .map((item) => ({ item, score: computeDecayScore(item, now) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, maxRecentItems);

    if (
      !profile.summary.trim() &&
      !peopleSection.trim() &&
      openLoops.length === 0 &&
      relevant.length === 0 &&
      ranked.length === 0
    ) {
      return '';
    }

    const sections: string[] = [];
    if (profile.summary.trim()) {
      sections.push(`Background awareness:\n${profile.summary.trim()}`);
    }
    if (peopleSection.trim()) {
      sections.push(`People you know:\n${peopleSection.trim()}`);
    }
    if (openLoops.length > 0) {
      sections.push(`Open loops:\n${openLoops.map(({ item }) => `- [thread] ${item.text}`).join('\n')}`);
    }
    if (relevant.length > 0) {
      sections.push(
        `Relevant to right now:\n${relevant.map(({ item }) => `- [${item.kind}] ${item.text}`).join('\n')}`,
      );
    }
    if (ranked.length > 0) {
      const lines = ranked.map(({ item }) => `- [${item.kind}] ${item.text}`);
      sections.push(`Recent notes:\n${lines.join('\n')}`);
    }

    return `<eevee_memory>\n${sections.join('\n\n')}\n</eevee_memory>`;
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
   * Runs a lightweight background reflection pass on a completed voice/chat session.
   * Applies at most 3 conservative mutations and only refreshes the Core Profile
   * when warranted.
   */
  async ingestSession(input: {
    turns: SessionTranscriptTurn[];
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

    const activeItems = await this.listActiveItems({ limit: 25 });
    const prompt = buildConsolidationPrompt(profile, activeItems, cleanedTurns);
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

    const activeItems = await this.listActiveItems({ limit: 25 });
    const prompt = buildConsolidationPrompt(profile, activeItems, turns);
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

    // Keep memory clean in the background after consolidation (zero LLM cost).
    await this.runHygienePass().catch(() => {});

    return {
      skipped: false,
      applied,
      profileUpdated,
    };
  }

  /**
   * Zero-LLM deterministic self-correcting hygiene pass:
   * 1. Archives active items whose `expires_at` TTL has elapsed.
   * 2. Collapses near-duplicate active items (exact normalized text, high token Jaccard >= 0.72,
   *    or high embedding cosine >= 0.88 on the same kind), preserving combined mention counts.
   * 3. Archives heavily decayed, unreinforced auto-captured one-off episodes.
   */
  async runHygienePass(): Promise<{ expired: number; deduped: number; pruned: number }> {
    const now = this.now();
    let expired = 0;
    let deduped = 0;
    let pruned = 0;

    // 1. Archive expired TTL items and remove their embeddings.
    const expiredRows = await this.db
      .prepare(
        "select id from memory_items where user_id = ? and status = 'active' and expires_at is not null and expires_at <= ?",
      )
      .bind(this.userId, now)
      .all<{ id: string }>();

    for (const row of expiredRows.results ?? []) {
      const changed = await this.archiveItem(row.id);
      if (changed) expired += 1;
    }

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
    for (const item of surviving) {
      if (item.kind !== 'episode') continue;
      if (item.source === 'explicit' || item.mentionCount > 1) continue;
      if (computeDecayScore(item, now) < 0.08) {
        const changed = await this.archiveItem(item.id);
        if (changed) pruned += 1;
      }
    }

    return { expired, deduped, pruned };
  }
}
