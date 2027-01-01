import assert from 'node:assert/strict';
import test from 'node:test';
import { runUnifiedChatTurn } from '../src/chat/agent.js';
import { GEMINI_4_CACHE_WRITE_AT, ROUTINE_TOOLS_CHAT_MODEL, STANDARD_CHAT_MODEL } from '../src/chat/constants.js';
import { routeChatTurnWithDecision } from '../src/chat/decision-router.js';
import { runEdgeChatTurn } from '../src/chat/edge-chat.js';
import type { Env } from '../src/env.js';
import { clearPlacesCaches, executeFindPlaces, executeGetTravelTime } from '../src/reflex/places.js';
import { estimateLlmCostUsd } from '../src/telemetry/llm-usage.js';

function makeEnv(extra: Partial<Env> = {}): Env {
  const emptyAll = async () => ({ results: [] });
  const emptyFirst = async () => null;
  const emptyRun = async () => ({ success: true, meta: { changes: 1 } });
  const stmt = () => ({
    bind: () => ({ all: emptyAll, first: emptyFirst, run: emptyRun }),
    all: emptyAll,
    first: emptyFirst,
    run: emptyRun,
  });
  const stub = {
    idFromName: (n: string) => n as unknown as DurableObjectId,
    get: () => ({ fetch: async () => Response.json({ watches: [], recentAlerts: [] }) }) as unknown as DurableObjectStub,
  } as unknown as DurableObjectNamespace;
  return {
    DB: { prepare: stmt, batch: async () => [] } as unknown as D1Database,
    TASKS: stub,
    CONFIRMATIONS: stub,
    TEXT_SESSIONS: stub,
    ...extra,
  } as unknown as Env;
}

test('pure-chat zero-tool fast lane streams directly with zero tools and skips isLightReplyGood', async () => {
  const decisionCalls: number[] = [];
  const modelBodies: Array<Record<string, unknown>> = [];
  const deltas: string[] = [];

  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (u.endsWith('/decisions')) {
      decisionCalls.push(1);
      return Response.json({
        answers: {
          tier: { choice: 'simple', confidence: 0.98 },
          needs_care: { noul: 0.01 },
          needs_deep_thinking: { noul: 0.01 },
          needs_any_tool: { noul: 0.02 },
          needs_personal_context: { noul: 0.02 },
          needs_weather: { noul: 0.01 },
          quick_lookup_kind: { choice: 'none', confidence: 0.99 },
          routine_tools_ok: { noul: 0.9 },
        },
      });
    }
    modelBodies.push(body);
    const sse = [
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hey! ' })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'whats up' })}\n\n`,
      `data: ${JSON.stringify({
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hey! whats up' }] }],
          usage: { input_tokens: 400, output_tokens: 8 },
        },
      })}\n\n`,
    ].join('');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const res = await runUnifiedChatTurn({
    env: makeEnv({ OPENAI_API_KEY: 'oai-test' }),
    userId: 'fast-lane-u1',
    apiKey: 'gem-test',
    messages: [{ role: 'user', text: 'hey' }],
    enableDecisionRouting: true,
    onTextDelta: (d) => deltas.push(d),
    fetchImpl,
  });

  assert.equal(res.ok, true);
  assert.equal(res.modelUsed, 'gpt-6-luna');
  assert.equal(res.reply, 'hey! whats up');
  assert.equal(deltas.join(''), 'hey! whats up');
  assert.equal(decisionCalls.length, 1, 'must skip sequential isLightReplyGood on pure-chat fast lane');
  assert.equal(modelBodies.length, 1);
  assert.equal(modelBodies[0]!.tools, undefined, 'zero tools should be sent on pure-chat fast lane');
  assert.equal(modelBodies[0]!.prompt_cache_key, 'eevee:light:v1:notools');
  assert.equal(modelBodies[0]!.stream, true);
});

test('speculative prefetch injects web_fact result into volatile context for a 1-round reply', async () => {
  const seenUrls: string[] = [];
  let modelPayload: Record<string, unknown> | undefined;

  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url);
    seenUrls.push(u);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (u.endsWith('/decisions')) {
      return Response.json({
        answers: {
          tier: { choice: 'simple', confidence: 0.92 },
          needs_care: { noul: 0.05 },
          needs_deep_thinking: { noul: 0.05 },
          needs_any_tool: { noul: 0.95 },
          needs_personal_context: { noul: 0.05 },
          needs_weather: { noul: 0.01 },
          quick_lookup_kind: { choice: 'web_fact', confidence: 0.93 },
          routine_tools_ok: { noul: 0.9 },
        },
      });
    }
    if (u.includes('api.exa.ai/search')) {
      return Response.json({
        results: [
          {
            title: 'F1',
            url: 'https://f1.com/2026',
            publishedDate: '2026-12-06T18:00:00.000Z',
            highlights: [`Lando Norris won the 2026 F1 championship. ${'detail '.repeat(500)}`],
          },
          {
            title: 'FIA Official',
            url: 'https://fia.com/2026-standings',
            publishedDate: '2026-12-07T00:00:00.000Z',
            highlights: ['Official 2026 standings confirmed.'],
          },
        ],
        costDollars: { total: 0.004 },
      });
    }
    modelPayload = body;
    return Response.json({
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'lando norris won it in 2026' }] }],
      usage: { input_tokens: 600, output_tokens: 12 },
    });
  };

  const res = await runUnifiedChatTurn({
    env: makeEnv({ OPENAI_API_KEY: 'oai-test', EXA_API_KEY: 'exa-test' }),
    userId: 'prefetch-u1',
    apiKey: 'gem-test',
    messages: [{ role: 'user', text: 'who won the 2026 f1 championship' }],
    enableDecisionRouting: true,
    fetchImpl,
  });

  assert.equal(res.ok, true);
  assert.equal(res.roundsUsed, 1);
  assert.equal(res.toolCallsUsed, 0);
  assert.deepEqual(res.searchQueries, ['who won the 2026 f1 championship']);
  assert.ok(seenUrls.some((u) => u.includes('api.exa.ai/search')));
  const serializedPayload = JSON.stringify(modelPayload);
  assert.match(serializedPayload, /Prefetched web search result/);
  assert.match(serializedPayload, /NEVER assert, deny, or correct facts about any other product, plan, or premise not covered here from memory/);
  assert.match(serializedPayload, /\[2026-12-06\] F1: Lando Norris won/);
  assert.match(serializedPayload, /https:\/\/fia\.com\/2026-standings/, 'long summary must not truncate away sources JSON');
});

test('Anthropic claude-haiku-5-5 routes routine tool turns, streams SSE, caches 1h static + 5m history, and runs tools', async () => {
  const route = await routeChatTurnWithDecision({
    apiKey: 'gem-test',
    openai: true,
    anthropic: true,
    fallbackThinkingLevel: 'low',
    messages: [{ role: 'user', text: 'any new emails?' }],
    fetchImpl: async () =>
      Response.json({
        answers: {
          tier: { choice: 'standard', confidence: 0.94 },
          needs_care: { noul: 0.85 },
          needs_deep_thinking: { noul: 0.1 },
          needs_any_tool: { noul: 0.96 },
          needs_personal_context: { noul: 0.9 },
          needs_weather: { noul: 0.01 },
          quick_lookup_kind: { choice: 'none', confidence: 0.95 },
          routine_tools_ok: { noul: 0.92 },
        },
      }),
  });
  assert.equal(route.tier, 'standard');
  assert.equal(route.model, ROUTINE_TOOLS_CHAT_MODEL);
  assert.equal(route.thinkingLevel, 'low');

  const anthropicBodies: Array<Record<string, unknown>> = [];
  const deltas: string[] = [];
  let round = 0;

  const turn = await runEdgeChatTurn({
    apiKey: 'gem-test',
    anthropicApiKey: 'ant-test',
    model: ROUTINE_TOOLS_CHAT_MODEL,
    fallbackModel: STANDARD_CHAT_MODEL,
    thinkingLevel: 'low',
    promptCacheTtl: '12h',
    systemInstruction: 'You are Eevee',
    contents: [
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ text: 'hey' }] },
      { role: 'user', parts: [{ text: 'any new emails?' }] },
    ],
    functionDeclarations: [
      { name: 'mail_search_emails', description: 'Search emails', parameters: { type: 'object', properties: {} } },
    ],
    executeTool: async () => ({ emails: [{ from: 'Dana', subject: 'Contract v3' }] }),
    onTextDelta: (d) => deltas.push(d),
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'https://api.anthropic.com/v1/messages');
      anthropicBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      round += 1;
      if (round === 1) {
        const sse = [
          `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 200, cache_creation: { ephemeral_1h_input_tokens: 200 } } } })}\n\n`,
          `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'mail_search_emails' } })}\n\n`,
          `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } })}\n\n`,
          `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
          `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } })}\n\n`,
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const sse = [
        `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 150, cache_read_input_tokens: 700, cache_creation_input_tokens: 0 } } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'dana sent contract v3' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } })}\n\n`,
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  assert.equal(turn.ok, true);
  assert.equal(turn.modelUsed, ROUTINE_TOOLS_CHAT_MODEL);
  assert.equal(turn.reply, 'dana sent contract v3');
  assert.equal(deltas.join(''), 'dana sent contract v3');
  assert.equal(turn.toolCallsUsed, 1);
  assert.deepEqual(anthropicBodies[0]!.thinking, { type: 'adaptive' });
  assert.deepEqual(anthropicBodies[0]!.output_config, { effort: 'low' });
  const sys = anthropicBodies[0]!.system as Array<{ cache_control?: Record<string, unknown> }>;
  assert.deepEqual(sys[0]!.cache_control, { type: 'ephemeral', ttl: '1h' });
  const msgs = anthropicBodies[0]!.messages as Array<{ role: string; content: Array<{ cache_control?: Record<string, unknown> }> }>;
  assert.deepEqual(msgs[0]!.content[0]!.cache_control, { type: 'ephemeral' });
});

test('OpenAI per-breakpoint TTL keeps 12h on static system prompt and 30m on moving conversation history', async () => {
  let sentBody: Record<string, unknown> | undefined;
  await runEdgeChatTurn({
    apiKey: 'g',
    openaiApiKey: 'o',
    model: STANDARD_CHAT_MODEL,
    thinkingLevel: 'low',
    promptCacheKey: 'user:u1:chat',
    promptCacheTtl: '12h',
    systemInstruction: 'You are Eevee',
    contents: [
      { role: 'user', parts: [{ text: 'older message' }] },
      { role: 'model', parts: [{ text: 'older reply' }] },
      { role: 'user', parts: [{ text: 'latest message' }] },
    ],
    functionDeclarations: [],
    executeTool: async () => ({}),
    fetchImpl: async (_url, init) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
      });
    },
  });

  const inputItems = sentBody!.input as Array<{ role: string; content: Array<{ prompt_cache_breakpoint?: Record<string, unknown> }> }>;
  assert.deepEqual(sentBody!.prompt_cache_options, { mode: 'explicit', ttl: '12h' });
  assert.deepEqual(inputItems[0]!.content[0]!.prompt_cache_breakpoint, { mode: 'explicit' });
  assert.deepEqual(inputItems[1]!.content[0]!.prompt_cache_breakpoint, { mode: 'explicit', ttl: '30m' });
});

test('one-off complex Helium escalation passes cacheControl OFF when OpenAI handles everyday turns, and Jan 12 pricing models 1.25x writes', async () => {
  let heliumBody: Record<string, unknown> | undefined;
  await runUnifiedChatTurn({
    env: makeEnv({ OPENAI_API_KEY: 'oai-test' }),
    userId: 'complex-u1',
    apiKey: 'gem-test',
    messages: [{ role: 'user', text: 'design a multi-region postgres failover strategy' }],
    enableDecisionRouting: true,
    fetchImpl: async (url, init) => {
      const u = String(url);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (u.endsWith('/decisions')) {
        return Response.json({
          answers: {
            tier: { choice: 'complex', confidence: 0.96 },
            needs_care: { noul: 0.2 },
            needs_deep_thinking: { noul: 0.92 },
          },
        });
      }
      heliumBody = body;
      return Response.json({
        candidates: [{ content: { role: 'model', parts: [{ text: 'use synchronous replication' }] } }],
      });
    },
  });

  assert.deepEqual(heliumBody?.cacheControl, { mode: 'OFF' });
  const preJan12 = estimateLlmCostUsd('gemini-helium', { inputTokens: 1_000_000, cacheWriteTokens: 1_000_000, outputTokens: 0 }, GEMINI_4_CACHE_WRITE_AT - 1);
  const postJan12 = estimateLlmCostUsd('gemini-helium', { inputTokens: 1_000_000, cacheWriteTokens: 1_000_000, outputTokens: 0 }, GEMINI_4_CACHE_WRITE_AT);
  assert.equal(preJan12, 1.5);
  assert.equal(postJan12, 1.875);
});

test('places tool uses Gemini google_maps grounding with latLng, defaults openNow=false, splits Pro vs Enterprise masks, and supports OSRM fallback', async () => {
  clearPlacesCaches();
  const loc = { city: 'Mexico City', region: 'CDMX', country: 'MX', latitude: 19.4194, longitude: -99.1626 };

  // 1. Without GOOGLE_MAPS_API_KEY: uses Gemini google_maps grounding with exact latLng & extracts Maps URIs
  let mapsBody: Record<string, unknown> | undefined;
  const grounded = await executeFindPlaces(
    makeEnv({ GEMINI_API_KEY: 'gem-key', EXA_API_KEY: 'exa-key' }),
    'u1',
    { query: 'specialty coffee' },
    {
      location: loc,
      fetchImpl: async (url, init) => {
        assert.match(String(url), /generativelanguage\.googleapis\.com/);
        mapsBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json({
          candidates: [
            {
              content: { parts: [{ text: '1. Coffee Shop BY la Foule — 4.9★, Av. Insurgentes Sur 222' }] },
              groundingMetadata: {
                groundingChunks: [
                  {
                    maps: {
                      uri: 'https://maps.google.com/maps?cid=16048631662532474629',
                      title: 'Coffee Shop BY la Foule - Google Maps',
                      placeId: 'places/ChIJ123',
                    },
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 22, candidatesTokenCount: 80 },
        });
      },
    },
  );
  assert.equal(grounded.ok, true);
  assert.equal(grounded.source, 'google_maps_grounding');
  assert.equal(grounded.openNowFilter, false);
  assert.deepEqual(mapsBody?.tools, [{ google_maps: {} }]);
  assert.deepEqual((mapsBody?.toolConfig as Record<string, unknown>)?.retrievalConfig, {
    latLng: { latitude: 19.4194, longitude: -99.1626 },
  });
  assert.equal((grounded.places as Array<{ name: string; mapsUrl?: string }>)[0]!.mapsUrl, 'https://maps.google.com/maps?cid=16048631662532474629');

  // 2. With GOOGLE_MAPS_API_KEY: basic address lookup uses Pro SKU mask and omits openNow; closest uses DISTANCE + 2500m radius
  const masks: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  const mapsEnv = makeEnv({ GOOGLE_MAPS_API_KEY: 'maps-key' });
  const mapsFetch: typeof fetch = async (_url, init) => {
    masks.push(new Headers(init?.headers).get('x-goog-fieldmask') ?? '');
    bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    return Response.json({ places: [{ displayName: { text: 'Museo Tamayo' }, formattedAddress: 'Reforma 51' }] });
  };
  const tamayo = await executeFindPlaces(mapsEnv, 'u1', { query: 'Museo Tamayo' }, { location: loc, fetchImpl: mapsFetch });
  await executeFindPlaces(mapsEnv, 'u1', { query: 'closest pharmacy', openNow: true }, { location: loc, fetchImpl: mapsFetch });
  assert.match((tamayo.places as Array<{ mapsUrl?: string }>)[0]!.mapsUrl ?? '', /^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=/);
  assert.doesNotMatch(masks[0]!, /rating|currentOpeningHours|priceLevel/);
  assert.equal(bodies[0]!.openNow, undefined);
  assert.match(masks[1]!, /currentOpeningHours/);
  assert.equal(bodies[1]!.openNow, true);
  assert.equal(bodies[1]!.rankPreference, 'DISTANCE');
  assert.equal(((bodies[1]!.locationBias as Record<string, Record<string, unknown>>).circle as Record<string, unknown>).radius, 2_500);

  // 3. get_travel_time with liveTraffic=false omits TRAFFIC_AWARE (Essentials $5/1k); walking without Maps key uses free OSRM
  let routesBody: Record<string, unknown> | undefined;
  const routesRes = await executeGetTravelTime(
    mapsEnv,
    'u1',
    { destination: 'Cuernavaca', mode: 'driving', liveTraffic: false },
    {
      location: loc,
      fetchImpl: async (_url, init) => {
        routesBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json({ routes: [{ duration: '3600s', distanceMeters: 85_000 }] });
      },
    },
  );
  assert.equal(routesBody?.routingPreference, undefined);
  assert.match(String(routesRes.mapsUrl ?? ''), /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=/);

  const osrmRes = await executeGetTravelTime(
    makeEnv(),
    'u1',
    { destination: 'Parque Mexico', mode: 'walking' },
    {
      location: loc,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('nominatim.openstreetmap.org')) {
          return Response.json([{ lat: '19.412', lon: '-99.169' }]);
        }
        assert.match(u, /router\.project-osrm\.org\/route\/v1\/foot\//);
        return Response.json({ routes: [{ duration: 660, distance: 920 }] });
      },
    },
  );
  assert.equal(osrmRes.ok, true);
  assert.equal(osrmRes.source, 'osrm');
  assert.equal(osrmRes.eta, '11 min');
});
