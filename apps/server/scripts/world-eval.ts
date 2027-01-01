/**
 * Offline & optional live precision/recall evaluation harness for Eevee's World Awareness pipeline.
 *
 * Usage:
 *   pnpm --filter @eevee/server eval:world          # deterministic offline suite ($0)
 *   pnpm --filter @eevee/server eval:world --live   # also runs OpenAI/Gemini Decisions API rubric eval
 */

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  clusterRawWorldItems,
  evaluateUserWorldBatch,
  isCorroboratedCluster,
  isOvernightLocalHour,
  resolveGuardedDeliveryMode,
  runWorldPulseCycle,
  tryDeterministicPrimaryExtract,
  WORLD_DECISION_SHARED_RUBRIC_PREFIX,
} from '../src/world/engine.js';
import {
  extractUnambiguousEntitiesFromText,
  parseHibpBreachesJson,
  parseHnAlgoliaJson,
  parseNwsAlertsJson,
} from '../src/world/feeds.js';
import { extractUpcomingTripPlaces, syncUserWorldStakes } from '../src/world/stakes.js';
import { upsertUserWorldStake } from '../src/world/store.js';
import type { RawWorldFeedItem, WorldEventRecord, UserWorldStake } from '../src/world/types.js';

const m1 = readFileSync(fileURLToPath(new URL('../migrations/0031_world_awareness.sql', import.meta.url)), 'utf8');
const m2 = readFileSync(fileURLToPath(new URL('../migrations/0032_world_awareness_v2.sql', import.meta.url)), 'utf8');

function createEvalD1(): D1Database & { sqlite: DatabaseSync } {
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
  sqlite.exec(m1);
  sqlite.exec(m2);

  const makeStmt = (sql: string, params: unknown[] = []): D1PreparedStatement =>
    ({
      bind: (...values: unknown[]) => makeStmt(sql, values),
      first: async (col?: string) => {
        const row = sqlite.prepare(sql).get(...(params as Array<string | number | null>)) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        return col ? (row[col] ?? null) : row;
      },
      all: async () => ({
        results: sqlite.prepare(sql).all(...(params as Array<string | number | null>)),
        success: true,
        meta: {},
      }),
      run: async () => {
        const info = sqlite.prepare(sql).run(...(params as Array<string | number | null>));
        return { results: [], success: true, meta: { changes: Number(info.changes ?? 0) } };
      },
    }) as unknown as D1PreparedStatement;

  return { sqlite, prepare: (sql: string) => makeStmt(sql) } as unknown as D1Database & { sqlite: DatabaseSync };
}

interface EvalCheck {
  name: string;
  pass: boolean;
  detail: string;
}

async function runOfflineEval(): Promise<EvalCheck[]> {
  const checks: EvalCheck[] = [];
  const now = Date.parse('2027-01-01T18:00:00Z'); // 12:00 Mexico City (daytime)

  // 1. Prompt-cache prefix size check (>= 1,024 tokens -> >= 4,096 chars)
  const approxTokens = Math.ceil(WORLD_DECISION_SHARED_RUBRIC_PREFIX.length / 4);
  checks.push({
    name: 'cached_rubric_prefix_ge_1024_tokens',
    pass: approxTokens >= 1_024,
    detail: `${approxTokens} approx tokens (${WORLD_DECISION_SHARED_RUBRIC_PREFIX.length} chars)`,
  });

  // 2. Homonym false-positive rejection
  const homonyms = extractUnambiguousEntitiesFromText(
    'Best apple pie recipe, meta analysis of linear regression, slack in supply chain, mercury rising',
  );
  checks.push({
    name: 'homonym_false_positive_rejection',
    pass: homonyms.length === 0,
    detail: `matched=${homonyms.length}`,
  });

  // 3. HIBP zero-LLM breach mapping to Vault domain
  const hibpItems = parseHibpBreachesJson(
    JSON.stringify([
      {
        Name: 'AnthropicLeak',
        Title: 'Anthropic',
        Domain: 'anthropic.com',
        AddedDate: '2027-01-01T12:00:00Z',
        PwnCount: 12000,
        DataClasses: ['Email addresses', 'Chat histories'],
        IsVerified: true,
      },
    ]),
    {
      id: 'security:hibp_breaches',
      name: 'HIBP',
      url: 'https://haveibeenpwned.com/api/v3/breaches',
      kind: 'hibp_breaches',
      isPrimarySource: true,
      pollIntervalMinutes: 60,
    },
    now,
  );
  const hibpCluster = clusterRawWorldItems(hibpItems)[0];
  const hibpExt = hibpCluster ? tryDeterministicPrimaryExtract(hibpCluster) : null;
  checks.push({
    name: 'hibp_zero_llm_breach_extraction',
    pass: Boolean(hibpExt && hibpExt.eventType === 'breach' && hibpExt.entities.some((e) => e.key === 'anthropic')),
    detail: hibpExt ? `${hibpExt.eventType} score=${hibpExt.consequenceScore}` : 'none',
  });

  // 4. HN velocity corroboration threshold (>=300 solo vs 200 rejected solo)
  const hnItems = parseHnAlgoliaJson(
    JSON.stringify({
      hits: [
        { objectID: '1', title: 'Cloudflare outage breaks global DNS', points: 420, num_comments: 210, created_at_i: Math.floor(now / 1000) },
        { objectID: '2', title: 'Show HN: My tiny Stripe wrapper', points: 210, num_comments: 40, created_at_i: Math.floor(now / 1000) },
      ],
    }),
    { id: 'hn:velocity', name: 'HN', url: 'https://hn.algolia.com', kind: 'hn_top', isPrimarySource: false, pollIntervalMinutes: 25 },
    now,
  );
  const hnClusters = clusterRawWorldItems(hnItems);
  const highVelPass = isCorroboratedCluster(hnClusters.find((c) => c.items[0]!.guid === 'hn:1')!);
  const medVelReject = !isCorroboratedCluster(hnClusters.find((c) => c.items[0]!.guid === 'hn:2')!);
  checks.push({
    name: 'hn_velocity_corroboration_gate',
    pass: highVelPass && medVelReject,
    detail: `highVelPass=${highVelPass} medVelReject=${medVelReject}`,
  });

  // 5. NWS severe alert matches upcoming trip city
  const tripPlaces = extractUpcomingTripPlaces('Flying to Austin next Friday for conference');
  const nwsItems = parseNwsAlertsJson(
    JSON.stringify({
      features: [
        {
          id: 'nws-1',
          properties: {
            event: 'Flash Flood Warning',
            headline: 'Flash Flood Warning for Austin',
            severity: 'Extreme',
            areaDesc: 'Austin; Travis County',
            sent: '2027-01-01T17:00:00Z',
          },
        },
      ],
    }),
    { id: 'disaster:nws_severe', name: 'NWS', url: 'https://api.weather.gov', kind: 'nws_alerts', isPrimarySource: true, pollIntervalMinutes: 20 },
    now,
  );
  checks.push({
    name: 'nws_trip_city_match',
    pass:
      tripPlaces.some((p) => p.key === 'austin') &&
      Boolean(nwsItems[0]?.extraEntities?.some((e) => e.type === 'place' && e.key === 'austin')),
    detail: `trip=${tripPlaces.map((p) => p.key).join(',')} nws=${nwsItems[0]?.extraEntities?.map((e) => e.key).join(',')}`,
  });

  // 6. Overnight taste guard: 3 AM outage held to pulse, 3 AM breach still pushes
  const threeAmMexicoUtc = Date.parse('2027-01-01T09:00:00Z'); // 03:00 America/Mexico_City
  const overnight = isOvernightLocalHour(threeAmMexicoUtc, 'America/Mexico_City');
  const baseEvent: WorldEventRecord = {
    id: 'e1',
    clusterKey: 'c1',
    eventType: 'outage',
    title: 'GitHub degraded',
    summary: 'Actions degraded',
    sourceUrl: 'https://githubstatus.com',
    sourceNames: ['GitHub Status'],
    sourceCount: 1,
    isPrimarySource: true,
    consequenceScore: 0.85,
    entities: [{ type: 'org', key: 'github', label: 'GitHub' }],
    publishedAt: threeAmMexicoUtc,
    fannedOutAt: null,
    createdAt: threeAmMexicoUtc,
    expiresAt: threeAmMexicoUtc + 86_400_000,
  };
  const baseStake: UserWorldStake = {
    userId: 'u1',
    entityType: 'org',
    canonicalKey: 'github',
    label: 'GitHub',
    tier: 1,
    source: 'mcp',
    reason: 'Connected GitHub',
    weight: 1.0,
    ignoredCount: 0,
    engagedCount: 0,
    lastReinforcedAt: threeAmMexicoUtc,
    expiresAt: null,
    updatedAt: threeAmMexicoUtc,
  };
  const outageAt3Am = resolveGuardedDeliveryMode({
    event: baseEvent,
    stake: baseStake,
    decision: { directlyAffectsUser: 0.9, highSignalFact: 0.9, recommendedMode: 'push_now' },
    recentWeeklyPushes: 0,
    entityOnCooldown: false,
    isOvernight: overnight,
  });
  const breachAt3Am = resolveGuardedDeliveryMode({
    event: { ...baseEvent, eventType: 'breach' },
    stake: baseStake,
    decision: { directlyAffectsUser: 0.95, highSignalFact: 0.95, recommendedMode: 'push_now' },
    recentWeeklyPushes: 0,
    entityOnCooldown: false,
    isOvernight: overnight,
  });
  checks.push({
    name: 'overnight_taste_guard',
    pass: overnight && outageAt3Am.mode === 'fold_into_pulse' && outageAt3Am.heldOvernight && breachAt3Am.mode === 'push_now',
    detail: `overnight=${overnight} outage=${outageAt3Am.mode} breach=${breachAt3Am.mode}`,
  });

  // 7. End-to-end shared draft + muted hard-block + day-2 duplicate suppression
  const db = createEvalD1();
  db.sqlite.prepare('insert into "user" ("id", "name", "email", "updatedAt") values (?, ?, ?, ?)').run('u1', 'A', 'a@x.com', now);
  db.sqlite.prepare('insert into "user" ("id", "name", "email", "updatedAt") values (?, ?, ?, ?)').run('u2', 'B', 'b@x.com', now);
  db.sqlite.prepare('insert into "user" ("id", "name", "email", "updatedAt") values (?, ?, ?, ?)').run('u3', 'C', 'c@x.com', now);
  await upsertUserWorldStake(db, { userId: 'u1', entityType: 'org', canonicalKey: 'anthropic', label: 'Anthropic', tier: 1, source: 'vault', reason: 'Saved Anthropic account in Vault', nowMs: now });
  await upsertUserWorldStake(db, { userId: 'u2', entityType: 'org', canonicalKey: 'anthropic', label: 'Anthropic', tier: 1, source: 'vault', reason: 'Saved Anthropic account in Vault', nowMs: now });
  await upsertUserWorldStake(db, { userId: 'u3', entityType: 'org', canonicalKey: 'anthropic', label: 'Anthropic', tier: -1, source: 'explicit_mute', reason: 'Muted', nowMs: now });

  let draftCalls = 0;
  const run1 = await runWorldPulseCycle({
    db,
    syncUsers: false,
    nowMs: now,
    preFetchedItems: hibpItems,
    modelConfig: {
      draftUserMessage: async () => {
        draftCalls += 1;
        return 'Anthropic disclosed a data breach affecting some user accounts — worth checking if yours was impacted.';
      },
    },
    deliverPush: async () => ({ ok: true, alertId: `a-${Math.random()}` }),
  });

  // Day-2 follow-up headline on same breach -> should NOT re-push!
  const day2Items: RawWorldFeedItem[] = [
    {
      feedId: 'gnews:breaches',
      feedName: 'Google News Breaches',
      feedKind: 'google_news_rss',
      isPrimarySource: false,
      guid: 'day2-anth',
      title: 'Anthropic data breach disclosed affecting user accounts follow-up',
      summary: 'Anthropic provided additional details on the disclosed data breach.',
      url: 'https://news.google.com/day2',
      publishedAt: now + 26 * 60 * 60_000,
    },
  ];
  const run2 = await runWorldPulseCycle({
    db,
    syncUsers: false,
    nowMs: now + 26 * 60 * 60_000,
    preFetchedItems: day2Items,
    deliverPush: async () => ({ ok: true }),
  });

  checks.push({
    name: 'shared_tier1_draft_and_mute_block',
    pass: run1.fanOut.pushed === 2 && draftCalls === 1 && run1.fanOut.sharedDraftHits === 1 && run1.fanOut.candidateMatches === 2,
    detail: `pushed=${run1.fanOut.pushed} draftCalls=${draftCalls} sharedHits=${run1.fanOut.sharedDraftHits} matches=${run1.fanOut.candidateMatches}`,
  });
  checks.push({
    name: 'day2_followup_dedup',
    pass: run2.fanOut.pushed === 0,
    detail: `day2EventsSaved=${run2.ingest.eventsSaved} day2Pushed=${run2.fanOut.pushed}`,
  });

  // 8. Persistent D1 sync cursor skips re-scanning on cold isolate
  await syncUserWorldStakes(db, 'u1', { force: true, nowMs: now });
  const syncAgain = await syncUserWorldStakes(db, 'u1', { nowMs: now + 60_000 });
  checks.push({
    name: 'persistent_d1_sync_cursor',
    pass: syncAgain.skipped === true,
    detail: `skipped=${syncAgain.skipped}`,
  });

  db.sqlite.close();
  return checks;
}

async function runLiveDecisionEval(): Promise<EvalCheck[]> {
  const openaiApiKey = process.env.OPENAI_API_KEY?.trim();
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim();
  if (!openaiApiKey && !geminiApiKey) {
    return [{ name: 'live_decisions_skipped', pass: true, detail: 'No OPENAI_API_KEY/GEMINI_API_KEY set' }];
  }
  const now = Date.now();
  const breachEvent: WorldEventRecord = {
    id: 'live-breach',
    clusterKey: 'live-breach',
    eventType: 'breach',
    title: 'Anthropic says it shared some Claude users data by mistake',
    summary: 'Anthropic confirmed a configuration bug exposed some Claude conversations to other accounts.',
    sourceUrl: 'https://status.anthropic.com',
    sourceNames: ['TechCrunch', 'Ars Technica'],
    sourceCount: 2,
    isPrimarySource: false,
    consequenceScore: 0.94,
    entities: [{ type: 'org', key: 'anthropic', label: 'Anthropic' }],
    publishedAt: now,
    fannedOutAt: null,
    createdAt: now,
    expiresAt: now + 86_400_000,
  };
  const opinionEvent: WorldEventRecord = {
    id: 'live-opinion',
    clusterKey: 'live-opinion',
    eventType: 'corporate_material',
    title: 'Opinion: Why AI chatbots might change software jobs over the next decade',
    summary: 'Columnist speculates about long-term trends in AI developer tooling.',
    sourceUrl: 'https://example.com/op-ed',
    sourceNames: ['TechCrunch', 'The Verge'],
    sourceCount: 2,
    isPrimarySource: false,
    consequenceScore: 0.7,
    entities: [{ type: 'org', key: 'anthropic', label: 'Anthropic' }],
    publishedAt: now,
    fannedOutAt: null,
    createdAt: now,
    expiresAt: now + 86_400_000,
  };
  const stake: UserWorldStake = {
    userId: 'eval-user',
    entityType: 'org',
    canonicalKey: 'anthropic',
    label: 'Anthropic',
    tier: 1,
    source: 'vault',
    reason: 'Saved Claude account in Vault',
    weight: 1.0,
    ignoredCount: 0,
    engagedCount: 0,
    lastReinforcedAt: now,
    expiresAt: null,
    updatedAt: now,
  };

  const out = await evaluateUserWorldBatch({
    userId: 'eval-user',
    candidates: [
      { event: breachEvent, stake, matchedEntity: { type: 'org', key: 'anthropic', label: 'Anthropic' } },
      { event: opinionEvent, stake, matchedEntity: { type: 'org', key: 'anthropic', label: 'Anthropic' } },
    ],
    recentChatSummary: '',
    modelConfig: {
      ...(openaiApiKey ? { openaiApiKey } : {}),
      ...(geminiApiKey ? { geminiApiKey } : {}),
    },
  });

  const breachDec = out.get('live-breach');
  const opinionDec = out.get('live-opinion');
  return [
    {
      name: 'live_decisions_push_on_breach',
      pass: breachDec?.recommendedMode === 'push_now',
      detail: JSON.stringify(breachDec),
    },
    {
      name: 'live_decisions_drop_on_opinion',
      pass: opinionDec?.recommendedMode === 'drop' || opinionDec?.recommendedMode === 'passive_context',
      detail: JSON.stringify(opinionDec),
    },
  ];
}

const isLive = process.argv.includes('--live');
const results = [...(await runOfflineEval()), ...(isLive ? await runLiveDecisionEval() : [])];
let failed = 0;
for (const r of results) {
  const icon = r.pass ? 'PASS' : 'FAIL';
  if (!r.pass) failed += 1;
  console.log(`[${icon}] ${r.name} — ${r.detail}`);
}
console.log(`\nSummary: ${results.length - failed}/${results.length} passed`);
if (failed > 0) process.exit(1);
