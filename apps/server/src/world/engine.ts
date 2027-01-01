/**
 * Shared global world-awareness engine for Eevee (v2).
 *
 * Inverted, ultra-efficient pipeline:
 * 1. Global Ingest ($0 zero-auth JSON + pre-clustered Google News RSS + HN velocity + statuspages)
 *    -> Cluster & Corroborate (1 primary source OR >=2 outlets OR pre-clustered Google News / HN >=300)
 *    -> Deterministic $0-LLM extraction for structured primary feeds (HIBP, CISA KEV, NWS, statuspages)
 *    -> Single global `gpt-6-luna` extraction for unstructured news clusters
 * 2. D1 Inverted Index Match (`user_world_stakes`) excluding hard-muted (`tier = -1`) stakes
 *    + 72-hour Day-2 lexical duplicate suppression
 * 3. Per-user Batched Decisions Gate (`gpt-6-luna` `/v1/decisions` with >=1,024-token shared
 *    few-shot rubric prefix via `prompt_cache_key` to hit $0.01/1M cached input, $0 output)
 * 4. Three-speed delivery + Overnight Local-Hour Taste Guard + Shared Tier 1 Drafts:
 *    - `push_now`: high-consequence, time-sensitive hits (non-emergencies held overnight into morning pulse)
 *    - `fold_into_pulse`: medium-urgency updates folded into morning/evening ambient pulse
 *    - `passive_context`: background awareness injected silently into chat turns (72h TTL)
 *    - `drop`: filtered out completely
 *
 * Pure module (zero `cloudflare:workers` imports) so Workers and Node unit tests share exact logic.
 */

import {
  EEVEE_CHARACTER,
  EEVEE_CORE_STYLE_RULES,
  EEVEE_TEXTING_RULES,
  LIVE_INTERACTIONS_API_BASE,
  stripChatMarkdown,
} from '@eevee/shared';
import { CACHE_CONTROL_OFF, isGemini4Model, LIGHT_CHAT_MODEL, LIGHT_UTILITY_MODEL } from '../chat/constants.js';
import { runExaLiteSearch } from '../chat/search-quota.js';
import { loadUserLocation } from '../context/ambient.js';
import { embedText, hasEmbeddingProvider } from '../memory/embeddings.js';
import { runOpenAiLunaCompletion } from '../openai/responses-chat.js';
import { runGeminiDecision, runOpenAiDecision, type DecisionQuestionSpec } from '../proactive/decision-model.js';
import { getLocalHour } from '../proactive/engine.js';
import { extractGeminiUsage, logLlmUsage, type GeminiUsageMetadata } from '../telemetry/llm-usage.js';
import {
  DEFAULT_WORLD_FEEDS,
  extractUnambiguousEntitiesFromText,
  fetchWorldFeed,
  normalizeEntityKey,
} from './feeds.js';
import { decayIgnoredWorldAlerts, syncUserWorldStakes } from './stakes.js';
import {
  countRecentUserWorldPushes,
  ensureWorldAwarenessTables,
  findCandidateStakesForEvent,
  findSimilarClusterByVector,
  getFeedCursor,
  hasRecentEntityWorldPush,
  hasUserReceivedWorldEvent,
  listPendingFanOutWorldEvents,
  listRecentUserEntityEventTitles,
  listRecentWorldEvents,
  listStaleStakeSyncUserIds,
  markWorldEventFannedOut,
  pruneExpiredWorldRows,
  recordUserWorldDelivery,
  saveFeedCursor,
  upsertWorldEvent,
} from './store.js';
import {
  WORLD_CONSEQUENCE_MIN_SCORE,
  WORLD_ENTITY_COOLDOWN_MS,
  WORLD_EVENT_RETENTION_MS,
  WORLD_HIGH_CONSEQUENCE_TYPES,
  WORLD_MAX_WEEKLY_PUSHES,
  WORLD_PASSIVE_TTL_MS,
  WORLD_PUSH_DIRECT_THRESHOLD,
  WORLD_PUSH_SIGNAL_THRESHOLD,
  type CanonicalWorldEntity,
  type RawWorldFeedItem,
  type UserWorldStake,
  type WorldDeliveryMode,
  type WorldEntityType,
  type WorldEventRecord,
  type WorldEventType,
  type WorldFanOutSummary,
  type WorldFeedDefinition,
  type WorldIngestSummary,
  type WorldPulseRunSummary,
} from './types.js';

const CLUSTER_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'was', 'were',
  'are', 'not', 'but', 'about', 'into', 'just', 'after', 'before', 'over', 'under',
  'says', 'said', 'report', 'reports', 'new', 'update', 'updates', 'breaking', 'now',
  'today', 'some', 'more', 'most', 'your', 'their', 'they', 'its', 'who', 'what', 'how',
]);

const VALID_EVENT_TYPES = new Set<WorldEventType>([
  'breach',
  'outage',
  'recall',
  'pricing_tos_shock',
  'local_emergency',
  'travel_disruption',
  'major_launch',
  'corporate_material',
  'general_news',
]);

const VALID_ENTITY_TYPES = new Set<WorldEntityType>(['org', 'product', 'place', 'topic']);

const MAX_NEW_EVENTS_PER_INGEST = 16;
const MAX_FANOUT_EVENTS_PER_RUN = 12;
const MAX_USERS_PER_EVENT_FANOUT = 200;
const MAX_EVENTS_PER_DECISION_BATCH = 6;
const FEED_BACKOFF_BASE_MS = 30 * 60_000;
const WEEK_MS = 7 * 24 * 60 * 60_000;
const STALE_SYNC_INTERVAL_MS = 24 * 60 * 60_000;
const DAY2_DEDUP_WINDOW_MS = 72 * 60 * 60_000;

export const WORLD_DECISION_PROMPT_CACHE_KEY = 'eevee-world-gate-rubric-v2';

/**
 * Shared >=1,024-token calibration rubric + few-shot examples placed at the start of every
 * `/v1/decisions` request so OpenAI's $0.01/1M cached-input tier stays warm across ALL users
 * and ALL events (10x cheaper than uncached $0.10/1M while sharply reducing false positives).
 */
export const WORLD_DECISION_SHARED_RUBRIC_PREFIX = `EEVEE WORLD-AWARENESS NOTIFICATION CALIBRATION RUBRIC (v2)

ROLE AND OBJECTIVE
You are the strict precision gate for Eevee, a personal AI assistant that texts the user like a sharp, thoughtful coworker-friend. Your job is to evaluate a batch of corroborated real-world events matched against ONE user's typed Stakes Graph and decide, for each candidate event, whether it truly affects this user and which delivery speed is appropriate:
1. push_now — Interrupt the user immediately with a short 1-2 line chat message + phone notification.
2. fold_into_pulse — Do NOT interrupt mid-day; queue for Eevee's next morning or evening ambient pulse if still relevant.
3. passive_context — Do NOT notify at all; keep silently in Eevee's 72-hour background chat context so if the user brings up the topic, Eevee already knows.
4. drop — Discard completely (irrelevant, wrong topic, entity collision, commentary/punditry, rumor, or already discussed in recent chat).

CORE DESIGN PRINCIPLE: HIGH SIGNAL, ZERO NEWSLETTER SPAM
Sending ONE annoying irrelevant notification destroys trust far faster than missing ten mildly interesting tech headlines. When in doubt between push_now and fold_into_pulse, choose fold_into_pulse. When in doubt between fold_into_pulse and passive_context, choose passive_context. When in doubt between passive_context and drop, choose drop.

STAKE TIERS AND HOW THEY INTERACT WITH EVENT TYPES
- Tier 1 (Direct Exposure): The user directly holds an account, connected MCP integration, Vault login/API key, current city/region, or confirmed upcoming travel destination.
  - Eligible for push_now:
    * Confirmed data breach, credential exposure, or unintended user-data sharing at a service they directly use (e.g. Anthropic/Claude, GitHub, Stripe, 1Password, bank, airline).
    * Active major service outage affecting a tool they actively rely on for work (e.g. GitHub Actions/API down, Cloudflare widespread 5xx, Stripe checkout down, Claude/OpenAI API down).
    * Severe local safety/weather emergency or major transit/airport disruption in their current city or an upcoming trip destination.
    * Sudden product recall or immediate shutdown / breaking pricing shock requiring fast action.
  - Better as fold_into_pulse:
    * Pricing or Terms of Service changes taking effect weeks or months from now.
    * Major new product/model launches or acquisitions by a Tier 1 vendor that do not require immediate action.
    * Minor degraded performance or incidents that are already mostly mitigated.
  - Better as passive_context:
    * Notable corporate news, executive changes, or feature launches at a Tier 1 company that are good background knowledge if the user mentions the tool later.
- Tier 2 (Active Reinforced Stake): A company, competitor, framework, client, or project the user has discussed multiple times in active memory threads or explicit watches (NOT a single passing mention).
  - Eligible for push_now ONLY for extreme, time-sensitive material shocks (consequence >= 0.85: breach, acquisition/shutdown shock, critical actively exploited vulnerability affecting their stack).
  - Usually fold_into_pulse or passive_context for launches, funding rounds, lawsuits, or strategic shifts.
- Entity Disambiguation & Wrong-Topic Rejection (CRITICAL):
  - Reject homonym/context collisions immediately (e.g., "Apple" fruit/pie vs Apple Inc.; "Linear" algebra vs Linear app; "Slack" demand vs Slack software; "Mercury" planet/thermometer vs Mercury bank; "Meta" analysis vs Meta Platforms; "Stripe" fabric vs Stripe payments; "Delta" river/math vs Delta Air Lines).
  - Reject political hot takes, op-eds, culture-war commentary, speculative rumors ("may", "reportedly considering", "analysts expect"), minor patch releases, routine quarterly earnings beats/misses (unless the user has an explicit investment/employer stake), and listicles.
  - Reject anything already discussed by the user or Eevee in the Recent Chat excerpt below.

CALIBRATION EXAMPLES (FEW-SHOT ANCHORS)

Example 1 — CLEAR push_now (directly_affects=0.95, high_signal=0.95, mode=push_now)
Event: [breach] "Anthropic says it shared some Claude users' data by mistake" (corroborated by 2+ outlets)
Stake: Tier 1 — Saved Anthropic / Claude account in Vault.
Why: Direct user account + real privacy/security consequence requiring checking whether their account was impacted.

Example 2 — CLEAR push_now (directly_affects=0.90, high_signal=0.92, mode=push_now)
Event: [outage] "GitHub Status: Major outage affecting Git Actions and Pull Requests" (primary statuspage)
Stake: Tier 1 — Connected GitHub MCP.
Why: Active disruption to a primary work tool right now.

Example 3 — CLEAR push_now (directly_affects=0.92, high_signal=0.94, mode=push_now)
Event: [local_emergency] "NWS Severe Alert: Flash Flood Warning for Austin, TX" (primary NWS alert)
Stake: Tier 1 — Upcoming trip: Flying to Austin on Friday.
Why: Concrete safety and travel impact tied directly to confirmed travel city.

Example 4 — fold_into_pulse (directly_affects=0.80, high_signal=0.82, mode=fold_into_pulse)
Event: [pricing_tos_shock] "Stripe announces updated international card fee schedule taking effect in 60 days"
Stake: Tier 1 — Connected Stripe account.
Why: Real material impact, but 60 days away — zero reason to buzz their phone mid-afternoon; mention calmly in morning/evening pulse.

Example 5 — fold_into_pulse (directly_affects=0.74, high_signal=0.80, mode=fold_into_pulse)
Event: [major_launch] "Cloudflare launches new D1 read replicas and Workers Builds tier"
Stake: Tier 2 — Active memory: migrating backend services on Cloudflare Workers and D1.
Why: Relevant to an active technical thread, not an emergency.

Example 6 — passive_context (directly_affects=0.62, high_signal=0.75, mode=passive_context)
Event: [corporate_material] "Vercel hires new CFO ahead of potential IPO next year"
Stake: Tier 1 — Saved Vercel account in Vault.
Why: Interesting company news, zero action required; keep quietly in background chat memory in case they discuss Vercel.

Example 7 — CLEAR drop (directly_affects=0.10, high_signal=0.25, mode=drop)
Event: [general_news] "Opinion: Why AI coding assistants might change hiring over the next decade"
Stake: Tier 1 — Saved Anthropic account in Vault.
Why: Punditry/commentary with no concrete event or user action.

Example 8 — CLEAR drop (directly_affects=0.05, high_signal=0.15, mode=drop)
Event: [corporate_material] "Rumor: Next iPhone could come in a slightly darker shade of blue"
Stake: Tier 1 — Signed in with Apple.
Why: Unverified hardware rumor, trivial consumer chatter.

Example 9 — CLEAR drop (directly_affects=0.15, high_signal=0.85, mode=drop)
Event: [breach] "Anthropic says it shared some Claude users' data by mistake"
Recent Chat: User: "Did you see that Anthropic data bug?" / Eevee: "Yeah, they confirmed a config bug exposed some chats."
Why: Already discussed in recent chat — never repeat what the user already knows!

Example 10 — CLEAR drop (directly_affects=0.05, high_signal=0.40, mode=drop)
Event: [outage] "GitHub Status: Scheduled maintenance completed and resolved"
Stake: Tier 1 — Connected GitHub MCP.
Why: Already resolved routine maintenance; no impact now.

EVALUATION FORMAT
Below this rubric you will receive the user's recent chat context and 1 to 6 candidate (event + matched stake) pairs indexed #0, #1, etc. Evaluate each candidate independently using the numbered predicate/choice questions.`;

export interface WorldEngineModelConfig {
  openaiApiKey?: string;
  geminiApiKey?: string;
  exaApiKey?: string;
  fetchImpl?: typeof fetch;
  /** Optional custom extractor hook for deterministic tests. */
  extractEvent?: (cluster: RawStoryCluster) => Promise<ExtractedWorldEvent | null>;
  /** Optional custom decision hook for deterministic tests. */
  decideUserDelivery?: (input: {
    event: WorldEventRecord;
    stake: UserWorldStake;
    matchedEntity: CanonicalWorldEntity;
    recentChatSummary: string;
  }) => Promise<WorldUserDecision | null>;
  /** Optional custom draft hook for deterministic tests. */
  draftUserMessage?: (input: {
    event: WorldEventRecord;
    stake: UserWorldStake;
    extraVerification?: string;
  }) => Promise<string | null>;
}

export interface RawStoryCluster {
  clusterKey: string;
  items: RawWorldFeedItem[];
  sourceNames: string[];
  isPrimarySource: boolean;
  entities: CanonicalWorldEntity[];
  latestPublishedAt: number;
}

export interface ExtractedWorldEvent {
  eventType: WorldEventType;
  title: string;
  summary: string;
  consequenceScore: number;
  entities: CanonicalWorldEntity[];
}

export interface WorldUserDecision {
  directlyAffectsUser: number;
  highSignalFact: number;
  recommendedMode: WorldDeliveryMode;
  needsVerification?: boolean;
}

export interface DeliverWorldPushPayload {
  userId: string;
  eventId: string;
  clusterKey: string;
  category: string;
  urgency: 'critical' | 'timely' | 'fyi';
  title: string;
  text: string;
  sourceUrl: string;
}

function tokenizeHeadline(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !CLUSTER_STOP_WORDS.has(w));
}

export function headlineTokenJaccard(a: string, b: string): number {
  const toksA = tokenizeHeadline(a);
  const toksB = tokenizeHeadline(b);
  if (toksA.length === 0 || toksB.length === 0) return 0;
  const setA = new Set(toksA);
  const setB = new Set(toksB);
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

function buildStableClusterKey(title: string, entities: CanonicalWorldEntity[], publishedAt: number): string {
  const dayBucket = new Date(publishedAt).toISOString().slice(0, 10);
  const entPart = entities
    .map((e) => `${e.type}:${normalizeEntityKey(e.key)}`)
    .sort()
    .slice(0, 2)
    .join('+');
  const topTokens = [...new Set(tokenizeHeadline(title))].slice(0, 5).join('_');
  return `${dayBucket}|${entPart || 'world'}|${topTokens || normalizeEntityKey(title).slice(0, 32)}`;
}

/**
 * Clusters raw feed items from multiple sources into canonical stories ($0 LLM).
 * Preserves structured `fixedEntity` and `extraEntities` (e.g. HIBP domains, NWS cities).
 */
export function clusterRawWorldItems(items: ReadonlyArray<RawWorldFeedItem>): RawStoryCluster[] {
  const clusters: Array<{
    items: RawWorldFeedItem[];
    leadTitle: string;
    entityKeys: Set<string>;
    entities: Map<string, CanonicalWorldEntity>;
    sources: Set<string>;
    isPrimarySource: boolean;
    latestPublishedAt: number;
  }> = [];

  for (const item of items) {
    const extracted = extractUnambiguousEntitiesFromText(`${item.title} ${item.summary}`);
    if (item.extraEntities?.length) extracted.unshift(...item.extraEntities);
    if (item.fixedEntity) extracted.unshift(item.fixedEntity);
    const itemEntityKeys = new Set(extracted.map((e) => `${e.type}:${normalizeEntityKey(e.key)}`));

    let matchedCluster: (typeof clusters)[number] | null = null;
    for (const c of clusters) {
      let sharedEntity = false;
      for (const ek of itemEntityKeys) {
        if (c.entityKeys.has(ek)) {
          sharedEntity = true;
          break;
        }
      }
      const jaccard = headlineTokenJaccard(item.title, c.leadTitle);
      const within48h = Math.abs(item.publishedAt - c.latestPublishedAt) <= 48 * 60 * 60_000;
      if (within48h && (jaccard >= 0.45 || (sharedEntity && jaccard >= 0.22))) {
        matchedCluster = c;
        break;
      }
    }

    if (matchedCluster) {
      matchedCluster.items.push(item);
      matchedCluster.sources.add(item.feedName);
      if (item.isPrimarySource) matchedCluster.isPrimarySource = true;
      matchedCluster.latestPublishedAt = Math.max(matchedCluster.latestPublishedAt, item.publishedAt);
      for (const e of extracted) {
        const k = `${e.type}:${normalizeEntityKey(e.key)}`;
        matchedCluster.entityKeys.add(k);
        if (!matchedCluster.entities.has(k)) matchedCluster.entities.set(k, e);
      }
    } else {
      const entityMap = new Map<string, CanonicalWorldEntity>();
      for (const e of extracted) {
        entityMap.set(`${e.type}:${normalizeEntityKey(e.key)}`, e);
      }
      clusters.push({
        items: [item],
        leadTitle: item.title,
        entityKeys: itemEntityKeys,
        entities: entityMap,
        sources: new Set([item.feedName]),
        isPrimarySource: item.isPrimarySource,
        latestPublishedAt: item.publishedAt,
      });
    }
  }

  return clusters.map((c) => {
    const entities = [...c.entities.values()];
    const lead = c.items[0]!;
    return {
      clusterKey: buildStableClusterKey(lead.title, entities, c.latestPublishedAt),
      items: c.items,
      sourceNames: [...c.sources],
      isPrimarySource: c.isPrimarySource,
      entities,
      latestPublishedAt: c.latestPublishedAt,
    };
  });
}

/**
 * Global corroboration gate ($0 LLM):
 * - Authoritative primary source (statuspages, HIBP, CISA KEV, NWS, GDACS) -> passes.
 * - >= 2 independent publishers covering the same cluster -> passes.
 * - Pre-clustered Google News RSS topic query OR high-velocity HN story (>=300 pts) -> passes.
 * - Single-outlet raw RSS blog/rumor -> rejected!
 */
export function isCorroboratedCluster(cluster: RawStoryCluster): boolean {
  if (cluster.isPrimarySource) return true;
  if (cluster.sourceNames.length >= 2) return true;
  if (cluster.items.some((i) => i.feedKind === 'google_news_rss')) return true;
  if (cluster.items.some((i) => i.feedKind === 'hn_top' && (i.velocityScore ?? 0) >= 300)) return true;
  return false;
}

/**
 * Deterministic $0-LLM structured extraction for authoritative primary feeds
 * (official statuspages, HIBP breaches, CISA KEV, NWS extreme/severe alerts, GDACS).
 */
export function tryDeterministicPrimaryExtract(cluster: RawStoryCluster): ExtractedWorldEvent | null {
  const lead = cluster.items[0];
  if (!lead || !cluster.isPrimarySource) return null;

  if (lead.feedKind === 'hibp_breaches') {
    return {
      eventType: 'breach',
      title: lead.title,
      summary: (lead.summary || lead.title).slice(0, 320),
      consequenceScore: 0.92,
      entities: cluster.entities,
    };
  }

  if (lead.feedKind === 'nws_alerts') {
    return {
      eventType: 'local_emergency',
      title: lead.title,
      summary: (lead.summary || lead.title).slice(0, 320),
      consequenceScore: 0.9,
      entities: cluster.entities,
    };
  }

  if (lead.feedKind === 'statuspage') {
    const combined = `${lead.title} ${lead.summary}`;
    const isResolvedOnly =
      /\b(resolved|completed|postmortem|scheduled maintenance)\b/i.test(combined) &&
      !/\b(investigating|identified|major outage|elevated error|disruption|degraded)\b/i.test(lead.title);
    if (isResolvedOnly) {
      return {
        eventType: 'general_news',
        title: lead.title,
        summary: lead.summary || lead.title,
        consequenceScore: 0.2,
        entities: cluster.entities,
      };
    }
    const isMajor = /\b(major|critical|outage|down|elevated error|unavailable|disruption|incident)\b/i.test(combined);
    return {
      eventType: 'outage',
      title: lead.title,
      summary: (lead.summary || lead.title).slice(0, 320),
      consequenceScore: isMajor ? 0.85 : 0.72,
      entities: cluster.entities,
    };
  }

  if (lead.feedKind === 'cisa_kev') {
    return {
      eventType: 'breach',
      title: lead.title,
      summary: (lead.summary || lead.title).slice(0, 320),
      consequenceScore: 0.82,
      entities: cluster.entities,
    };
  }

  if (lead.feedKind === 'disaster_alert') {
    const isRedOrOrange = /\b(red|orange|earthquake|hurricane|cyclone|tsunami|flood|eruption)\b/i.test(
      `${lead.title} ${lead.summary}`,
    );
    return {
      eventType: 'local_emergency',
      title: lead.title,
      summary: (lead.summary || lead.title).slice(0, 320),
      consequenceScore: isRedOrOrange ? 0.88 : 0.45,
      entities: cluster.entities,
    };
  }

  return null;
}

function parseJsonLoose<T>(raw: string): T | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    return null;
  }
}

async function extractEventWithLlm(
  cluster: RawStoryCluster,
  modelConfig: WorldEngineModelConfig,
): Promise<ExtractedWorldEvent | null> {
  if (modelConfig.extractEvent) {
    return modelConfig.extractEvent(cluster);
  }

  const deterministic = tryDeterministicPrimaryExtract(cluster);
  if (deterministic) return deterministic;

  const lead = cluster.items[0]!;
  if (!modelConfig.openaiApiKey) {
    const text = `${lead.title} ${lead.summary}`;
    const isBreach = /\b(data breach|breach|leaked|shared .* data|exposed .* users|hacked|ransomware|zero-day)\b/i.test(text);
    const isOutage = /\b(outage|down for users|service disruption|offline)\b/i.test(text);
    const isRecall = /\b(recall|recalled|safety warning)\b/i.test(text);
    const isPricing = /\b(price hike|pricing change|terms of service|shutting down|sunsetting|discontinuing)\b/i.test(text);
    const eventType: WorldEventType = isBreach
      ? 'breach'
      : isOutage
        ? 'outage'
        : isRecall
          ? 'recall'
          : isPricing
            ? 'pricing_tos_shock'
            : 'general_news';
    return {
      eventType,
      title: lead.title,
      summary: (lead.summary || lead.title).slice(0, 280),
      consequenceScore: eventType === 'general_news' ? 0.4 : 0.82,
      entities: cluster.entities,
    };
  }

  const sourceBlock = cluster.items
    .slice(0, 4)
    .map((it) => `- [${it.feedName}] ${it.title}${it.summary ? `: ${it.summary.slice(0, 240)}` : ''}`)
    .join('\n');

  const raw = await runOpenAiLunaCompletion({
    apiKey: modelConfig.openaiApiKey,
    model: LIGHT_CHAT_MODEL,
    reasoningEffort: 'none',
    feature: 'world_extract',
    maxOutputTokens: 320,
    ...(modelConfig.fetchImpl ? { fetchImpl: modelConfig.fetchImpl } : {}),
    systemInstruction: [
      'You extract structured, factual world events for a high-precision personal assistant.',
      'Return ONLY compact JSON matching:',
      '{"eventType":"breach|outage|recall|pricing_tos_shock|local_emergency|travel_disruption|major_launch|corporate_material|general_news","title":"short factual title","summary":"1 concise factual sentence","consequenceScore":0.0,"entities":[{"type":"org|product|place|topic","key":"canonical_snake_case","label":"Display Name"}]}',
      'Scoring rubric for consequenceScore (0..1):',
      '- 0.85..1.0: Data breach/leak affecting real users, major outage, product recall, severe local safety/travel disruption, sudden pricing/shutdown shock.',
      '- 0.65..0.84: Major acquisition, regulatory ruling, major platform release/deprecation affecting developers or customers.',
      '- 0.0..0.64: Commentary, punditry, rumors, minor feature tweaks, celebrity/sports gossip, routine PR.',
      'Disambiguate entities strictly by context (e.g. "Apple pie" is NOT org:apple). Limit entities to max 4 directly affected entities.',
    ].join('\n'),
    prompt: `Corroborated story (${cluster.sourceNames.join(', ')}):\n${sourceBlock}`,
  }).catch(() => null);

  if (!raw) return null;
  const parsed = parseJsonLoose<{
    eventType?: string;
    title?: string;
    summary?: string;
    consequenceScore?: number;
    entities?: Array<{ type?: string; key?: string; label?: string }>;
  }>(raw);
  if (!parsed) return null;

  const eventType: WorldEventType = VALID_EVENT_TYPES.has(parsed.eventType as WorldEventType)
    ? (parsed.eventType as WorldEventType)
    : 'general_news';
  const consequenceScore =
    typeof parsed.consequenceScore === 'number' && Number.isFinite(parsed.consequenceScore)
      ? Math.max(0, Math.min(1, parsed.consequenceScore))
      : 0;

  const entityMap = new Map<string, CanonicalWorldEntity>();
  for (const e of cluster.entities) {
    entityMap.set(`${e.type}:${normalizeEntityKey(e.key)}`, e);
  }
  for (const rawEnt of Array.isArray(parsed.entities) ? parsed.entities.slice(0, 6) : []) {
    const type = VALID_ENTITY_TYPES.has(rawEnt?.type as WorldEntityType)
      ? (rawEnt.type as WorldEntityType)
      : 'org';
    const key = typeof rawEnt?.key === 'string' ? normalizeEntityKey(rawEnt.key) : '';
    if (!key || key.length < 2) continue;
    const label = typeof rawEnt?.label === 'string' && rawEnt.label.trim() ? rawEnt.label.trim() : key;
    entityMap.set(`${type}:${key}`, { type, key, label });
  }

  return {
    eventType,
    title: (typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : lead.title).slice(0, 200),
    summary: (typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : lead.summary || lead.title).slice(0, 360),
    consequenceScore,
    entities: [...entityMap.values()].slice(0, 6),
  };
}

/**
 * Step 1: Global shared ingestion. Polls due feeds with ETag/Last-Modified caching,
 * clusters & corroborates stories, extracts structured events once globally, and stores
 * only high-consequence events (`consequenceScore >= 0.65`) in D1.
 */
export async function ingestGlobalWorldEvents(input: {
  db: D1Database;
  feeds?: ReadonlyArray<WorldFeedDefinition>;
  preFetchedItems?: ReadonlyArray<RawWorldFeedItem>;
  modelConfig?: WorldEngineModelConfig;
  forceAllFeeds?: boolean;
  nowMs?: number;
}): Promise<WorldIngestSummary> {
  const now = input.nowMs ?? Date.now();
  const modelConfig = input.modelConfig ?? {};
  await ensureWorldAwarenessTables(input.db);
  await pruneExpiredWorldRows(input.db, now).catch(() => {});

  const summary: WorldIngestSummary = {
    feedsChecked: 0,
    feedsSkipped: 0,
    rawItems: 0,
    clustersEvaluated: 0,
    corroborated: 0,
    eventsSaved: 0,
    errors: [],
  };

  const freshItems: RawWorldFeedItem[] = [...(input.preFetchedItems ?? [])];

  if (!input.preFetchedItems) {
    const feeds = input.feeds ?? DEFAULT_WORLD_FEEDS;
    const dueFeeds: Array<{ feed: WorldFeedDefinition; cursor: Awaited<ReturnType<typeof getFeedCursor>> }> = [];

    for (const feed of feeds) {
      const cursor = await getFeedCursor(input.db, feed.id);
      if (!input.forceAllFeeds && cursor) {
        if (cursor.backoffUntil && cursor.backoffUntil > now) {
          summary.feedsSkipped += 1;
          continue;
        }
        const minIntervalMs = feed.pollIntervalMinutes * 60_000;
        if (now - cursor.lastPolledAt < minIntervalMs) {
          summary.feedsSkipped += 1;
          continue;
        }
      }
      dueFeeds.push({ feed, cursor });
    }

    const BATCH_SIZE = 5;
    for (let i = 0; i < dueFeeds.length; i += BATCH_SIZE) {
      const batch = dueFeeds.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async ({ feed, cursor }) => {
          summary.feedsChecked += 1;
          const res = await fetchWorldFeed(feed, {
            etag: cursor?.etag ?? null,
            lastModified: cursor?.lastModified ?? null,
            nowMs: now,
            ...(modelConfig.fetchImpl ? { fetchImpl: modelConfig.fetchImpl } : {}),
          });
          const seenSet = new Set(cursor?.seenGuids ?? []);
          if (!res.ok) {
            const failures = (cursor?.failureCount ?? 0) + 1;
            const backoffMs = Math.min(6 * 60 * 60_000, FEED_BACKOFF_BASE_MS * Math.pow(2, failures - 1));
            summary.errors.push(`${feed.id}: ${res.error ?? 'fetch failed'}`);
            await saveFeedCursor(input.db, {
              feedId: feed.id,
              etag: res.etag,
              lastModified: res.lastModified,
              lastPolledAt: now,
              seenGuids: [...seenSet],
              failureCount: failures,
              backoffUntil: now + backoffMs,
            });
            return;
          }

          const newGuids: string[] = [];
          const staleCutoff = now - 72 * 60 * 60_000;
          for (const item of res.items) {
            if (seenSet.has(item.guid)) continue;
            seenSet.add(item.guid);
            newGuids.push(item.guid);
            if (item.publishedAt >= staleCutoff) {
              freshItems.push(item);
            }
          }

          await saveFeedCursor(input.db, {
            feedId: feed.id,
            etag: res.etag,
            lastModified: res.lastModified,
            lastPolledAt: now,
            seenGuids: [...(cursor?.seenGuids ?? []), ...newGuids].slice(-120),
            failureCount: 0,
            backoffUntil: null,
          });
        }),
      );
    }
  }

  summary.rawItems = freshItems.length;
  if (freshItems.length === 0) return summary;

  const clusters = clusterRawWorldItems(freshItems);
  summary.clustersEvaluated = clusters.length;

  const recentEvents = await listRecentWorldEvents(input.db, now - DAY2_DEDUP_WINDOW_MS, 80);
  const embeddingConfig = {
    ...(modelConfig.geminiApiKey ? { geminiApiKey: modelConfig.geminiApiKey } : {}),
    ...(modelConfig.openaiApiKey ? { openaiApiKey: modelConfig.openaiApiKey } : {}),
    ...(modelConfig.fetchImpl ? { fetchImpl: modelConfig.fetchImpl } : {}),
  };
  const canEmbed = hasEmbeddingProvider(embeddingConfig);

  let savedCount = 0;
  for (const cluster of clusters) {
    if (savedCount >= MAX_NEW_EVENTS_PER_INGEST) break;
    if (!isCorroboratedCluster(cluster)) continue;
    summary.corroborated += 1;

    const extracted = await extractEventWithLlm(cluster, modelConfig);
    if (!extracted) continue;
    if (extracted.eventType === 'general_news' || extracted.consequenceScore < WORLD_CONSEQUENCE_MIN_SCORE) {
      continue;
    }
    if (extracted.entities.length === 0) continue;

    let vector: number[] | null = null;
    if (canEmbed) {
      const emb = await embedText(`${extracted.title}. ${extracted.summary}`, embeddingConfig, {
        taskType: 'RETRIEVAL_DOCUMENT',
      }).catch(() => null);
      if (emb?.vector) vector = emb.vector;
    }

    // Semantic + lexical 72h deduplication across publishers & day-2 follow-ups.
    let clusterKey = cluster.clusterKey;
    if (vector) {
      const semanticDup = findSimilarClusterByVector(vector, recentEvents, 0.82);
      if (semanticDup) {
        clusterKey = semanticDup.clusterKey;
      }
    }
    if (clusterKey === cluster.clusterKey) {
      const lexicalDup = recentEvents.find(
        (re) =>
          re.entities.some((reEnt) =>
            extracted.entities.some((exEnt) => exEnt.key === reEnt.key),
          ) && headlineTokenJaccard(re.title, extracted.title) >= 0.48,
      );
      if (lexicalDup) {
        clusterKey = lexicalDup.clusterKey;
      }
    }

    const lead = cluster.items[0]!;
    const event: WorldEventRecord = {
      id: `we_${crypto.randomUUID()}`,
      clusterKey,
      eventType: extracted.eventType,
      title: extracted.title,
      summary: extracted.summary,
      sourceUrl: lead.url,
      sourceNames: cluster.sourceNames,
      sourceCount: cluster.sourceNames.length,
      isPrimarySource: cluster.isPrimarySource,
      consequenceScore: extracted.consequenceScore,
      entities: extracted.entities,
      vector,
      publishedAt: cluster.latestPublishedAt,
      fannedOutAt: null,
      createdAt: now,
      expiresAt: now + WORLD_EVENT_RETENTION_MS,
    };

    const res = await upsertWorldEvent(input.db, event);
    if (res.inserted) {
      savedCount += 1;
      summary.eventsSaved += 1;
      recentEvents.unshift(event);
    }
  }

  return summary;
}

export interface BatchedUserCandidate {
  event: WorldEventRecord;
  stake: UserWorldStake;
  matchedEntity: CanonicalWorldEntity;
}

/**
 * Evaluates up to 6 matched world events for ONE user in a single `/v1/decisions` forward pass.
 *
 * Uses `WORLD_DECISION_SHARED_RUBRIC_PREFIX` (>=1,024 tokens) + `promptCacheKey` so OpenAI's
 * $0.01/1M cached-input tier stays warm across all users and events!
 */
export async function evaluateUserWorldBatch(input: {
  userId: string;
  candidates: ReadonlyArray<BatchedUserCandidate>;
  recentChatSummary: string;
  modelConfig: WorldEngineModelConfig;
}): Promise<Map<string, WorldUserDecision>> {
  const results = new Map<string, WorldUserDecision>();
  if (input.candidates.length === 0) return results;

  // Test hook override (evaluates per item)
  if (input.modelConfig.decideUserDelivery) {
    for (const c of input.candidates) {
      const dec = await input.modelConfig.decideUserDelivery({
        event: c.event,
        stake: c.stake,
        matchedEntity: c.matchedEntity,
        recentChatSummary: input.recentChatSummary,
      });
      if (dec) results.set(c.event.id, dec);
    }
    return results;
  }

  const openaiKey = input.modelConfig.openaiApiKey?.trim();
  const geminiKey = input.modelConfig.geminiApiKey?.trim();
  if (!openaiKey && !geminiKey) {
    // Deterministic fallback when no decision API key is configured.
    for (const c of input.candidates) {
      const isUrgentType = WORLD_HIGH_CONSEQUENCE_TYPES.has(c.event.eventType);
      const recommendedMode: WorldDeliveryMode =
        c.stake.tier === 1 && isUrgentType && c.event.consequenceScore >= 0.78
          ? 'push_now'
          : c.event.consequenceScore >= 0.7
            ? 'fold_into_pulse'
            : 'passive_context';
      results.set(c.event.id, {
        directlyAffectsUser: c.stake.tier === 1 ? 0.82 : 0.68,
        highSignalFact: c.event.consequenceScore,
        recommendedMode,
      });
    }
    return results;
  }

  const batch = input.candidates.slice(0, MAX_EVENTS_PER_DECISION_BATCH);
  const candidateBlocks = batch.map((c, idx) =>
    [
      `CANDIDATE #${idx}:`,
      `- Event Type: ${c.event.eventType}`,
      `- Title: ${c.event.title}`,
      `- Summary: ${c.event.summary}`,
      `- Sources (${c.event.sourceCount}, primary=${c.event.isPrimarySource}): ${c.event.sourceNames.join(', ')}`,
      `- Consequence Score: ${c.event.consequenceScore.toFixed(2)}`,
      `- Matched Entity: ${c.matchedEntity.type}:${c.matchedEntity.key} (${c.matchedEntity.label})`,
      `- User Stake: Tier ${c.stake.tier} (${c.stake.reason}) | weight=${c.stake.weight.toFixed(2)} engaged=${c.stake.engagedCount} ignored=${c.stake.ignoredCount}`,
    ].join('\n'),
  );

  const fullInput = [
    WORLD_DECISION_SHARED_RUBRIC_PREFIX,
    '',
    'USER RECENT CHAT EXCERPT:',
    input.recentChatSummary || '(none relevant)',
    '',
    candidateBlocks.join('\n\n'),
  ].join('\n');

  const questions: Record<string, DecisionQuestionSpec> = {};
  for (let idx = 0; idx < batch.length; idx += 1) {
    const label = batch[idx]!.event.title.slice(0, 100);
    questions[`ev_${idx}_affects`] = {
      type: 'noul',
      instructions: `For CANDIDATE #${idx} ("${label}"), does this event concretely affect this user's accounts, data security, workday tools, safety, travel, money, or active projects (and NOT already discussed in recent chat)?`,
      criteria: {
        true_description: 'Concrete exposure or active stake with practical impact, not already discussed.',
        false_description: 'Generic news, homonym collision, trivial update, or already discussed in recent chat.',
      },
    };
    questions[`ev_${idx}_signal`] = {
      type: 'noul',
      instructions: `For CANDIDATE #${idx} ("${label}"), is this a verified, material, high-signal development (not rumor, opinion, routine PR, or resolved maintenance)?`,
      criteria: {
        true_description: 'Verified breach, active outage, severe alert, recall, pricing shock, or major material shift.',
        false_description: 'Speculation, commentary, routine marketing, or resolved incident.',
      },
    };
    questions[`ev_${idx}_mode`] = {
      type: 'choice',
      instructions: `Best delivery mode for CANDIDATE #${idx} ("${label}"):`,
      criteria: {
        push_now: 'Urgent/high-consequence direct impact worth interrupting right now.',
        fold_into_pulse: 'Material update for their stake, better mentioned calmly in morning/evening pulse.',
        passive_context: 'Keep silently in 72h chat memory in case they bring it up; do not notify.',
        drop: 'Irrelevant, low-signal, wrong topic, or already discussed.',
      },
    };
  }

  const res = openaiKey
    ? await runOpenAiDecision({
        apiKey: openaiKey,
        inputText: fullInput,
        questions,
        promptCacheKey: WORLD_DECISION_PROMPT_CACHE_KEY,
        feature: 'world_gate',
        userId: input.userId,
        ...(input.modelConfig.fetchImpl ? { fetchImpl: input.modelConfig.fetchImpl } : {}),
      }).then((r) =>
        r ??
        (geminiKey
          ? runGeminiDecision({
              apiKey: geminiKey,
              inputText: fullInput,
              questions,
              feature: 'world_gate',
              userId: input.userId,
              ...(input.modelConfig.fetchImpl ? { fetchImpl: input.modelConfig.fetchImpl } : {}),
            })
          : null),
      )
    : await runGeminiDecision({
        apiKey: geminiKey!,
        inputText: fullInput,
        questions,
        feature: 'world_gate',
        userId: input.userId,
        ...(input.modelConfig.fetchImpl ? { fetchImpl: input.modelConfig.fetchImpl } : {}),
      });

  if (!res) return results;

  for (let idx = 0; idx < batch.length; idx += 1) {
    const directlyAffectsUser = res.answers[`ev_${idx}_affects`]?.noul ?? 0;
    const highSignalFact = res.answers[`ev_${idx}_signal`]?.noul ?? 0;
    const rawChoice = res.answers[`ev_${idx}_mode`]?.choice;
    const recommendedMode: WorldDeliveryMode =
      rawChoice === 'push_now' ||
      rawChoice === 'fold_into_pulse' ||
      rawChoice === 'passive_context' ||
      rawChoice === 'drop'
        ? rawChoice
        : 'drop';
    results.set(batch[idx]!.event.id, {
      directlyAffectsUser,
      highSignalFact,
      recommendedMode,
    });
  }

  return results;
}

/**
 * Returns true during typical overnight sleeping hours (22:00..07:59 local time)
 * when a known user timezone is available.
 */
export function isOvernightLocalHour(nowMs: number, timeZone?: string | null): boolean {
  if (!timeZone?.trim()) return false;
  const hour = getLocalHour(nowMs, timeZone.trim());
  return hour >= 22 || hour < 8;
}

/**
 * Applies deterministic code guardrails over the model's decision:
 * - Confidence thresholds + Tier rules
 * - Weekly push cap & per-entity cooldown (breaches/local_emergency bypass caps)
 * - Overnight local-hour taste guard (holds non-emergency outages/shocks until morning pulse)
 */
export function resolveGuardedDeliveryMode(input: {
  event: WorldEventRecord;
  stake: UserWorldStake;
  decision: WorldUserDecision;
  recentWeeklyPushes: number;
  entityOnCooldown: boolean;
  isOvernight?: boolean;
}): { mode: WorldDeliveryMode; heldOvernight: boolean } {
  const { event, stake, decision, recentWeeklyPushes, entityOnCooldown, isOvernight = false } = input;
  if (decision.recommendedMode === 'drop') return { mode: 'drop', heldOvernight: false };
  if (decision.highSignalFact < 0.55 || decision.directlyAffectsUser < 0.5) {
    return { mode: 'drop', heldOvernight: false };
  }

  const isEmergencyOrBreach = event.eventType === 'breach' || event.eventType === 'local_emergency';

  if (decision.recommendedMode === 'push_now') {
    const passesThreshold =
      decision.directlyAffectsUser >= WORLD_PUSH_DIRECT_THRESHOLD &&
      decision.highSignalFact >= WORLD_PUSH_SIGNAL_THRESHOLD;
    const passesTierRule =
      stake.tier === 1 || (stake.tier === 2 && event.consequenceScore >= 0.8);
    const passesQuota = isEmergencyOrBreach || recentWeeklyPushes < WORLD_MAX_WEEKLY_PUSHES;
    const passesCooldown = isEmergencyOrBreach || !entityOnCooldown;

    if (!passesThreshold || !passesTierRule || !passesQuota || !passesCooldown) {
      return { mode: 'fold_into_pulse', heldOvernight: false };
    }
    if (isOvernight && !isEmergencyOrBreach) {
      return { mode: 'fold_into_pulse', heldOvernight: true };
    }
    return { mode: 'push_now', heldOvernight: false };
  }

  return { mode: decision.recommendedMode, heldOvernight: false };
}

/**
 * Computes a shared draft cache key for Tier 1 stakes (e.g. `eventId|tier1:vault:anthropic`)
 * so 500 users with identical Tier 1 exposure reuse ONE drafted message instead of calling
 * the LLM 500 times. Unique Tier 2 memory reasons return `null` to draft individually.
 */
export function getSharedDraftCacheKey(event: WorldEventRecord, stake: UserWorldStake): string | null {
  if (stake.tier !== 1) return null;
  if (stake.source === 'memory') return null;
  return `${event.id}|t1:${stake.source}:${stake.canonicalKey}`;
}

async function draftWorldPushMessage(input: {
  event: WorldEventRecord;
  stake: UserWorldStake;
  extraVerification?: string;
  modelConfig: WorldEngineModelConfig;
}): Promise<string> {
  if (input.modelConfig.draftUserMessage) {
    const custom = await input.modelConfig.draftUserMessage({
      event: input.event,
      stake: input.stake,
      ...(input.extraVerification ? { extraVerification: input.extraVerification } : {}),
    });
    if (custom?.trim()) return stripChatMarkdown(custom, { preserveLinks: true }).trim();
  }

  const systemInstruction = [
    'You are Eevee texting your friend a quick, concrete heads-up about a real-world event that affects them.',
    EEVEE_CHARACTER,
    EEVEE_CORE_STYLE_RULES,
    EEVEE_TEXTING_RULES,
    'Rules (strict):',
    '- 1 to 2 crisp plain-text sentences max. Zero markdown (**bold**, *italics*, headings, bullets) and no em-dashes.',
    '- NEVER start with "Breaking news:", "Alert:", "Heads up:", or sound like a newsletter.',
    '- State clearly what happened and connect it naturally to why it matters to them (without exposing internal database/vault/system terms).',
  ].join('\n');

  const prompt = [
    `Event (${input.event.eventType}): ${input.event.title}`,
    `Summary: ${input.event.summary}`,
    `Source: ${input.event.sourceNames.join(', ')} (${input.event.sourceUrl})`,
    `Why it matters to user: ${input.stake.reason}`,
    input.extraVerification ? `Extra verified context: ${input.extraVerification}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  if (input.modelConfig.openaiApiKey) {
    const res = await runOpenAiLunaCompletion({
      apiKey: input.modelConfig.openaiApiKey,
      model: LIGHT_CHAT_MODEL,
      reasoningEffort: 'none',
      feature: 'world_draft',
      userId: input.stake.userId,
      maxOutputTokens: 160,
      ...(input.modelConfig.fetchImpl ? { fetchImpl: input.modelConfig.fetchImpl } : {}),
      systemInstruction,
      prompt,
    }).catch(() => null);

    if (res?.trim()) {
      return stripChatMarkdown(res, { preserveLinks: true }).trim();
    }
  }

  if (input.modelConfig.geminiApiKey?.trim()) {
    const fetchImpl = input.modelConfig.fetchImpl ?? fetch;
    const model = LIGHT_UTILITY_MODEL;
    const startedAt = Date.now();
    try {
      const res = await fetchImpl(
        `${LIVE_INTERACTIONS_API_BASE}/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': input.modelConfig.geminiApiKey.trim(),
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.3,
              maxOutputTokens: 180,
              thinkingConfig: { thinkingLevel: model === LIGHT_UTILITY_MODEL ? 'minimal' : 'low' },
            },
            ...(isGemini4Model(model) ? { cacheControl: CACHE_CONTROL_OFF } : {}),
          }),
        },
      );
      if (res.ok) {
        const payload = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          usageMetadata?: GeminiUsageMetadata;
        };
        if (payload.usageMetadata) {
          logLlmUsage({
            feature: 'world_draft',
            model,
            userId: input.stake.userId,
            usage: extractGeminiUsage(payload.usageMetadata, model),
            latencyMs: Date.now() - startedAt,
          });
        }
        const text = payload.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('').trim();
        if (text) return stripChatMarkdown(text, { preserveLinks: true }).trim();
      }
    } catch {
      // fall through
    }
  }

  const base = input.event.summary.endsWith('.') ? input.event.summary : `${input.event.summary}.`;
  return stripChatMarkdown(base, { preserveLinks: true }).trim();
}

/**
 * Step 2: Fans out pending corroborated global world events to affected users via:
 * - D1 inverted-index matching (grouped by user for batched cached `/v1/decisions` gating)
 * - 72h Day-2 lexical duplicate guard
 * - Overnight local-hour taste guard
 * - Shared Tier 1 draft cache (1 LLM draft reused across all users with identical Tier 1 stake)
 */
export async function fanOutPendingWorldEvents(input: {
  db: D1Database;
  modelConfig?: WorldEngineModelConfig;
  deliverPush: (payload: DeliverWorldPushPayload) => Promise<{ ok: boolean; alertId?: string | null }>;
  nowMs?: number;
  maxEvents?: number;
}): Promise<WorldFanOutSummary> {
  const now = input.nowMs ?? Date.now();
  const modelConfig = input.modelConfig ?? {};
  await ensureWorldAwarenessTables(input.db);

  const summary: WorldFanOutSummary = {
    eventsProcessed: 0,
    candidateMatches: 0,
    decisionBatches: 0,
    sharedDraftHits: 0,
    overnightHeld: 0,
    pushed: 0,
    foldedIntoPulse: 0,
    savedPassive: 0,
    dropped: 0,
    errors: [],
  };

  const pendingEvents = await listPendingFanOutWorldEvents(
    input.db,
    now,
    input.maxEvents ?? MAX_FANOUT_EVENTS_PER_RUN,
  );
  if (pendingEvents.length === 0) return summary;

  // Group all candidate matches across pending events by userId so each user pays ONE batched Decisions call!
  const candidatesByUser = new Map<string, BatchedUserCandidate[]>();
  for (const event of pendingEvents) {
    summary.eventsProcessed += 1;
    try {
      const matched = (await findCandidateStakesForEvent(input.db, event, now)).slice(
        0,
        MAX_USERS_PER_EVENT_FANOUT,
      );
      summary.candidateMatches += matched.length;
      for (const { userId, stake, matchedEntity } of matched) {
        const list = candidatesByUser.get(userId) ?? [];
        list.push({ event, stake, matchedEntity });
        candidatesByUser.set(userId, list);
      }
    } catch (err) {
      summary.errors.push(`match ${event.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const sharedDraftCache = new Map<string, string>();
  const sharedVerificationCache = new Map<string, string>();

  for (const [userId, rawCandidates] of candidatesByUser.entries()) {
    try {
      // Pre-filter already-delivered events and day-2 lexical follow-up duplicates BEFORE any LLM call.
      const eligible: BatchedUserCandidate[] = [];
      for (const cand of rawCandidates) {
        const alreadyDelivered = await hasUserReceivedWorldEvent(
          input.db,
          userId,
          cand.event.id,
          cand.event.clusterKey,
        );
        if (alreadyDelivered) continue;

        // 72h day-2 follow-up lexical duplicate check on same entity
        const recentTitles = await listRecentUserEntityEventTitles(
          input.db,
          userId,
          cand.matchedEntity.key,
          now - DAY2_DEDUP_WINDOW_MS,
        );
        const isDay2Dup = recentTitles.some((t) => headlineTokenJaccard(t, cand.event.title) >= 0.45);
        if (isDay2Dup) {
          summary.savedPassive += 1;
          await recordUserWorldDelivery(input.db, {
            id: `wd_${crypto.randomUUID()}`,
            userId,
            eventId: cand.event.id,
            clusterKey: cand.event.clusterKey,
            matchedEntityKey: cand.matchedEntity.key,
            deliveryMode: 'passive_context',
            decisionScore: 0.5,
            deliveredText: null,
            alertId: null,
            pulseConsumedAt: null,
            engagedAt: null,
            dismissedAt: null,
            createdAt: now,
            expiresAt: now + WORLD_PASSIVE_TTL_MS,
          });
          continue;
        }
        eligible.push(cand);
      }

      if (eligible.length === 0) continue;

      const [recentWeeklyPushes, location, recentChatRows] = await Promise.all([
        countRecentUserWorldPushes(input.db, userId, now - WEEK_MS),
        loadUserLocation(input.db, userId, now).catch(() => null),
        input.db
          .prepare('select role, text from chat_messages where user_id = ? order by created_at desc limit 6')
          .bind(userId)
          .all<{ role: string; text: string }>()
          .then((r) => (r.results ?? []).reverse())
          .catch(() => []),
      ]);

      const recentChatSummary = recentChatRows
        .map((r) => `${r.role === 'assistant' ? 'Eevee' : 'User'}: ${r.text.slice(0, 180)}`)
        .join('\n');
      const overnight = isOvernightLocalHour(now, location?.timezone);

      let userWeeklyPushes = recentWeeklyPushes;

      // Evaluate in batches of MAX_EVENTS_PER_DECISION_BATCH using the cached rubric prefix.
      for (let i = 0; i < eligible.length; i += MAX_EVENTS_PER_DECISION_BATCH) {
        const batch = eligible.slice(i, i + MAX_EVENTS_PER_DECISION_BATCH);
        summary.decisionBatches += 1;
        const decisions = await evaluateUserWorldBatch({
          userId,
          candidates: batch,
          recentChatSummary,
          modelConfig,
        });

        for (const cand of batch) {
          const decision = decisions.get(cand.event.id);
          if (!decision) {
            summary.dropped += 1;
            continue;
          }

          const entityOnCooldown = await hasRecentEntityWorldPush(
            input.db,
            userId,
            cand.matchedEntity.key,
            now - WORLD_ENTITY_COOLDOWN_MS,
          );

          const guarded = resolveGuardedDeliveryMode({
            event: cand.event,
            stake: cand.stake,
            decision,
            recentWeeklyPushes: userWeeklyPushes,
            entityOnCooldown,
            isOvernight: overnight,
          });
          if (guarded.heldOvernight) summary.overnightHeld += 1;
          const finalMode = guarded.mode;

          let deliveredText: string | null = null;
          let alertId: string | null = null;

          if (finalMode === 'push_now') {
            const draftCacheKey = getSharedDraftCacheKey(cand.event, cand.stake);
            const cachedDraft = draftCacheKey ? sharedDraftCache.get(draftCacheKey) : undefined;
            if (cachedDraft) {
              deliveredText = cachedDraft;
              summary.sharedDraftHits += 1;
            } else {
              let extraVerification = sharedVerificationCache.get(cand.event.id);
              if (
                extraVerification === undefined &&
                modelConfig.exaApiKey &&
                cand.event.summary.length < 120 &&
                !cand.event.isPrimarySource
              ) {
                const exaRes = await runExaLiteSearch(modelConfig.exaApiKey, cand.event.title, {
                  today: new Date(now).toISOString().slice(0, 10),
                  searchType: 'lite',
                  numResults: 3,
                  reason: 'exa_primary',
                  ...(modelConfig.fetchImpl ? { fetchImpl: modelConfig.fetchImpl } : {}),
                }).catch(() => null);
                extraVerification =
                  exaRes && exaRes.ok && typeof exaRes.payload.summary === 'string'
                    ? exaRes.payload.summary.slice(0, 400)
                    : '';
                sharedVerificationCache.set(cand.event.id, extraVerification);
              }

              deliveredText = await draftWorldPushMessage({
                event: cand.event,
                stake: cand.stake,
                ...(extraVerification ? { extraVerification } : {}),
                modelConfig,
              });
              if (draftCacheKey) {
                sharedDraftCache.set(draftCacheKey, deliveredText);
              }
            }

            const urgency: 'critical' | 'timely' | 'fyi' =
              cand.event.eventType === 'breach' || cand.event.eventType === 'local_emergency'
                ? 'critical'
                : 'timely';

            const delivered = await input.deliverPush({
              userId,
              eventId: cand.event.id,
              clusterKey: cand.event.clusterKey,
              category: `world_${cand.event.eventType}`,
              urgency,
              title: cand.event.title,
              text: deliveredText,
              sourceUrl: cand.event.sourceUrl,
            });

            if (delivered.ok) {
              alertId = delivered.alertId ?? `world-${cand.event.id}-${userId}`;
              summary.pushed += 1;
              userWeeklyPushes += 1;
            } else {
              summary.errors.push(`deliver failed for ${userId}/${cand.event.id}`);
              continue;
            }
          } else if (finalMode === 'fold_into_pulse') {
            summary.foldedIntoPulse += 1;
          } else if (finalMode === 'passive_context') {
            summary.savedPassive += 1;
          } else {
            summary.dropped += 1;
          }

          await recordUserWorldDelivery(input.db, {
            id: `wd_${crypto.randomUUID()}`,
            userId,
            eventId: cand.event.id,
            clusterKey: cand.event.clusterKey,
            matchedEntityKey: cand.matchedEntity.key,
            deliveryMode: finalMode,
            decisionScore: decision.directlyAffectsUser,
            deliveredText,
            alertId,
            pulseConsumedAt: null,
            engagedAt: null,
            dismissedAt: null,
            createdAt: now,
            expiresAt: now + WORLD_PASSIVE_TTL_MS,
          });
        }
      }
    } catch (err) {
      summary.errors.push(`user ${userId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const event of pendingEvents) {
    await markWorldEventFannedOut(input.db, event.id, now).catch(() => {});
  }

  return summary;
}

/**
 * Orchestrates a complete global world pulse cycle:
 * 1. Syncs stakes ONLY for users who haven't synced in 24h (bounded batch of 25 via persistent D1 cursor)
 * 2. Decays ignored world alerts older than 24h
 * 3. Ingests & corroborates global feeds once
 * 4. Fans out new events via batched cached Decisions API + shared Tier 1 drafts
 */
export async function runWorldPulseCycle(input: {
  db: D1Database;
  modelConfig?: WorldEngineModelConfig;
  deliverPush: (payload: DeliverWorldPushPayload) => Promise<{ ok: boolean; alertId?: string | null }>;
  feeds?: ReadonlyArray<WorldFeedDefinition>;
  preFetchedItems?: ReadonlyArray<RawWorldFeedItem>;
  forceAllFeeds?: boolean;
  syncUsers?: boolean;
  nowMs?: number;
}): Promise<WorldPulseRunSummary> {
  const now = input.nowMs ?? Date.now();
  await ensureWorldAwarenessTables(input.db);

  if (input.syncUsers !== false) {
    const staleUserIds = await listStaleStakeSyncUserIds(
      input.db,
      now - STALE_SYNC_INTERVAL_MS,
      25,
    );
    for (const userId of staleUserIds) {
      await syncUserWorldStakes(input.db, userId, { nowMs: now }).catch(() => {});
    }
  }

  await decayIgnoredWorldAlerts(input.db, now).catch(() => {});

  const ingest = await ingestGlobalWorldEvents({
    db: input.db,
    ...(input.feeds ? { feeds: input.feeds } : {}),
    ...(input.preFetchedItems ? { preFetchedItems: input.preFetchedItems } : {}),
    ...(input.modelConfig ? { modelConfig: input.modelConfig } : {}),
    ...(input.forceAllFeeds ? { forceAllFeeds: true } : {}),
    nowMs: now,
  });

  const fanOut = await fanOutPendingWorldEvents({
    db: input.db,
    ...(input.modelConfig ? { modelConfig: input.modelConfig } : {}),
    deliverPush: input.deliverPush,
    nowMs: now,
  });

  return {
    ok: ingest.errors.length === 0 && fanOut.errors.length === 0,
    ingest,
    fanOut,
  };
}
