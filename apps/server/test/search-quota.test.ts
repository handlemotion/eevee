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

test('prefers Exa /answer first whenever EXA_API_KEY is configured, with clean URLs, caching, and exact cost logging', async () => {
  clearEdgeWebSearchCache();
  const { db } = makeD1();

  const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const logs = await captureUsageLogs(async () => {
    const res = await runEdgeWebSearch('gem-key', 'breville bambino price', {
      exaApiKey: 'exa-secret',
      db,
      now: DEC_2026,
      fetchImpl: async (input, init) => {
        calls.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({
            answer: 'The Breville Bambino typically sells for $299 USD.',
            requestId: 'req_exa_123',
            citations: [
              { title: 'Breville', url: 'https://www.breville.com/bambino' },
              { title: 'Dup', url: 'https://WWW.BREVILLE.COM/bambino' },
              { title: 'Bad Scheme', url: 'javascript:alert(1)' },
              ...Array.from({ length: 10 }, (_, i) => ({
                title: `Store ${i}`,
                url: `https://shop${i}.example.com/item`,
              })),
            ],
            costDollars: { total: 0.005 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    assert.equal(res.summary, 'The Breville Bambino typically sells for $299 USD.');
    const sources = res.sources as Array<{ title: string; url: string }>;
    assert.equal(sources.length, 8);
    assert.deepEqual(sources[0], { title: 'Breville', url: 'https://www.breville.com/bambino' });

    // Second identical call should hit the isolate cache and make zero extra HTTP calls.
    const cached = await runEdgeWebSearch('gem-key', '  Breville   Bambino Price ', {
      exaApiKey: 'exa-secret',
      db,
      now: DEC_2026,
      fetchImpl: async () => {
        throw new Error('should not fetch cached query');
      },
    });
    assert.equal(cached.summary, res.summary);
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.exa.ai/answer');
  assert.equal(calls[0]!.headers.get('x-api-key'), 'exa-secret');
  assert.equal(calls[0]!.body.model, 'exa');
  assert.equal(calls[0]!.body.text, false);
  assert.equal(typeof calls[0]!.body.systemPrompt, 'string');
  assert.equal(await getGoogleGroundingMonthlyUsage(db, DEC_2026), 0);

  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.model, 'exa-answer');
  assert.equal(logs[0]!.estimatedCostUsd, 0.005);
  assert.deepEqual(logs[0]!.meta, {
    provider: 'exa',
    reason: 'exa_primary',
    requestId: 'req_exa_123',
  });
});

test('falls back to free Google grounding when Exa fails, and stops once Google monthly cap is hit', async () => {
  clearEdgeWebSearchCache();
  const { db } = makeD1();
  const seen: string[] = [];

  const res = await runEdgeWebSearch('gem-key', 'nyc weather', {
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
              content: { parts: [{ text: 'Clear and 40F in NYC.' }] },
              groundingMetadata: { webSearchQueries: ['nyc weather'] },
            },
          ],
          usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10 },
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(res.summary, 'Clear and 40F in NYC.');
  assert.equal(seen.length, 2);
  assert.match(seen[0]!, /api\.exa\.ai\/answer/);
  assert.match(seen[1]!, /generativelanguage\.googleapis\.com/);
  assert.equal(await getGoogleGroundingMonthlyUsage(db, DEC_2026), 1);

  // When Google's free monthly allotment is also spent, refuse to incur $14/1k Google overage.
  await recordGoogleGroundingUsage(db, GOOGLE_GROUNDING_FREE_MONTHLY_LIMIT, DEC_2026);
  const blockedUrls: string[] = [];
  const blocked = await runEdgeWebSearch('gem-key', 'over cap query', {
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

test('routes straight to Exa when GEMINI_API_KEY is missing', async () => {
  clearEdgeWebSearchCache();
  const logs = await captureUsageLogs(async () => {
    const res = await runEdgeWebSearch('', 'latest macbook air price', {
      exaApiKey: 'exa-key',
      now: DEC_2026,
      fetchImpl: async (input) => {
        assert.equal(String(input), 'https://api.exa.ai/answer');
        return new Response(
          JSON.stringify({ answer: 'Starts at $999.', citations: [] }),
          { status: 200 },
        );
      },
    });
    assert.equal(res.summary, 'Starts at $999.');
  });

  assert.equal(logs[0]!.estimatedCostUsd, 0.005);
  assert.equal((logs[0]?.meta as Record<string, unknown>)?.reason, 'no_gemini_key');
});
