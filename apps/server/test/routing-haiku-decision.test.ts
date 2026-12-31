import assert from 'node:assert/strict';
import test from 'node:test';
import { EEVEE_PLAN } from '@eevee/shared';
import { FALLBACK_EDGE_CHAT_MODEL, FAST_AGENT_PRICE_CHANGE_AT } from '../src/chat/constants.js';
import { rememberWarmRoute, routeChatTurnWithDecision } from '../src/chat/decision-router.js';
import type { Env } from '../src/env.js';
import { runGeminiDecision } from '../src/proactive/decision-model.js';
import { reportTaskCompletionToChat } from '../src/tasks/completion-reply.js';
import { classifyTaskModelBucket, summarizeTaskEconomics } from '../src/tasks/economics.js';
import { runZeroVmLookup } from '../src/tasks/fast-lookup.js';
import {
  buildHostedTaskModelConfig,
  extractAnthropicTaskUsage,
  handleTaskAnthropicProxy,
  handleTaskDecisionProxy,
  handleTaskGoogleProxy,
  HOSTED_TASK_ANTHROPIC_ADVISOR_MODEL,
  HOSTED_TASK_HAIKU_MODEL,
} from '../src/tasks/llm-proxy.js';
import { routeDelegatedTaskWithDecision, toHostedTaskRouteHint } from '../src/tasks/task-router.js';
import { estimateLlmCostUsd, GEMINI_4_CACHE_WRITE_AT } from '../src/telemetry/llm-usage.js';

function createMockBillingDb() {
  const usageRows: Array<{ idempotencyKey: string; model: string | null; credits: number }> = [];
  const now = Date.now();
  const db = {
    usageRows,
    prepare(sql: string) {
      const lower = sql.toLowerCase();
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>() {
              if (lower.includes('from billing_subscriptions')) {
                return {
                  userId: 'user-1',
                  status: 'active',
                  currentPeriodStart: now - 86_400_000,
                  currentPeriodEnd: now + 29 * 86_400_000,
                  cancelAtPeriodEnd: 0,
                  createdAt: now,
                  updatedAt: now,
                } as T;
              }
              if (lower.includes('from billing_grants')) {
                return { total: EEVEE_PLAN.monthlyCredits } as T;
              }
              if (lower.includes('sum(credits)')) {
                return { total: usageRows.reduce((s, r) => s + r.credits, 0) } as T;
              }
              return null as T;
            },
            async all<T>() {
              return { results: [] as T[] };
            },
            async run() {
              if (lower.includes('into usage_events')) {
                const [, , idempotencyKey, , credits, , model] = args;
                usageRows.push({
                  idempotencyKey: String(idempotencyKey),
                  credits: Number(credits),
                  model: model ? String(model) : null,
                });
              }
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
  return db as unknown as D1Database & { usageRows: typeof usageRows };
}

test('claude-haiku-5-5 tiered pricing matches <=100K ($0.10/$0.50) and >100K ($0.50/$2.50)', () => {
  // <=100K: 10K uncached ($0.001) + 40K cached ($0.0004) + 10K cache write ($0.00125) + 2K output ($0.001) = $0.00365
  const shortCost = estimateLlmCostUsd('claude-haiku-5-5', {
    inputTokens: 60_000,
    cachedInputTokens: 40_000,
    cacheWriteTokens: 10_000,
    outputTokens: 2_000,
  });
  assert.equal(shortCost, 0.00365);

  // >100K: 20K uncached ($0.01) + 100K cached ($0.005) + 2K output ($0.005) = $0.02
  const longCost = estimateLlmCostUsd('claude-haiku-5-5', {
    inputTokens: 120_000,
    cachedInputTokens: 100_000,
    outputTokens: 2_000,
  });
  assert.equal(longCost, 0.02);

  // Anthropic usage extraction combines uncached + cache_read + cache_creation into total inputTokens.
  const usage = extractAnthropicTaskUsage('claude-haiku-5-5', {
    usage: {
      input_tokens: 10_000,
      cache_read_input_tokens: 40_000,
      cache_creation_input_tokens: 10_000,
      output_tokens: 2_000,
    },
  });
  assert.equal(usage.inputTokens, 60_000);
  assert.equal(usage.cachedInputTokens, 40_000);
  assert.equal(usage.estimatedCostUsd, 0.00365);
});

test('buildHostedTaskModelConfig selects claude-haiku-5-5 as cheap agentic tier and gpt-6-luna for extraction', () => {
  const cfg = buildHostedTaskModelConfig({
    OPENAI_API_KEY: 'sk-openai',
    ANTHROPIC_API_KEY: 'sk-ant',
    GEMINI_API_KEY: 'gm-key',
  } as unknown as Env);
  assert.equal(cfg.defaultModel, 'gpt-6.1-terra');
  assert.equal(cfg.cheapModel, HOSTED_TASK_HAIKU_MODEL);
  assert.equal(cfg.extractModel, 'gpt-6-luna');
  assert.equal(cfg.escalationModel, 'gemini-helium');
  assert.equal(cfg.decisionProxyEnabled, true);
});

test('handleTaskAnthropicProxy allowlists models, injects ephemeral caching, and meters streaming & JSON calls', async () => {
  const db = createMockBillingDb();
  const env = { DB: db, ANTHROPIC_API_KEY: 'sk-ant-secret' } as unknown as Env;
  const auth = { userId: 'user-1', taskId: 'task-ant-1' };

  const blocked = await handleTaskAnthropicProxy(
    env,
    auth,
    'messages',
    new Request('https://eevee.work/v1/task-runtime/task-ant-1/llm/anthropic/messages', {
      method: 'POST',
      body: JSON.stringify({ model: 'claude-fable-5-2', messages: [] }),
    }),
  );
  assert.equal(blocked.status, 403);

  let seenBody: Record<string, unknown> = {};
  let seenKey = '';
  const ok = await handleTaskAnthropicProxy(
    env,
    auth,
    'v1/messages',
    new Request('https://eevee.work/v1/task-runtime/task-ant-1/llm/anthropic/v1/messages', {
      method: 'POST',
      headers: { 'x-eevee-call-id': 'haiku-1' },
      body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 512, messages: [{ role: 'user', content: 'hi' }] }),
    }),
    {
      fetchImpl: (async (_url, init) => {
        seenKey = (init?.headers as Record<string, string>)['x-api-key'] ?? '';
        seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json({
          id: 'msg_1',
          usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 5_000,
            cache_creation_input_tokens: 0,
            output_tokens: 200,
          },
        });
      }) as typeof fetch,
    },
  );
  assert.equal(ok.status, 200);
  assert.equal(seenKey, 'sk-ant-secret');
  assert.deepEqual(seenBody.cache_control, { type: 'ephemeral' });
  assert.equal(db.usageRows.length, 1);
  assert.equal(db.usageRows[0]!.model, 'claude-haiku-5-5');

  // SSE streaming metering merges message_start input tokens with message_delta output tokens.
  const sseChunks = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":500,"cache_read_input_tokens":4500,"cache_creation_input_tokens":0}}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":300}}\n\n',
  ];
  const streamRes = await handleTaskAnthropicProxy(
    env,
    auth,
    'messages',
    new Request('https://eevee.work/v1/task-runtime/task-ant-1/llm/anthropic/messages', {
      method: 'POST',
      headers: { 'x-eevee-call-id': 'haiku-stream-1' },
      body: JSON.stringify({ model: 'claude-haiku-5-5', stream: true, messages: [] }),
    }),
    {
      fetchImpl: (async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const enc = new TextEncoder();
              for (const chunk of sseChunks) controller.enqueue(enc.encode(chunk));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )) as typeof fetch,
    },
  );
  assert.equal(streamRes.status, 200);
  await streamRes.text();
  assert.equal(db.usageRows.length, 2);
  assert.equal(db.usageRows[1]!.idempotencyKey, 'task_llm:task-ant-1:haiku-stream-1');
});

test('handleTaskDecisionProxy and handleTaskGoogleProxy enforce allowlist and one-shot Gemini 4 cache opt-out', async () => {
  const db = createMockBillingDb();
  const env = { DB: db, GEMINI_API_KEY: 'gm-secret' } as unknown as Env;
  const auth = { userId: 'user-1', taskId: 'task-dec-1' };

  const decRes = await handleTaskDecisionProxy(
    env,
    auth,
    new Request('https://eevee.work/v1/task-runtime/task-dec-1/llm/decisions', {
      method: 'POST',
      headers: { 'x-eevee-call-id': 'dec-1' },
      body: JSON.stringify({
        input: [
          { type: 'text', text: 'Inspect screenshot' },
          { type: 'image', data: 'AAAA', mime_type: 'image/jpeg' },
        ],
        questions: { has_active_captcha: { type: 'noul', instructions: 'Captcha?' } },
      }),
    }),
    {
      fetchImpl: (async () =>
        Response.json({
          answers: { has_active_captcha: { noul: 0.05 } },
          usage: { total_input_tokens: 1_200 },
        })) as typeof fetch,
    },
  );
  assert.equal(decRes.status, 200);
  assert.equal(db.usageRows.length, 1);
  assert.equal(db.usageRows[0]!.model, 'gemini-decision-2');

  let forwardedBody: Record<string, unknown> = {};
  const gRes = await handleTaskGoogleProxy(
    env,
    auth,
    'models/gemini-helium:generateContent',
    new Request('https://eevee.work/v1/task-runtime/task-dec-1/llm/google/models/gemini-helium:generateContent', {
      method: 'POST',
      headers: { 'x-eevee-one-shot': '1' },
      body: JSON.stringify({ contents: [] }),
    }),
    {
      fetchImpl: (async (_url, init) => {
        forwardedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json({ candidates: [], usageMetadata: { promptTokenCount: 1_000, candidatesTokenCount: 50 } });
      }) as typeof fetch,
    },
  );
  assert.equal(gRes.status, 200);
  assert.deepEqual(forwardedBody.cacheControl, { mode: 'OFF' });
});

test('routeDelegatedTaskWithDecision classifies lane, skills, inline redirect, and zero-VM in one call', async () => {
  const decision = await routeDelegatedTaskWithDecision({
    apiKey: 'gm-key',
    description: 'Busca boletos para el cine hoy en la noche y mándame captura del mapa de asientos',
    availableToolNames: ['web_search', 'set_timer'],
    fetchImpl: (async () =>
      Response.json({
        answers: {
          can_handle_inline: { noul: 0.05 },
          needs_browser_vm: { noul: 0.96 },
          execution_lane: { choice: 'light_vm', confidence: 0.91 },
          complexity: { score: 1.8 },
          skill_browser: { noul: 0.95 },
          skill_checkout: { noul: 0.2 },
          skill_shopping: { noul: 0.1 },
          skill_visual: { noul: 0.92 },
          skill_coding: { noul: 0.01 },
        },
      })) as typeof fetch,
  });
  assert.ok(decision);
  assert.equal(decision.redirectInline, false);
  assert.equal(decision.zeroVmEligible, false);
  assert.equal(decision.lane, 'light_vm');
  assert.deepEqual(decision.skills, ['browser', 'visual']);
  assert.equal(toHostedTaskRouteHint(decision).lane, 'light_vm');
});

test('runZeroVmLookup verifies Exa answers with gemini-decision-2 without redundant middle LLM synthesis', async () => {
  const urls: string[] = [];
  const res = await runZeroVmLookup({
    description: 'What is the latest stable Node.js LTS version?',
    exaApiKey: 'exa-key',
    openAiApiKey: 'sk-openai',
    geminiApiKey: 'gm-key',
    fetchImpl: (async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      if (url.includes('api.exa.ai/answer')) {
        return Response.json({
          answer: 'Node.js 24 LTS is the latest active LTS release.',
          citations: [{ title: 'Node.js', url: 'https://nodejs.org' }],
        });
      }
      if (url.endsWith('/decisions')) {
        return Response.json({
          answers: {
            answers_question: { noul: 0.96 },
            needs_live_browser: { noul: 0.04 },
          },
          usage: { total_input_tokens: 320 },
        });
      }
      throw new Error(`Unexpected call to ${url}`);
    }) as typeof fetch,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.model, 'gemini-decision-2');
    assert.equal(res.answer, 'Node.js 24 LTS is the latest active LTS release.');
  }
  // OpenAI was never called because Exa + Decision 2 sufficed.
  assert.equal(urls.some((u) => u.includes('api.openai.com')), false);
});

test('warm Helium route does not override 12h-cached OpenAI gpt-6.1-terra and fallback avoids 3.8 Flash', async () => {
  assert.equal(FALLBACK_EDGE_CHAT_MODEL, 'gemini-3.5-flash-lite');
  const now = FAST_AGENT_PRICE_CHANGE_AT + 10_000;
  rememberWarmRoute('openai-user', 'gemini-helium', 'medium', now);

  const routed = await routeChatTurnWithDecision({
    apiKey: 'gm-key',
    openai: true,
    userId: 'openai-user',
    fallbackThinkingLevel: 'low',
    messages: [{ role: 'user', text: 'any new emails?' }],
    now: now + 30_000,
    fetchImpl: (async () =>
      Response.json({
        answers: {
          tier: { choice: 'standard', confidence: 0.92 },
          needs_care: { noul: 0.85 },
          needs_deep_thinking: { noul: 0.1 },
        },
      })) as typeof fetch,
  });
  assert.equal(routed.model, 'gpt-6.1-terra');
  assert.equal(routed.thinkingLevel, 'low');
});

test('runGeminiDecision supports multimodal image inputParts and economics classifies haiku + decision buckets', async () => {
  let seenInput: unknown = null;
  const dec = await runGeminiDecision({
    apiKey: 'gm-key',
    inputParts: [
      { type: 'text', text: 'Check screenshot' },
      { type: 'image', data: 'iVBORw0KGgo=', mime_type: 'image/png' },
    ],
    questions: { clean: { type: 'noul', instructions: 'Is it clean?' } },
    fetchImpl: (async (_url, init) => {
      seenInput = (JSON.parse(String(init?.body ?? '{}')) as { input?: unknown }).input;
      return Response.json({ answers: { clean: { noul: 0.9 } }, usage: { total_input_tokens: 400 } });
    }) as typeof fetch,
  });
  assert.ok(dec);
  assert.ok(Array.isArray(seenInput));
  assert.equal(classifyTaskModelBucket('claude-haiku-5-5'), 'haiku');
  assert.equal(classifyTaskModelBucket('gemini-decision-2'), 'decision');

  const summary = summarizeTaskEconomics({
    taskId: 't-haiku',
    calls: [
      { model: 'gemini-decision-2', credits: 0, usage: { inputTokens: 600, cachedInputTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 600, estimatedCostUsd: 0.00006 } },
      { model: 'claude-haiku-5-5', credits: 1, usage: { inputTokens: 8_000, cachedInputTokens: 6_000, outputTokens: 300, thoughtTokens: 0, totalTokens: 8_300, estimatedCostUsd: 0.00041 } },
    ],
  });
  assert.equal(summary.haikuSteps, 1);
  assert.equal(summary.decisionSteps, 1);
  assert.equal(summary.cheapShare, 1);
  assert.equal(summary.escalationRate, 0);
});

test('reportTaskCompletionToChat uses multimodal gemini-decision-2 to filter bad screenshots', async () => {
  const posted: Array<{ text: string; images?: unknown[] }> = [];
  const fakeDb = {
    prepare() {
      return {
        bind() {
          return {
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
      };
    },
  } as unknown as D1Database;

  const res = await reportTaskCompletionToChat({
    env: { DB: fakeDb, GEMINI_API_KEY: 'gm-key' } as unknown as Env,
    userId: 'user-1',
    taskId: 'task-img-1',
    status: 'completed',
    description: 'Check seat map for 8pm',
    result: 'Rows F5-F7 are free at $12 each.',
    images: [
      { id: 'img-1', url: 'data:image/jpeg;base64,/9j/4AAQ', title: 'Cookie modal' },
      { id: 'img-2', url: 'data:image/jpeg;base64,/9j/4AAQ', title: 'Seat map 8pm' },
    ],
    fetchImpl: (async (url) => {
      if (String(url).endsWith('/decisions')) {
        return Response.json({
          answers: {
            send_1: { noul: 0.08 },
            send_2: { noul: 0.96 },
          },
          usage: { total_input_tokens: 900 },
        });
      }
      return Response.json({
        candidates: [{ content: { parts: [{ text: 'f5 to f7 are open at $12 each, want me to grab them?' }] } }],
      });
    }) as typeof fetch,
    postMessageImpl: async (_env, _userId, text, opts) => {
      posted.push({ text, images: opts?.images });
      return { id: 'msg-1', role: 'assistant', text, createdAt: Date.now() } as unknown as Awaited<
        ReturnType<typeof import('../src/tasks/notify.js').postEeveeChatMessage>
      >;
    },
  });

  assert.equal(res.posted, true);
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.images?.length, 1);
  assert.equal((posted[0]!.images?.[0] as { id?: string })?.id, 'img-2');
});

test('reportTaskCompletionToChat lets multimodal Decision 2 override blind text-only SEND directives', async () => {
  const posted: Array<{ text: string; images?: unknown[] }> = [];
  const fakeDb = {
    prepare() {
      return {
        bind() {
          return {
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
      };
    },
  } as unknown as D1Database;

  const res = await reportTaskCompletionToChat({
    env: { DB: fakeDb, GEMINI_API_KEY: 'gm-key', OPENAI_API_KEY: 'sk-openai' } as unknown as Env,
    userId: 'user-1',
    taskId: 'task-img-override',
    status: 'completed',
    description: 'Check seat map for 8pm',
    result: 'Rows F5-F7 are free at $12 each.',
    images: [
      { id: 'img-blank', url: 'data:image/jpeg;base64,/9j/4AAQ', title: 'Screen capture 1' },
      { id: 'img-seats', url: 'data:image/jpeg;base64,/9j/4AAQ', title: 'Screen capture 2' },
    ],
    fetchImpl: (async (url) => {
      if (String(url).endsWith('/decisions')) {
        return Response.json({
          answers: { send_1: { noul: 0.04 }, send_2: { noul: 0.94 } },
          usage: { total_input_tokens: 800 },
        });
      }
      // Blind text-only gpt-6-luna mistakenly picked image 1 ("SEND: 1")
      return Response.json({
        output: [{ content: [{ type: 'output_text', text: 'SEND: 1\nf5 to f7 are open at $12 each' }] }],
        usage: { input_tokens: 200, output_tokens: 18 },
      });
    }) as typeof fetch,
    postMessageImpl: async (_env, _userId, text, opts) => {
      posted.push({ text, images: opts?.images });
      return { id: 'msg-2', role: 'assistant', text, createdAt: Date.now() } as unknown as Awaited<
        ReturnType<typeof import('../src/tasks/notify.js').postEeveeChatMessage>
      >;
    },
  });

  assert.equal(res.posted, true);
  assert.equal(posted[0]!.images?.length, 1);
  assert.equal((posted[0]!.images?.[0] as { id?: string })?.id, 'img-seats');
});

test('OpenAI /v1/decisions fallback, Gemini 4 Jan 12 cache-write pricing, and Anthropic advisor metering work end-to-end', async () => {
  // 1. Gemini 4 Jan 12, 2027 1.25x cache write pricing
  const preTax = estimateLlmCostUsd(
    'gemini-helium',
    { inputTokens: 1_000_000, cacheWriteTokens: 1_000_000, outputTokens: 0 },
    GEMINI_4_CACHE_WRITE_AT - 1_000,
  );
  const postTax = estimateLlmCostUsd(
    'gemini-helium',
    { inputTokens: 1_000_000, cacheWriteTokens: 1_000_000, outputTokens: 0 },
    GEMINI_4_CACHE_WRITE_AT + 1_000,
  );
  assert.equal(preTax, 1.5);
  assert.equal(postTax, 1.875);

  // 2. OpenAI /v1/decisions fallback when Gemini key is missing or Gemini returns 503
  let seenOpenAiBody: Record<string, unknown> = {};
  const routed = await routeChatTurnWithDecision({
    openaiApiKey: 'sk-openai',
    openai: true,
    fallbackThinkingLevel: 'low',
    messages: [{ role: 'user', text: 'check live cinema seat map for Dune tonight' }],
    fetchImpl: (async (url, init) => {
      assert.equal(String(url), 'https://api.openai.com/v1/decisions');
      seenOpenAiBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return Response.json({
        model: 'gpt-6-luna',
        answers: [
          { type: 'choice', name: 'tier', choice: 'standard', confidence: 0.91, probabilities: [{ value: 'standard', probability: 0.91 }] },
          { type: 'predicate', name: 'needs_care', probability: 0.8 },
          { type: 'predicate', name: 'needs_deep_thinking', probability: 0.1 },
          { type: 'predicate', name: 'likely_needs_cloud_vm', probability: 0.93 },
        ],
        usage: { input_tokens: 2_000, input_tokens_details: { cached_tokens: 1_500 } },
      });
    }) as typeof fetch,
  });
  assert.equal(seenOpenAiBody.model, 'gpt-6-luna');
  assert.equal(routed.source, 'decision_model');
  assert.equal(routed.likelyNeedsCloudVm, true);

  // 3. Anthropic proxy allowlists advisor_20260301 models & meters per-iteration advisor costs accurately
  const cfg = buildHostedTaskModelConfig({
    OPENAI_API_KEY: 'sk-openai',
    ANTHROPIC_API_KEY: 'sk-ant',
  } as unknown as Env);
  assert.equal(cfg.advisorModel, HOSTED_TASK_ANTHROPIC_ADVISOR_MODEL);
  assert.equal(cfg.decisionProxyEnabled, true);

  const db = createMockBillingDb();
  const env = { DB: db, ANTHROPIC_API_KEY: 'sk-ant', OPENAI_API_KEY: 'sk-openai' } as unknown as Env;
  const auth = { userId: 'user-1', taskId: 'task-adv-1' };

  const blockedAdvisor = await handleTaskAnthropicProxy(
    env,
    auth,
    'messages',
    new Request('https://eevee.work/v1/task-runtime/task-adv-1/llm/anthropic/messages', {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-haiku-5-5',
        tools: [{ type: 'advisor_20260301', name: 'advisor', model: 'claude-fable-5-2' }],
        messages: [],
      }),
    }),
  );
  assert.equal(blockedAdvisor.status, 403);

  const advisorUsage = extractAnthropicTaskUsage('claude-haiku-5-5', {
    usage: {
      iterations: [
        { type: 'message', model: 'claude-haiku-5-5', input_tokens: 1_000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 0, output_tokens: 200 },
        { type: 'advisor_message', model: 'claude-sonnet-5-6', input_tokens: 10_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 500 },
      ],
    },
  });
  // Haiku: $0.0001 + $0.0001 + $0.0001 = $0.0003; Sonnet advisor: $0.02 + $0.005 = $0.025 -> total $0.0253
  assert.equal(advisorUsage.estimatedCostUsd, 0.0253);

  // 4. Decision proxy falls back to OpenAI /v1/decisions when Gemini key is absent
  const decFallback = await handleTaskDecisionProxy(
    env,
    auth,
    new Request('https://eevee.work/v1/task-runtime/task-adv-1/llm/decisions', {
      method: 'POST',
      body: JSON.stringify({
        input: 'Check progress',
        questions: { making_progress: { type: 'noul', instructions: 'Progress?' } },
      }),
    }),
    {
      fetchImpl: (async (url) => {
        assert.equal(String(url), 'https://api.openai.com/v1/decisions');
        return Response.json({
          model: 'gpt-6-luna',
          answers: [{ type: 'predicate', name: 'making_progress', probability: 0.91 }],
          usage: { input_tokens: 500 },
        });
      }) as typeof fetch,
    },
  );
  assert.equal(decFallback.status, 200);
  const decJson = (await decFallback.json()) as { answers: { making_progress: { noul: number } } };
  assert.equal(decJson.answers.making_progress.noul, 0.91);
});

test('runZeroVmLookup overrides soft regexes with confident Decision 2 and verifies direct URLs via Decision 2', async () => {
  const urls: string[] = [];
  const res = await runZeroVmLookup({
    description: 'Explain Docker exit code 137 in https://docs.example.com/exit-codes',
    geminiApiKey: 'gm-key',
    openAiApiKey: 'sk-openai',
    decisionRoute: { eligible: true, complexity: 'simple', vmProb: 0.05 },
    fetchImpl: (async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      if (url === 'https://docs.example.com/exit-codes') {
        return new Response('<html><head><title>Exit Codes</title></head><body><p>Exit code 137 means SIGKILL due to OOM.</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (url.endsWith('/decisions')) {
        return Response.json({
          answers: { answers_question: { noul: 0.97 }, needs_live_browser: { noul: 0.02 } },
          usage: { total_input_tokens: 240 },
        });
      }
      throw new Error(`Unexpected call to ${url}`);
    }) as typeof fetch,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.searchProvider, 'direct_http');
    assert.equal(res.model, 'gemini-decision-2');
    assert.match(res.answer, /SIGKILL/);
  }
  assert.equal(urls.some((u) => u.includes('api.openai.com')), false);
});
