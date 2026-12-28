import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateInlineDelegationRedirect,
  selectAdaptiveThinkingLevel,
  StreamingMarkdownCleaner,
} from '../src/chat/routing.js';
import { runUnifiedChatTurn } from '../src/chat/agent.js';
import { clearAmbientCaches, fetchFastWeather } from '../src/context/ambient.js';
import type { Env } from '../src/env.js';
import { clearEdgeWebSearchCache, runEdgeWebSearch } from '../src/chat/edge-chat.js';
import { createCloudLiveInteraction } from '../src/live/interactions.js';
import {
  createMcpTurnExecutor,
  getCloudMcpLiveToolset,
  invalidateMcpCache,
} from '../src/mcp/store.js';
import { normalizeCheckInArgs } from '../src/proactive/check-in-tools.js';
import { computeNextCheckDelayMs, runProactiveCheck } from '../src/proactive/engine.js';
import type { ProactiveAlertRecord, ProactiveModelAdapter, ProactiveStorage, ProactiveWatchRecord } from '../src/proactive/types.js';
import { DEFAULT_PROACTIVE_SETTINGS } from '../src/proactive/types.js';

function makeStubEnv(opts?: {
  mcpRows?: Array<Record<string, unknown>>;
  onDbQuery?: (sql: string) => void;
  onTaskCreate?: (payload: Record<string, unknown>) => { status: number; body: Record<string, unknown> };
  onWatchCreate?: (payload: Record<string, unknown>) => Record<string, unknown>;
}): Env {
  const emptyAll = async () => ({ results: [] });
  const emptyFirst = async () => null;
  const emptyRun = async () => ({ success: true, meta: { changes: 1 } });

  return {
    GEMINI_API_KEY: 'test-gemini-key',
    DB: {
      prepare(sql: string) {
        opts?.onDbQuery?.(sql);
        const isMcpSelect = sql.toLowerCase().includes('from mcp_connections');
        return {
          bind() {
            return {
              all: async () => ({ results: isMcpSelect ? (opts?.mcpRows ?? []) : [] }),
              first: emptyFirst,
              run: emptyRun,
            };
          },
          all: async () => ({ results: isMcpSelect ? (opts?.mcpRows ?? []) : [] }),
          first: emptyFirst,
          run: emptyRun,
        };
      },
      batch: async () => [],
    } as unknown as D1Database,
    TASKS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async (_url: string, init?: RequestInit) => {
            const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            const res = opts?.onTaskCreate
              ? opts.onTaskCreate(payload)
              : { status: 202, body: { taskId: 'task-1', status: 'queued' } };
            return Response.json(res.body, { status: res.status });
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
    CONFIRMATIONS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ({ fetch: async () => Response.json({ ok: true }) }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
    TEXT_SESSIONS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async (url: string, init?: RequestInit) => {
            if (url.includes('/proactive/context')) {
              return Response.json({ watches: [], recentAlerts: [] });
            }
            const payload = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
            return Response.json(
              opts?.onWatchCreate ? opts.onWatchCreate(payload) : { ok: true, watch: { id: 'checkin-1', ...payload } },
            );
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  } as unknown as Env;
}

test('selectAdaptiveThinkingLevel fast-paths everyday reflex turns to low and preserves medium/high for complex work', () => {
  // Explicit overrides
  assert.equal(selectAdaptiveThinkingLevel('fast', [{ role: 'user', text: 'Refactor the whole database layer' }]), 'low');
  assert.equal(selectAdaptiveThinkingLevel('deep', [{ role: 'user', text: 'hey' }]), 'high');
  assert.equal(selectAdaptiveThinkingLevel('auto'), 'medium');

  // Everyday reflex & quick turns -> low
  assert.equal(selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: 'hey eevee' }]), 'low');
  assert.equal(selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: "what's the weather like?" }]), 'low');
  assert.equal(selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: 'turn off the living room tv' }]), 'low');
  assert.equal(selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: 'set a 5 minute timer for pasta' }]), 'low');
  assert.equal(selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: "what's on my calendar today?" }]), 'low');
  assert.equal(selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: 'who won the lakers game last night?' }]), 'low');

  // Complex, analytical, booking, coding, or multimodal turns -> medium
  assert.equal(
    selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: 'Book a table at Noma for Friday at 8pm' }]),
    'medium',
  );
  assert.equal(
    selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: 'Refactor the auth middleware and add unit tests' }]),
    'medium',
  );
  assert.equal(
    selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: 'Compare the pros and cons of Postgres vs D1 for this' }]),
    'medium',
  );
  assert.equal(
    selectAdaptiveThinkingLevel('auto', [
      {
        role: 'user',
        text: 'what is this error?',
        attachments: [{ mimeType: 'image/png', dataBase64: 'AAAA' }],
      },
    ]),
    'medium',
  );
});

test('evaluateInlineDelegationRedirect intercepts over-delegated everyday actions and allows genuine heavy tasks', () => {
  const richTools = [
    'web_search',
    'schedule_check_in',
    'list_check_ins',
    'cancel_check_in',
    'save_memory',
    'recall_memory',
    'mcp_home_tv_control',
    'mcp_home_play_music',
    'mcp_gmail_search_messages',
    'mcp_gcal_list_events',
  ];

  // Should redirect inline: TV/music, timers, memory, ambient weather, connected MCP, quick web lookup
  const tvDecision = evaluateInlineDelegationRedirect({
    task: 'Turn off the LG TV and mute the speaker',
    availableToolNames: richTools,
  });
  assert.equal(tvDecision.shouldRedirectInline, true);
  assert.equal(tvDecision.category, 'home_media');
  assert.ok(tvDecision.suggestedTools.includes('mcp_home_tv_control'));

  const timerDecision = evaluateInlineDelegationRedirect({
    task: 'Set a 10 minute timer for laundry',
    availableToolNames: richTools,
  });
  assert.equal(timerDecision.shouldRedirectInline, true);
  assert.equal(timerDecision.category, 'timer_reminder');

  const emailDecision = evaluateInlineDelegationRedirect({
    task: 'Check my latest unread emails from Sarah in Gmail',
    availableToolNames: richTools,
  });
  assert.equal(emailDecision.shouldRedirectInline, true);
  assert.equal(emailDecision.category, 'connected_mcp');

  const weatherDecision = evaluateInlineDelegationRedirect({
    task: 'Check the current weather in Austin',
    availableToolNames: richTools,
  });
  assert.equal(weatherDecision.shouldRedirectInline, true);
  assert.equal(weatherDecision.category, 'ambient_fact');

  // Must NOT redirect: coding, bookings, refunds, multi-site research, computer GUI, sealed inputs
  const codingDecision = evaluateInlineDelegationRedirect({
    task: 'Implement a new migration and run pnpm test in the repository',
    availableToolNames: richTools,
  });
  assert.equal(codingDecision.shouldRedirectInline, false);

  const bookingDecision = evaluateInlineDelegationRedirect({
    task: 'Book a table at Pujol for Friday night at 8pm',
    availableToolNames: richTools,
  });
  assert.equal(bookingDecision.shouldRedirectInline, false);

  // Direct product/listing link lookups and exact shipped totals on shopping/distributor sites must NOT be redirected to web_search
  const amazonLinksDecision = evaluateInlineDelegationRedirect({
    task: 'Find the cheapest prices and direct product links on Amazon MX for ESP32-S3-N16R8 and INMP441',
    availableToolNames: richTools,
  });
  assert.equal(amazonLinksDecision.shouldRedirectInline, false);

  const seeedShippedDecision = evaluateInlineDelegationRedirect({
    task: 'Check the exact shipped total to CDMX and store links on Seeed Studio and Mouser for ReSpeaker Lite',
    availableToolNames: richTools,
  });
  assert.equal(seeedShippedDecision.shouldRedirectInline, false);

  const refundDecision = evaluateInlineDelegationRedirect({
    task: 'Open a support ticket and request a refund for my Google One subscription',
    availableToolNames: richTools,
  });
  assert.equal(refundDecision.shouldRedirectInline, false);

  const computerDecision = evaluateInlineDelegationRedirect({
    task: 'Open Chrome on my Mac and export the invoice',
    target: 'computer',
    availableToolNames: richTools,
  });
  assert.equal(computerDecision.shouldRedirectInline, false);

  const sealedInputDecision = evaluateInlineDelegationRedirect({
    task: 'Check my email settings on the billing portal',
    inputNames: ['portal_password'],
    availableToolNames: richTools,
  });
  assert.equal(sealedInputDecision.shouldRedirectInline, false);
});

test('runUnifiedChatTurn redirects over-eager delegate_task to inline timer tool without spawning a cloud task', async () => {
  let taskStarts = 0;
  const createdWatches: Record<string, unknown>[] = [];
  const env = makeStubEnv({
    onTaskCreate: () => {
      taskStarts += 1;
      return { status: 202, body: { taskId: 'should-not-start', status: 'queued' } };
    },
    onWatchCreate: (payload) => {
      createdWatches.push(payload);
      return { ok: true, watch: { id: 'checkin-pasta', ...payload } };
    },
  });

  let callIndex = 0;
  const mockFetch: typeof fetch = async () => {
    callIndex += 1;
    if (callIndex === 1) {
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ functionCall: { name: 'delegate_task', args: { task: 'Set a 5 minute timer for pasta' } } }],
            },
          },
        ],
      });
    }
    if (callIndex === 2) {
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'schedule_check_in',
                    args: { title: 'Pasta timer', inMinutes: 5, kind: 'timer' },
                  },
                },
              ],
            },
          },
        ],
      });
    }
    return Response.json({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: 'Pasta timer set for 5 minutes.' }],
          },
        },
      ],
    });
  };

  const result = await runUnifiedChatTurn({
    env,
    userId: 'user-timer',
    apiKey: 'test-key',
    messages: [{ role: 'user', text: 'set a 5 minute timer for pasta' }],
    mode: 'auto',
    location: null,
    fetchImpl: mockFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.thinkingLevel, 'low');
  assert.equal(taskStarts, 0);
  assert.equal(result.startedTasks.length, 0);
  assert.equal(createdWatches.length, 1);
  assert.equal(createdWatches[0]!.kind, 'timer');
  assert.equal(result.reply, 'Pasta timer set for 5 minutes.');
});

test('runUnifiedChatTurn streams incremental cleaned text deltas via SSE when onTextDelta is supplied', async () => {
  const env = makeStubEnv();
  const encoder = new TextEncoder();
  const sseChunks = [
    `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'It is **21°C** ' }] } }] })}\n\n`,
    `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'and sunny at `home`.' }] } }] })}\n\n`,
  ];

  const mockFetch: typeof fetch = async (url) => {
    assert.match(String(url), /:streamGenerateContent\?alt=sse$/);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const deltas: string[] = [];
  const result = await runUnifiedChatTurn({
    env,
    userId: 'user-stream',
    apiKey: 'test-key',
    messages: [{ role: 'user', text: "what's the weather?" }],
    mode: 'auto',
    location: null,
    onTextDelta: (d) => deltas.push(d),
    fetchImpl: mockFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.thinkingLevel, 'low');
  assert.ok(deltas.length >= 1);
  assert.equal(deltas.join(''), 'It is 21°C and sunny at home.');
  assert.equal(result.reply, 'It is 21°C and sunny at home.');
});

test('StreamingMarkdownCleaner strips markdown incrementally without losing links', () => {
  const cleaner = new StreamingMarkdownCleaner();
  const pieces = ['Check **this ', 'out** on `play', '.google.com` or [Apple](https://apple.com)'];
  let out = '';
  for (const p of pieces) out += cleaner.push(p);
  out += cleaner.flush();
  assert.equal(out, 'Check this out on play.google.com or [Apple](https://apple.com)');
});

test('StreamingMarkdownCleaner enforces hard ban on em-dashes across chunk boundaries', () => {
  const cleaner = new StreamingMarkdownCleaner();
  const pieces = ['no 10pm show ', '—', ' closest is 9:45pm', '—almost empty'];
  let out = '';
  for (const p of pieces) out += cleaner.push(p);
  out += cleaner.flush();
  assert.doesNotMatch(out, /—/);
  assert.equal(out, 'no 10pm show, closest is 9:45pm, almost empty');
});

test('fetchFastWeather and runEdgeWebSearch hit in-isolate caches on repeated calls', async () => {
  clearAmbientCaches();
  clearEdgeWebSearchCache();

  let weatherFetches = 0;
  const weatherFetch = (async () => {
    weatherFetches += 1;
    return Response.json({
      current: { temperature_2m: 22, apparent_temperature: 22, weather_code: 0 },
      daily: { temperature_2m_max: [25], temperature_2m_min: [14], precipitation_probability_max: [5] },
    });
  }) as unknown as typeof fetch;

  const loc = { latitude: 37.77, longitude: -122.42 };
  const now = 1_800_000_000_000;
  const w1 = await fetchFastWeather(loc, { fetchImpl: weatherFetch, now });
  const w2 = await fetchFastWeather(loc, { fetchImpl: weatherFetch, now: now + 30_000 });
  assert.equal(weatherFetches, 1);
  assert.deepEqual(w1, w2);

  let searchFetches = 0;
  let capturedThinking: string | undefined;
  const searchFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    searchFetches += 1;
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
    };
    capturedThinking = body.generationConfig?.thinkingConfig?.thinkingLevel;
    return Response.json({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Lakers won 112-104.' }] } }],
    });
  }) as unknown as typeof fetch;

  const s1 = await runEdgeWebSearch('test-key', 'Lakers score last night', { fetchImpl: searchFetch, now });
  const s2 = await runEdgeWebSearch('test-key', '  lakers   score last night ', {
    fetchImpl: searchFetch,
    now: now + 5_000,
  });
  assert.equal(searchFetches, 1);
  assert.equal(capturedThinking, 'minimal');
  assert.deepEqual(s1, s2);
});

test('getCloudMcpLiveToolset caches per DB+user and createMcpTurnExecutor reuses one initialize handshake across parallel/multi-round calls', async () => {
  let dbQueries = 0;
  const mcpRows = [
    {
      id: 'conn-home',
      user_id: 'user-mcp',
      name: 'Home',
      url: 'https://home.example.com/mcp',
      transport: 'http',
      auth_mode: 'none',
      auth_header_name: null,
      oauth_client_id: null,
      oauth_scopes: null,
      enabled: 1,
      state: 'connected',
      error: null,
      server_info_json: null,
      tools_json: JSON.stringify([
        { name: 'tv_control', description: 'Control TV', inputSchema: { type: 'object', properties: {} } },
        { name: 'media_control', description: 'Control media', inputSchema: { type: 'object', properties: {} } },
      ]),
      disabled_tools_json: '[]',
      challenge_json: null,
      secret_enc: null,
      last_connected_at: Date.now(),
      created_at: 1,
      updated_at: 1,
    },
  ];
  const env = makeStubEnv({
    mcpRows,
    onDbQuery: () => {
      dbQueries += 1;
    },
  });

  // 1. Hot toolset caching
  const ts1 = await getCloudMcpLiveToolset(env, 'user-mcp');
  const ts2 = await getCloudMcpLiveToolset(env, 'user-mcp');
  assert.equal(ts1.enabledToolCount, 2);
  assert.equal(ts2.enabledToolCount, 2);
  assert.equal(dbQueries, 1);

  invalidateMcpCache(env.DB, 'user-mcp');
  await getCloudMcpLiveToolset(env, 'user-mcp');
  assert.equal(dbQueries, 2);

  // 2. Turn-scoped session pooling across parallel + subsequent calls
  const rpcMethods: string[] = [];
  const backgroundTeardowns: Promise<unknown>[] = [];
  const mockMcpFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'DELETE') {
      rpcMethods.push('DELETE');
      return new Response(null, { status: 204 });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string; params?: { name?: string } };
    rpcMethods.push(body.method);
    if (body.method === 'initialize') {
      return Response.json(
        { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'home' } } },
        { headers: { 'mcp-session-id': 'sess-1' } },
      );
    }
    if (body.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    return Response.json({
      jsonrpc: '2.0',
      id: body.id,
      result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: body.params?.name }) }] },
    });
  }) as unknown as typeof fetch;

  const executor = createMcpTurnExecutor(env, 'user-mcp', {
    fetchImpl: mockMcpFetch,
    waitUntil: (p) => {
      backgroundTeardowns.push(p);
    },
  });

  const [r1, r2] = await Promise.all([
    executor.callTool('mcp_home_tv_control', { action: 'volume_down' }),
    executor.callTool('mcp_home_media_control', { action: 'pause' }),
  ]);
  const r3 = await executor.callTool('mcp_home_tv_control', { action: 'mute' });
  await executor.close();
  await Promise.all(backgroundTeardowns);

  assert.equal(r1?.isError, false);
  assert.equal(r2?.isError, false);
  assert.equal(r3?.isError, false);
  assert.equal(rpcMethods.filter((m) => m === 'initialize').length, 1);
  assert.equal(rpcMethods.filter((m) => m === 'tools/call').length, 3);
  assert.equal(rpcMethods.filter((m) => m === 'DELETE').length, 1);
});

test('Live voice registers timer/reminder tools, normalizes relative offsets, and delivers timers with zero LLM calls', async () => {
  const now = 1_800_000_000_000;
  const norm = normalizeCheckInArgs({ title: 'Pasta timer', inMinutes: 5 }, now);
  assert.equal(norm.ok, true);
  if (norm.ok) {
    assert.equal(norm.payload.kind, 'timer');
    assert.equal(Date.parse(norm.payload.dueAtIso), now + 5 * 60_000);
  }

  // Live voice interaction includes schedule_check_in/list_check_ins/cancel_check_in
  let createdTools: Array<{ name?: string }> = [];
  const env = makeStubEnv();
  const mockLiveFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/interactions')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { tools?: Array<{ name?: string }> };
      createdTools = body.tools ?? [];
      return Response.json({ id: 'int-voice-1' });
    }
    return Response.json({ auth_token: 'tok-1', expires_at: new Date(now + 600_000).toISOString() });
  }) as unknown as typeof fetch;

  await createCloudLiveInteraction(env, 'user-voice', {
    location: null,
    fetchImpl: mockLiveFetch,
  });

  const toolNames = createdTools.map((t) => t.name).filter(Boolean);
  assert.ok(toolNames.includes('schedule_check_in'));
  assert.ok(toolNames.includes('list_check_ins'));
  assert.ok(toolNames.includes('cancel_check_in'));

  // Direct timer delivery skips LLM verification completely
  const watch: ProactiveWatchRecord = {
    id: 'timer-1',
    kind: 'timer',
    title: 'Pasta timer',
    details: 'Take the pasta off the stove',
    dueAt: now - 1_000,
    sourceRef: null,
    repeatEveryHours: null,
    expiresAt: null,
    state: 'active',
    createdAt: now - 300_000,
    updatedAt: now - 300_000,
  };
  assert.equal(
    computeNextCheckDelayMs({ ...DEFAULT_PROACTIVE_SETTINGS, enabled: false }, [{ ...watch, dueAt: now + 15_000 }], now),
    15_000,
  );

  let llmCalls = 0;
  const delivered: string[] = [];
  const resolvedIds: string[] = [];
  const storage: ProactiveStorage = {
    getSourcePlan: () => null,
    saveSourcePlan: () => {},
    listSourcePlans: () => [],
    getCursor: () => null,
    saveCursor: () => {},
    hasSeenItem: () => false,
    markItemsSeen: () => {},
    listActiveWatches: () => [watch],
    upsertWatch: () => {},
    deleteWatch: () => false,
    markWatchState: (id) => {
      resolvedIds.push(id);
    },
    listRecentAlerts: () => [],
    findAlertByFingerprint: () => null,
    saveAlert: (_alert: ProactiveAlertRecord) => {},
    updateAlertStatus: () => false,
    countSentAlertsSince: () => 0,
  };
  const adapter: ProactiveModelAdapter = {
    id: 'test-model',
    generateJson: async () => {
      llmCalls += 1;
      return null;
    },
    runWithTools: async () => {
      llmCalls += 1;
      return { ok: true, text: 'unused', suppressed: false, toolCallsUsed: 0 };
    },
  };

  const summary = await runProactiveCheck({
    now,
    settings: { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false },
    storage,
    adapter,
    sources: [],
    callMcpTool: async () => null,
    timeContext: 'Current local time: Tuesday 12:00 PM',
    memoryContext: '',
    recentChatMessages: [],
    onDeliver: async (payload) => {
      delivered.push(payload.text);
    },
  });

  assert.equal(llmCalls, 0);
  assert.equal(summary.sent, 1);
  assert.deepEqual(resolvedIds, ['timer-1']);
  assert.match(delivered[0] ?? '', /Pasta timer/i);
});
