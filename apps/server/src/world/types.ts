/**
 * Contracts for Eevee's shared world-awareness pipeline.
 *
 * Pure module (zero `cloudflare:workers` imports) so Workers, Durable Objects,
 * and Node unit tests share exact types and constants.
 */

export type WorldEntityType = 'org' | 'product' | 'place' | 'topic';

export type WorldEventType =
  | 'breach'
  | 'outage'
  | 'recall'
  | 'pricing_tos_shock'
  | 'local_emergency'
  | 'travel_disruption'
  | 'major_launch'
  | 'corporate_material'
  | 'general_news';

export type WorldDeliveryMode = 'push_now' | 'fold_into_pulse' | 'passive_context' | 'drop';

/**
 * Stake tiers:
 * - `1`: Tier 1 direct exposure (connected MCPs, OAuth providers, Vault service domains,
 *        user's city/region, upcoming trips, core employer/stack).
 * - `2`: Tier 2 active stakes (reinforced memory threads/facts with mentionCount >= 2 or
 *        explicit watches; auto-decays after 30 days without reinforcement).
 * - `-1`: Explicit negative/muted stake (hard-blocked in SQL before any LLM runs).
 */
export type WorldStakeTier = 1 | 2 | -1;

export type WorldStakeSource =
  | 'mcp'
  | 'oauth'
  | 'vault'
  | 'location'
  | 'memory'
  | 'watch'
  | 'explicit_mute';

export interface CanonicalWorldEntity {
  type: WorldEntityType;
  /** Normalized canonical key without type prefix, e.g. `anthropic`, `claude`, `mexico_city`. */
  key: string;
  label: string;
}

export type WorldFeedKind =
  | 'statuspage'
  | 'security_advisory'
  | 'cisa_kev'
  | 'hibp_breaches'
  | 'disaster_alert'
  | 'nws_alerts'
  | 'google_news_rss'
  | 'breaking_rss'
  | 'hn_top';

export interface WorldFeedDefinition {
  id: string;
  name: string;
  url: string;
  kind: WorldFeedKind;
  /** True for authoritative primary sources (official statuspages, CISA KEV, NWS/GDACS). */
  isPrimarySource: boolean;
  /** Optional fixed entity associated with this feed (e.g., official statuspage for Stripe or Anthropic). */
  fixedEntity?: CanonicalWorldEntity;
  /** Minimum interval between polls in minutes. */
  pollIntervalMinutes: number;
}

export interface RawWorldFeedItem {
  feedId: string;
  feedName: string;
  feedKind: WorldFeedKind;
  isPrimarySource: boolean;
  guid: string;
  title: string;
  summary: string;
  url: string;
  publishedAt: number;
  fixedEntity?: CanonicalWorldEntity;
  /** Optional pre-parsed structured entities (e.g. HIBP breach domain, NWS alert area). */
  extraEntities?: CanonicalWorldEntity[];
  /** Optional velocity/engagement metric (e.g. HN points). */
  velocityScore?: number;
}

export interface WorldEventRecord {
  id: string;
  clusterKey: string;
  eventType: WorldEventType;
  title: string;
  summary: string;
  sourceUrl: string;
  sourceNames: string[];
  sourceCount: number;
  isPrimarySource: boolean;
  consequenceScore: number;
  entities: CanonicalWorldEntity[];
  vector?: number[] | null;
  publishedAt: number;
  fannedOutAt: number | null;
  createdAt: number;
  expiresAt: number;
}

export interface WorldFeedCursor {
  feedId: string;
  etag: string | null;
  lastModified: string | null;
  lastPolledAt: number;
  seenGuids: string[];
  failureCount: number;
  backoffUntil: number | null;
}

export interface UserWorldStake {
  userId: string;
  entityType: WorldEntityType;
  canonicalKey: string;
  label: string;
  tier: WorldStakeTier;
  source: WorldStakeSource;
  reason: string;
  weight: number;
  ignoredCount: number;
  engagedCount: number;
  lastReinforcedAt: number;
  expiresAt: number | null;
  updatedAt: number;
}

export interface UserWorldDelivery {
  id: string;
  userId: string;
  eventId: string;
  clusterKey: string;
  matchedEntityKey: string;
  deliveryMode: WorldDeliveryMode;
  decisionScore: number;
  deliveredText: string | null;
  alertId: string | null;
  pulseConsumedAt: number | null;
  engagedAt: number | null;
  dismissedAt: number | null;
  createdAt: number;
  expiresAt: number;
}

export interface PendingWorldContextEvent {
  deliveryId: string;
  eventId: string;
  eventType: WorldEventType;
  title: string;
  summary: string;
  sourceUrl: string;
  matchedEntityKey: string;
  deliveryMode: WorldDeliveryMode;
  publishedAt: number;
  createdAt: number;
}

export interface WorldIngestSummary {
  feedsChecked: number;
  feedsSkipped: number;
  rawItems: number;
  clustersEvaluated: number;
  corroborated: number;
  eventsSaved: number;
  errors: string[];
}

export interface WorldFanOutSummary {
  eventsProcessed: number;
  candidateMatches: number;
  decisionBatches: number;
  sharedDraftHits: number;
  overnightHeld: number;
  pushed: number;
  foldedIntoPulse: number;
  savedPassive: number;
  dropped: number;
  errors: string[];
}

export interface WorldPulseRunSummary {
  ok: boolean;
  ingest: WorldIngestSummary;
  fanOut: WorldFanOutSummary;
}

export const WORLD_HIGH_CONSEQUENCE_TYPES: ReadonlySet<WorldEventType> = new Set([
  'breach',
  'outage',
  'recall',
  'pricing_tos_shock',
  'local_emergency',
  'travel_disruption',
]);

export const WORLD_CONSEQUENCE_MIN_SCORE = 0.65;
export const WORLD_PUSH_DIRECT_THRESHOLD = 0.72;
export const WORLD_PUSH_SIGNAL_THRESHOLD = 0.7;
export const WORLD_MIN_STAKE_WEIGHT = 0.35;
export const WORLD_MAX_WEEKLY_PUSHES = 3;
export const WORLD_PASSIVE_TTL_MS = 72 * 60 * 60_000;
export const WORLD_EVENT_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const WORLD_ENTITY_COOLDOWN_MS = 24 * 60 * 60_000;
export const WORLD_TIER2_DECAY_MS = 30 * 24 * 60 * 60_000;
