/**
 * Typed per-user Stakes Graph synchronization & behavioral feedback calibration.
 *
 * Infers Tier 1 (direct exposure) and Tier 2 (reinforced active stakes) automatically
 * from signals Eevee already holds in D1 without exposing secrets or adding Settings UI,
 * and handles explicit negative feedback ("don't care about X") + implicit ignore decay.
 *
 * Pure module (zero `cloudflare:workers` imports).
 */

import { parseStoredLocation } from '../context/ambient.js';
import { parseSettingsJson } from '../settings.js';
import {
  extractUnambiguousEntitiesFromText,
  normalizeEntityKey,
  resolveEntitiesFromLocation,
  resolveEntitiesFromService,
} from './feeds.js';
import {
  ensureWorldAwarenessTables,
  getUserWorldLastSyncedAt,
  markUserWorldSynced,
  recordWorldDeliveryFeedback,
  upsertUserWorldStake,
} from './store.js';
import {
  WORLD_TIER2_DECAY_MS,
  type CanonicalWorldEntity,
} from './types.js';

export interface SyncUserStakesSummary {
  userId: string;
  tier1Upserted: number;
  tier2Upserted: number;
  skipped?: boolean;
}

const SYNC_THROTTLE_MS = 6 * 60 * 60_000;
const TRIP_STAKE_DEFAULT_TTL_MS = 14 * 24 * 60 * 60_000;
const lastSyncedAtByUser = new Map<string, number>();

export function clearStakesSyncCache(): void {
  lastSyncedAtByUser.clear();
}

const TRIP_DESTINATION_RE =
  /\b(?:[Ff]lying to|[Ff]light to|[Tt]rip to|[Tt]raveling to|[Tt]ravelling to|[Hh]eading to|[Gg]oing to|[Vv]isiting|[Hh]otel in|[Cc]onference in)\s+([A-Z][a-zA-Z]{2,}(?:\s+[A-Z][a-zA-Z]{2,}){0,2})\b/g;

const TRIP_NON_PLACES = new Set([
  'the', 'this', 'next', 'friday', 'monday', 'tuesday', 'wednesday', 'thursday',
  'saturday', 'sunday', 'work', 'home', 'office', 'school', 'gym', 'dinner',
  'lunch', 'meeting', 'airport', 'hotel', 'terminal', 'gate', 'downtown',
]);

/**
 * Extracts upcoming travel destination cities from active memory threads/facts
 * (e.g. "Flying to Tokyo next Friday", "Trip to New York") as temporary Tier 1
 * `place` stakes so severe weather/travel disruptions alert the user before departure.
 */
export function extractUpcomingTripPlaces(text: string): CanonicalWorldEntity[] {
  const out = new Map<string, CanonicalWorldEntity>();
  TRIP_DESTINATION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TRIP_DESTINATION_RE.exec(text)) !== null) {
    const rawWords = (match[1] ?? '').trim().split(/\s+/);
    // Drop trailing temporal/non-place words like "Tokyo Friday" -> "Tokyo".
    while (rawWords.length > 0 && TRIP_NON_PLACES.has(rawWords[rawWords.length - 1]!.toLowerCase())) {
      rawWords.pop();
    }
    if (rawWords.length === 0 || rawWords.some((w) => TRIP_NON_PLACES.has(w.toLowerCase()))) continue;
    const rawCity = rawWords.join(' ');
    if (rawCity.length < 3) continue;
    const key = normalizeEntityKey(rawCity);
    if (!key || key.length < 3) continue;
    out.set(key, { type: 'place', key, label: rawCity });
  }
  return [...out.values()];
}

/**
 * Fast single-item write-time stake upsert when a user saves a Vault item, connects an MCP,
 * or moves to a new city — avoids needing cron to poll all users.
 */
export async function upsertServiceStakeOnWrite(
  db: D1Database,
  input: {
    userId: string;
    source: 'mcp' | 'vault';
    name?: string | null;
    url?: string | null;
    nowMs?: number;
  },
): Promise<number> {
  const now = input.nowMs ?? Date.now();
  const entities = resolveEntitiesFromService({ name: input.name, url: input.url });
  let count = 0;
  for (const ent of entities) {
    const ok = await upsertUserWorldStake(db, {
      userId: input.userId,
      entityType: ent.type,
      canonicalKey: ent.key,
      label: ent.label,
      tier: 1,
      source: input.source,
      reason:
        input.source === 'vault'
          ? `Saved ${ent.label} account in Vault`
          : `Connected ${input.name?.trim() || ent.label}`,
      weight: 1.0,
      expiresAt: null,
      nowMs: now,
    });
    if (ok) count += 1;
  }
  return count;
}

/**
 * Fast write-time stake upsert when `saveUserLocation` persists a new city.
 */
export async function upsertLocationStakeOnWrite(
  db: D1Database,
  userId: string,
  location: { city?: string | null; region?: string | null; country?: string | null },
  nowMs = Date.now(),
): Promise<number> {
  const entities = resolveEntitiesFromLocation(location);
  let count = 0;
  for (const ent of entities) {
    const ok = await upsertUserWorldStake(db, {
      userId,
      entityType: ent.type,
      canonicalKey: ent.key,
      label: ent.label,
      tier: 1,
      source: 'location',
      reason: `Current location (${ent.label})`,
      weight: 1.0,
      expiresAt: null,
      nowMs,
    });
    if (ok) count += 1;
  }
  return count;
}

/**
 * Syncs a user's Tier 1 (direct exposure) and Tier 2 (reinforced active stakes)
 * from existing D1 tables:
 * - `mcp_connections` (connected MCP tools)
 * - `account` (OAuth providers like Google, GitHub, Apple)
 * - `vault_items` (ONLY title & url metadata — never decrypts values)
 * - `user_settings.lastLocation` (city/region)
 * - `memory_items` (reinforced facts/threads + upcoming trip destinations)
 *
 * Uses a persistent D1 `user_world_sync_state` cursor (plus hot isolate cache) so cold
 * Worker isolates never re-scan already-synced users. Never overwrites explicit mutes (`tier = -1`).
 */
export async function syncUserWorldStakes(
  db: D1Database,
  userId: string,
  opts: { force?: boolean; nowMs?: number } = {},
): Promise<SyncUserStakesSummary> {
  const now = opts.nowMs ?? Date.now();
  const prevHot = lastSyncedAtByUser.get(userId);
  if (!opts.force && prevHot !== undefined && now - prevHot < SYNC_THROTTLE_MS) {
    return { userId, tier1Upserted: 0, tier2Upserted: 0, skipped: true };
  }

  await ensureWorldAwarenessTables(db);
  if (!opts.force) {
    const prevPersisted = await getUserWorldLastSyncedAt(db, userId);
    if (prevPersisted !== null && now - prevPersisted < SYNC_THROTTLE_MS) {
      lastSyncedAtByUser.set(userId, prevPersisted);
      return { userId, tier1Upserted: 0, tier2Upserted: 0, skipped: true };
    }
  }
  let tier1Upserted = 0;
  let tier2Upserted = 0;

  const [mcpRows, oauthRows, vaultRows, settingsRow, memoryRows] = await Promise.all([
    db
      .prepare(
        `select name, url from mcp_connections
         where user_id = ? and enabled = 1 and state = 'connected' limit 40`,
      )
      .bind(userId)
      .all<{ name: string; url: string }>()
      .then((r) => r.results ?? [])
      .catch(() => []),
    db
      .prepare('select "providerId" as providerId from "account" where "userId" = ? limit 20')
      .bind(userId)
      .all<{ providerId: string }>()
      .then((r) => r.results ?? [])
      .catch(() => []),
    db
      .prepare('select title, url from vault_items where user_id = ? limit 80')
      .bind(userId)
      .all<{ title: string; url: string | null }>()
      .then((r) => r.results ?? [])
      .catch(() => []),
    db
      .prepare('select settings_json as settingsJson from user_settings where user_id = ?')
      .bind(userId)
      .first<{ settingsJson: string }>()
      .catch(() => null),
    db
      .prepare(
        `select kind, text, salience, mention_count as mentionCount, expires_at as expiresAt
         from memory_items
         where user_id = ? and status = 'active'
           and kind in ('fact', 'thread', 'habit', 'preference')
           and (mention_count >= 2 or salience >= 0.78)
           and (expires_at is null or expires_at > ?)
         order by salience desc, mention_count desc
         limit 60`,
      )
      .bind(userId, now)
      .all<{
        kind: string;
        text: string;
        salience: number;
        mentionCount: number;
        expiresAt: number | null;
      }>()
      .then((r) => r.results ?? [])
      .catch(() => []),
  ]);

  // 1. Tier 1: Connected MCP services
  for (const row of mcpRows) {
    const entities = resolveEntitiesFromService({ name: row.name, url: row.url });
    for (const ent of entities) {
      const ok = await upsertUserWorldStake(db, {
        userId,
        entityType: ent.type,
        canonicalKey: ent.key,
        label: ent.label,
        tier: 1,
        source: 'mcp',
        reason: `Connected ${row.name}`,
        weight: 1.0,
        expiresAt: null,
        nowMs: now,
      });
      if (ok) tier1Upserted += 1;
    }
  }

  // 2. Tier 1: OAuth accounts (Google, GitHub, Apple, etc.)
  for (const row of oauthRows) {
    if (!row.providerId || row.providerId === 'credential' || row.providerId === 'email-otp') continue;
    const entities = resolveEntitiesFromService({ name: row.providerId });
    for (const ent of entities) {
      const ok = await upsertUserWorldStake(db, {
        userId,
        entityType: ent.type,
        canonicalKey: ent.key,
        label: ent.label,
        tier: 1,
        source: 'oauth',
        reason: `Signed in with ${ent.label}`,
        weight: 0.95,
        expiresAt: null,
        nowMs: now,
      });
      if (ok) tier1Upserted += 1;
    }
  }

  // 3. Tier 1: Vault metadata (titles & URLs only — never touches sealed secrets)
  for (const row of vaultRows) {
    const entities = resolveEntitiesFromService({ name: row.title, url: row.url });
    for (const ent of entities) {
      const ok = await upsertUserWorldStake(db, {
        userId,
        entityType: ent.type,
        canonicalKey: ent.key,
        label: ent.label,
        tier: 1,
        source: 'vault',
        reason: `Saved ${ent.label} account in Vault`,
        weight: 1.0,
        expiresAt: null,
        nowMs: now,
      });
      if (ok) tier1Upserted += 1;
    }
  }

  // 4. Tier 1: Current city/region from ambient location
  const parsedSettings = parseSettingsJson(settingsRow?.settingsJson);
  const location = parseStoredLocation(parsedSettings.lastLocation);
  if (location) {
    for (const ent of resolveEntitiesFromLocation(location)) {
      const ok = await upsertUserWorldStake(db, {
        userId,
        entityType: ent.type,
        canonicalKey: ent.key,
        label: ent.label,
        tier: 1,
        source: 'location',
        reason: `Current location (${ent.label})`,
        weight: 1.0,
        expiresAt: null,
        nowMs: now,
      });
      if (ok) tier1Upserted += 1;
    }
  }

  // 5. Tier 2: Reinforced memory items + Tier 1 upcoming trip cities (skips single passing mentions)
  for (const item of memoryRows) {
    const entities = extractUnambiguousEntitiesFromText(item.text);
    const expiresAt = item.expiresAt ?? now + WORLD_TIER2_DECAY_MS;
    const isStrongFact = item.kind === 'fact' && item.mentionCount >= 3 && item.salience >= 0.85;
    for (const ent of entities) {
      const ok = await upsertUserWorldStake(db, {
        userId,
        entityType: ent.type,
        canonicalKey: ent.key,
        label: ent.label,
        tier: isStrongFact ? 1 : 2,
        source: 'memory',
        reason: `Active memory: ${item.text.replace(/\s+/g, ' ').trim().slice(0, 110)}`,
        weight: Math.min(1.0, Math.max(0.65, item.salience)),
        expiresAt: isStrongFact ? null : expiresAt,
        nowMs: now,
      });
      if (ok) {
        if (isStrongFact) tier1Upserted += 1;
        else tier2Upserted += 1;
      }
    }

    // Upcoming trip destinations -> temporary Tier 1 place stakes with automatic expiry
    for (const tripPlace of extractUpcomingTripPlaces(item.text)) {
      const ok = await upsertUserWorldStake(db, {
        userId,
        entityType: 'place',
        canonicalKey: tripPlace.key,
        label: tripPlace.label,
        tier: 1,
        source: 'memory',
        reason: `Upcoming trip: ${item.text.replace(/\s+/g, ' ').trim().slice(0, 110)}`,
        weight: 0.95,
        expiresAt: item.expiresAt ?? now + TRIP_STAKE_DEFAULT_TTL_MS,
        nowMs: now,
      });
      if (ok) tier1Upserted += 1;
    }
  }

  await markUserWorldSynced(db, userId, now).catch(() => {});
  lastSyncedAtByUser.set(userId, now);
  return { userId, tier1Upserted, tier2Upserted };
}

const MUTE_INTENT_PATTERNS: readonly RegExp[] = [
  /\b(?:stop|quit|don't|do not|never)\s+(?:telling|notifying|updating|pinging|alerting|bothering|messaging)\s+(?:me\s+)?(?:about|with|on)\s+([a-z0-9][a-z0-9 .\-+/]{1,40})/i,
  /\b(?:don't|do not)\s+care\s+about\s+([a-z0-9][a-z0-9 .\-+/]{1,40})/i,
  /\b(?:mute|ignore|no more)\s+(?:news|alerts|updates|notifications)\s+(?:about|for|on)\s+([a-z0-9][a-z0-9 .\-+/]{1,40})/i,
  /\b(?:mute|ignore)\s+([a-z0-9][a-z0-9 .\-+/]{1,30})\s+(?:news|alerts|updates|notifications)\b/i,
];

/**
 * Deterministically detects explicit negative feedback in user chat messages
 * (e.g. "stop telling me about Nvidia", "I don't care about crypto news") so the
 * topic is immediately hard-blocked (`tier = -1`) in SQL before any LLM runs.
 */
export function detectWorldMuteTargets(userMessage: string): CanonicalWorldEntity[] {
  const trimmed = userMessage.trim();
  if (!trimmed || trimmed.length > 400) return [];
  const targets = new Map<string, CanonicalWorldEntity>();

  const add = (ent: CanonicalWorldEntity) => {
    const key = normalizeEntityKey(ent.key);
    if (!key || key.length < 2) return;
    targets.set(`${ent.type}:${key}`, { type: ent.type, key, label: ent.label });
  };

  for (const pattern of MUTE_INTENT_PATTERNS) {
    const match = pattern.exec(trimmed);
    const rawPhrase = match?.[1]
      ?.replace(/\b(news|alerts|updates|notifications|anymore|please|thanks|stuff)\b/gi, ' ')
      .replace(/[.,!?;:]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!rawPhrase || rawPhrase.length < 2) continue;

    const known = resolveEntitiesFromService({ name: rawPhrase });
    if (known.length > 0) {
      for (const ent of known) add(ent);
    } else {
      const key = normalizeEntityKey(rawPhrase);
      if (key && key.length >= 2) {
        add({ type: 'org', key, label: rawPhrase });
        add({ type: 'topic', key, label: rawPhrase });
      }
    }
  }

  return [...targets.values()];
}

/**
 * Records explicit negative mute intents or positive engagement when a user sends a chat message.
 * - If the user explicitly asks to stop hearing about a topic, inserts `tier = -1` stakes.
 * - If the user replies within 2 hours to a recent world alert (and didn't mute it), boosts stake affinity.
 */
export async function processUserChatWorldFeedback(
  db: D1Database,
  userId: string,
  userText: string,
  nowMs = Date.now(),
): Promise<{ muted: CanonicalWorldEntity[]; engagedAlertId: string | null }> {
  await ensureWorldAwarenessTables(db);
  const muted = detectWorldMuteTargets(userText);

  for (const target of muted) {
    await upsertUserWorldStake(db, {
      userId,
      entityType: target.type,
      canonicalKey: target.key,
      label: target.label,
      tier: -1,
      source: 'explicit_mute',
      reason: `User muted via chat: "${userText.slice(0, 120)}"`,
      weight: 0,
      expiresAt: null,
      nowMs,
    });
  }

  // If the user explicitly muted something, also mark any very recent world push as dismissed.
  const recentWindow = nowMs - 2 * 60 * 60_000;
  const latestWorldPush = await db
    .prepare(
      `select alert_id as alertId, matched_entity_key as matchedEntityKey
       from user_world_deliveries
       where user_id = ? and delivery_mode = 'push_now' and alert_id is not null
         and engaged_at is null and dismissed_at is null
         and created_at >= ?
       order by created_at desc limit 1`,
    )
    .bind(userId, recentWindow)
    .first<{ alertId: string; matchedEntityKey: string }>()
    .catch(() => null);

  if (!latestWorldPush?.alertId) {
    return { muted, engagedAlertId: null };
  }

  if (muted.length > 0) {
    await recordWorldDeliveryFeedback(db, {
      userId,
      alertId: latestWorldPush.alertId,
      outcome: 'dismissed',
      nowMs,
    });
    return { muted, engagedAlertId: null };
  }

  // Check if the user's message references the alerted entity or directly replies to it.
  const normalizedReply = normalizeEntityKey(userText);
  const mentionsEntity =
    normalizedReply.includes(latestWorldPush.matchedEntityKey) ||
    /\b(thanks|thank you|good catch|oh no|whoa|wait|what happened|rotate|password|affected|link|more details|check my)\b/i.test(
      userText,
    );

  if (mentionsEntity) {
    await recordWorldDeliveryFeedback(db, {
      userId,
      alertId: latestWorldPush.alertId,
      outcome: 'engaged',
      nowMs,
    });
    return { muted, engagedAlertId: latestWorldPush.alertId };
  }

  return { muted, engagedAlertId: null };
}

/**
 * Implicit negative decay: decays stakes for world push alerts sent > 24h ago
 * that the user never engaged with (no reply/follow-up) so noisy entities naturally
 * fall below the notification threshold.
 */
export async function decayIgnoredWorldAlerts(
  db: D1Database,
  nowMs = Date.now(),
): Promise<number> {
  await ensureWorldAwarenessTables(db);
  const olderThan = nowMs - 24 * 60 * 60_000;
  const recentCutoff = nowMs - 7 * 24 * 60 * 60_000;

  const { results } = await db
    .prepare(
      `select id, user_id as userId, alert_id as alertId
       from user_world_deliveries
       where delivery_mode = 'push_now'
         and alert_id is not null
         and engaged_at is null
         and dismissed_at is null
         and created_at <= ?
         and created_at >= ?
       limit 50`,
    )
    .bind(olderThan, recentCutoff)
    .all<{ id: string; userId: string; alertId: string }>()
    .catch(() => ({ results: [] }));

  let decayed = 0;
  for (const row of results ?? []) {
    const ok = await recordWorldDeliveryFeedback(db, {
      userId: row.userId,
      alertId: row.alertId,
      outcome: 'dismissed',
      nowMs,
    });
    if (ok) decayed += 1;
  }
  return decayed;
}
