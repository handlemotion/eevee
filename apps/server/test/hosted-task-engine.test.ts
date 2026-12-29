import assert from 'node:assert/strict';
import test from 'node:test';
import { computeTaskLlmCredits, EEVEE_PLAN } from '@eevee/shared';
import type { Env } from '../src/env.js';
import { DEFAULT_ACCOUNT_SETTINGS, normalizeAccountSettings } from '../src/settings.js';
import {
  buildCloudWorkerTaskPayload,
  getCloudTaskSetup,
  resolveCloudTaskRunner,
} from '../src/tasks/cloud-worker.js';
import {
  buildHostedTaskModelConfig,
  handleTaskGoogleProxy,
  handleTaskOpenAiProxy,
  handleTaskStateGet,
  handleTaskStatePut,
} from '../src/tasks/llm-proxy.js';

function createInMemoryBillingDb(opts: { active?: boolean; creditsGranted?: number; spentCredits?: number } = {}) {
  const usageRows: Array<{
    idempotencyKey: string;
    userId: string;
    kind: string;
    credits: number;
    model: string | null;
  }> = [];
  const active = opts.active ?? true;
  const creditsGranted = opts.creditsGranted ?? EEVEE_PLAN.monthlyCredits;
  const now = Date.now();
  const periodStart = now - 86_400_000;
  const periodEnd = now + 29 * 86_400_000;

  if (opts.spentCredits && opts.spentCredits > 0) {
    usageRows.push({
      idempotencyKey: 'task_llm:task-1:seed',
      userId: 'user-1',
      kind: 'fly_task',
      credits: opts.spentCredits,
      model: 'gpt-6.1-terra',
    });
  }

  const db = {
    usageRows,
    prepare(sql: string) {
      const lower = sql.toLowerCase();
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>() {
              if (lower.includes('from billing_subscriptions')) {
                return (
                  active
                    ? {
                        userId: 'user-1',
                        stripeCustomerId: 'cus_1',
                        stripeSubscriptionId: 'sub_1',
                        stripePriceId: 'price_1',
                        planId: 'eevee_monthly',
                        status: 'active',
                        currentPeriodStart: periodStart,
                        currentPeriodEnd: periodEnd,
                        cancelAtPeriodEnd: 0,
                        canceledAt: null,
                        createdAt: periodStart,
                        updatedAt: now,
                      }
                    : null
                ) as T;
              }
              if (lower.includes('from billing_grants')) {
                return { total: active ? creditsGranted : 0 } as T;
              }
              if (lower.includes('sum(credits)') && lower.includes('idempotency_key like')) {
                const prefix = String(args[1] ?? '').replace(/%$/, '');
                const total = usageRows
                  .filter((r) => r.userId === args[0] && r.idempotencyKey.startsWith(prefix))
                  .reduce((sum, r) => sum + r.credits, 0);
                return { total } as T;
              }
              if (lower.includes('from usage_events') && lower.includes('sum(credits)')) {
                const total = usageRows.reduce((sum, r) => sum + r.credits, 0);
                return { total } as T;
              }
              if (lower.includes('from user_settings')) {
                return null as T;
              }
              if (lower.includes('from user_secrets')) {
                return null as T;
              }
              return null as T;
            },
            async all<T>() {
              if (lower.includes('from usage_events') && lower.includes('group by kind')) {
                const byKind = new Map<string, number>();
                for (const r of usageRows) {
                  byKind.set(r.kind, (byKind.get(r.kind) ?? 0) + r.credits);
                }
                return {
                  results: [...byKind.entries()].map(([kind, total]) => ({ kind, total })) as T[],
                };
              }
              if (lower.includes('from user_secrets')) {
                return { results: [] as T[] };
              }
              return { results: [] as T[] };
            },
            async run() {
              if (lower.includes('into usage_events')) {
                const [, userId, idempotencyKey, kind, credits, , model] = args;
                if (usageRows.some((r) => r.idempotencyKey === idempotencyKey)) {
                  return { meta: { changes: 0 } };
                }
                usageRows.push({
                  idempotencyKey: String(idempotencyKey),
                  userId: String(userId),
                  kind: String(kind),
                  credits: Number(credits),
                  model: model ? String(model) : null,
                });
                return { meta: { changes: 1 } };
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

test('computeTaskLlmCredits maps USD spend cleanly to the 10k credit pool', () => {
  assert.equal(computeTaskLlmCredits(0), 0);
  assert.equal(computeTaskLlmCredits(0.15), 120);
  assert.equal(computeTaskLlmCredits(1.5), 1200);
  assert.equal(computeTaskLlmCredits(0.0001), 1);
});

test('normalizeAccountSettings and resolveCloudTaskRunner support hosted eevee engine', () => {
  const settings = normalizeAccountSettings({ taskEngine: 'eevee', eeveeModel: 'gpt-6.1-terra' });
  assert.equal(settings.taskEngine, 'eevee');
  assert.equal(settings.eeveeModel, 'gpt-6.1-terra');

  // Explicit eevee wins even if Claude is connected.
  assert.equal(
    resolveCloudTaskRunner(settings, { claudeToken: 'sk-ant-oat', hostedAvailable: true }),
    'eevee',
  );
  // Auto falls back to hosted eevee when no BYO CLI subscription is connected.
  assert.equal(
    resolveCloudTaskRunner(DEFAULT_ACCOUNT_SETTINGS, { hostedAvailable: true, preferClaude: true }),
    'eevee',
  );
  // Auto preserves connected Claude while migrating.
  assert.equal(
    resolveCloudTaskRunner(DEFAULT_ACCOUNT_SETTINGS, { claudeToken: 'sk-ant-oat', hostedAvailable: true }),
    'claude',
  );
});

test('getCloudTaskSetup succeeds with zero CLI subscriptions when hosted API keys are set', async () => {
  const db = createInMemoryBillingDb();
  const env = {
    DB: db,
    SECRETS_KEK: btoa('k'.repeat(32)),
    OPENAI_API_KEY: 'sk-openai-test',
  } as unknown as Env;

  const setup = await getCloudTaskSetup(env, 'user-1');
  assert.equal(setup.runner, 'eevee');
  assert.equal(setup.missing, null);

  const payload = await buildCloudWorkerTaskPayload(env, 'user-1', {
    id: 'task-1',
    description: 'Check flight prices to Tokyo',
    runner: 'eevee',
    serverOrigin: 'https://eevee.work',
  });
  assert.equal(payload.runner, 'eevee');
  assert.equal(payload.model, 'gpt-6.1-terra');
  assert.equal(payload.eeveeConfig?.defaultModel, 'gpt-6.1-terra');
  assert.equal(payload.eeveeConfig?.cheapModel, 'gpt-6-luna');
  assert.equal(payload.env.OPENAI_API_KEY, undefined);
  assert.equal(payload.env.GEMINI_API_KEY, undefined);
  assert.ok(payload.taskRuntime?.token.startsWith('task_v1.user-1.task-1.'));
});

test('handleTaskOpenAiProxy allowlists models, meters usage, and enforces per-task USD cap', async () => {
  const db = createInMemoryBillingDb();
  const env = {
    DB: db,
    OPENAI_API_KEY: 'sk-server-only-secret',
    EEVEE_TASK_MAX_USD: '0.50',
  } as unknown as Env;
  const auth = { userId: 'user-1', taskId: 'task-1' };

  // 1. Disallowed model is blocked with 403.
  const denied = await handleTaskOpenAiProxy(
    env,
    auth,
    'responses',
    new Request('https://eevee.work/v1/task-runtime/task-1/llm/openai/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'o3-pro', input: 'hi' }),
    }),
  );
  assert.equal(denied.status, 403);

  // 2. Allowed model forwards with server API key and records usage credits.
  let seenAuth = '';
  const okRes = await handleTaskOpenAiProxy(
    env,
    auth,
    'responses',
    new Request('https://eevee.work/v1/task-runtime/task-1/llm/openai/responses', {
      method: 'POST',
      headers: { 'x-eevee-call-id': 'step-1' },
      body: JSON.stringify({ model: 'gpt-6.1-terra', input: 'check price' }),
    }),
    {
      fetchImpl: (async (_url, init) => {
        seenAuth = (init?.headers as Record<string, string>)?.authorization ?? '';
        return Response.json({
          id: 'resp_1',
          output: [],
          usage: {
            input_tokens: 100_000,
            input_tokens_details: { cached_tokens: 80_000 },
            output_tokens: 10_000,
            total_tokens: 110_000,
          },
        });
      }) as typeof fetch,
    },
  );
  assert.equal(okRes.status, 200);
  assert.equal(seenAuth, 'Bearer sk-server-only-secret');
  assert.equal(db.usageRows.length, 1);
  assert.equal(db.usageRows[0]!.idempotencyKey, 'task_llm:task-1:step-1');
  assert.equal(db.usageRows[0]!.kind, 'fly_task');
  assert.ok(db.usageRows[0]!.credits > 0);

  // 3. Exceeding per-task cap ($0.50 = 400 credits) rejects with 402.
  const cappedDb = createInMemoryBillingDb({ spentCredits: 400 });
  const cappedRes = await handleTaskOpenAiProxy(
    { ...env, DB: cappedDb } as unknown as Env,
    auth,
    'responses',
    new Request('https://eevee.work/v1/task-runtime/task-1/llm/openai/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6.1-terra', input: 'one more step' }),
    }),
  );
  assert.equal(cappedRes.status, 402);
  const cappedJson = (await cappedRes.json()) as { error?: { code?: string } };
  assert.equal(cappedJson.error?.code, 'task_budget_exceeded');
});

test('handleTaskGoogleProxy allowlists Gemini models and meters usage cleanly', async () => {
  const db = createInMemoryBillingDb();
  const env = {
    DB: db,
    GEMINI_API_KEY: 'gm-server-only-secret',
  } as unknown as Env;
  const auth = { userId: 'user-1', taskId: 'task-2' };

  const badModel = await handleTaskGoogleProxy(
    env,
    auth,
    'models/gemini-ultra-pro:generateContent',
    new Request('https://eevee.work/v1/task-runtime/task-2/llm/google/models/gemini-ultra-pro:generateContent', {
      method: 'POST',
      body: '{}',
    }),
  );
  assert.equal(badModel.status, 403);

  let seenKey = '';
  const ok = await handleTaskGoogleProxy(
    env,
    auth,
    'models/gemini-helium:generateContent',
    new Request('https://eevee.work/v1/task-runtime/task-2/llm/google/models/gemini-helium:generateContent', {
      method: 'POST',
      headers: { 'x-eevee-call-id': 'esc-1' },
      body: JSON.stringify({ contents: [] }),
    }),
    {
      fetchImpl: (async (_url, init) => {
        seenKey = (init?.headers as Record<string, string>)?.['x-goog-api-key'] ?? '';
        return Response.json({
          candidates: [],
          usageMetadata: {
            promptTokenCount: 20_000,
            cachedContentTokenCount: 10_000,
            candidatesTokenCount: 2_000,
            thoughtsTokenCount: 500,
          },
        });
      }) as typeof fetch,
    },
  );
  assert.equal(ok.status, 200);
  assert.equal(seenKey, 'gm-server-only-secret');
  assert.equal(db.usageRows.length, 1);
  assert.equal(db.usageRows[0]!.model, 'gemini-helium');

  const cfg = buildHostedTaskModelConfig({ ...env, OPENAI_API_KEY: 'sk-1' } as unknown as Env);
  assert.equal(cfg.defaultModel, 'gpt-6.1-terra');
  assert.equal(cfg.cheapModel, 'gpt-6-luna');
  assert.equal(cfg.escalationModel, 'gemini-helium');
});

test('handleTaskOpenAiProxy injects cache defaults, runs metering off critical path via scheduleBackground, and enforces budget across rapid steps', async () => {
  const db = createInMemoryBillingDb();
  let subQueries = 0;
  let usageSumQueries = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const lower = sql.toLowerCase();
    if (lower.includes('from billing_subscriptions')) subQueries += 1;
    if (lower.includes('idempotency_key like')) usageSumQueries += 1;
    return origPrepare(sql);
  }) as typeof db.prepare;

  const env = {
    DB: db,
    OPENAI_API_KEY: 'sk-server-only-secret',
    EEVEE_TASK_MAX_USD: '0.10',
  } as unknown as Env;
  const auth = { userId: 'user-1', taskId: 'task-fast-bg' };

  const bgPromises: Promise<unknown>[] = [];
  let forwardedBody: Record<string, unknown> = {};

  // Step 1: consumes ~$0.12 (exceeds $0.10 cap after completion) and schedules D1 metering in background.
  const res1 = await handleTaskOpenAiProxy(
    env,
    auth,
    'responses',
    new Request('https://eevee.work/v1/task-runtime/task-fast-bg/llm/openai/responses', {
      method: 'POST',
      headers: { 'x-eevee-call-id': 'fast-1' },
      body: JSON.stringify({ model: 'gpt-6.1-terra', input: 'step 1' }),
    }),
    {
      scheduleBackground: (p) => {
        bgPromises.push(p);
      },
      fetchImpl: (async (_url, init) => {
        forwardedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json({
          id: 'resp_fast_1',
          output: [],
          usage: {
            input_tokens: 100_000,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 4_000,
            total_tokens: 104_000,
          },
        });
      }) as typeof fetch,
    },
  );

  assert.equal(res1.status, 200);
  assert.equal(forwardedBody.store, false);
  assert.equal(forwardedBody.prompt_cache_key, 'eevee:task:task-fast-bg');
  assert.ok(bgPromises.length >= 1, 'expected metering to be scheduled via waitUntil');
  const subQueriesAfterStep1 = subQueries;
  const usageSumQueriesAfterStep1 = usageSumQueries;
  assert.ok(subQueriesAfterStep1 >= 1);
  assert.ok(usageSumQueriesAfterStep1 >= 1);

  // Step 2 arrives immediately before awaiting bgPromises:
  // - Hot entitlement cache skips redundant billing_subscriptions query.
  // - In-isolate task spend cache skips redundant usage_events LIKE query (0 D1 pre-call queries!).
  // - Synchronous in-isolate task spend tracker immediately catches the $0.10 cap breach!
  const res2 = await handleTaskOpenAiProxy(
    env,
    auth,
    'responses',
    new Request('https://eevee.work/v1/task-runtime/task-fast-bg/llm/openai/responses', {
      method: 'POST',
      headers: { 'x-eevee-call-id': 'fast-2' },
      body: JSON.stringify({ model: 'gpt-6.1-terra', input: 'step 2' }),
    }),
  );
  assert.equal(res2.status, 402);
  assert.equal(subQueries, subQueriesAfterStep1, 'entitlement hot cache should skip redundant D1 billing query');
  assert.equal(usageSumQueries, usageSumQueriesAfterStep1, 'in-isolate task spend cache should skip per-step D1 LIKE query');
  const err2 = (await res2.json()) as { error?: { code?: string } };
  assert.equal(err2.error?.code, 'task_budget_exceeded');

  await Promise.all(bgPromises);
  assert.equal(db.usageRows.length, 1);
  assert.equal(db.usageRows[0]!.idempotencyKey, 'task_llm:task-fast-bg:fast-1');
});

test('handleTaskOpenAiProxy streams Responses SSE in real time and meters usage from response.completed', async () => {
  const db = createInMemoryBillingDb();
  const env = {
    DB: db,
    OPENAI_API_KEY: 'sk-server-only-secret',
    EEVEE_TASK_MAX_USD: '2.00',
  } as unknown as Env;
  const auth = { userId: 'user-1', taskId: 'task-sse-stream' };
  const bgPromises: Promise<unknown>[] = [];

  const ssePayload = [
    'data: {"type":"response.created","response":{"id":"resp_s1","model":"gpt-6.1-terra"}}\n\n',
    'data: {"type":"response.output_text.delta","delta":"Hello "}\n\n',
    'data: {"type":"response.output_text.delta","delta":"world"}\n\n',
    'data: {"type":"response.completed","response":{"id":"resp_s1","status":"completed","usage":{"input_tokens":50000,"input_tokens_details":{"cached_tokens":40000},"output_tokens":2000,"total_tokens":52000}}}\n\n',
  ].join('');

  const res = await handleTaskOpenAiProxy(
    env,
    auth,
    'responses',
    new Request('https://eevee.work/v1/task-runtime/task-sse-stream/llm/openai/responses', {
      method: 'POST',
      headers: { 'x-eevee-call-id': 'sse-1' },
      body: JSON.stringify({ model: 'gpt-6.1-terra', stream: true, input: 'hi' }),
    }),
    {
      scheduleBackground: (p) => {
        bgPromises.push(p);
      },
      fetchImpl: (async () =>
        new Response(ssePayload, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })) as typeof fetch,
    },
  );

  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const fullStreamText = await res.text();
  assert.equal(fullStreamText, ssePayload);

  await Promise.all(bgPromises);
  assert.equal(db.usageRows.length, 1);
  assert.equal(db.usageRows[0]!.idempotencyKey, 'task_llm:task-sse-stream:sse-1');
  assert.ok(db.usageRows[0]!.credits > 0);
});

test('handleTaskStatePut and handleTaskStateGet mirror durable checkpoints to R2 ARTIFACTS', async () => {
  const store = new Map<string, string>();
  const fakeR2 = {
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async get(key: string) {
      const val = store.get(key);
      if (val === undefined) return null;
      return { text: async () => val };
    },
  } as unknown as R2Bucket;

  const auth = { userId: 'user-1', taskId: 'task-r2-1' };
  const envWithR2 = { ARTIFACTS: fakeR2 } as unknown as Env;
  const envWithoutR2 = {} as unknown as Env;

  // Without R2 bound: graceful 204 / 404
  const noR2Put = await handleTaskStatePut(
    envWithoutR2,
    auth,
    new Request('https://eevee.work/v1/task-runtime/task-r2-1/state', {
      method: 'PUT',
      body: JSON.stringify({ version: 1, messages: [] }),
    }),
  );
  assert.equal(noR2Put.status, 204);
  assert.equal((await handleTaskStateGet(envWithoutR2, auth)).status, 404);

  // Invalid payload rejected
  const badPut = await handleTaskStatePut(
    envWithR2,
    auth,
    new Request('https://eevee.work/v1/task-runtime/task-r2-1/state', {
      method: 'PUT',
      body: JSON.stringify({ version: 99 }),
    }),
  );
  assert.equal(badPut.status, 400);

  // Valid state stored and retrieved cleanly
  const statePayload = JSON.stringify({
    version: 1,
    sessionId: 'eevee-task-r2-1',
    messages: [{ role: 'user', content: 'hello' }],
    loadedSkills: ['browser'],
    todos: [],
    totalSteps: 1,
    usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 },
    updatedAt: Date.now(),
  });
  const okPut = await handleTaskStatePut(
    envWithR2,
    auth,
    new Request('https://eevee.work/v1/task-runtime/task-r2-1/state', {
      method: 'PUT',
      body: statePayload,
    }),
  );
  assert.equal(okPut.status, 200);

  const okGet = await handleTaskStateGet(envWithR2, auth);
  assert.equal(okGet.status, 200);
  assert.equal(await okGet.text(), statePayload);
});
