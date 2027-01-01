/**
 * Shared global world-awareness engine for Eevee.
 *
 * Inverted, cost-efficient pipeline:
 * 1. Global Ingest ($0 feeds) -> Cluster & Corroborate (1 primary source OR >=2 outlets)
 *    -> One-time global extraction (`gpt-6-luna` / deterministic primary fast-path)
 * 2. D1 Inverted Index Match (`user_world_stakes`) excluding hard-muted (`tier = -1`) stakes
 * 3. Per-user Decisions Gate (`gpt-6-luna` `/v1/decisions` with shared `prompt_cache_key`
 *    for $0.01/1M cached input, $0 output, or Gemini Decision 2 fallback)
 * 4. Three-speed delivery:
 *    - `push_now`: high-consequence, time-sensitive hits (drafted in Eevee's voice, optional Exa lite verify)
 *    - `fold_into_pulse`: medium-urgency updates folded into morning/evening ambient pulse
 *    - `passive_context`: background awareness injected silently into chat turns (72h TTL)
 *    - `drop`: filtered out completely
 *
 * Pure module (zero `cloudflare:workers` imports) so Workers and Node unit tests share exact logic.
 */

import { EEVEE_CORE_STYLE_RULES, EEVEE_TEXTING_RULES, stripChatMarkdown } from '@eevee/shared';
import { LIGHT_CHAT_MODEL } from '../chat/constants.js';
import { runExaLiteSearch } from '../chat/search-quota.js';
import { embedText, hasEmbeddingProvider } from '../memory/embeddings.js';
import { runOpenAiLunaCompletion } from '../openai/responses-chat.js';
import { runGeminiDecision, runOpenAiDecision, type DecisionQuestionSpec } from '../proactive/decision-model.js';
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
  listRecentWorldEvents,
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
const FEED_BACKOFF_BASE_MS = 30 * 60_000;
const WEEK_MS = 7 * 24 * 60 * 60_000;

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

function tokenJaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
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
 * Items belong to the same cluster when they share at least one canonical entity
 * with overlapping headline tokens (Jaccard >= 0.25) OR strong headline overlap (Jaccard >= 0.45).
 */
export function clusterRawWorldItems(items: ReadonlyArray<RawWorldFeedItem>): RawStoryCluster[] {
  const clusters: Array<{
    items: RawWorldFeedItem[];
    tokens: string[];
    entityKeys: Set<string>;
    entities: Map<string, CanonicalWorldEntity>;
    sources: Set<string>;
    isPrimarySource: boolean;
    latestPublishedAt: number;
  }> = [];

  for (const item of items) {
    const tokens = tokenizeHeadline(item.title);
    const extracted = extractUnambiguousEntitiesFromText(`${item.title} ${item.summary}`);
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
      const jaccard = tokenJaccard(tokens, c.tokens);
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
        tokens,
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
 * Global corroboration gate ($0 LLM): requires either an authoritative primary source
 * (statuspage, CISA KEV, GDACS/NWS alert) OR >= 2 independent publishers covering the story.
 */
export function isCorroboratedCluster(cluster: RawStoryCluster): boolean {
  if (cluster.isPrimarySource) return true;
  return cluster.sourceNames.length >= 2;
}

/**
 * Deterministic $0-LLM structured extraction for authoritative primary feeds
 * (official statuspages, CISA KEV, GDACS severe disaster alerts).
 * Filters out resolved/minor statuspage chatter automatically.
 */
export function tryDeterministicPrimaryExtract(cluster: RawStoryCluster): ExtractedWorldEvent | null {
  const lead = cluster.items[0];
  if (!lead || !cluster.isPrimarySource) return null;

  if (lead.feedKind === 'statuspage') {
    const combined = `${lead.title} ${lead.summary}`;
    // Ignore resolved/scheduled-maintenance noise; only flag active disruptions/outages/degraded service.
    const isResolvedOnly = /\b(resolved|completed|postmortem|scheduled maintenance)\b/i.test(combined) &&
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

/**
 * One-time global event extraction via `gpt-6-luna` ($0.10/1M in, $0.50/1M out).
 * Classifies event_type, consequence_score (0..1), canonical entities, and a 1-sentence factual summary.
 */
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
    // Cheap heuristic fallback when no OpenAI key is configured.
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
  /** Optional pre-fetched items (useful for tests or webhook-pushed monitors). */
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

    // Bounded concurrency batches of 5 so Workers stay fast and polite.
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

  const recentEvents = await listRecentWorldEvents(input.db, now - 48 * 60 * 60_000, 60);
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

    // Semantic deduplication across publishers over the last 48h.
    let clusterKey = cluster.clusterKey;
    if (vector) {
      const semanticDup = findSimilarClusterByVector(vector, recentEvents, 0.82);
      if (semanticDup) {
        clusterKey = semanticDup.clusterKey;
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

/**
 * Evaluates a single `(user, event)` candidate match using Eevee's Decisions API
 * (`gpt-6-luna` `/v1/decisions` with shared `prompt_cache_key` for $0.01/1M cached input,
 * $0 output, falling back to `gemini-decision-2`).
 */
async function evaluateUserWorldDecision(input: {
  event: WorldEventRecord;
  stake: UserWorldStake;
  matchedEntity: CanonicalWorldEntity;
  recentChatSummary: string;
  modelConfig: WorldEngineModelConfig;
}): Promise<WorldUserDecision | null> {
  if (input.modelConfig.decideUserDelivery) {
    return input.modelConfig.decideUserDelivery({
      event: input.event,
      stake: input.stake,
      matchedEntity: input.matchedEntity,
      recentChatSummary: input.recentChatSummary,
    });
  }

  const openaiKey = input.modelConfig.openaiApiKey?.trim();
  const geminiKey = input.modelConfig.geminiApiKey?.trim();
  if (!openaiKey && !geminiKey) {
    // Deterministic fallback when no decision API key is configured.
    const isUrgentType = WORLD_HIGH_CONSEQUENCE_TYPES.has(input.event.eventType);
    const recommendedMode: WorldDeliveryMode =
      input.stake.tier === 1 && isUrgentType && input.event.consequenceScore >= 0.78
        ? 'push_now'
        : input.event.consequenceScore >= 0.7
          ? 'fold_into_pulse'
          : 'passive_context';
    return {
      directlyAffectsUser: input.stake.tier === 1 ? 0.82 : 0.68,
      highSignalFact: input.event.consequenceScore,
      recommendedMode,
    };
  }

  // Shared event prefix comes FIRST so OpenAI `/v1/decisions` prompt caching hits across users!
  const sharedEventPrefix = [
    'GLOBAL WORLD EVENT EVALUATION RUBRIC:',
    'You are deciding whether a corroborated real-world event should interrupt a specific user right now, be folded into their morning/evening pulse, saved quietly as background chat context, or dropped.',
    'Strict anti-spam rules:',
    '- push_now ONLY when the event directly affects the user\'s real accounts, security/data, active workday tools, money, safety, or travel AND is time-sensitive (e.g., data breach at a service they use, active outage, severe local emergency, urgent recall, sudden pricing/shutdown shock).',
    '- fold_into_pulse for genuinely material updates that matter to them but do not need an immediate mid-day push (e.g., upcoming pricing/policy change, major launch or acquisition of a tool/company they actively track).',
    '- passive_context for useful background facts worth knowing if the user brings the topic up in chat, without interrupting them.',
    '- drop for rumors, punditry, unrelated entity collisions, minor tweaks, or anything already discussed in recent chat.',
    '',
    `Event Type: ${input.event.eventType}`,
    `Title: ${input.event.title}`,
    `Summary: ${input.event.summary}`,
    `Sources (${input.event.sourceCount}, primary=${input.event.isPrimarySource}): ${input.event.sourceNames.join(', ')}`,
    `Consequence Score: ${input.event.consequenceScore.toFixed(2)}`,
    `Entities: ${input.event.entities.map((e) => `${e.type}:${e.key} (${e.label})`).join(', ')}`,
  ].join('\n');

  const userSuffix = [
    '',
    'USER STAKE CONTEXT:',
    `Matched Entity: ${input.matchedEntity.type}:${input.matchedEntity.key} (${input.matchedEntity.label})`,
    `Stake Tier: ${input.stake.tier === 1 ? 'Tier 1 (Direct exposure)' : 'Tier 2 (Active reinforced stake)'}`,
    `Stake Reason: ${input.stake.reason}`,
    `Stake Affinity Weight: ${input.stake.weight.toFixed(2)} (engaged=${input.stake.engagedCount}, ignored=${input.stake.ignoredCount})`,
    input.recentChatSummary ? `Recent Chat:\n${input.recentChatSummary}` : 'Recent Chat: (none relevant)',
  ].join('\n');

  const questions: Record<string, DecisionQuestionSpec> = {
    directly_affects_user: {
      type: 'noul',
      instructions:
        'Does this event concretely affect this user\'s accounts, data security, workday tools, safety, travel, money, or active projects (not mere curiosity or entity-name coincidence)?',
      criteria: {
        true_description: 'Real direct exposure or active stake with clear practical impact on the user.',
        false_description: 'Generic industry news, loose coincidence, or already covered in their recent chat.',
      },
    },
    high_signal_fact: {
      type: 'noul',
      instructions:
        'Is this a verified, material, high-signal development (not rumor, opinion, routine PR, or minor update)?',
      criteria: {
        true_description: 'Concrete, corroborated material incident, breach, outage, policy shock, or major shift.',
        false_description: 'Speculation, commentary, routine marketing, or trivial patch.',
      },
    },
    delivery_mode: {
      type: 'choice',
      instructions: 'Best delivery mode for this user:',
      criteria: {
        push_now: 'Urgent/high-consequence direct impact worth interrupting right now (breach, outage, emergency, travel disruption, urgent shock).',
        fold_into_pulse: 'Material update for their stake, better mentioned calmly in morning/evening pulse.',
        passive_context: 'Keep quietly in chat memory for 72h in case they bring it up; do not notify.',
        drop: 'Irrelevant, low-signal, wrong topic, or already discussed.',
      },
    },
  };

  const promptCacheKey = `world-event:${input.event.id}`;
  const fullInput = `${sharedEventPrefix}\n${userSuffix}`;

  const res = openaiKey
    ? await runOpenAiDecision({
        apiKey: openaiKey,
        inputText: fullInput,
        questions,
        promptCacheKey,
        feature: 'world_gate',
        userId: input.stake.userId,
        ...(input.modelConfig.fetchImpl ? { fetchImpl: input.modelConfig.fetchImpl } : {}),
      }).then((r) =>
        r ??
        (geminiKey
          ? runGeminiDecision({
              apiKey: geminiKey,
              inputText: fullInput,
              questions,
              feature: 'world_gate',
              userId: input.stake.userId,
              ...(input.modelConfig.fetchImpl ? { fetchImpl: input.modelConfig.fetchImpl } : {}),
            })
          : null),
      )
    : await runGeminiDecision({
        apiKey: geminiKey!,
        inputText: fullInput,
        questions,
        feature: 'world_gate',
        userId: input.stake.userId,
        ...(input.modelConfig.fetchImpl ? { fetchImpl: input.modelConfig.fetchImpl } : {}),
      });

  if (!res) return null;
  const directlyAffectsUser = res.answers.directly_affects_user?.noul ?? 0;
  const highSignalFact = res.answers.high_signal_fact?.noul ?? 0;
  const rawChoice = res.answers.delivery_mode?.choice;
  const recommendedMode: WorldDeliveryMode =
    rawChoice === 'push_now' || rawChoice === 'fold_into_pulse' || rawChoice === 'passive_context' || rawChoice === 'drop'
      ? rawChoice
      : 'drop';

  return {
    directlyAffectsUser,
    highSignalFact,
    recommendedMode,
  };
}

/**
 * Applies deterministic code guardrails over the model's decision so Eevee never
 * overspams push notifications even under noisy model outputs.
 */
export function resolveGuardedDeliveryMode(input: {
  event: WorldEventRecord;
  stake: UserWorldStake;
  decision: WorldUserDecision;
  recentWeeklyPushes: number;
  entityOnCooldown: boolean;
}): WorldDeliveryMode {
  const { event, stake, decision, recentWeeklyPushes, entityOnCooldown } = input;
  if (decision.recommendedMode === 'drop') return 'drop';
  if (decision.highSignalFact < 0.55 || decision.directlyAffectsUser < 0.5) return 'drop';

  const isEmergencyOrBreach = event.eventType === 'breach' || event.eventType === 'local_emergency';

  if (decision.recommendedMode === 'push_now') {
    const passesThreshold =
      decision.directlyAffectsUser >= WORLD_PUSH_DIRECT_THRESHOLD &&
      decision.highSignalFact >= WORLD_PUSH_SIGNAL_THRESHOLD;
    const passesTierRule =
      stake.tier === 1 || (stake.tier === 2 && event.consequenceScore >= 0.8);
    const passesQuota = isEmergencyOrBreach || recentWeeklyPushes < WORLD_MAX_WEEKLY_PUSHES;
    const passesCooldown = isEmergencyOrBreach || !entityOnCooldown;

    if (passesThreshold && passesTierRule && passesQuota && passesCooldown) {
      return 'push_now';
    }
    // Gracefully downgrade instead of dropping a genuinely relevant item.
    return 'fold_into_pulse';
  }

  return decision.recommendedMode;
}

/**
 * Drafts a 1–2 line plain-text Eevee notification (no "Breaking news:" framing,
 * no markdown fluff, clearly stating what happened and why it affects this user).
 */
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

  if (input.modelConfig.openaiApiKey) {
    const res = await runOpenAiLunaCompletion({
      apiKey: input.modelConfig.openaiApiKey,
      model: LIGHT_CHAT_MODEL,
      reasoningEffort: 'none',
      feature: 'world_draft',
      userId: input.stake.userId,
      maxOutputTokens: 160,
      ...(input.modelConfig.fetchImpl ? { fetchImpl: input.modelConfig.fetchImpl } : {}),
      systemInstruction: [
        'You are Eevee texting your friend a quick, concrete heads-up about a real-world event that affects them.',
        EEVEE_CORE_STYLE_RULES,
        EEVEE_TEXTING_RULES,
        'Rules (strict):',
        '- 1 to 2 crisp plain-text sentences max. Zero markdown (**bold**, *italics*, headings, bullets) and no em-dashes.',
        '- NEVER start with "Breaking news:", "Alert:", "Heads up:", or sound like a newsletter.',
        '- State clearly what happened and connect it naturally to why it matters to them (without exposing internal database/vault/system terms).',
        '- Include the source URL cleanly only if helpful, or keep it super crisp.',
      ].join('\n'),
      prompt: [
        `Event (${input.event.eventType}): ${input.event.title}`,
        `Summary: ${input.event.summary}`,
        `Source: ${input.event.sourceNames.join(', ')} (${input.event.sourceUrl})`,
        `Why it matters to user: ${input.stake.reason}`,
        input.extraVerification ? `Extra verified context: ${input.extraVerification}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    }).catch(() => null);

    if (res?.trim()) {
      return stripChatMarkdown(res, { preserveLinks: true }).trim();
    }
  }

  // Deterministic fallback in Eevee's plain voice.
  const base = input.event.summary.endsWith('.') ? input.event.summary : `${input.event.summary}.`;
  return stripChatMarkdown(base, { preserveLinks: true }).trim();
}

/**
 * Step 2: Fans out pending corroborated global world events to affected users via D1
 * inverted-index matching, Decisions API gating, and three-speed delivery.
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

  for (const event of pendingEvents) {
    summary.eventsProcessed += 1;
    try {
      const candidates = (await findCandidateStakesForEvent(input.db, event, now)).slice(
        0,
        MAX_USERS_PER_EVENT_FANOUT,
      );
      summary.candidateMatches += candidates.length;

      let sharedVerificationSnippet: string | undefined;

      for (const { userId, stake, matchedEntity } of candidates) {
        try {
          // Skip if user already saw this event or cluster.
          const alreadyDelivered = await hasUserReceivedWorldEvent(
            input.db,
            userId,
            event.id,
            event.clusterKey,
          );
          if (alreadyDelivered) continue;

          const [recentWeeklyPushes, entityOnCooldown, recentChatRows] = await Promise.all([
            countRecentUserWorldPushes(input.db, userId, now - WEEK_MS),
            hasRecentEntityWorldPush(input.db, userId, matchedEntity.key, now - WORLD_ENTITY_COOLDOWN_MS),
            input.db
              .prepare(
                'select role, text from chat_messages where user_id = ? order by created_at desc limit 6',
              )
              .bind(userId)
              .all<{ role: string; text: string }>()
              .then((r) => (r.results ?? []).reverse())
              .catch(() => []),
          ]);

          const recentChatSummary = recentChatRows
            .map((r) => `${r.role === 'assistant' ? 'Eevee' : 'User'}: ${r.text.slice(0, 180)}`)
            .join('\n');

          const decision = await evaluateUserWorldDecision({
            event,
            stake,
            matchedEntity,
            recentChatSummary,
            modelConfig,
          });
          if (!decision) {
            summary.dropped += 1;
            continue;
          }

          const finalMode = resolveGuardedDeliveryMode({
            event,
            stake,
            decision,
            recentWeeklyPushes,
            entityOnCooldown,
          });

          let deliveredText: string | null = null;
          let alertId: string | null = null;

          if (finalMode === 'push_now') {
            // Optional single shared Exa lite verification when details are thin (cached across users for this event).
            if (
              sharedVerificationSnippet === undefined &&
              modelConfig.exaApiKey &&
              event.summary.length < 120 &&
              !event.isPrimarySource
            ) {
              const exaRes = await runExaLiteSearch(modelConfig.exaApiKey, event.title, {
                today: new Date(now).toISOString().slice(0, 10),
                searchType: 'lite',
                numResults: 3,
                reason: 'exa_primary',
                ...(modelConfig.fetchImpl ? { fetchImpl: modelConfig.fetchImpl } : {}),
              }).catch(() => null);
              const rawSummary =
                exaRes && exaRes.ok && typeof exaRes.payload.summary === 'string'
                  ? exaRes.payload.summary
                  : '';
              sharedVerificationSnippet = rawSummary.slice(0, 400);
            }

            deliveredText = await draftWorldPushMessage({
              event,
              stake,
              ...(sharedVerificationSnippet ? { extraVerification: sharedVerificationSnippet } : {}),
              modelConfig,
            });

            const urgency: 'critical' | 'timely' | 'fyi' =
              event.eventType === 'breach' || event.eventType === 'local_emergency'
                ? 'critical'
                : 'timely';

            const delivered = await input.deliverPush({
              userId,
              eventId: event.id,
              clusterKey: event.clusterKey,
              category: `world_${event.eventType}`,
              urgency,
              title: event.title,
              text: deliveredText,
              sourceUrl: event.sourceUrl,
            });

            if (delivered.ok) {
              alertId = delivered.alertId ?? `world-${event.id}-${userId}`;
              summary.pushed += 1;
            } else {
              summary.errors.push(`deliver failed for ${userId}/${event.id}`);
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
            eventId: event.id,
            clusterKey: event.clusterKey,
            matchedEntityKey: matchedEntity.key,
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
        } catch (err) {
          summary.errors.push(
            `user ${userId}/${event.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      await markWorldEventFannedOut(input.db, event.id, now);
    } catch (err) {
      summary.errors.push(`event ${event.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return summary;
}

/**
 * Orchestrates a complete global world pulse cycle:
 * 1. Syncs stakes for a small batch of active users (throttled per user to 6h)
 * 2. Decays ignored world alerts older than 24h
 * 3. Ingests & corroborates global feeds once
 * 4. Fans out new events to affected users via inverted index + Decisions API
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
    const { results } = await input.db
      .prepare('select id from "user" order by "updatedAt" desc limit 200')
      .all<{ id: string }>()
      .catch(() => ({ results: [] }));
    for (const u of results ?? []) {
      await syncUserWorldStakes(input.db, u.id, { nowMs: now }).catch(() => {});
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
