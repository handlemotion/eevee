import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { getUserUsageTelemetry, recordUsageEvent } from '../src/billing/store.js';
import {
  buildMultimodalGeminiContents,
  MAX_RETAINED_CHAT_IMAGE_TURNS,
} from '../src/chat/agent.js';
import {
  DECISION_MODEL,
  DEFAULT_EDGE_CHAT_MODEL,
  FAST_AGENT_MODEL,
  FAST_AGENT_PRICE_CHANGE_AT,
  standardAgentModel,
  LIGHT_UTILITY_MODEL,
} from '../src/chat/constants.js';
import { routeChatTurnWithDecision } from '../src/chat/decision-router.js';
import { runGeminiDecision } from '../src/proactive/decision-model.js';
import { runProactiveCheck } from '../src/proactive/engine.js';
import { GeminiProactiveAdapter } from '../src/proactive/model.js';
import {
  DEFAULT_PROACTIVE_SETTINGS,
  type ProactiveAlertRecord,
  type ProactiveModelAdapter,
  type ProactiveSourceCursor,
  type ProactiveSourcePlan,
  type ProactiveStorage,
  type ProactiveWatchRecord,
} from '../src/proactive/types.js';
import {
  addLlmUsage,
  estimateLlmCostUsd,
  extractGeminiUsage,
} from '../src/telemetry/llm-usage.js';

function createMemoryUsageD1(): { db: D1Database; close: () => void } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    create table billing_subscriptions (
      user_id text primary key,
      stripe_customer_id text,
      stripe_subscription_id text,
      stripe_price_id text,
      plan_id text not null default 'eevee_monthly',
      status text not null default 'active',
      current_period_start integer,
      current_period_end integer,
      cancel_at_period_end integer not null default 0,
      canceled_at integer,
      created_at integer not null,
      updated_at integer not null
    );
    create table usage_events (
      id text primary key,
      user_id text not null,
      idempotency_key text not null unique,
      kind text not null,
      credits integer not null,
      raw_quantity real not null default 0,
      model text,
      meta_json text,
      period_start integer not null,
      period_end integer not null,
      stripe_status text not null default 'pending',
      stripe_batch_id text,
      stripe_event_identifier text,
      reported_at integer,
      created_at integer not null
    );
  `);

  const wrap = (sql: string, params: unknown[] = []) => ({
    bind: (...next: unknown[]) => wrap(sql, next),
    first: async <T = Record<string, unknown>>() => {
      const row = sqlite.prepare(sql).get(...(params as never[])) as T | undefined;
      return row ?? null;
    },
    all: async <T = Record<string, unknown>>() => {
      const rows = sqlite.prepare(sql).all(...(params as never[])) as T[];
      return { results: rows };
    },
    run: async () => {
      const info = sqlite.prepare(sql).run(...(params as never[]));
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
  });

  const db = {
    prepare: (sql: string) => wrap(sql),
  } as unknown as D1Database;

  return { db, close: () => sqlite.close() };
}

function createInMemoryProactiveStorage(): ProactiveStorage {
  const plans = new Map<string, ProactiveSourcePlan>();
  const cursors = new Map<string, ProactiveSourceCursor>();
  const seen = new Set<string>();
  const watches = new Map<string, ProactiveWatchRecord>();
  const alerts: ProactiveAlertRecord[] = [];
  return {
    getSourcePlan: (id) => plans.get(id) ?? null,
    saveSourcePlan: (plan) => {
      plans.set(plan.connectionId, plan);
    },
    listSourcePlans: () => [...plans.values()],
    getCursor: (key) => cursors.get(key) ?? null,
    saveCursor: (cursor) => {
      cursors.set(cursor.sourceKey, cursor);
    },
    hasSeenItem: (key, fp) => seen.has(`${key}:${fp}`),
    markItemsSeen: (key, fps) => {
      for (const fp of fps) seen.add(`${key}:${fp}`);
    },
    listActiveWatches: () => [...watches.values()].filter((w) => w.state === 'active'),
    upsertWatch: (w) => {
      watches.set(w.id, w);
    },
    deleteWatch: (id) => watches.delete(id),
    markWatchState: (id, state) => {
      const existing = watches.get(id);
      if (existing) watches.set(id, { ...existing, state });
    },
    listRecentAlerts: (sinceMs, limit = 20) => alerts.filter((a) => a.sentAt >= sinceMs).slice(-limit),
    findAlertByFingerprint: (fp) => alerts.find((a) => a.fingerprint === fp) ?? null,
    saveAlert: (a) => {
      alerts.push(a);
    },
    updateAlertStatus: (id, status) => {
      const found = alerts.find((a) => a.id === id);
      if (!found) return false;
      found.status = status;
      return true;
    },
    countSentAlertsSince: (sinceMs) => alerts.filter((a) => a.sentAt >= sinceMs).length,
  };
}

test('extractGeminiUsage and estimateLlmCostUsd apply cached input discount and model tiers', () => {
  // Helium: 10,000 input (8,000 cached + 2,000 uncached) + 1,000 output (300 thoughts + 700 candidates)
  // Cost = (2k * $1.50 + 8k * $0.075 + 1k * $7.50) / 1M = ($0.003 + $0.0006 + $0.0075) = $0.0111
  const heliumUsage = extractGeminiUsage(
    {
      promptTokenCount: 10_000,
      cachedContentTokenCount: 8_000,
      candidatesTokenCount: 700,
      thoughtsTokenCount: 300,
      totalTokenCount: 11_000,
    },
    'gemini-helium',
  );
  assert.equal(heliumUsage.inputTokens, 10_000);
  assert.equal(heliumUsage.cachedInputTokens, 8_000);
  assert.equal(heliumUsage.outputTokens, 1_000);
  assert.equal(heliumUsage.thoughtTokens, 300);
  assert.equal(heliumUsage.estimatedCostUsd, 0.0111);

  // Flash 3.8 is half the price of Helium ($0.75 / $3.75), and the same from January 1, 2027.
  const flashTokens = { inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 1_000 };
  assert.equal(estimateLlmCostUsd(FAST_AGENT_MODEL, flashTokens, FAST_AGENT_PRICE_CHANGE_AT - 1), 0.01125);
  assert.equal(estimateLlmCostUsd(FAST_AGENT_MODEL, flashTokens, FAST_AGENT_PRICE_CHANGE_AT), 0.0225);

  // Flash Lite is 5x cheaper on input ($0.30 / $2.50)
  const liteCost = estimateLlmCostUsd(LIGHT_UTILITY_MODEL, {
    inputTokens: 10_000,
    cachedInputTokens: 0,
    outputTokens: 1_000,
  });
  assert.equal(liteCost, 0.0055);

  // Decision 2 is $0.10/1M input and $0 output
  const decisionCost = estimateLlmCostUsd(DECISION_MODEL, {
    inputTokens: 10_000,
    outputTokens: 0,
  });
  assert.equal(decisionCost, 0.001);

  const combined = addLlmUsage(heliumUsage, {
    inputTokens: 2_000,
    cachedInputTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    totalTokens: 2_000,
    estimatedCostUsd: 0.0002,
  });
  assert.equal(combined.inputTokens, 12_000);
  assert.equal(combined.estimatedCostUsd, 0.0113);
});

test('buildMultimodalGeminiContents retains inline images only on the last 2 image-bearing messages', () => {
  const messages = [
    { role: 'user' as const, text: 'pic 1', attachments: [{ mimeType: 'image/png', dataBase64: 'AAA' }] },
    { role: 'model' as const, text: 'nice pic 1' },
    { role: 'user' as const, text: 'pic 2', attachments: [{ mimeType: 'image/png', dataBase64: 'BBB' }] },
    { role: 'model' as const, text: 'nice pic 2' },
    { role: 'user' as const, text: 'pic 3', attachments: [{ mimeType: 'image/png', dataBase64: 'CCC' }] },
    { role: 'model' as const, text: 'nice pic 3' },
    { role: 'user' as const, text: 'pic 4', attachments: [{ mimeType: 'image/png', dataBase64: 'DDD' }] },
  ];

  assert.equal(MAX_RETAINED_CHAT_IMAGE_TURNS, 2);
  const contents = buildMultimodalGeminiContents(messages);
  const inlinePayloads = contents.flatMap((c) => c.parts.filter((p) => p.inlineData).map((p) => p.inlineData!.data));
  assert.deepEqual(inlinePayloads, ['CCC', 'DDD']);

  // Older image turns should carry a lightweight placeholder stub so context isn't silently lost.
  const firstUserText = contents[0]!.parts.map((p) => p.text ?? '').join(' ');
  assert.match(firstUserText, /Earlier image attachment omitted/);
});

test('runGeminiDecision posts to /v1beta/decisions with gemini-decision-2 and returns calibrated noul score', async () => {
  let capturedUrl = '';
  let capturedBody: Record<string, unknown> = {};
  const mockFetch: typeof fetch = async (url, init) => {
    capturedUrl = String(url);
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return Response.json({
      answers: {
        worth_notifying: { noul: 0.08, confidence: 0.94 },
      },
      usage: { total_input_tokens: 420, total_output_tokens: 0, total_tokens: 420 },
    });
  };

  const res = await runGeminiDecision({
    apiKey: 'test-key',
    inputText: 'Newsletter: 20% off winter jackets',
    questions: {
      worth_notifying: { type: 'noul', instructions: 'Worth interrupting user?' },
    },
    fetchImpl: mockFetch,
  });

  assert.ok(res);
  assert.match(capturedUrl, /\/v1beta\/decisions$/);
  assert.equal(capturedBody.model, 'gemini-decision-2');
  assert.equal(res.answers.worth_notifying?.noul, 0.08);
  assert.equal(res.usage.inputTokens, 420);
  assert.equal(res.usage.outputTokens, 0);
  assert.equal(res.usage.estimatedCostUsd, 0.000042);
});

test('runProactiveCheck Stage 0 decision gate skips generative Stage 1 triage for routine noise', async () => {
  const storage = createInMemoryProactiveStorage();
  const now = Date.now();
  const gmailTool = {
    name: 'gmail_list',
    qualifiedName: 'mcp_gmail_list',
    originalName: 'gmail_list',
    description: 'List emails',
    inputSchema: { type: 'object', properties: {} },
    readOnlyHint: true,
    destructiveHint: false,
    enabled: true,
  };

  let generateJsonCalls = 0;
  let decisionGateCalls = 0;
  const mockFetch: typeof fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/decisions')) {
      decisionGateCalls += 1;
      return Response.json({
        answers: { worth_notifying: { noul: 0.05, confidence: 0.96 }, delta_0: { noul: 0.04, confidence: 0.97 } },
        usageMetadata: { promptTokenCount: 300 },
      });
    }
    generateJsonCalls += 1;
    // First call is source planner; return one read-only polling call.
    if (generateJsonCalls === 1) {
      return Response.json({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ calls: [{ toolName: 'mcp_gmail_list', args: {}, description: 'List recent emails' }] }) }] } }],
      });
    }
    return Response.json({
      candidates: [{ content: { parts: [{ text: '{"decision":"silent","candidates":[]}' }] } }],
    });
  };

  const adapter = new GeminiProactiveAdapter({ apiKey: 'test-key', fetchImpl: mockFetch });
  assert.equal(adapter.id, `google:${standardAgentModel()}`);

  const sources = [{ id: 'conn-gmail', name: 'Gmail', enabledTools: [gmailTool], readOnlyTools: [gmailTool] }];
  let pollCount = 0;
  const callMcpTool = async () => {
    pollCount += 1;
    return {
      result: {
        items:
          pollCount === 1
            ? [{ id: 'msg-old-1', subject: 'Earlier email' }]
            : [
                { id: 'msg-old-1', subject: 'Earlier email' },
                { id: 'msg-promo-1', subject: 'Weekly marketing newsletter: 10% off!' },
              ],
      },
    };
  };

  // Poll 1 seeds the baseline cursor.
  await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool,
    memoryTools: [],
    executeMemoryTool: async () => ({}),
    memoryContext: '',
    timeContext: 'Current local time: Friday 12:30 PM',
    recentChatMessages: [],
    onDeliver: async () => {},
    force: true,
    now: now - 60_000,
  });
  const planCalls = generateJsonCalls;

  // Poll 2 sees the new newsletter delta -> Decision 2 gates it silent without calling Stage 1 generateJson!
  const summary = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool,
    memoryTools: [],
    executeMemoryTool: async () => ({}),
    memoryContext: '',
    timeContext: 'Current local time: Friday 12:31 PM',
    recentChatMessages: [],
    onDeliver: async () => {},
    force: true,
    now,
  });

  assert.equal(decisionGateCalls, 2);
  assert.equal(generateJsonCalls, planCalls, 'Stage 1 generateJson must be skipped when Decision 2 gates noise');
  assert.equal(summary.gatedSilent, true);
  assert.equal(summary.triaged, false);
  assert.equal(summary.sent, 0);
  assert.ok(summary.usage);
  assert.equal(summary.usage.inputTokens, 600);
});

test('runProactiveCheck fails open to Stage 1 triage when Decision 2 gate returns null', async () => {
  const storage = createInMemoryProactiveStorage();
  const now = Date.now();
  let stage1Calls = 0;
  let planned = false;

  const adapter: ProactiveModelAdapter = {
    id: 'test:fail-open',
    shouldNotify: async () => null,
    generateJson: async () => {
      if (!planned) {
        planned = true;
        return { calls: [{ toolName: 'mcp_cal_list', args: {}, description: 'List events' }] } as never;
      }
      stage1Calls += 1;
      return { decision: 'silent', candidates: [] } as never;
    },
    runWithTools: async () => ({ ok: true, text: '[NO_REPLY]', suppressed: true, toolCallsUsed: 0 }),
  };

  const calTool = {
    name: 'cal_list',
    qualifiedName: 'mcp_cal_list',
    originalName: 'cal_list',
    description: 'List events',
    inputSchema: { type: 'object', properties: {} },
    readOnlyHint: true,
    destructiveHint: false,
    enabled: true,
  };
  const sources = [{ id: 'conn-cal', name: 'Calendar', enabledTools: [calTool], readOnlyTools: [calTool] }];
  let pollCount = 0;
  const callMcpTool = async () => {
    pollCount += 1;
    return {
      result: {
        items:
          pollCount === 1
            ? [{ id: 'evt-0', summary: 'Standup' }]
            : [
                { id: 'evt-0', summary: 'Standup' },
                { id: 'evt-1', summary: 'Flight gate changed to B14' },
              ],
      },
    };
  };

  await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool,
    memoryTools: [],
    executeMemoryTool: async () => ({}),
    memoryContext: '',
    timeContext: 'Current local time: Friday 12:30 PM',
    recentChatMessages: [],
    onDeliver: async () => {},
    force: true,
    now: now - 60_000,
  });

  const summary = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool,
    memoryTools: [],
    executeMemoryTool: async () => ({}),
    memoryContext: '',
    timeContext: 'Current local time: Friday 12:31 PM',
    recentChatMessages: [],
    onDeliver: async () => {},
    force: true,
    now,
  });

  assert.equal(stage1Calls, 2);
  assert.equal(summary.triaged, true);
  assert.equal(summary.gatedSilent, undefined);
});

test('getUserUsageTelemetry aggregates tokens, cache hit rate, and estimated USD cost by kind and model', async () => {
  const { db, close } = createMemoryUsageD1();
  try {
    const now = Date.now();
    await recordUsageEvent(db, {
      userId: 'u-telemetry',
      idempotencyKey: 'chat:t1',
      kind: 'chat',
      credits: 8,
      rawQuantity: 11_000,
      model: 'gemini-helium',
      meta: {
        usage: {
          inputTokens: 10_000,
          cachedInputTokens: 7_500,
          outputTokens: 1_000,
          thoughtTokens: 400,
          totalTokens: 11_000,
          estimatedCostUsd: 0.014063,
        },
      },
      now: now - 1_000,
    });

    await recordUsageEvent(db, {
      userId: 'u-telemetry',
      idempotencyKey: 'proactive:p1',
      kind: 'proactive',
      credits: 2,
      rawQuantity: 2_500,
      model: 'gemini-3.8-flash',
      meta: {
        usage: {
          inputTokens: 2_000,
          cachedInputTokens: 0,
          outputTokens: 500,
          thoughtTokens: 100,
          totalTokens: 2_500,
          estimatedCostUsd: 0.003375,
        },
      },
      now,
    });

    const telemetry = await getUserUsageTelemetry(db, 'u-telemetry', { days: 7, now });
    assert.equal(telemetry.totals.calls, 2);
    assert.equal(telemetry.totals.credits, 10);
    assert.equal(telemetry.totals.inputTokens, 12_000);
    assert.equal(telemetry.totals.cachedInputTokens, 7_500);
    assert.equal(telemetry.totals.cacheHitRate, 0.625);
    assert.equal(telemetry.totals.outputTokens, 1_500);
    assert.equal(telemetry.totals.thoughtTokens, 500);
    assert.equal(telemetry.totals.estimatedCostUsd, 0.017438);
    assert.equal(telemetry.byKind.length, 2);
    assert.equal(telemetry.byKind[0]?.key, 'chat');
    assert.equal(telemetry.byModel.length, 2);
    assert.equal(telemetry.byModel[0]?.key, 'gemini-helium');
  } finally {
    close();
  }
});

test('routeChatTurnWithDecision canonically routes simple turns to flash-lite and complex turns to gemini-helium', async () => {
  // Simple turn -> gemini-3.5-flash-lite low
  const simpleRoute = await routeChatTurnWithDecision({
    apiKey: 'test-key',
    fallbackThinkingLevel: 'medium',
    messages: [{ role: 'user', text: 'set a 5 minute timer' }],
    fetchImpl: async () =>
      Response.json({
        answers: {
          tier: { choice: 'simple', confidence: 0.95 },
          needs_care: { noul: 0.02 },
          needs_deep_thinking: { noul: 0.05 },
        },
        usageMetadata: { promptTokenCount: 40 },
      }),
  });
  assert.equal(simpleRoute.model, LIGHT_UTILITY_MODEL);
  assert.equal(simpleRoute.thinkingLevel, 'minimal');
  assert.equal(simpleRoute.tier, 'simple');
  assert.equal(simpleRoute.source, 'decision_model');

  // Complex turn -> gemini-helium high
  const complexRoute = await routeChatTurnWithDecision({
    apiKey: 'test-key',
    fallbackThinkingLevel: 'medium',
    messages: [{ role: 'user', text: 'design a multi-region failover strategy for our Postgres cluster with RPO < 5s' }],
    fetchImpl: async () =>
      Response.json({
        answers: {
          tier: { choice: 'complex', confidence: 0.91 },
          needs_deep_thinking: { noul: 0.9 },
        },
        usageMetadata: { promptTokenCount: 60 },
      }),
  });
  assert.equal(complexRoute.model, DEFAULT_EDGE_CHAT_MODEL);
  assert.equal(complexRoute.thinkingLevel, 'high');
  assert.equal(complexRoute.tier, 'complex');
  assert.equal(complexRoute.source, 'decision_model');
});

test('runProactiveCheck filters out noisy deltas per-item using Decision 2 before Stage 1 triage', async () => {
  const storage = createInMemoryProactiveStorage();
  const now = Date.now();
  const gmailTool = {
    name: 'gmail_list',
    qualifiedName: 'mcp_gmail_list',
    originalName: 'gmail_list',
    description: 'List emails',
    inputSchema: { type: 'object', properties: {} },
    readOnlyHint: true,
    destructiveHint: false,
    enabled: true,
  };

  let stage1Prompt = '';
  let planned = false;
  const mockFetch: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/decisions')) {
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as {
        questions?: Record<string, { instructions?: string }>;
      };
      const answers: Record<string, { noul: number; confidence: number }> = {
        worth_notifying: { noul: 0.88, confidence: 0.92 },
      };
      for (const [k, q] of Object.entries(reqBody.questions ?? {})) {
        if (!k.startsWith('delta_')) continue;
        const isUrgent = Boolean(q.instructions?.includes('UA123'));
        answers[k] = { noul: isUrgent ? 0.91 : 0.04, confidence: 0.96 };
      }
      return Response.json({
        answers,
        usageMetadata: { promptTokenCount: 350 },
      });
    }
    if (!planned) {
      planned = true;
      return Response.json({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ calls: [{ toolName: 'mcp_gmail_list', args: {}, description: 'List recent emails' }] }) }] } }],
      });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { contents?: Array<{ parts?: Array<{ text?: string }> }> };
    stage1Prompt = body.contents?.[0]?.parts?.[0]?.text ?? '';
    return Response.json({
      candidates: [{ content: { parts: [{ text: '{"decision":"silent","candidates":[]}' }] } }],
      usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 12 },
    });
  };

  const adapter = new GeminiProactiveAdapter({ apiKey: 'test-key', fetchImpl: mockFetch });
  const sources = [{ id: 'conn-gmail', name: 'Gmail', enabledTools: [gmailTool], readOnlyTools: [gmailTool] }];
  let pollCount = 0;
  const callMcpTool = async () => {
    pollCount += 1;
    return {
      result: {
        items:
          pollCount === 1
            ? [{ id: 'msg-0', subject: 'Baseline email' }]
            : [
                { id: 'msg-0', subject: 'Baseline email' },
                { id: 'msg-1', subject: 'Promo: 50% off socks' },
                { id: 'msg-2', subject: 'United Flight UA123 delayed 2 hours' },
              ],
      },
    };
  };

  await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool,
    memoryTools: [],
    executeMemoryTool: async () => ({}),
    memoryContext: '',
    timeContext: 'Current local time: Friday 12:30 PM',
    recentChatMessages: [],
    onDeliver: async () => {},
    force: true,
    now: now - 60_000,
  });

  const summary = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool,
    memoryTools: [],
    executeMemoryTool: async () => ({}),
    memoryContext: '',
    timeContext: 'Current local time: Friday 12:31 PM',
    recentChatMessages: [],
    onDeliver: async () => {},
    force: true,
    now,
  });

  assert.equal(summary.triaged, true);
  assert.match(stage1Prompt, /UA123 delayed/);
  assert.doesNotMatch(stage1Prompt, /50% off socks/, 'Noisy delta must be stripped before Stage 1 sees it');
});

test('runProactiveCheck skips Stage 1 generative triage when Decision 2 returns structured delta decisions', async () => {
  const storage = createInMemoryProactiveStorage();
  const now = Date.parse('2026-12-22T18:00:00Z'); // noon CDMX, outside pulse windows
  let generateJsonCalls = 0;
  let stage2Prompt = '';
  let sentDecisionQuestions: string[] = [];

  const gmailTool = {
    name: 'gmail_list',
    qualifiedName: 'mcp_gmail_list',
    originalName: 'gmail_list',
    description: 'List recent emails',
    inputSchema: { type: 'object', properties: {} },
    readOnlyHint: true,
    destructiveHint: false,
    enabled: true,
  };

  const mockFetch: typeof fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (u.endsWith('/decisions')) {
      sentDecisionQuestions = Object.keys((body.questions as Record<string, unknown>) ?? {});
      return Response.json({
        answers: {
          worth_notifying: { noul: 0.91, confidence: 0.95 },
          delta_0: { noul: 0.03 },
          delta_0_urgency: { choice: 'fyi' },
          delta_0_category: { choice: 'other' },
          delta_1: { noul: 0.94 },
          delta_1_urgency: { choice: 'critical' },
          delta_1_category: { choice: 'travel' },
        },
        usageMetadata: { promptTokenCount: 380 },
      });
    }
    const genCfg = (body.generationConfig as Record<string, unknown> | undefined) ?? {};
    if (genCfg.responseMimeType === 'application/json') {
      generateJsonCalls += 1;
      return Response.json({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ calls: [{ toolName: 'mcp_gmail_list', args: {}, description: 'List' }] }) }] } }],
      });
    }
    stage2Prompt = JSON.stringify(body.contents ?? '');
    return Response.json({
      candidates: [{ content: { parts: [{ text: 'Heads up, UA123 is delayed 2 hours.' }] } }],
      usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 10 },
    });
  };

  const adapter = new GeminiProactiveAdapter({ apiKey: 'test-key', fetchImpl: mockFetch });
  const sources = [{ id: 'conn-gmail', name: 'Gmail', enabledTools: [gmailTool], readOnlyTools: [gmailTool] }];
  let pollCount = 0;
  const callMcpTool = async () => {
    pollCount += 1;
    return {
      result: {
        items:
          pollCount === 1
            ? [{ id: 'msg-0', subject: 'Baseline email' }]
            : [
                { id: 'msg-0', subject: 'Baseline email' },
                { id: 'msg-1', subject: 'Promo: 50% off socks' },
                { id: 'msg-2', subject: 'United Flight UA123 delayed 2 hours' },
              ],
      },
    };
  };

  await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool,
    memoryTools: [],
    executeMemoryTool: async () => ({}),
    memoryContext: '',
    timeContext: 'Current local time: Friday 12:30 PM',
    recentChatMessages: [],
    onDeliver: async () => {},
    force: true,
    now: now - 60_000,
  });

  const summary = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool,
    memoryTools: [],
    executeMemoryTool: async () => ({}),
    memoryContext: '',
    timeContext: 'Current local time: Friday 12:31 PM',
    recentChatMessages: [],
    onDeliver: async () => {},
    force: true,
    now,
  });

  assert.equal(generateJsonCalls, 1, 'Only initial source planning should call generateJson; Stage 1 triage must be skipped');
  assert.equal(summary.triaged, false);
  assert.equal(summary.candidates, 1);
  assert.equal(summary.sent, 1);
  assert.ok(sentDecisionQuestions.includes('delta_1_urgency'));
  assert.ok(sentDecisionQuestions.includes('delta_1_category'));
  assert.match(stage2Prompt, /\[critical\]/);
  assert.match(stage2Prompt, /UA123 delayed/);
});

test('Decision 2 gate drops fyi deltas and weak scores below 0.6 instead of coercing to timely', async () => {
  const storage = createInMemoryProactiveStorage();
  const now = Date.parse('2026-12-22T18:00:00Z');
  let stage2Calls = 0;

  const gmailTool = {
    name: 'gmail_list',
    qualifiedName: 'mcp_gmail_list',
    originalName: 'gmail_list',
    description: 'List recent emails',
    inputSchema: { type: 'object', properties: {} },
    readOnlyHint: true,
    destructiveHint: false,
    enabled: true,
  };

  const mockFetch: typeof fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (u.endsWith('/decisions')) {
      return Response.json({
        answers: {
          worth_notifying: { noul: 0.72, confidence: 0.85 },
          // High score but classified as fyi (e.g. routine auto-renew notice)
          delta_0: { noul: 0.72 },
          delta_0_urgency: { choice: 'fyi' },
          delta_0_category: { choice: 'billing' },
          // Timely urgency but weak probability (would have passed old 0.3 threshold)
          delta_1: { noul: 0.45 },
          delta_1_urgency: { choice: 'timely' },
          delta_1_category: { choice: 'email' },
        },
        usageMetadata: { promptTokenCount: 300 },
      });
    }
    const genCfg = (body.generationConfig as Record<string, unknown> | undefined) ?? {};
    if (genCfg.responseMimeType === 'application/json') {
      return Response.json({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ calls: [{ toolName: 'mcp_gmail_list', args: {}, description: 'List' }] }) }] } }],
      });
    }
    stage2Calls += 1;
    return Response.json({
      candidates: [{ content: { parts: [{ text: 'Should not have been drafted' }] } }],
    });
  };

  const adapter = new GeminiProactiveAdapter({ apiKey: 'test-key', fetchImpl: mockFetch });
  const sources = [{ id: 'conn-gmail', name: 'Gmail', enabledTools: [gmailTool], readOnlyTools: [gmailTool] }];
  let pollCount = 0;
  const callMcpTool = async () => {
    pollCount += 1;
    return {
      result: {
        items:
          pollCount === 1
            ? [{ id: 'msg-0', subject: 'Baseline email' }]
            : [
                { id: 'msg-0', subject: 'Baseline email' },
                { id: 'msg-1', subject: 'Cloudflare: domain auto-renews in 28 days' },
                { id: 'msg-2', subject: 'Trial ends in 10 days — upgrade now' },
              ],
      },
    };
  };

  await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool,
    memoryTools: [],
    executeMemoryTool: async () => ({}),
    memoryContext: '',
    timeContext: 'Current local time: Monday 5:00 PM',
    recentChatMessages: [],
    onDeliver: async () => {},
    force: true,
    now: now - 60_000,
  });

  let delivered = 0;
  const summary = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool,
    memoryTools: [],
    executeMemoryTool: async () => ({}),
    memoryContext: '',
    timeContext: 'Current local time: Monday 5:01 PM',
    recentChatMessages: [],
    onDeliver: async () => {
      delivered += 1;
    },
    force: true,
    now,
  });

  assert.equal(summary.gatedSilent, true);
  assert.equal(summary.sent, 0);
  assert.equal(delivered, 0);
  assert.equal(stage2Calls, 0);
});

test('ambient pulse uses light gather + Decision 2 judgePulse to stay silent on routine days', async () => {
  const storage = createInMemoryProactiveStorage();
  const morningUtc = Date.parse('2026-12-22T14:30:00Z'); // 8:30 AM Mexico City
  const models: string[] = [];
  let decisionCalls = 0;

  const calTool = {
    name: 'cal_list',
    qualifiedName: 'mcp_cal_list',
    originalName: 'cal_list',
    description: 'List events',
    inputSchema: { type: 'object', properties: {} },
    readOnlyHint: true,
    destructiveHint: false,
    enabled: true,
  };
  const { computeToolsHash } = await import('../src/proactive/mcp-generic.js');
  storage.saveSourcePlan({
    connectionId: 'conn-cal',
    serverName: 'Calendar',
    toolsHash: await computeToolsHash([calTool]),
    enabled: true,
    calls: [],
    failureCount: 0,
    backoffUntil: null,
    updatedAt: morningUtc,
  });

  const mockFetch: typeof fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/decisions')) {
      decisionCalls += 1;
      return Response.json({
        answers: {
          worth_notifying: { noul: 0.08 },
          looked_there: { noul: 0.95 },
        },
        usageMetadata: { promptTokenCount: 150 },
      });
    }
    const model = /models\/([^:]+):/.exec(u)![1]!;
    models.push(model);
    if (models.length === 1) {
      return Response.json({
        candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'mcp_cal_list', args: {} } }] } }],
      });
    }
    return Response.json({
      candidates: [{ content: { role: 'model', parts: [{ text: '[NO_REPLY]' }] } }],
    });
  };

  const adapter = new GeminiProactiveAdapter({ apiKey: 'test-key', fetchImpl: mockFetch });
  const summary = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources: [{ id: 'conn-cal', name: 'Calendar', enabledTools: [calTool], readOnlyTools: [calTool] }],
    callMcpTool: async () => ({ result: { events: [] } }),
    memoryTools: [],
    executeMemoryTool: async () => ({}),
    memoryContext: '',
    timeContext: 'Tue Dec 22 2026 8:30 AM (America/Mexico_City)',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [],
    onDeliver: async () => {},
    now: morningUtc,
  });

  assert.equal(summary.ambientPulse, 'morning');
  assert.equal(summary.gatedSilent, true);
  assert.equal(summary.sent, 0);
  assert.equal(decisionCalls, 1);
  assert.deepEqual(models, ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite']);
});

test('runEdgeWebSearch defaults to flash-lite minimal thinking and disables cache writes on Gemini 4 models', async () => {
  const seen: Array<{ url: string; cacheControl?: unknown; thinkingLevel?: unknown }> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const genCfg = (body.generationConfig as { thinkingConfig?: { thinkingLevel?: unknown } } | undefined);
    seen.push({ url: String(url), cacheControl: body.cacheControl, thinkingLevel: genCfg?.thinkingConfig?.thinkingLevel });
    return Response.json({
      candidates: [{ content: { parts: [{ text: '22C and sunny.' }] } }],
    });
  };
  const { runEdgeWebSearch, clearEdgeWebSearchCache } = await import('../src/chat/edge-chat.js');
  clearEdgeWebSearchCache();
  await runEdgeWebSearch('test-key', 'weather in cdmx', { fetchImpl, bypassCache: true });
  await runEdgeWebSearch('test-key', 'weather in nyc', { model: 'gemini-helium', fetchImpl, bypassCache: true });

  assert.match(seen[0]!.url, /gemini-3\.5-flash-lite:generateContent/);
  assert.equal(seen[0]!.thinkingLevel, 'minimal');
  assert.equal(seen[0]!.cacheControl, undefined);
  assert.match(seen[1]!.url, /gemini-helium:generateContent/);
  assert.equal(seen[1]!.thinkingLevel, 'low');
  assert.deepEqual(seen[1]!.cacheControl, { mode: 'OFF' });
});

test('gpt-6-luna pricing and runOpenAiLunaCompletion use /v1/responses with reasoning none and explicit cache opt-out', async () => {
  const { estimateLlmCostUsd } = await import('../src/telemetry/llm-usage.js');
  const { runOpenAiLunaCompletion } = await import('../src/openai/responses-chat.js');

  assert.equal(
    estimateLlmCostUsd('gpt-6-luna', { inputTokens: 1_000_000, cachedInputTokens: 500_000, outputTokens: 1_000_000 }),
    0.555,
  );

  let sentBody: Record<string, unknown> | null = null;
  let observedCost = 0;
  const okText = await runOpenAiLunaCompletion({
    apiKey: 'sk-test',
    systemInstruction: 'Output JSON',
    prompt: 'hi',
    jsonMode: true,
    feature: 'memory_consolidation',
    onUsage: (u) => {
      observedCost = u.estimatedCostUsd;
    },
    fetchImpl: async (_url, init) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return Response.json({
        output: [{ content: [{ type: 'output_text', text: '{"ops":[]}' }] }],
        usage: {
          input_tokens: 1_000,
          output_tokens: 20,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 400 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      });
    },
  });
  assert.equal(okText, '{"ops":[]}');
  assert.equal(sentBody?.['model'], 'gpt-6-luna');
  assert.deepEqual(sentBody?.['reasoning'], { effort: 'none' });
  assert.deepEqual(sentBody?.['prompt_cache_options'], { mode: 'explicit' });
  assert.deepEqual(sentBody?.['text'], { format: { type: 'json_object' } });
  // (600 * 0.1 + 400 * 0.125 + 20 * 0.5) / 1e6 = 0.00012
  assert.equal(observedCost, 0.00012);

  const failText = await runOpenAiLunaCompletion({
    apiKey: 'sk-test',
    systemInstruction: 'sys',
    prompt: 'hi',
    feature: 'task_completion',
    fetchImpl: async () => new Response('boom', { status: 500 }),
  });
  assert.equal(failText, null);
});

test('GeminiProactiveAdapter prefers OpenAI Luna/Terra when openaiApiKey is set and falls back to Gemini', async () => {
  const calls: Array<{ url: string; model?: unknown; reasoning?: unknown; promptCacheOptions?: unknown; cacheControl?: unknown }> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({
      url: u,
      model: body.model,
      reasoning: body.reasoning,
      promptCacheOptions: body.prompt_cache_options,
      cacheControl: body.cacheControl,
    });
    if (u.includes('api.openai.com')) {
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"title":"Check flights"}' }] }],
        usage: { input_tokens: 200, output_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
      });
    }
    return Response.json({
      candidates: [{ content: { role: 'model', parts: [{ text: '{"title":"Fallback"}' }] } }],
    });
  };

  const adapter = new GeminiProactiveAdapter({
    apiKey: 'gemini-key',
    openaiApiKey: 'openai-key',
    fetchImpl,
  });

  const titled = await adapter.generateJson<{ title: string }>({
    systemInstruction: 'Name task',
    prompt: 'Check flights to Tokyo',
    effort: 'low',
    feature: 'task_title',
  });
  assert.equal(titled?.title, 'Check flights');
  assert.equal(calls[0]!.model, 'gpt-6-luna');
  assert.deepEqual(calls[0]!.reasoning, { effort: 'none' });
  assert.deepEqual(calls[0]!.promptCacheOptions, { mode: 'explicit' });

  await adapter.generateJson({
    systemInstruction: 'Plan',
    prompt: 'Tools list',
    effort: 'low',
    feature: 'proactive_plan',
  });
  assert.equal(calls[1]!.model, 'gpt-6.1-terra');
  assert.deepEqual(calls[1]!.reasoning, { effort: 'low' });

  await adapter.runWithTools({
    systemInstruction: 'Watch',
    prompt: 'Check inbox',
    tools: [],
    executeTool: async () => ({}),
    effort: 'low',
    light: true,
  });
  assert.equal(calls[2]!.model, 'gpt-6-luna');
  assert.deepEqual(calls[2]!.promptCacheOptions, { mode: 'explicit' });

  await adapter.runWithTools({
    systemInstruction: 'Verify',
    prompt: 'Verify alert',
    tools: [],
    executeTool: async () => ({}),
    effort: 'medium',
    light: false,
  });
  assert.equal(calls[3]!.model, 'gpt-6.1-terra');
});

test('embedText prefers OpenAI text-embedding-3-small over Gemini unless preferredModel requests Gemini', async () => {
  const { embedText, DEFAULT_GEMINI_EMBEDDING_MODEL, DEFAULT_OPENAI_EMBEDDING_MODEL } = await import('../src/memory/embeddings.js');
  const seenUrls: string[] = [];
  const fetchImpl: typeof fetch = async (url) => {
    const u = String(url);
    seenUrls.push(u);
    if (u.includes('api.openai.com')) {
      return Response.json({ data: [{ embedding: [0.6, 0.8] }] });
    }
    return Response.json({ embedding: { values: [0.8, 0.6] } });
  };

  const first = await embedText('hello world', { openaiApiKey: 'sk-o', geminiApiKey: 'sk-g', fetchImpl });
  assert.equal(first?.model, DEFAULT_OPENAI_EMBEDDING_MODEL);
  assert.match(seenUrls[0]!, /api\.openai\.com\/v1\/embeddings/);

  const legacy = await embedText(
    'hello world',
    { openaiApiKey: 'sk-o', geminiApiKey: 'sk-g', fetchImpl },
    { preferredModel: DEFAULT_GEMINI_EMBEDDING_MODEL },
  );
  assert.equal(legacy?.model, DEFAULT_GEMINI_EMBEDDING_MODEL);
  assert.match(seenUrls[1]!, /gemini-embedding-001:embedContent/);
});

test('createCloudLiveInteraction enables standby_config on gemini-live-duplex-1', async () => {
  const { createCloudLiveInteraction } = await import('../src/live/interactions.js');
  let createPayload: Record<string, unknown> | undefined;
  const fakeStmt = {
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
      return { success: true };
    },
  };
  const env = {
    DB: { prepare: () => fakeStmt },
    GEMINI_API_KEY: 'gk-test',
  } as unknown as import('../src/env.js').Env;

  const grant = await createCloudLiveInteraction(env, 'u1', {
    model: 'gemini-live-duplex-1',
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/interactions')) {
        createPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json({ id: 'int_1' });
      }
      return Response.json({ auth_token: 'tok_1', expires_at: new Date(Date.now() + 60_000).toISOString() });
    },
  });

  assert.equal(grant.model, 'gemini-live-duplex-1');
  const genCfg = createPayload?.generation_config as Record<string, unknown> | undefined;
  assert.deepEqual(genCfg?.audio_config, { standby_config: { idle_timeout_seconds: 10 } });
});
