import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  clusterRawWorldItems,
  evaluateUserWorldBatch,
  fanOutPendingWorldEvents,
  getSharedDraftCacheKey,
  ingestGlobalWorldEvents,
  isCorroboratedCluster,
  isOvernightLocalHour,
  resolveGuardedDeliveryMode,
  runWorldPulseCycle,
  tryDeterministicPrimaryExtract,
  WORLD_DECISION_PROMPT_CACHE_KEY,
  WORLD_DECISION_SHARED_RUBRIC_PREFIX,
} from '../src/world/engine.js';
import {
  buildGoogleNewsRssUrl,
  extractUnambiguousEntitiesFromText,
  fetchWorldFeed,
  parseCisaKevJson,
  parseHibpBreachesJson,
  parseHnAlgoliaJson,
  parseNwsAlertsJson,
  parseRssOrAtomFeed,
  parseStripeStatusJson,
  resolveEntitiesFromLocation,
  resolveEntitiesFromService,
} from '../src/world/feeds.js';
import {
  clearStakesSyncCache,
  decayIgnoredWorldAlerts,
  detectWorldMuteTargets,
  extractUpcomingTripPlaces,
  processUserChatWorldFeedback,
  syncUserWorldStakes,
  upsertServiceStakeOnWrite,
} from '../src/world/stakes.js';
import {
  formatPassiveWorldContext,
  formatWorldEventsForPulse,
  listPassiveWorldContextForUser,
  listPendingPulseWorldEvents,
  listStaleStakeSyncUserIds,
  listUserWorldStakes,
  markPulseWorldEventsConsumed,
  upsertUserWorldStake,
} from '../src/world/store.js';
import type { RawWorldFeedItem, WorldEventRecord, WorldFeedDefinition } from '../src/world/types.js';

const worldMigrationSql = readFileSync(
  fileURLToPath(new URL('../migrations/0031_world_awareness.sql', import.meta.url)),
  'utf8',
);

function createTestD1(): D1Database & { sqlite: DatabaseSync; close(): void } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    create table "user" ("id" text primary key, "name" text, "email" text, "updatedAt" integer);
    create table "account" ("id" text primary key, "providerId" text not null, "userId" text not null);
    create table mcp_connections (id text primary key, user_id text not null, name text not null, url text not null, enabled integer not null default 1, state text not null default 'connected');
    create table vault_items (id text primary key, user_id text not null, name text not null, title text not null, kind text not null, url text, fields text not null default '[]', value_enc text not null default '');
    create table user_settings (user_id text primary key, settings_json text not null default '{}');
    create table memory_items (id text primary key, user_id text not null, kind text not null, text text not null, salience real not null default 0.5, mention_count integer not null default 1, status text not null default 'active', expires_at integer);
    create table chat_messages (id text primary key, user_id text not null, role text not null, text text not null, created_at integer not null);
  `);
  sqlite.exec(worldMigrationSql);

  const makeStmt = (sql: string, params: unknown[] = []): D1PreparedStatement => {
    const stmt: Partial<D1PreparedStatement> = {
      bind(...values: unknown[]) {
        return makeStmt(sql, values);
      },
      async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
        const prepared = sqlite.prepare(sql);
        const row = prepared.get(...(params as Array<string | number | null>)) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        if (col) return (row[col] as T) ?? null;
        return row as T;
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const prepared = sqlite.prepare(sql);
        const rows = prepared.all(...(params as Array<string | number | null>)) as T[];
        return {
          results: rows,
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const prepared = sqlite.prepare(sql);
        const info = prepared.run(...(params as Array<string | number | null>));
        return {
          results: [] as T[],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
            changed_db: Number(info.changes ?? 0) > 0,
            changes: Number(info.changes ?? 0),
          },
        };
      },
    };
    return stmt as D1PreparedStatement;
  };

  return {
    sqlite,
    prepare(sql: string) {
      return makeStmt(sql);
    },
    close() {
      sqlite.close();
    },
  } as unknown as D1Database & { sqlite: DatabaseSync; close(): void };
}

test('parses Atom, RSS 2.0, CISA KEV, and Stripe status feeds + handles 304 ETag caching', async () => {
  const now = Date.parse('2027-01-01T19:00:00Z');
  const atomFeed: WorldFeedDefinition = {
    id: 'status:anthropic',
    name: 'Anthropic Status',
    url: 'https://status.anthropic.com/history.atom',
    kind: 'statuspage',
    isPrimarySource: true,
    fixedEntity: { type: 'org', key: 'anthropic', label: 'Anthropic' },
    pollIntervalMinutes: 15,
  };

  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom">
    <entry>
      <id>inc-1</id>
      <title>Elevated error rates on Claude API</title>
      <link rel="alternate" href="https://status.anthropic.com/incidents/1"/>
      <updated>2027-01-01T18:30:00Z</updated>
      <summary><![CDATA[<p>Investigating elevated 5xx errors across Claude API endpoints.</p>]]></summary>
    </entry>
  </feed>`;

  const atomItems = parseRssOrAtomFeed(atomXml, atomFeed, now);
  assert.equal(atomItems.length, 1);
  assert.equal(atomItems[0]!.guid, 'inc-1');
  assert.equal(atomItems[0]!.url, 'https://status.anthropic.com/incidents/1');
  assert.match(atomItems[0]!.summary, /Investigating elevated 5xx/);

  const rssFeed: WorldFeedDefinition = {
    id: 'rss:techcrunch',
    name: 'TechCrunch',
    url: 'https://techcrunch.com/feed/',
    kind: 'breaking_rss',
    isPrimarySource: false,
    pollIntervalMinutes: 30,
  };
  const rssXml = `<rss><channel><item><title>Anthropic &amp; Claude data exposure</title><link>https://tc.example/1</link><description>Some Claude users&#39; data was shared by mistake.</description><pubDate>Fri, 01 Jan 2027 18:00:00 GMT</pubDate></item></channel></rss>`;
  const rssItems = parseRssOrAtomFeed(rssXml, rssFeed, now);
  assert.equal(rssItems.length, 1);
  assert.equal(rssItems[0]!.title, 'Anthropic & Claude data exposure');
  assert.match(rssItems[0]!.summary, /users' data/);

  const cisaFeed: WorldFeedDefinition = {
    id: 'security:cisa_kev',
    name: 'CISA KEV',
    url: 'https://cisa.example/kev.json',
    kind: 'cisa_kev',
    isPrimarySource: true,
    pollIntervalMinutes: 60,
  };
  const kevItems = parseCisaKevJson(
    JSON.stringify({
      vulnerabilities: [
        {
          cveID: 'CVE-2027-0001',
          vendorProject: 'Cloudflare',
          product: 'Tunnel',
          vulnerabilityName: 'Auth Bypass',
          dateAdded: '2027-01-01',
          shortDescription: 'Actively exploited in the wild.',
          requiredAction: 'Apply patch immediately.',
        },
        {
          cveID: 'CVE-2020-9999',
          vendorProject: 'OldVendor',
          product: 'Legacy',
          dateAdded: '2020-01-01',
        },
      ],
    }),
    cisaFeed,
    now,
  );
  assert.equal(kevItems.length, 1);
  assert.equal(kevItems[0]!.guid, 'CVE-2027-0001');

  const stripeItems = parseStripeStatusJson(
    JSON.stringify({
      largestatus: 'degraded',
      message: 'API latency elevated',
      incidents: [{ id: 'st-1', title: 'Checkout delays', message: 'Investigating elevated latency' }],
    }),
    { ...atomFeed, id: 'status:stripe', name: 'Stripe Status' },
    now,
  );
  assert.equal(stripeItems.length, 1);
  assert.match(stripeItems[0]!.title, /Checkout delays/);

  // Conditional 304 fetch
  let sentIfNoneMatch: string | null = null;
  const fetchRes = await fetchWorldFeed(atomFeed, {
    etag: '"abc123"',
    nowMs: now,
    fetchImpl: async (_url, init) => {
      sentIfNoneMatch = new Headers(init?.headers).get('if-none-match');
      return new Response(null, { status: 304, headers: { etag: '"abc123"' } });
    },
  });
  assert.equal(sentIfNoneMatch, '"abc123"');
  assert.equal(fetchRes.ok, true);
  assert.equal(fetchRes.notModified, true);
  assert.equal(fetchRes.items.length, 0);
});

test('entity canonicalization disambiguates brands and avoids ambiguous words like apple pie', () => {
  const claudeEnts = resolveEntitiesFromService({ name: 'Claude', url: 'https://claude.ai' });
  assert.ok(claudeEnts.some((e) => e.type === 'org' && e.key === 'anthropic'));
  assert.ok(claudeEnts.some((e) => e.type === 'product' && e.key === 'claude'));

  const customVault = resolveEntitiesFromService({ name: 'Work CRM', url: 'https://app.hubspot.com/login' });
  assert.ok(customVault.some((e) => e.type === 'org' && e.key === 'hubspot'));

  const placeEnts = resolveEntitiesFromLocation({ city: 'Mexico City', country: 'MX' });
  assert.deepEqual(placeEnts, [{ type: 'place', key: 'mexico_city', label: 'Mexico City, MX' }]);

  // Ambiguous single words should not false-trigger from bare text
  const pieEntities = extractUnambiguousEntitiesFromText('I baked an apple pie with slack time and a linear chart');
  assert.equal(pieEntities.length, 0);

  // Unambiguous brands do match
  const realEntities = extractUnambiguousEntitiesFromText('Anthropic confirmed some Claude users data was shared');
  assert.ok(realEntities.some((e) => e.key === 'anthropic'));
  assert.ok(realEntities.some((e) => e.key === 'claude'));
});

test('clustering and corroboration reject single-outlet RSS rumors and accept 2+ sources or primary feeds', () => {
  const now = Date.parse('2027-01-01T19:00:00Z');
  const items: RawWorldFeedItem[] = [
    // Single-outlet rumor (should NOT be corroborated)
    {
      feedId: 'rss:theverge',
      feedName: 'The Verge',
      feedKind: 'breaking_rss',
      isPrimarySource: false,
      guid: 'rumor-1',
      title: 'Rumor: Stripe might redesign its logo next year',
      summary: 'Speculation about minor branding tweak.',
      url: 'https://verge.example/rumor',
      publishedAt: now,
    },
    // Multi-outlet corroborated story (2 independent publishers)
    {
      feedId: 'rss:techcrunch',
      feedName: 'TechCrunch',
      feedKind: 'breaking_rss',
      isPrimarySource: false,
      guid: 'anth-1',
      title: 'Anthropic says it shared some Claude users data by mistake',
      summary: 'Anthropic confirmed a bug exposed some user chats.',
      url: 'https://tc.example/anth',
      publishedAt: now,
    },
    {
      feedId: 'rss:arstechnica',
      feedName: 'Ars Technica',
      feedKind: 'breaking_rss',
      isPrimarySource: false,
      guid: 'anth-2',
      title: 'Anthropic discloses bug that shared Claude users data by mistake',
      summary: 'Company is contacting affected Claude customers.',
      url: 'https://ars.example/anth',
      publishedAt: now - 60_000,
    },
    // Primary statuspage resolved maintenance (corroborated, but filtered by consequence score)
    {
      feedId: 'status:github',
      feedName: 'GitHub Status',
      feedKind: 'statuspage',
      isPrimarySource: true,
      guid: 'gh-maint',
      title: 'Scheduled maintenance completed',
      summary: 'This incident has been resolved.',
      url: 'https://githubstatus.com/1',
      publishedAt: now,
      fixedEntity: { type: 'org', key: 'github', label: 'GitHub' },
    },
  ];

  const clusters = clusterRawWorldItems(items);
  assert.equal(clusters.length, 3);

  const rumorCluster = clusters.find((c) => c.items.some((i) => i.guid === 'rumor-1'))!;
  assert.equal(isCorroboratedCluster(rumorCluster), false);

  const breachCluster = clusters.find((c) => c.items.some((i) => i.guid === 'anth-1'))!;
  assert.equal(breachCluster.sourceNames.length, 2);
  assert.equal(isCorroboratedCluster(breachCluster), true);

  const maintCluster = clusters.find((c) => c.items.some((i) => i.guid === 'gh-maint'))!;
  const extractedMaint = tryDeterministicPrimaryExtract(maintCluster);
  assert.ok(extractedMaint);
  assert.equal(extractedMaint!.consequenceScore < 0.65, true);
});

test('syncUserWorldStakes extracts Tier 1 & reinforced Tier 2 stakes while ignoring single passing mentions and preserving mutes', async () => {
  clearStakesSyncCache();
  const db = createTestD1();
  try {
    const now = Date.parse('2027-01-01T19:00:00Z');
    db.sqlite.prepare('insert into "user" ("id", "name", "email", "updatedAt") values (?, ?, ?, ?)').run('u1', 'Alex', 'alex@example.com', now);
    db.sqlite.prepare('insert into mcp_connections (id, user_id, name, url, enabled, state) values (?, ?, ?, ?, 1, ?)').run('m1', 'u1', 'GitHub', 'https://api.github.com/mcp', 'connected');
    db.sqlite.prepare('insert into "account" ("id", "providerId", "userId") values (?, ?, ?)').run('a1', 'google', 'u1');
    db.sqlite.prepare('insert into vault_items (id, user_id, name, title, kind, url) values (?, ?, ?, ?, ?, ?)').run('v1', 'u1', 'claude_login', 'Claude', 'login', 'https://claude.ai');
    db.sqlite.prepare('insert into user_settings (user_id, settings_json) values (?, ?)').run('u1', JSON.stringify({ lastLocation: { city: 'Mexico City', country: 'MX', timezone: 'America/Mexico_City' } }));
    // Reinforced memory (should become Tier 2 stake)
    db.sqlite.prepare('insert into memory_items (id, user_id, kind, text, salience, mention_count, status) values (?, ?, ?, ?, ?, ?, ?)').run('mem1', 'u1', 'thread', 'Migrating billing webhooks to Stripe this quarter', 0.8, 2, 'active');
    // Single passing mention (must NOT become a stake!)
    db.sqlite.prepare('insert into memory_items (id, user_id, kind, text, salience, mention_count, status) values (?, ?, ?, ?, ?, ?, ?)').run('mem2', 'u1', 'episode', 'Saw a random tweet about Coinbase yesterday', 0.45, 1, 'active');

    const res = await syncUserWorldStakes(db, 'u1', { force: true, nowMs: now });
    assert.ok(res.tier1Upserted >= 4);
    assert.equal(res.tier2Upserted, 1);

    const stakes = await listUserWorldStakes(db, 'u1', { nowMs: now });
    const keys = new Set(stakes.map((s) => `${s.entityType}:${s.canonicalKey}:t${s.tier}`));
    assert.ok(keys.has('org:github:t1'));
    assert.ok(keys.has('org:google:t1'));
    assert.ok(keys.has('org:anthropic:t1'));
    assert.ok(keys.has('product:claude:t1'));
    assert.ok(keys.has('place:mexico_city:t1'));
    assert.ok(keys.has('org:stripe:t2'));
    assert.equal(stakes.some((s) => s.canonicalKey === 'coinbase'), false);

    // User explicitly mutes Stripe in chat -> must survive future re-syncs
    const muteTargets = detectWorldMuteTargets('stop telling me about Stripe updates please');
    assert.ok(muteTargets.some((t) => t.key === 'stripe'));

    await processUserChatWorldFeedback(db, 'u1', 'stop telling me about Stripe updates please', now + 1000);
    await syncUserWorldStakes(db, 'u1', { force: true, nowMs: now + 2000 });

    const allAfterMute = await listUserWorldStakes(db, 'u1', { includeMuted: true, nowMs: now + 2000 });
    const stripeStake = allAfterMute.find((s) => s.canonicalKey === 'stripe');
    assert.equal(stripeStake?.tier, -1);
  } finally {
    db.close();
  }
});

test('full global pulse fans out push_now, fold_into_pulse, passive_context, blocks muted users before LLM, and calibrates on feedback', async () => {
  clearStakesSyncCache();
  const db = createTestD1();
  try {
    const now = Date.parse('2027-01-01T19:00:00Z');
    db.sqlite.prepare('insert into "user" ("id", "name", "email", "updatedAt") values (?, ?, ?, ?)').run('u_active', 'Maria', 'maria@example.com', now);
    db.sqlite.prepare('insert into "user" ("id", "name", "email", "updatedAt") values (?, ?, ?, ?)').run('u_muted', 'Sam', 'sam@example.com', now);
    db.sqlite.prepare('insert into "user" ("id", "name", "email", "updatedAt") values (?, ?, ?, ?)').run('u_unrelated', 'Pat', 'pat@example.com', now);

    // u_active uses Claude (Tier 1) and tracks Vercel (Tier 2)
    await upsertUserWorldStake(db, {
      userId: 'u_active',
      entityType: 'org',
      canonicalKey: 'anthropic',
      label: 'Anthropic',
      tier: 1,
      source: 'vault',
      reason: 'Saved Claude account in Vault',
      nowMs: now,
    });
    await upsertUserWorldStake(db, {
      userId: 'u_active',
      entityType: 'org',
      canonicalKey: 'vercel',
      label: 'Vercel',
      tier: 2,
      source: 'memory',
      reason: 'Active memory: deploying frontend to Vercel',
      nowMs: now,
    });
    // u_muted explicitly muted Anthropic
    await upsertUserWorldStake(db, {
      userId: 'u_muted',
      entityType: 'org',
      canonicalKey: 'anthropic',
      label: 'Anthropic',
      tier: -1,
      source: 'explicit_mute',
      reason: 'User muted Anthropic',
      nowMs: now,
    });
    // u_unrelated only cares about Stripe
    await upsertUserWorldStake(db, {
      userId: 'u_unrelated',
      entityType: 'org',
      canonicalKey: 'stripe',
      label: 'Stripe',
      tier: 1,
      source: 'mcp',
      reason: 'Connected Stripe',
      nowMs: now,
    });

    const deliveredPushes: Array<{ userId: string; text: string; alertId: string }> = [];
    const gatedUsers: string[] = [];

    const summary = await runWorldPulseCycle({
      db,
      syncUsers: false,
      nowMs: now,
      preFetchedItems: [
        // 2-source corroborated Anthropic data breach
        {
          feedId: 'rss:techcrunch',
          feedName: 'TechCrunch',
          feedKind: 'breaking_rss',
          isPrimarySource: false,
          guid: 'tc-anth-breach',
          title: 'Anthropic says it shared some Claude users data by mistake',
          summary: 'A bug caused some Claude user conversations to be shared unintentionally.',
          url: 'https://tc.example/anthropic-data',
          publishedAt: now,
        },
        {
          feedId: 'rss:bbc_tech',
          feedName: 'BBC Tech',
          feedKind: 'breaking_rss',
          isPrimarySource: false,
          guid: 'bbc-anth-breach',
          title: 'Anthropic admits it shared Claude users data by mistake',
          summary: 'Anthropic is reaching out to impacted Claude subscribers.',
          url: 'https://bbc.example/anthropic-data',
          publishedAt: now - 30_000,
        },
        // Primary Vercel pricing change -> fold_into_pulse
        {
          feedId: 'status:vercel',
          feedName: 'Vercel Status',
          feedKind: 'statuspage',
          isPrimarySource: true,
          guid: 'vc-1',
          title: 'Vercel major outage on Edge Network',
          summary: 'Investigating degraded routing across US regions.',
          url: 'https://vercel-status.com/1',
          publishedAt: now,
          fixedEntity: { type: 'org', key: 'vercel', label: 'Vercel' },
        },
      ],
      modelConfig: {
        extractEvent: async (cluster) => {
          const lead = cluster.items[0]!;
          if (lead.guid.includes('anth')) {
            return {
              eventType: 'breach',
              title: 'Anthropic shared some Claude users data by mistake',
              summary: 'Anthropic confirmed a bug shared some Claude user data by mistake.',
              consequenceScore: 0.94,
              entities: [
                { type: 'org', key: 'anthropic', label: 'Anthropic' },
                { type: 'product', key: 'claude', label: 'Claude' },
              ],
            };
          }
          return tryDeterministicPrimaryExtract(cluster);
        },
        decideUserDelivery: async ({ event, stake }) => {
          gatedUsers.push(`${stake.userId}:${event.eventType}`);
          if (event.eventType === 'breach') {
            return {
              directlyAffectsUser: 0.93,
              highSignalFact: 0.95,
              recommendedMode: 'push_now',
            };
          }
          return {
            directlyAffectsUser: 0.78,
            highSignalFact: 0.84,
            recommendedMode: 'fold_into_pulse',
          };
        },
        draftUserMessage: async () =>
          'Anthropic just disclosed a bug that shared some Claude user data by mistake — worth checking your email to see if your account was affected.',
      },
      deliverPush: async (payload) => {
        const alertId = `alert-${deliveredPushes.length + 1}`;
        deliveredPushes.push({ userId: payload.userId, text: payload.text, alertId });
        return { ok: true, alertId };
      },
    });

    assert.equal(summary.ok, true);
    assert.equal(summary.ingest.eventsSaved, 2);
    assert.equal(summary.fanOut.pushed, 1);
    assert.equal(summary.fanOut.foldedIntoPulse, 1);

    // Hard verification: neither u_muted nor u_unrelated ever reached the Decisions API!
    assert.deepEqual(gatedUsers.sort(), ['u_active:breach', 'u_active:outage']);
    assert.equal(deliveredPushes.length, 1);
    assert.equal(deliveredPushes[0]!.userId, 'u_active');
    assert.match(deliveredPushes[0]!.text, /Anthropic/);

    // Verify fold_into_pulse + passive_context formatting
    const pulseEvents = await listPendingPulseWorldEvents(db, 'u_active', now);
    assert.equal(pulseEvents.length, 1);
    assert.match(formatWorldEventsForPulse(pulseEvents), /Vercel/);
    await markPulseWorldEventsConsumed(db, pulseEvents.map((e) => e.deliveryId), now + 1000);
    assert.equal((await listPendingPulseWorldEvents(db, 'u_active', now + 2000)).length, 0);

    // Passive chat context still includes recent non-dismissed world updates
    const passiveEvents = await listPassiveWorldContextForUser(db, 'u_active', now + 2000);
    assert.equal(passiveEvents.length, 1);
    assert.match(formatPassiveWorldContext(passiveEvents), /Background world context/);

    // User engages with the Anthropic alert -> boosts stake weight
    const fb = await processUserChatWorldFeedback(db, 'u_active', 'thanks, good catch on Anthropic!', now + 5_000);
    assert.equal(fb.engagedAlertId, 'alert-1');
    const boosted = (await listUserWorldStakes(db, 'u_active', { nowMs: now + 6_000 })).find(
      (s) => s.canonicalKey === 'anthropic',
    );
    assert.ok(boosted && boosted.weight > 1.0 && boosted.engagedCount === 1);

    // Re-running ingest with same items never double-delivers
    const secondRun = await ingestGlobalWorldEvents({
      db,
      nowMs: now + 60_000,
      preFetchedItems: [
        {
          feedId: 'rss:techcrunch',
          feedName: 'TechCrunch',
          feedKind: 'breaking_rss',
          isPrimarySource: false,
          guid: 'tc-anth-breach',
          title: 'Anthropic says it shared some Claude users data by mistake',
          summary: 'Duplicate.',
          url: 'https://tc.example/anthropic-data',
          publishedAt: now,
        },
        {
          feedId: 'rss:bbc_tech',
          feedName: 'BBC Tech',
          feedKind: 'breaking_rss',
          isPrimarySource: false,
          guid: 'bbc-anth-breach',
          title: 'Anthropic admits it shared Claude users data by mistake',
          summary: 'Duplicate.',
          url: 'https://bbc.example/anthropic-data',
          publishedAt: now,
        },
      ],
    });
    assert.equal(secondRun.eventsSaved, 0);
  } finally {
    db.close();
  }
});

test('guardrails downgrade push_now when weekly push cap is hit (except breaches/emergencies) and implicit ignore decays weight', async () => {
  const db = createTestD1();
  try {
    const now = Date.parse('2027-01-01T19:00:00Z');
    const outageEvent: WorldEventRecord = {
      id: 'we-1',
      clusterKey: 'k1',
      eventType: 'outage',
      title: 'GitHub degraded',
      summary: 'Actions delayed',
      sourceUrl: 'https://githubstatus.com',
      sourceNames: ['GitHub Status'],
      sourceCount: 1,
      isPrimarySource: true,
      consequenceScore: 0.85,
      entities: [{ type: 'org', key: 'github', label: 'GitHub' }],
      publishedAt: now,
      fannedOutAt: null,
      createdAt: now,
      expiresAt: now + 86_400_000,
    };
    const stake = {
      userId: 'u1',
      entityType: 'org' as const,
      canonicalKey: 'github',
      label: 'GitHub',
      tier: 1 as const,
      source: 'mcp' as const,
      reason: 'Connected GitHub',
      weight: 1.0,
      ignoredCount: 0,
      engagedCount: 0,
      lastReinforcedAt: now,
      expiresAt: null,
      updatedAt: now,
    };

    // Weekly cap reached -> outage downgrades to fold_into_pulse
    const downgraded = resolveGuardedDeliveryMode({
      event: outageEvent,
      stake,
      decision: { directlyAffectsUser: 0.9, highSignalFact: 0.9, recommendedMode: 'push_now' },
      recentWeeklyPushes: 3,
      entityOnCooldown: false,
    });
    assert.equal(downgraded.mode, 'fold_into_pulse');

    // Security breach bypasses weekly cap so urgent breaches still reach the user
    const breachMode = resolveGuardedDeliveryMode({
      event: { ...outageEvent, eventType: 'breach' },
      stake,
      decision: { directlyAffectsUser: 0.9, highSignalFact: 0.9, recommendedMode: 'push_now' },
      recentWeeklyPushes: 5,
      entityOnCooldown: true,
    });
    assert.equal(breachMode.mode, 'push_now');

    // Implicit ignore decay after 24h without engagement
    await upsertUserWorldStake(db, {
      userId: 'u1',
      entityType: 'org',
      canonicalKey: 'github',
      label: 'GitHub',
      tier: 2,
      source: 'memory',
      reason: 'GitHub',
      weight: 0.5,
      nowMs: now - 30 * 60 * 60_000,
    });
    await db
      .prepare(
        `insert into user_world_deliveries
          (id, user_id, event_id, cluster_key, matched_entity_key, delivery_mode, decision_score,
           delivered_text, alert_id, created_at, expires_at)
         values ('d1', 'u1', 'e1', 'c1', 'github', 'push_now', 0.85, 'hi', 'a-ignored', ?, ?)`,
      )
      .bind(now - 26 * 60 * 60_000, now + 86_400_000)
      .run();

    const decayed = await decayIgnoredWorldAlerts(db, now);
    assert.equal(decayed, 1);

    // Weight decayed from 0.5 * 0.65 = 0.325 < WORLD_MIN_STAKE_WEIGHT (0.35), so excluded from active stakes!
    const active = await listUserWorldStakes(db, 'u1', { nowMs: now });
    assert.equal(active.length, 0);
  } finally {
    db.close();
  }
});

test('fanOutPendingWorldEvents marks events fanned out even when zero users match', async () => {
  const db = createTestD1();
  try {
    const now = Date.parse('2027-01-01T19:00:00Z');
    await ingestGlobalWorldEvents({
      db,
      nowMs: now,
      preFetchedItems: [
        {
          feedId: 'status:figma',
          feedName: 'Figma Status',
          feedKind: 'statuspage',
          isPrimarySource: true,
          guid: 'fg-1',
          title: 'Figma major outage affecting file loading',
          summary: 'Investigating outage.',
          url: 'https://status.figma.com/1',
          publishedAt: now,
          fixedEntity: { type: 'org', key: 'figma', label: 'Figma' },
        },
      ],
    });
    const out = await fanOutPendingWorldEvents({
      db,
      nowMs: now,
      deliverPush: async () => ({ ok: true }),
    });
    assert.equal(out.eventsProcessed, 1);
    assert.equal(out.candidateMatches, 0);
    // Second run finds zero pending events
    const out2 = await fanOutPendingWorldEvents({
      db,
      nowMs: now + 1000,
      deliverPush: async () => ({ ok: true }),
    });
    assert.equal(out2.eventsProcessed, 0);
  } finally {
    db.close();
  }
});

test('v2 sources: HIBP breaches, HN Algolia velocity, NWS severe alerts, Google News RSS URL', () => {
  const now = Date.parse('2027-01-01T19:00:00Z');
  const gnewsUrl = buildGoogleNewsRssUrl('"data breach" when:1d', { hl: 'es-419', gl: 'MX' });
  assert.match(gnewsUrl, /news\.google\.com\/rss\/search\?q=/);
  assert.match(gnewsUrl, /gl=MX&ceid=MX%3Aes/);

  const hibpItems = parseHibpBreachesJson(
    JSON.stringify([
      {
        Name: 'StripeVendorBreach',
        Title: 'Stripe',
        Domain: 'stripe.com',
        AddedDate: '2027-01-01T10:00:00Z',
        PwnCount: 50000,
        DataClasses: ['Email addresses', 'API keys'],
        IsVerified: true,
      },
      {
        Name: 'SpamList',
        Title: 'Spam',
        Domain: 'spam.example',
        AddedDate: '2027-01-01T10:00:00Z',
        IsVerified: true,
        IsSpamList: true,
      },
    ]),
    {
      id: 'security:hibp_breaches',
      name: 'Have I Been Pwned',
      url: 'https://haveibeenpwned.com/api/v3/breaches',
      kind: 'hibp_breaches',
      isPrimarySource: true,
      pollIntervalMinutes: 60,
    },
    now,
  );
  assert.equal(hibpItems.length, 1);
  assert.ok(hibpItems[0]!.extraEntities?.some((e) => e.type === 'org' && e.key === 'stripe'));

  const hibpCluster = clusterRawWorldItems(hibpItems)[0]!;
  const extractedHibp = tryDeterministicPrimaryExtract(hibpCluster);
  assert.equal(extractedHibp?.eventType, 'breach');
  assert.ok((extractedHibp?.consequenceScore ?? 0) >= 0.9);

  const hnItems = parseHnAlgoliaJson(
    JSON.stringify({
      hits: [
        { objectID: '10', title: 'Cloudflare outage breaks DNS', points: 360, num_comments: 150, created_at_i: Math.floor(now / 1000) },
        { objectID: '11', title: 'Minor blog post about Stripe', points: 210, num_comments: 20, created_at_i: Math.floor(now / 1000) },
        { objectID: '12', title: 'Low score post', points: 50, num_comments: 5, created_at_i: Math.floor(now / 1000) },
      ],
    }),
    {
      id: 'hn:velocity',
      name: 'Hacker News',
      url: 'https://hn.algolia.com',
      kind: 'hn_top',
      isPrimarySource: false,
      pollIntervalMinutes: 25,
    },
    now,
  );
  assert.equal(hnItems.length, 2);
  const hnClusters = clusterRawWorldItems(hnItems);
  assert.equal(isCorroboratedCluster(hnClusters.find((c) => c.items[0]!.guid === 'hn:10')!), true);
  assert.equal(isCorroboratedCluster(hnClusters.find((c) => c.items[0]!.guid === 'hn:11')!), false);

  const nwsItems = parseNwsAlertsJson(
    JSON.stringify({
      features: [
        {
          id: 'nws-austin',
          properties: {
            event: 'Flash Flood Warning',
            headline: 'Flash Flood Warning for Austin',
            severity: 'Extreme',
            areaDesc: 'Austin; Travis County',
            sent: '2027-01-01T18:00:00Z',
          },
        },
      ],
    }),
    {
      id: 'disaster:nws_severe',
      name: 'NWS Severe Alerts',
      url: 'https://api.weather.gov/alerts/active',
      kind: 'nws_alerts',
      isPrimarySource: true,
      pollIntervalMinutes: 20,
    },
    now,
  );
  assert.equal(nwsItems.length, 1);
  assert.ok(nwsItems[0]!.extraEntities?.some((e) => e.type === 'place' && e.key === 'austin'));
});

test('v2 efficiency: persistent D1 sync cursor, trip stakes, cached >=1024-token batched Decisions, shared Tier 1 drafts, overnight guard, and day-2 dedup', async () => {
  clearStakesSyncCache();
  const db = createTestD1();
  try {
    const now = Date.parse('2027-01-01T09:00:00Z'); // 03:00 AM America/Mexico_City!
    assert.ok(WORLD_DECISION_SHARED_RUBRIC_PREFIX.length >= 4_096, 'Shared rubric prefix must exceed 1,024 tokens for OpenAI caching');
    assert.equal(isOvernightLocalHour(now, 'America/Mexico_City'), true);
    assert.equal(isOvernightLocalHour(Date.parse('2027-01-01T19:00:00Z'), 'America/Mexico_City'), false);

    // Upcoming trip extraction
    const trips = extractUpcomingTripPlaces('Flying to Tokyo next Friday and then heading to Austin');
    assert.ok(trips.some((t) => t.key === 'tokyo'));
    assert.ok(trips.some((t) => t.key === 'austin'));
    assert.equal(extractUpcomingTripPlaces('Going to dinner tonight').length, 0);

    // Persistent D1 sync cursor prevents cold-start re-scans
    db.sqlite.prepare('insert into "user" ("id", "name", "email", "updatedAt") values (?, ?, ?, ?)').run('u1', 'A', 'a@x.com', now);
    db.sqlite.prepare('insert into "user" ("id", "name", "email", "updatedAt") values (?, ?, ?, ?)').run('u2', 'B', 'b@x.com', now);
    await upsertServiceStakeOnWrite(db, { userId: 'u1', source: 'vault', name: 'Claude', url: 'https://claude.ai', nowMs: now });
    await upsertServiceStakeOnWrite(db, { userId: 'u2', source: 'vault', name: 'Claude', url: 'https://claude.ai', nowMs: now });
    await upsertServiceStakeOnWrite(db, { userId: 'u1', source: 'mcp', name: 'GitHub', url: 'https://github.com', nowMs: now });
    db.sqlite.prepare('insert into user_settings (user_id, settings_json) values (?, ?)').run(
      'u1',
      JSON.stringify({ lastLocation: { city: 'Mexico City', country: 'MX', timezone: 'America/Mexico_City' } }),
    );

    const s1 = await syncUserWorldStakes(db, 'u1', { force: true, nowMs: now });
    assert.equal(s1.skipped, undefined);
    // Simulate cold Worker isolate (in-memory cache cleared) -> D1 cursor still skips!
    clearStakesSyncCache();
    const s2 = await syncUserWorldStakes(db, 'u1', { nowMs: now + 60_000 });
    assert.equal(s2.skipped, true);
    const stale = await listStaleStakeSyncUserIds(db, now - 60_000, 10);
    assert.deepEqual(stale, ['u2']);

    // Verify batched OpenAI `/v1/decisions` sends prompt_cache_key and evaluates multiple candidates in 1 request
    let decisionHttpCalls = 0;
    let capturedCacheKey = '';
    let capturedQuestionCount = 0;
    const mockEventA: WorldEventRecord = {
      id: 'ev-a',
      clusterKey: 'ck-a',
      eventType: 'breach',
      title: 'Anthropic data disclosure',
      summary: 'Anthropic shared some data by mistake.',
      sourceUrl: 'https://status.anthropic.com',
      sourceNames: ['Anthropic Status'],
      sourceCount: 1,
      isPrimarySource: true,
      consequenceScore: 0.94,
      entities: [{ type: 'org', key: 'anthropic', label: 'Anthropic' }],
      publishedAt: now,
      fannedOutAt: null,
      createdAt: now,
      expiresAt: now + 86_400_000,
    };
    const mockEventB: WorldEventRecord = {
      ...mockEventA,
      id: 'ev-b',
      clusterKey: 'ck-b',
      eventType: 'outage',
      title: 'GitHub major outage',
      entities: [{ type: 'org', key: 'github', label: 'GitHub' }],
    };
    const u1Stakes = await listUserWorldStakes(db, 'u1', { nowMs: now });
    const anthStake = u1Stakes.find((s) => s.canonicalKey === 'anthropic')!;
    const ghStake = u1Stakes.find((s) => s.canonicalKey === 'github')!;
    assert.ok(getSharedDraftCacheKey(mockEventA, anthStake)?.startsWith('ev-a|t1:'));

    const batchRes = await evaluateUserWorldBatch({
      userId: 'u1',
      candidates: [
        { event: mockEventA, stake: anthStake, matchedEntity: { type: 'org', key: 'anthropic', label: 'Anthropic' } },
        { event: mockEventB, stake: ghStake, matchedEntity: { type: 'org', key: 'github', label: 'GitHub' } },
      ],
      recentChatSummary: '',
      modelConfig: {
        openaiApiKey: 'test-key',
        fetchImpl: async (_url, init) => {
          decisionHttpCalls += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            prompt_cache_key?: string;
            questions?: Array<{ name: string }>;
          };
          capturedCacheKey = body.prompt_cache_key ?? '';
          capturedQuestionCount = body.questions?.length ?? 0;
          return new Response(
            JSON.stringify({
              answers: [
                { type: 'predicate', name: 'ev_0_affects', probability: 0.94 },
                { type: 'predicate', name: 'ev_0_signal', probability: 0.95 },
                { type: 'choice', name: 'ev_0_mode', choice: 'push_now' },
                { type: 'predicate', name: 'ev_1_affects', probability: 0.88 },
                { type: 'predicate', name: 'ev_1_signal', probability: 0.9 },
                { type: 'choice', name: 'ev_1_mode', choice: 'push_now' },
              ],
              usage: { input_tokens: 1500, input_tokens_details: { cached_tokens: 1200 } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    });
    assert.equal(decisionHttpCalls, 1);
    assert.equal(capturedCacheKey, WORLD_DECISION_PROMPT_CACHE_KEY);
    assert.equal(capturedQuestionCount, 6);
    assert.equal(batchRes.get('ev-a')?.recommendedMode, 'push_now');
    assert.equal(batchRes.get('ev-b')?.recommendedMode, 'push_now');

    // Full overnight pulse: u1 (3 AM) gets Anthropic breach pushed immediately, GitHub outage held overnight,
    // and u2 reuses u1's Tier 1 shared Anthropic draft (only 1 draft LLM call total!).
    let draftCalls = 0;
    const pushes: Array<{ userId: string; title: string }> = [];
    const pulseRes = await runWorldPulseCycle({
      db,
      syncUsers: false,
      nowMs: now,
      preFetchedItems: [
        {
          feedId: 'security:hibp_breaches',
          feedName: 'Have I Been Pwned',
          feedKind: 'hibp_breaches',
          isPrimarySource: true,
          guid: 'hibp-anth-1',
          title: 'Anthropic data breach disclosed',
          summary: 'Anthropic confirmed a data breach affecting user accounts.',
          url: 'https://haveibeenpwned.com',
          publishedAt: now,
          extraEntities: [{ type: 'org', key: 'anthropic', label: 'Anthropic' }],
        },
        {
          feedId: 'status:github',
          feedName: 'GitHub Status',
          feedKind: 'statuspage',
          isPrimarySource: true,
          guid: 'gh-out-3am',
          title: 'GitHub major outage affecting Actions',
          summary: 'Investigating major outage.',
          url: 'https://githubstatus.com',
          publishedAt: now,
          fixedEntity: { type: 'org', key: 'github', label: 'GitHub' },
        },
      ],
      modelConfig: {
        draftUserMessage: async () => {
          draftCalls += 1;
          return 'Anthropic disclosed a data breach affecting some user accounts.';
        },
      },
      deliverPush: async (p) => {
        pushes.push({ userId: p.userId, title: p.title });
        return { ok: true, alertId: `a-${pushes.length}` };
      },
    });

    assert.equal(pulseRes.fanOut.pushed, 2); // u1 + u2 for Anthropic breach
    assert.equal(draftCalls, 1); // Shared Tier 1 draft reused!
    assert.equal(pulseRes.fanOut.sharedDraftHits, 1);
    assert.equal(pulseRes.fanOut.overnightHeld, 1); // u1's 3 AM GitHub outage held to morning pulse!
    assert.equal(pulseRes.fanOut.foldedIntoPulse, 1);

    // Day-2 follow-up headline on Anthropic breach -> suppressed to passive_context, 0 pushes!
    const day2Res = await runWorldPulseCycle({
      db,
      syncUsers: false,
      nowMs: now + 26 * 60 * 60_000,
      preFetchedItems: [
        {
          feedId: 'gnews:breaches',
          feedName: 'Google News Breaches',
          feedKind: 'google_news_rss',
          isPrimarySource: false,
          guid: 'gnews-anth-day2',
          title: 'Anthropic data breach disclosed: new details emerge',
          summary: 'Follow-up details on Anthropic data breach.',
          url: 'https://news.google.com/day2',
          publishedAt: now + 26 * 60 * 60_000,
        },
      ],
      deliverPush: async () => ({ ok: true }),
    });
    assert.equal(day2Res.fanOut.pushed, 0);
  } finally {
    db.close();
  }
});
