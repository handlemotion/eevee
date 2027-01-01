import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ROUTINE_TOOLS_CHAT_MODEL, STANDARD_CHAT_MODEL } from '../src/chat/constants.js';
import { parseTravelTimePrefetchQuery, runUnifiedChatTurn } from '../src/chat/agent.js';
import { runEdgeChatTurn } from '../src/chat/edge-chat.js';
import { MemoryEngine } from '../src/memory/engine.js';
import {
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DEFAULT_OPENAI_EMBEDDING_MODEL,
  upsertMemoryEmbedding,
} from '../src/memory/embeddings.js';
import { GeminiProactiveAdapter, resolveProactiveModelAdapter } from '../src/proactive/model.js';
import type { Env } from '../src/env.js';

const memoryMigrationSql = readFileSync(
  fileURLToPath(new URL('../migrations/0009_memory_engine.sql', import.meta.url)),
  'utf8',
);

function createTestD1(): D1Database & { close: () => void } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(memoryMigrationSql);
  const wrapStatement = (sql: string, params: unknown[] = []) => {
    const stmtObj = {
      bind(...args: unknown[]) {
        return wrapStatement(sql, args);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...(params as any[])) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName) return (row[colName] as T) ?? null;
        return row as T;
      },
      async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true; meta: Record<string, unknown> }> {
        const stmt = sqlite.prepare(sql);
        const rows = stmt.all(...(params as any[])) as T[];
        return { results: rows, success: true, meta: {} };
      },
      async run(): Promise<{ success: true; meta: { changes: number } }> {
        const stmt = sqlite.prepare(sql);
        const res = stmt.run(...(params as any[]));
        return { success: true, meta: { changes: Number(res.changes ?? 0) } };
      },
    };
    return stmtObj;
  };
  return {
    prepare(sql: string) {
      return wrapStatement(sql) as unknown as D1PreparedStatement;
    },
    async batch(stmts: D1PreparedStatement[]) {
      const results = [];
      for (const s of stmts) results.push(await s.run());
      return results;
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    close() {
      sqlite.close();
    },
  } as unknown as D1Database & { close: () => void };
}

function makeStubEnv(extra: Partial<Env> = {}): Env {
  const stubDb = {
    prepare() {
      return {
        bind() {
          return this;
        },
        async first() {
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { meta: { changes: 0 } };
        },
      };
    },
  } as unknown as D1Database;
  return { DB: stubDb, ...extra } as Env;
}

test('OpenAI splits 12h static vs 30m semi-static developer blocks and caches tool outputs across multi-round loops', async () => {
  const bodies: Array<Record<string, any>> = [];
  let round = 0;

  const result = await runEdgeChatTurn({
    apiKey: 'g-key',
    openaiApiKey: 'o-key',
    model: STANDARD_CHAT_MODEL,
    thinkingLevel: 'low',
    promptCacheKey: 'user:u1:chat',
    promptCacheTtl: '12h',
    systemInstruction: 'GLOBAL STATIC RULES',
    semiStaticSystemInstruction: 'PER USER MEMORY AND MCP',
    contents: [
      { role: 'user', parts: [{ text: 'older msg' }] },
      { role: 'model', parts: [{ text: 'older reply' }] },
      { role: 'user', parts: [{ text: '[Current context]\nclock' }, { text: 'check my inbox' }] },
    ],
    functionDeclarations: [
      { name: 'search_mail', description: 'Search mail', parameters: { type: 'object', properties: {} } },
    ],
    executeTool: async () => ({ emails: ['invoice due tomorrow'] }),
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, any>);
      round += 1;
      if (round === 1) {
        return Response.json({
          status: 'completed',
          output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search_mail', arguments: '{}' }],
        });
      }
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'invoice due tomorrow' }] }],
      });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(bodies.length, 2);

  // Round 1: explicit mode with 12h default; static block inherits 12h, semi-static overrides to 30m, history overrides to 30m.
  assert.deepEqual(bodies[0]!.prompt_cache_options, { mode: 'explicit', ttl: '12h' });
  assert.equal(bodies[0]!.input[0].content.length, 2);
  assert.deepEqual(bodies[0]!.input[0].content[0].prompt_cache_breakpoint, { mode: 'explicit' });
  assert.deepEqual(bodies[0]!.input[0].content[1].prompt_cache_breakpoint, { mode: 'explicit', ttl: '30m' });
  assert.deepEqual(bodies[0]!.input[1].content[0].prompt_cache_breakpoint, { mode: 'explicit', ttl: '30m' });
  assert.equal(bodies[0]!.input[3].content[1].prompt_cache_breakpoint, undefined);

  // Round 2 (tool loop): switches to implicit 30m so tool outputs are cached, pins static block at explicit 12h,
  // and advances user breakpoint to the now-frozen current user turn.
  assert.deepEqual(bodies[1]!.prompt_cache_options, { mode: 'implicit', ttl: '30m' });
  assert.deepEqual(bodies[1]!.input[0].content[0].prompt_cache_breakpoint, { mode: 'explicit', ttl: '12h' });
  assert.deepEqual(bodies[1]!.input[0].content[1].prompt_cache_breakpoint, { mode: 'explicit', ttl: '30m' });
  assert.deepEqual(bodies[1]!.input[3].content[1].prompt_cache_breakpoint, { mode: 'explicit', ttl: '30m' });
});

test('Anthropic splits 1h static vs 5m semi-static system blocks and caches latest tool_result within 4 breakpoints', async () => {
  const bodies: Array<Record<string, any>> = [];
  let round = 0;

  const result = await runEdgeChatTurn({
    apiKey: 'g-key',
    anthropicApiKey: 'a-key',
    model: ROUTINE_TOOLS_CHAT_MODEL,
    thinkingLevel: 'low',
    promptCacheTtl: '12h',
    systemInstruction: 'GLOBAL STATIC RULES',
    semiStaticSystemInstruction: 'PER USER MCP',
    contents: [
      { role: 'user', parts: [{ text: 'earlier' }] },
      { role: 'model', parts: [{ text: 'earlier reply' }] },
      { role: 'user', parts: [{ text: 'check calendar' }] },
    ],
    functionDeclarations: [
      { name: 'list_events', description: 'List events', parameters: { type: 'object', properties: {} } },
    ],
    executeTool: async () => ({ events: ['standup 10am'] }),
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, any>);
      round += 1;
      if (round === 1) {
        return Response.json({
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'list_events', input: {} }],
        });
      }
      return Response.json({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'standup at 10am' }],
      });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(bodies.length, 2);

  // Split system blocks: 1h static + 5m semi-static.
  assert.equal(bodies[0]!.system.length, 2);
  assert.deepEqual(bodies[0]!.system[0].cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.deepEqual(bodies[0]!.system[1].cache_control, { type: 'ephemeral' });

  // Round 2: message breakpoint moves to the latest tool_result block (total breakpoints = 4: tools, sys0, sys1, tool_result).
  const r2Msgs = bodies[1]!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
  const r2MsgBreakpoints = r2Msgs.flatMap((m) => m.content.filter((b) => Boolean(b.cache_control)));
  assert.equal(r2MsgBreakpoints.length, 1);
  assert.equal(r2MsgBreakpoints[0]!.type, 'tool_result');
  assert.deepEqual(r2MsgBreakpoints[0]!.cache_control, { type: 'ephemeral' });
});

test('GeminiProactiveAdapter routes tool-calling checks to Claude Haiku 5.5 when anthropicApiKey is configured', async () => {
  const seenUrls: string[] = [];
  const seenModels: string[] = [];

  const env = makeStubEnv({
    GEMINI_API_KEY: 'gem-key',
    OPENAI_API_KEY: 'oai-key',
    ANTHROPIC_API_KEY: 'ant-key',
  });
  const adapter = await resolveProactiveModelAdapter(env, 'user-proactive', {
    fetchImpl: async (url, init) => {
      seenUrls.push(String(url));
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenModels.push(String(body.model ?? ''));
      return Response.json({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '[NO_REPLY]' }],
        usage: { input_tokens: 400, output_tokens: 10 },
      });
    },
  });

  assert.ok(adapter instanceof GeminiProactiveAdapter);
  const res = await adapter.runWithTools({
    systemInstruction: 'Verify proactive candidate',
    prompt: 'Check inbox',
    tools: [{ name: 'mail_search', description: 'Search mail', parameters: { type: 'object', properties: {} } }],
    executeTool: async () => ({ ok: true }),
    effort: 'medium',
  });

  assert.equal(res.ok, true);
  assert.equal(res.suppressed, true);
  assert.equal(seenUrls[0], 'https://api.anthropic.com/v1/messages');
  assert.equal(seenModels[0], ROUTINE_TOOLS_CHAT_MODEL);
});

test('MemoryEngine searches across mixed OpenAI + legacy Gemini embeddings and lazily migrates mismatches during hygiene', async () => {
  const db = createTestD1();
  const embedCalls: Array<{ url: string; model: string }> = [];

  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (u.includes('api.openai.com/v1/embeddings')) {
      embedCalls.push({ url: u, model: String(body.model) });
      const text = String(body.input ?? '').toLowerCase();
      // Distinct vectors per item so saveItem does not semantically deduplicate them,
      // and OpenAI query for "tooth doctor" is orthogonal to both items so only Gemini recalls legacyItem.
      const vec = text.includes('morales')
        ? [0, 1, 0, 0]
        : text.includes('passport')
          ? [1, 0, 0, 0]
          : [0, 0, 1, 0];
      return Response.json({ data: [{ embedding: vec }] });
    }
    if (u.includes(':embedContent')) {
      embedCalls.push({ url: u, model: DEFAULT_GEMINI_EMBEDDING_MODEL });
      // Gemini query vector matches the legacy Gemini-stored dentist memory (cosine ~0.95).
      return Response.json({ embedding: { values: [0, 1, 0, 0] } });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const engine = new MemoryEngine(db, 'user-mixed-emb', {
    embeddings: {
      openaiApiKey: 'oai-test',
      geminiApiKey: 'gem-test',
      fetchImpl,
    },
  });

  // Save two items, then simulate one older item still having a legacy Gemini embedding.
  const legacyItem = await engine.saveItem({ kind: 'fact', text: 'Dr. Morales is my orthodontic specialist in Polanco', salience: 0.8 });
  const newerItem = await engine.saveItem({ kind: 'fact', text: 'Passport expires in 2029', salience: 0.8 });

  await upsertMemoryEmbedding(db, 'user-mixed-emb', legacyItem.id, DEFAULT_GEMINI_EMBEDDING_MODEL, [0, 1, 0, 0], Date.now());
  await upsertMemoryEmbedding(db, 'user-mixed-emb', newerItem.id, DEFAULT_OPENAI_EMBEDDING_MODEL, [1, 0, 0, 0], Date.now());

  // Query semantically for "tooth doctor" (zero lexical overlap with "orthodontic specialist").
  embedCalls.length = 0;
  const hits = await engine.searchItems({ text: 'tooth doctor appointment', limit: 5 });
  assert.ok(
    hits.some((h) => h.item.id === legacyItem.id),
    `Expected legacy Gemini-embedded memory to be recalled alongside OpenAI embeddings; got ${JSON.stringify(hits)}`,
  );
  assert.ok(embedCalls.some((c) => c.model === DEFAULT_OPENAI_EMBEDDING_MODEL));
  assert.ok(embedCalls.some((c) => c.model === DEFAULT_GEMINI_EMBEDDING_MODEL));

  // Hygiene pass lazily re-embeds the legacy Gemini vector into OpenAI text-embedding-3-small.
  const hygiene = await engine.runHygienePass();
  assert.equal(hygiene.migratedEmbeddings, 1);

  const row = await db
    .prepare('select model from memory_item_embeddings where item_id = ?')
    .bind(legacyItem.id)
    .first<{ model: string }>();
  assert.equal(row?.model, DEFAULT_OPENAI_EMBEDDING_MODEL);
  db.close();
});

test('parseTravelTimePrefetchQuery extracts destinations and modes conservatively', () => {
  assert.deepEqual(parseTravelTimePrefetchQuery('how long to JFK right now?'), {
    destination: 'JFK',
    mode: 'driving',
  });
  assert.deepEqual(parseTravelTimePrefetchQuery('how long walking from Roma Norte to Polanco?'), {
    destination: 'Polanco',
    origin: 'Roma Norte',
    mode: 'walking',
  });
  assert.deepEqual(parseTravelTimePrefetchQuery('cuánto tiempo en metro al Aeropuerto Benito Juárez'), {
    destination: 'Aeropuerto Benito Juárez',
    mode: 'transit',
  });
  // Generic references like "home" or "work" must not be speculatively prefetched.
  assert.equal(parseTravelTimePrefetchQuery('how long to get home?'), null);
  assert.equal(parseTravelTimePrefetchQuery('cuánto tiempo a mi casa'), null);
});

test('runUnifiedChatTurn skips TEXT_SESSIONS self-RPC when proactiveContext/onWarmRoute are passed and prefetches travel_time', async () => {
  let textSessionFetchCount = 0;
  let capturedWarmRoute: { model: string; thinkingLevel: string; at: number } | null = null;
  let modelRequestText = '';

  const env = makeStubEnv({
    OPENAI_API_KEY: 'oai-test',
    TEXT_SESSIONS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async () => {
            textSessionFetchCount += 1;
            return Response.json({});
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  });

  const result = await runUnifiedChatTurn({
    env,
    userId: 'user-direct-do',
    apiKey: 'gem-test',
    location: { city: 'Mexico City', region: 'CDMX', country: 'MX', latitude: 19.419, longitude: -99.162 },
    messages: [{ role: 'user', text: 'how long walking to Chapultepec Park?' }],
    proactiveContext: {
      watches: [
        {
          id: 'w1',
          kind: 'flight',
          title: 'AM 408',
          details: 'Watch gate change',
          dueAt: Date.now() + 3_600_000,
          sourceRef: null,
          state: 'active',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      recentAlerts: [],
    },
    onWarmRoute: (route) => {
      capturedWarmRoute = route;
    },
    enableDecisionRouting: true,
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/decisions')) {
        return Response.json({
          answers: {
            tier: { choice: 'standard', confidence: 0.9 },
            needs_care: { noul: 0.1 },
            needs_deep_thinking: { noul: 0.1 },
            needs_any_tool: { noul: 0.95 },
            needs_personal_context: { noul: 0.2 },
            needs_weather: { noul: 0.1 },
            quick_lookup_kind: { choice: 'travel_time', confidence: 0.95 },
            routine_tools_ok: { noul: 0.2 },
          },
        });
      }
      if (u.includes('nominatim.openstreetmap.org')) {
        return Response.json([{ lat: '19.4204', lon: '-99.1819', display_name: 'Chapultepec Park, CDMX' }]);
      }
      if (u.includes('router.project-osrm.org')) {
        return Response.json({ code: 'Ok', routes: [{ duration: 1500, distance: 2200 }] });
      }
      if (u.includes('api.openai.com/v1/responses')) {
        modelRequestText = String(init?.body ?? '');
        return Response.json({
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'about 25 min walk' }] }],
          usage: { input_tokens: 1000, output_tokens: 10 },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(textSessionFetchCount, 0, 'Must not perform re-entrant TEXT_SESSIONS fetch when proactiveContext & onWarmRoute are supplied');
  assert.ok(capturedWarmRoute, 'onWarmRoute callback should receive warm route directly');
  assert.match(modelRequestText, /Prefetched live travel time result/);
  assert.match(modelRequestText, /25 min/);
  assert.match(modelRequestText, /AM 408/);
});
