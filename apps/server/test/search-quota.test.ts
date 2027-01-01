import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { clearEdgeWebSearchCache, runEdgeWebSearch } from '../src/chat/edge-chat.js';
import {
  GOOGLE_GROUNDING_FREE_MONTHLY_LIMIT,
  getGoogleGroundingMonthlyUsage,
  recordGoogleGroundingUsage,
} from '../src/chat/search-quota.js';

function makeD1(loadMigration = true): { db: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  if (loadMigration) {
    sqlite.exec(readFileSync(new URL('../migrations/0029_search_quota.sql', import.meta.url), 'utf8'));
  }
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    run: async () => sqlite.prepare(sql).run(...(args as never[])),
    first: async () => sqlite.prepare(sql).get(...(args as never[])) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])) }),
  });
  return { db: { prepare: (sql: string) => statement(sql) } as unknown as D1Database, sqlite };
}

function captureUsageLogs(fn: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const entries: Array<Record<string, unknown>> = [];
  const orig = console.info;
  console.info = (...args: unknown[]) => {
    if (args[0] === '[llm/usage]' && typeof args[1] === 'string') {
      entries.push(JSON.parse(args[1]) as Record<string, unknown>);
    }
  };
  return fn()
    .finally(() => {
      console.info = orig;
    })
    .then(() => entries);
}

const DEC_2026 = Date.parse('2026-12-28T04:00:00Z');
const JAN_2027 = Date.parse('2027-01-01T00:05:00Z');

test('uses Google grounding when EXA_API_KEY is not set and counts every webSearchQuery', async () => {
  clearEdgeWebSearchCache();
  const { db } = makeD1(false); // also verifies ensureSearchQuotaTable works without pre-applied migration
  const urls: string[] = [];

  const logs = await captureUsageLogs(async () => {
    const res = await runEdgeWebSearch('gem-key', 'best espresso machine', {
      db,
      now: DEC_2026,
      fetchImpl: async (input) => {
        urls.push(String(input));
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: { parts: [{ text: 'The Profitec Go is a popular single-boiler machine.' }] },
                groundingMetadata: {
                  webSearchQueries: ['best espresso machine 2026', 'Profitec Go price', 'single boiler reviews'],
                  groundingChunks: [
                    { web: { uri: 'https://example.com/espresso', title: 'Espresso Guide' } },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    assert.equal(res.summary, 'The Profitec Go is a popular single-boiler machine.');
    assert.deepEqual(res.sources, [{ title: 'Espresso Guide', url: 'https://example.com/espresso' }]);
  });

  assert.equal(urls.length, 1);
  assert.match(urls[0]!, /generativelanguage\.googleapis\.com/);
  assert.equal(await getGoogleGroundingMonthlyUsage(db, DEC_2026), 3);
  assert.equal(await getGoogleGroundingMonthlyUsage(db, JAN_2027), 0);
  assert.equal((logs[0]?.meta as Record<string, unknown>)?.provider, 'google');
  assert.equal((logs[0]?.meta as Record<string, unknown>)?.googleSearchQueries, 3);
});

test('prefers Exa /search type=lite first for evergreen queries whenever EXA_API_KEY is configured, with clean URLs, caching, and exact cost logging', async () => {
  clearEdgeWebSearchCache();
  const { db } = makeD1();

  const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const logs = await captureUsageLogs(async () => {
    const res = await runEdgeWebSearch('gem-key', 'breville bambino specs', {
      exaApiKey: 'exa-secret',
      db,
      now: DEC_2026,
      location: { city: 'Mexico City', country: 'MX', latitude: 19.42, longitude: -99.16 },
      fetchImpl: async (input, init) => {
        calls.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({
            requestId: 'req_exa_123',
            results: [
              {
                title: 'Breville',
                url: 'https://www.breville.com/bambino',
                publishedDate: '2026-11-15T12:34:56.000Z',
                highlights: ['The Breville Bambino heats in 3 seconds and retails around $299 USD.'],
              },
              { title: 'Dup', url: 'https://WWW.BREVILLE.COM/bambino', highlights: ['Duplicate URL'] },
              { title: 'Bad Scheme', url: 'javascript:alert(1)' },
              ...Array.from({ length: 10 }, (_, i) => ({
                title: `Store ${i}`,
                url: `https://shop${i}.example.com/item`,
              })),
            ],
            costDollars: { total: 0.004 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    assert.match(String(res.summary), /^\[2026-11-15\] Breville: The Breville Bambino heats in 3 seconds/);
    assert.match(String(res.asOf), /check \[YYYY-MM-DD\] dates/);
    assert.match(String(res.asOf), /never fill gaps or deny uncovered products\/premises from memory/i);
    const sources = res.sources as Array<{ title: string; url: string }>;
    assert.equal(sources.length, 8);
    assert.deepEqual(sources[0], { title: 'Breville', url: 'https://www.breville.com/bambino' });

    // Second identical call should hit the isolate cache and make zero extra HTTP calls.
    const cached = await runEdgeWebSearch('gem-key', '  Breville   Bambino Specs ', {
      exaApiKey: 'exa-secret',
      db,
      now: DEC_2026,
      location: { city: 'Mexico City', country: 'MX', latitude: 19.42, longitude: -99.16 },
      fetchImpl: async () => {
        throw new Error('should not fetch cached query');
      },
    });
    assert.equal(cached.summary, res.summary);
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.exa.ai/search');
  assert.equal(calls[0]!.headers.get('x-api-key'), 'exa-secret');
  assert.equal(calls[0]!.body.type, 'lite');
  assert.deepEqual(calls[0]!.body.userLocation, { country: 'MX', latitude: 19.42, longitude: -99.16 });
  assert.equal(await getGoogleGroundingMonthlyUsage(db, DEC_2026), 0);

  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.model, 'exa-search-lite');
  assert.equal(logs[0]!.estimatedCostUsd, 0.004);
  assert.deepEqual(logs[0]!.meta, {
    provider: 'exa',
    searchType: 'lite',
    reason: 'exa_primary',
    requestId: 'req_exa_123',
  });
});

test('routes live/fresh queries to free Google grounding first while under 5k/mo cap, and shifts to Exa auto once capped', async () => {
  clearEdgeWebSearchCache();
  const { db } = makeD1();
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];

  const liveRes = await runEdgeWebSearch('gem-key', 'nyc weather today', {
    exaApiKey: 'exa-key',
    db,
    now: DEC_2026,
    fetchImpl: async (input, init) => {
      seen.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: 'Clear and 40F in NYC.' }] },
              groundingMetadata: { webSearchQueries: ['nyc weather today'] },
            },
          ],
          usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10 },
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(liveRes.summary, 'Clear and 40F in NYC.');
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.url, /generativelanguage\.googleapis\.com/);
  assert.equal(await getGoogleGroundingMonthlyUsage(db, DEC_2026), 1);

  // Once Google's 5k/mo free cap is hit, fresh queries go straight to Exa /search type=auto instead of paying $14/1k.
  await recordGoogleGroundingUsage(db, GOOGLE_GROUNDING_FREE_MONTHLY_LIMIT, DEC_2026);
  const cappedCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const cappedRes = await runEdgeWebSearch('gem-key', 'lakers score tonight', {
    exaApiKey: 'exa-key',
    db,
    now: DEC_2026,
    fetchImpl: async (input, init) => {
      cappedCalls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return new Response(
        JSON.stringify({
          results: [{ title: 'ESPN', url: 'https://espn.com/nba', highlights: ['Lakers won 112-104.'] }],
          costDollars: { total: 0.007 },
        }),
        { status: 200 },
      );
    },
  });
  assert.match(String(cappedRes.summary), /Lakers won 112-104/);
  assert.equal(cappedCalls.length, 1);
  assert.equal(cappedCalls[0]!.url, 'https://api.exa.ai/search');
  assert.equal(cappedCalls[0]!.body.type, 'auto');
});

test('falls back to free Google grounding when Exa fails on evergreen queries, and stops once Google monthly cap is hit', async () => {
  clearEdgeWebSearchCache();
  const { db } = makeD1();
  const seen: string[] = [];

  const res = await runEdgeWebSearch('gem-key', 'typescript satisfies operator', {
    exaApiKey: 'exa-key',
    db,
    now: DEC_2026,
    fetchImpl: async (input) => {
      const url = String(input);
      seen.push(url);
      if (url.includes('api.exa.ai')) {
        return new Response(JSON.stringify({ error: 'Insufficient credits' }), { status: 402 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: 'The satisfies operator validates type conformance without widening.' }] },
              groundingMetadata: { webSearchQueries: ['typescript satisfies operator'] },
            },
          ],
          usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10 },
        }),
        { status: 200 },
      );
    },
  });
  assert.match(String(res.summary), /satisfies operator/);
  assert.equal(seen.length, 2);
  assert.match(seen[0]!, /api\.exa\.ai\/search/);
  assert.match(seen[1]!, /generativelanguage\.googleapis\.com/);
  assert.equal(await getGoogleGroundingMonthlyUsage(db, DEC_2026), 1);

  // When Google's free monthly allotment is also spent, refuse to incur $14/1k Google overage.
  await recordGoogleGroundingUsage(db, GOOGLE_GROUNDING_FREE_MONTHLY_LIMIT, DEC_2026);
  const blockedUrls: string[] = [];
  const blocked = await runEdgeWebSearch('gem-key', 'over cap evergreen query', {
    exaApiKey: 'exa-key',
    db,
    now: DEC_2026,
    fetchImpl: async (input) => {
      blockedUrls.push(String(input));
      return new Response(JSON.stringify({ error: 'Insufficient credits' }), { status: 402 });
    },
  });
  assert.match(String(blocked.error), /Insufficient credits/);
  assert.equal(blockedUrls.length, 1);
});

test('routes straight to Exa /search type=lite when GEMINI_API_KEY is missing', async () => {
  clearEdgeWebSearchCache();
  const logs = await captureUsageLogs(async () => {
    const res = await runEdgeWebSearch('', 'macbook air m4 specs', {
      exaApiKey: 'exa-key',
      now: DEC_2026,
      fetchImpl: async (input, init) => {
        assert.equal(String(input), 'https://api.exa.ai/search');
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        assert.equal(body.type, 'lite');
        return new Response(
          JSON.stringify({ results: [{ title: 'Apple', url: 'https://apple.com/macbook-air', highlights: ['Starts at $999.'] }] }),
          { status: 200 },
        );
      },
    });
    assert.match(String(res.summary), /Starts at \$999/);
  });

  assert.equal(logs[0]!.estimatedCostUsd, 0.004);
  assert.equal((logs[0]?.meta as Record<string, unknown>)?.reason, 'no_gemini_key');
});
