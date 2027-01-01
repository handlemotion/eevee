/**
 * D1 persistence layer for Eevee's shared world-awareness pipeline.
 *
 * Pure module (zero `cloudflare:workers` imports) so Workers, Durable Objects,
 * and Node SQLite unit tests run identically.
 */

import { cosineSimilarity } from '../memory/embeddings.js';
import { normalizeEntityKey } from './feeds.js';
import {
  WORLD_MIN_STAKE_WEIGHT,
  type CanonicalWorldEntity,
  type PendingWorldContextEvent,
  type UserWorldDelivery,
  type UserWorldStake,
  type WorldDeliveryMode,
  type WorldEntityType,
  type WorldEventRecord,
  type WorldEventType,
  type WorldFeedCursor,
  type WorldStakeSource,
  type WorldStakeTier,
} from './types.js';

const ensuredDbs = new WeakSet<D1Database>();

export async function ensureWorldAwarenessTables(db: D1Database): Promise<void> {
  if (ensuredDbs.has(db)) return;
  const statements = [
    `create table if not exists world_events (
      id text primary key,
      cluster_key text not null unique,
      event_type text not null,
      title text not null,
      summary text not null,
      source_url text not null,
      source_names_json text not null default '[]',
      source_count integer not null default 1,
      is_primary_source integer not null default 0,
      consequence_score real not null default 0,
      entities_json text not null default '[]',
      vector_json text,
      published_at integer not null,
      fanned_out_at integer,
      created_at integer not null,
      expires_at integer not null
    )`,
    `create index if not exists idx_world_events_pending_fanout
      on world_events(fanned_out_at, created_at desc)`,
    `create index if not exists idx_world_events_expires
      on world_events(expires_at)`,
    `create table if not exists world_event_entities (
      event_id text not null,
      entity_type text not null,
      canonical_key text not null,
      label text not null,
      primary key (event_id, entity_type, canonical_key)
    )`,
    `create index if not exists idx_world_event_entities_lookup
      on world_event_entities(entity_type, canonical_key, event_id)`,
    `create table if not exists world_feed_cursors (
      feed_id text primary key,
      etag text,
      last_modified text,
      last_polled_at integer not null,
      seen_guids_json text not null default '[]',
      failure_count integer not null default 0,
      backoff_until integer
    )`,
    `create table if not exists user_world_stakes (
      user_id text not null,
      entity_type text not null,
      canonical_key text not null,
      label text not null,
      tier integer not null,
      source text not null,
      reason text not null,
      weight real not null default 1.0,
      ignored_count integer not null default 0,
      engaged_count integer not null default 0,
      last_reinforced_at integer not null,
      expires_at integer,
      updated_at integer not null,
      primary key (user_id, entity_type, canonical_key)
    )`,
    `create index if not exists idx_user_world_stakes_match
      on user_world_stakes(entity_type, canonical_key, tier, user_id)`,
    `create index if not exists idx_user_world_stakes_user
      on user_world_stakes(user_id, tier, updated_at desc)`,
    `create table if not exists user_world_deliveries (
      id text primary key,
      user_id text not null,
      event_id text not null,
      cluster_key text not null,
      matched_entity_key text not null,
      delivery_mode text not null,
      decision_score real not null default 0,
      delivered_text text,
      alert_id text,
      pulse_consumed_at integer,
      engaged_at integer,
      dismissed_at integer,
      created_at integer not null,
      expires_at integer not null,
      unique (user_id, event_id)
    )`,
    `create index if not exists idx_user_world_deliveries_user_mode
      on user_world_deliveries(user_id, delivery_mode, created_at desc)`,
    `create index if not exists idx_user_world_deliveries_entity_recent
      on user_world_deliveries(user_id, matched_entity_key, created_at desc)`,
    `create index if not exists idx_user_world_deliveries_alert
      on user_world_deliveries(alert_id)`,
    `create table if not exists user_world_sync_state (
      user_id text primary key,
      last_synced_at integer not null
    )`,
    `create index if not exists idx_user_world_sync_state_synced
      on user_world_sync_state(last_synced_at asc)`,
  ];

  for (const sql of statements) {
    await db.prepare(sql).run();
  }
  ensuredDbs.add(db);
}

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export async function getFeedCursor(db: D1Database, feedId: string): Promise<WorldFeedCursor | null> {
  await ensureWorldAwarenessTables(db);
  const row = await db
    .prepare(
      `select feed_id as feedId, etag, last_modified as lastModified, last_polled_at as lastPolledAt,
              seen_guids_json as seenGuidsJson, failure_count as failureCount, backoff_until as backoffUntil
       from world_feed_cursors where feed_id = ?`,
    )
    .bind(feedId)
    .first<{
      feedId: string;
      etag: string | null;
      lastModified: string | null;
      lastPolledAt: number;
      seenGuidsJson: string;
      failureCount: number;
      backoffUntil: number | null;
    }>();
  if (!row) return null;
  return {
    feedId: row.feedId,
    etag: row.etag,
    lastModified: row.lastModified,
    lastPolledAt: row.lastPolledAt,
    seenGuids: parseJsonArray<string>(row.seenGuidsJson),
    failureCount: row.failureCount,
    backoffUntil: row.backoffUntil,
  };
}

export async function saveFeedCursor(db: D1Database, cursor: WorldFeedCursor): Promise<void> {
  await ensureWorldAwarenessTables(db);
  const boundedGuids = cursor.seenGuids.slice(-120);
  await db
    .prepare(
      `insert into world_feed_cursors
        (feed_id, etag, last_modified, last_polled_at, seen_guids_json, failure_count, backoff_until)
       values (?, ?, ?, ?, ?, ?, ?)
       on conflict(feed_id) do update set
         etag = excluded.etag,
         last_modified = excluded.last_modified,
         last_polled_at = excluded.last_polled_at,
         seen_guids_json = excluded.seen_guids_json,
         failure_count = excluded.failure_count,
         backoff_until = excluded.backoff_until`,
    )
    .bind(
      cursor.feedId,
      cursor.etag,
      cursor.lastModified,
      cursor.lastPolledAt,
      JSON.stringify(boundedGuids),
      cursor.failureCount,
      cursor.backoffUntil,
    )
    .run();
}

export async function upsertWorldEvent(db: D1Database, event: WorldEventRecord): Promise<{ inserted: boolean; id: string }> {
  await ensureWorldAwarenessTables(db);
  const existing = await db
    .prepare('select id, source_count as sourceCount, consequence_score as consequenceScore from world_events where cluster_key = ?')
    .bind(event.clusterKey)
    .first<{ id: string; sourceCount: number; consequenceScore: number }>();

  if (existing) {
    // Update source count/corroboration if stronger evidence arrived, without re-triggering fan-out.
    const nextSourceCount = Math.max(existing.sourceCount, event.sourceCount);
    const nextConsequence = Math.max(existing.consequenceScore, event.consequenceScore);
    await db
      .prepare(
        `update world_events
         set source_count = ?, consequence_score = ?, source_names_json = ?, expires_at = ?
         where id = ?`,
      )
      .bind(nextSourceCount, nextConsequence, JSON.stringify(event.sourceNames), event.expiresAt, existing.id)
      .run();
    return { inserted: false, id: existing.id };
  }

  await db
    .prepare(
      `insert into world_events
        (id, cluster_key, event_type, title, summary, source_url, source_names_json,
         source_count, is_primary_source, consequence_score, entities_json, vector_json,
         published_at, fanned_out_at, created_at, expires_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      event.id,
      event.clusterKey,
      event.eventType,
      event.title,
      event.summary,
      event.sourceUrl,
      JSON.stringify(event.sourceNames),
      event.sourceCount,
      event.isPrimarySource ? 1 : 0,
      event.consequenceScore,
      JSON.stringify(event.entities),
      event.vector ? JSON.stringify(event.vector) : null,
      event.publishedAt,
      event.fannedOutAt,
      event.createdAt,
      event.expiresAt,
    )
    .run();

  for (const entity of event.entities) {
    const key = normalizeEntityKey(entity.key);
    if (!key) continue;
    await db
      .prepare(
        `insert or ignore into world_event_entities (event_id, entity_type, canonical_key, label)
         values (?, ?, ?, ?)`,
      )
      .bind(event.id, entity.type, key, entity.label)
      .run();
  }

  return { inserted: true, id: event.id };
}

interface RawWorldEventRow {
  id: string;
  clusterKey: string;
  eventType: string;
  title: string;
  summary: string;
  sourceUrl: string;
  sourceNamesJson: string;
  sourceCount: number;
  isPrimarySource: number;
  consequenceScore: number;
  entitiesJson: string;
  vectorJson: string | null;
  publishedAt: number;
  fannedOutAt: number | null;
  createdAt: number;
  expiresAt: number;
}

function rowToWorldEvent(row: RawWorldEventRow): WorldEventRecord {
  return {
    id: row.id,
    clusterKey: row.clusterKey,
    eventType: row.eventType as WorldEventType,
    title: row.title,
    summary: row.summary,
    sourceUrl: row.sourceUrl,
    sourceNames: parseJsonArray<string>(row.sourceNamesJson),
    sourceCount: row.sourceCount,
    isPrimarySource: row.isPrimarySource === 1,
    consequenceScore: row.consequenceScore,
    entities: parseJsonArray<CanonicalWorldEntity>(row.entitiesJson),
    vector: row.vectorJson ? parseJsonArray<number>(row.vectorJson) : null,
    publishedAt: row.publishedAt,
    fannedOutAt: row.fannedOutAt,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

export async function listPendingFanOutWorldEvents(
  db: D1Database,
  nowMs = Date.now(),
  limit = 20,
): Promise<WorldEventRecord[]> {
  await ensureWorldAwarenessTables(db);
  const { results } = await db
    .prepare(
      `select id, cluster_key as clusterKey, event_type as eventType, title, summary,
              source_url as sourceUrl, source_names_json as sourceNamesJson,
              source_count as sourceCount, is_primary_source as isPrimarySource,
              consequence_score as consequenceScore, entities_json as entitiesJson,
              vector_json as vectorJson, published_at as publishedAt,
              fanned_out_at as fannedOutAt, created_at as createdAt, expires_at as expiresAt
       from world_events
       where fanned_out_at is null and expires_at > ?
       order by consequence_score desc, published_at desc
       limit ?`,
    )
    .bind(nowMs, limit)
    .all<RawWorldEventRow>();
  return (results ?? []).map(rowToWorldEvent);
}

export async function listRecentWorldEvents(
  db: D1Database,
  sinceMs: number,
  limit = 50,
): Promise<WorldEventRecord[]> {
  await ensureWorldAwarenessTables(db);
  const { results } = await db
    .prepare(
      `select id, cluster_key as clusterKey, event_type as eventType, title, summary,
              source_url as sourceUrl, source_names_json as sourceNamesJson,
              source_count as sourceCount, is_primary_source as isPrimarySource,
              consequence_score as consequenceScore, entities_json as entitiesJson,
              vector_json as vectorJson, published_at as publishedAt,
              fanned_out_at as fannedOutAt, created_at as createdAt, expires_at as expiresAt
       from world_events
       where created_at >= ?
       order by published_at desc
       limit ?`,
    )
    .bind(sinceMs, limit)
    .all<RawWorldEventRow>();
  return (results ?? []).map(rowToWorldEvent);
}

export async function markWorldEventFannedOut(db: D1Database, eventId: string, nowMs = Date.now()): Promise<void> {
  await ensureWorldAwarenessTables(db);
  await db
    .prepare('update world_events set fanned_out_at = ? where id = ?')
    .bind(nowMs, eventId)
    .run();
}

export async function pruneExpiredWorldRows(db: D1Database, nowMs = Date.now()): Promise<void> {
  await ensureWorldAwarenessTables(db);
  await db
    .prepare(
      `delete from world_event_entities
       where event_id in (select id from world_events where expires_at < ?)`,
    )
    .bind(nowMs)
    .run();
  await db.prepare('delete from world_events where expires_at < ?').bind(nowMs).run();
  await db.prepare('delete from user_world_deliveries where expires_at < ?').bind(nowMs).run();
}

export async function upsertUserWorldStake(
  db: D1Database,
  stake: {
    userId: string;
    entityType: WorldEntityType;
    canonicalKey: string;
    label: string;
    tier: WorldStakeTier;
    source: WorldStakeSource;
    reason: string;
    weight?: number;
    expiresAt?: number | null;
    nowMs?: number;
  },
): Promise<boolean> {
  await ensureWorldAwarenessTables(db);
  const key = normalizeEntityKey(stake.canonicalKey);
  if (!key) return false;
  const now = stake.nowMs ?? Date.now();

  const existing = await db
    .prepare(
      `select tier, weight, ignored_count as ignoredCount
       from user_world_stakes
       where user_id = ? and entity_type = ? and canonical_key = ?`,
    )
    .bind(stake.userId, stake.entityType, key)
    .first<{ tier: number; weight: number; ignoredCount: number }>();

  // Never let an automatic sync overwrite an explicit user mute (`tier = -1`).
  if (existing && existing.tier === -1 && stake.tier !== -1) {
    return false;
  }

  // Never downgrade a Tier 1 direct stake to Tier 2 via automatic memory sync.
  const effectiveTier: WorldStakeTier =
    stake.tier === -1
      ? -1
      : existing && existing.tier === 1 && stake.tier === 2
        ? 1
        : stake.tier;

  // Preserve learned weight adjustments when refreshing an existing stake, unless muting.
  const effectiveWeight =
    stake.tier === -1
      ? 0
      : existing
        ? Math.max(existing.weight, stake.weight ?? 1.0)
        : (stake.weight ?? 1.0);

  await db
    .prepare(
      `insert into user_world_stakes
        (user_id, entity_type, canonical_key, label, tier, source, reason, weight,
         ignored_count, engaged_count, last_reinforced_at, expires_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)
       on conflict(user_id, entity_type, canonical_key) do update set
         label = excluded.label,
         tier = excluded.tier,
         source = case when excluded.tier = -1 or excluded.tier <= user_world_stakes.tier then excluded.source else user_world_stakes.source end,
         reason = case when excluded.tier = -1 or excluded.tier <= user_world_stakes.tier then excluded.reason else user_world_stakes.reason end,
         weight = excluded.weight,
         last_reinforced_at = excluded.last_reinforced_at,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      stake.userId,
      stake.entityType,
      key,
      stake.label.trim() || key,
      effectiveTier,
      stake.source,
      stake.reason.slice(0, 200),
      effectiveWeight,
      now,
      stake.expiresAt ?? null,
      now,
    )
    .run();

  return true;
}

export async function listUserWorldStakes(
  db: D1Database,
  userId: string,
  opts: { includeMuted?: boolean; nowMs?: number } = {},
): Promise<UserWorldStake[]> {
  await ensureWorldAwarenessTables(db);
  const now = opts.nowMs ?? Date.now();
  const sql = opts.includeMuted
    ? `select user_id as userId, entity_type as entityType, canonical_key as canonicalKey,
              label, tier, source, reason, weight, ignored_count as ignoredCount,
              engaged_count as engagedCount, last_reinforced_at as lastReinforcedAt,
              expires_at as expiresAt, updated_at as updatedAt
       from user_world_stakes
       where user_id = ? and (expires_at is null or expires_at > ?)
       order by tier asc, weight desc, updated_at desc`
    : `select user_id as userId, entity_type as entityType, canonical_key as canonicalKey,
              label, tier, source, reason, weight, ignored_count as ignoredCount,
              engaged_count as engagedCount, last_reinforced_at as lastReinforcedAt,
              expires_at as expiresAt, updated_at as updatedAt
       from user_world_stakes
       where user_id = ? and tier > 0 and weight >= ? and (expires_at is null or expires_at > ?)
       order by tier asc, weight desc, updated_at desc`;

  const stmt = opts.includeMuted
    ? db.prepare(sql).bind(userId, now)
    : db.prepare(sql).bind(userId, WORLD_MIN_STAKE_WEIGHT, now);

  const { results } = await stmt.all<UserWorldStake>();
  return results ?? [];
}

/**
 * Exact O(1) SQL inverted-index lookup: finds every user holding an active, non-muted
 * stake matching any canonical entity of a corroborated world event.
 *
 * Also checks whether the user holds a negative (`tier = -1`) stake on ANY entity
 * mentioned in the event so muted topics are hard-blocked before any LLM runs.
 */
export async function findCandidateStakesForEvent(
  db: D1Database,
  event: WorldEventRecord,
  nowMs = Date.now(),
): Promise<Array<{ userId: string; stake: UserWorldStake; matchedEntity: CanonicalWorldEntity }>> {
  await ensureWorldAwarenessTables(db);
  if (event.entities.length === 0) return [];

  const normalizedEntities = event.entities
    .map((e) => ({ ...e, key: normalizeEntityKey(e.key) }))
    .filter((e) => e.key.length > 0);
  if (normalizedEntities.length === 0) return [];

  const pairClauses: string[] = [];
  const binds: unknown[] = [];
  for (const ent of normalizedEntities) {
    pairClauses.push('(entity_type = ? and canonical_key = ?)');
    binds.push(ent.type, ent.key);
  }

  // Pull both positive and negative stakes for any entity in the event so we can hard-block muted users.
  const { results } = await db
    .prepare(
      `select user_id as userId, entity_type as entityType, canonical_key as canonicalKey,
              label, tier, source, reason, weight, ignored_count as ignoredCount,
              engaged_count as engagedCount, last_reinforced_at as lastReinforcedAt,
              expires_at as expiresAt, updated_at as updatedAt
       from user_world_stakes
       where (${pairClauses.join(' or ')})
         and (expires_at is null or expires_at > ?)`,
    )
    .bind(...binds, nowMs)
    .all<UserWorldStake>();

  const rows = results ?? [];
  const mutedUsers = new Set<string>();
  for (const r of rows) {
    if (r.tier === -1) mutedUsers.add(r.userId);
  }

  // Pick the strongest matching stake per user (Tier 1 beats Tier 2; higher weight wins ties).
  const bestByUser = new Map<string, { stake: UserWorldStake; matchedEntity: CanonicalWorldEntity }>();
  for (const r of rows) {
    if (r.tier <= 0 || r.weight < WORLD_MIN_STAKE_WEIGHT) continue;
    if (mutedUsers.has(r.userId)) continue;
    const matchedEntity =
      normalizedEntities.find((e) => e.type === r.entityType && e.key === r.canonicalKey) ?? {
        type: r.entityType,
        key: r.canonicalKey,
        label: r.label,
      };
    const prev = bestByUser.get(r.userId);
    if (!prev || r.tier < prev.stake.tier || (r.tier === prev.stake.tier && r.weight > prev.stake.weight)) {
      bestByUser.set(r.userId, { stake: r, matchedEntity });
    }
  }

  return [...bestByUser.entries()].map(([userId, val]) => ({
    userId,
    stake: val.stake,
    matchedEntity: val.matchedEntity,
  }));
}

export async function hasUserReceivedWorldEvent(
  db: D1Database,
  userId: string,
  eventId: string,
  clusterKey: string,
): Promise<boolean> {
  await ensureWorldAwarenessTables(db);
  const row = await db
    .prepare(
      'select id from user_world_deliveries where user_id = ? and (event_id = ? or cluster_key = ?) limit 1',
    )
    .bind(userId, eventId, clusterKey)
    .first<{ id: string }>();
  return Boolean(row);
}

export async function countRecentUserWorldPushes(
  db: D1Database,
  userId: string,
  sinceMs: number,
): Promise<number> {
  await ensureWorldAwarenessTables(db);
  const row = await db
    .prepare(
      `select count(*) as cnt from user_world_deliveries
       where user_id = ? and delivery_mode = 'push_now' and created_at >= ?`,
    )
    .bind(userId, sinceMs)
    .first<{ cnt: number }>();
  return typeof row?.cnt === 'number' ? row.cnt : 0;
}

export async function hasRecentEntityWorldPush(
  db: D1Database,
  userId: string,
  entityKey: string,
  sinceMs: number,
): Promise<boolean> {
  await ensureWorldAwarenessTables(db);
  const row = await db
    .prepare(
      `select id from user_world_deliveries
       where user_id = ? and matched_entity_key = ? and delivery_mode = 'push_now' and created_at >= ?
       limit 1`,
    )
    .bind(userId, normalizeEntityKey(entityKey), sinceMs)
    .first<{ id: string }>();
  return Boolean(row);
}

export async function recordUserWorldDelivery(
  db: D1Database,
  delivery: UserWorldDelivery,
): Promise<void> {
  await ensureWorldAwarenessTables(db);
  await db
    .prepare(
      `insert or ignore into user_world_deliveries
        (id, user_id, event_id, cluster_key, matched_entity_key, delivery_mode, decision_score,
         delivered_text, alert_id, pulse_consumed_at, engaged_at, dismissed_at, created_at, expires_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      delivery.id,
      delivery.userId,
      delivery.eventId,
      delivery.clusterKey,
      normalizeEntityKey(delivery.matchedEntityKey),
      delivery.deliveryMode,
      delivery.decisionScore,
      delivery.deliveredText,
      delivery.alertId,
      delivery.pulseConsumedAt,
      delivery.engagedAt,
      delivery.dismissedAt,
      delivery.createdAt,
      delivery.expiresAt,
    )
    .run();
}

export async function listPendingPulseWorldEvents(
  db: D1Database,
  userId: string,
  nowMs = Date.now(),
  limit = 4,
): Promise<PendingWorldContextEvent[]> {
  await ensureWorldAwarenessTables(db);
  const { results } = await db
    .prepare(
      `select d.id as deliveryId, d.event_id as eventId, e.event_type as eventType,
              e.title, e.summary, e.source_url as sourceUrl, d.matched_entity_key as matchedEntityKey,
              d.delivery_mode as deliveryMode, e.published_at as publishedAt, d.created_at as createdAt
       from user_world_deliveries d
       join world_events e on e.id = d.event_id
       where d.user_id = ?
         and d.delivery_mode = 'fold_into_pulse'
         and d.pulse_consumed_at is null
         and d.expires_at > ?
       order by e.consequence_score desc, d.created_at desc
       limit ?`,
    )
    .bind(userId, nowMs, limit)
    .all<PendingWorldContextEvent>();
  return results ?? [];
}

export async function markPulseWorldEventsConsumed(
  db: D1Database,
  deliveryIds: string[],
  nowMs = Date.now(),
): Promise<void> {
  if (deliveryIds.length === 0) return;
  await ensureWorldAwarenessTables(db);
  for (const id of deliveryIds) {
    await db
      .prepare('update user_world_deliveries set pulse_consumed_at = ? where id = ?')
      .bind(nowMs, id)
      .run();
  }
}

/**
 * Loads recent world events relevant to this user (`passive_context` and `fold_into_pulse`)
 * so Eevee has natural background awareness in chat even when she chose not to interrupt.
 */
export async function listPassiveWorldContextForUser(
  db: D1Database,
  userId: string,
  nowMs = Date.now(),
  limit = 5,
): Promise<PendingWorldContextEvent[]> {
  await ensureWorldAwarenessTables(db);
  const { results } = await db
    .prepare(
      `select d.id as deliveryId, d.event_id as eventId, e.event_type as eventType,
              e.title, e.summary, e.source_url as sourceUrl, d.matched_entity_key as matchedEntityKey,
              d.delivery_mode as deliveryMode, e.published_at as publishedAt, d.created_at as createdAt
       from user_world_deliveries d
       join world_events e on e.id = d.event_id
       where d.user_id = ?
         and d.delivery_mode in ('passive_context', 'fold_into_pulse')
         and d.dismissed_at is null
         and d.expires_at > ?
       order by d.created_at desc
       limit ?`,
    )
    .bind(userId, nowMs, limit)
    .all<PendingWorldContextEvent>();
  return results ?? [];
}

/**
 * Formats pending `fold_into_pulse` world events for Eevee's morning/evening ambient pulse.
 */
export function formatWorldEventsForPulse(events: PendingWorldContextEvent[]): string {
  if (events.length === 0) return '';
  const lines = events.map(
    (e) => `- [${e.eventType}, ${e.matchedEntityKey}] ${e.title}: ${e.summary}${e.sourceUrl ? ` (${e.sourceUrl})` : ''}`,
  );
  return `External developments affecting the user's tools/interests (mention ONLY if genuinely relevant alongside their day, never like a newsletter):\n${lines.join('\n')}`;
}

/**
 * Formats recent passive world context for chat turns (injected into volatile turn context).
 * Eevee uses this only if the user brings up a related topic — never forces it into unrelated replies.
 */
export function formatPassiveWorldContext(events: PendingWorldContextEvent[]): string {
  if (events.length === 0) return '';
  const lines = events.map(
    (e) => `- [${e.matchedEntityKey}] ${e.title} — ${e.summary.slice(0, 220)}`,
  );
  return `Background world context relevant to the user's tools/location (do NOT bring these up unprompted; use them naturally only if the user mentions a related topic or asks about them):\n${lines.join('\n')}`;
}

/**
 * Checks whether an incoming event's embedding matches any existing recent world event
 * (cosine similarity >= 0.82) for cross-publisher story clustering.
 */
export function findSimilarClusterByVector(
  vector: number[],
  candidates: ReadonlyArray<WorldEventRecord>,
  threshold = 0.82,
): WorldEventRecord | null {
  if (vector.length === 0) return null;
  let best: { event: WorldEventRecord; score: number } | null = null;
  for (const cand of candidates) {
    if (!cand.vector || cand.vector.length !== vector.length) continue;
    const score = cosineSimilarity(vector, cand.vector);
    if (score >= threshold && (!best || score > best.score)) {
      best = { event: cand, score };
    }
  }
  return best?.event ?? null;
}

export async function recordWorldDeliveryFeedback(
  db: D1Database,
  input: {
    userId: string;
    alertId: string;
    outcome: 'engaged' | 'dismissed';
    nowMs?: number;
  },
): Promise<boolean> {
  await ensureWorldAwarenessTables(db);
  const now = input.nowMs ?? Date.now();
  const row = await db
    .prepare(
      `select id, matched_entity_key as matchedEntityKey
       from user_world_deliveries
       where user_id = ? and alert_id = ? limit 1`,
    )
    .bind(input.userId, input.alertId)
    .first<{ id: string; matchedEntityKey: string }>();
  if (!row) return false;

  if (input.outcome === 'engaged') {
    await db
      .prepare('update user_world_deliveries set engaged_at = ? where id = ?')
      .bind(now, row.id)
      .run();
    await db
      .prepare(
        `update user_world_stakes
         set engaged_count = engaged_count + 1,
             ignored_count = 0,
             weight = min(1.5, weight + 0.15),
             last_reinforced_at = ?,
             updated_at = ?
         where user_id = ? and canonical_key = ? and tier > 0`,
      )
      .bind(now, now, input.userId, row.matchedEntityKey)
      .run();
  } else {
    await db
      .prepare('update user_world_deliveries set dismissed_at = ? where id = ?')
      .bind(now, row.id)
      .run();
    await db
      .prepare(
        `update user_world_stakes
         set ignored_count = ignored_count + 1,
             weight = max(0.1, weight * 0.65),
             updated_at = ?
         where user_id = ? and canonical_key = ? and tier > 0`,
      )
      .bind(now, input.userId, row.matchedEntityKey)
      .run();
  }
  return true;
}

export async function getUserWorldLastSyncedAt(db: D1Database, userId: string): Promise<number | null> {
  await ensureWorldAwarenessTables(db);
  const row = await db
    .prepare('select last_synced_at as lastSyncedAt from user_world_sync_state where user_id = ?')
    .bind(userId)
    .first<{ lastSyncedAt: number }>()
    .catch(() => null);
  return typeof row?.lastSyncedAt === 'number' ? row.lastSyncedAt : null;
}

export async function markUserWorldSynced(db: D1Database, userId: string, nowMs = Date.now()): Promise<void> {
  await ensureWorldAwarenessTables(db);
  await db
    .prepare(
      `insert into user_world_sync_state (user_id, last_synced_at) values (?, ?)
       on conflict(user_id) do update set last_synced_at = excluded.last_synced_at`,
    )
    .bind(userId, nowMs)
    .run();
}

/**
 * Returns only users whose stakes have NEVER been synced or whose last sync is older
 * than `staleBeforeMs` (e.g. 24h), preventing cold Worker isolates from re-scanning all users.
 */
export async function listStaleStakeSyncUserIds(
  db: D1Database,
  staleBeforeMs: number,
  limit = 25,
): Promise<string[]> {
  await ensureWorldAwarenessTables(db);
  const { results } = await db
    .prepare(
      `select u."id" as id
       from "user" u
       left join user_world_sync_state s on s.user_id = u."id"
       where s.last_synced_at is null or s.last_synced_at < ?
       order by coalesce(s.last_synced_at, 0) asc
       limit ?`,
    )
    .bind(staleBeforeMs, limit)
    .all<{ id: string }>()
    .catch(() => ({ results: [] }));
  return (results ?? []).map((r) => r.id);
}

/**
 * Returns titles of world events already delivered (`push_now` or `fold_into_pulse`)
 * to a user for a given entity within the last 72h for day-2 follow-up deduplication.
 */
export async function listRecentUserEntityEventTitles(
  db: D1Database,
  userId: string,
  entityKey: string,
  sinceMs: number,
): Promise<string[]> {
  await ensureWorldAwarenessTables(db);
  const { results } = await db
    .prepare(
      `select e.title
       from user_world_deliveries d
       join world_events e on e.id = d.event_id
       where d.user_id = ?
         and d.matched_entity_key = ?
         and d.delivery_mode in ('push_now', 'fold_into_pulse')
         and d.created_at >= ?
       order by d.created_at desc
       limit 8`,
    )
    .bind(userId, normalizeEntityKey(entityKey), sinceMs)
    .all<{ title: string }>()
    .catch(() => ({ results: [] }));
  return (results ?? []).map((r) => r.title);
}

export async function listRecentUserWorldDeliveries(
  db: D1Database,
  userId: string,
  limit = 20,
): Promise<
  Array<
    UserWorldDelivery & {
      title: string;
      eventType: WorldEventType;
      sourceUrl: string;
    }
  >
> {
  await ensureWorldAwarenessTables(db);
  const { results } = await db
    .prepare(
      `select d.id, d.user_id as userId, d.event_id as eventId, d.cluster_key as clusterKey,
              d.matched_entity_key as matchedEntityKey, d.delivery_mode as deliveryMode,
              d.decision_score as decisionScore, d.delivered_text as deliveredText,
              d.alert_id as alertId, d.pulse_consumed_at as pulseConsumedAt,
              d.engaged_at as engagedAt, d.dismissed_at as dismissedAt,
              d.created_at as createdAt, d.expires_at as expiresAt,
              e.title, e.event_type as eventType, e.source_url as sourceUrl
       from user_world_deliveries d
       join world_events e on e.id = d.event_id
       where d.user_id = ?
       order by d.created_at desc
       limit ?`,
    )
    .bind(userId, limit)
    .all<
      UserWorldDelivery & {
        title: string;
        eventType: WorldEventType;
        sourceUrl: string;
      }
    >();
  return results ?? [];
}
