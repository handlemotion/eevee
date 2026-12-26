import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  EEVEE_PLAN,
  HOSTED_CHAT_MODEL,
  HOSTED_VOICE_MODEL,
  LEGACY_MIGRATION_GRACE_DAYS,
  computeChatTurnCredits,
  computeDictationCredits,
  computeFlyTaskCredits,
  computeVoiceCredits,
} from '@eevee/shared';
import { formatPlanAwarenessContext } from '../src/billing/context.js';
import {
  assertHostedEntitlement,
  checkHostedEntitlement,
  flushPendingUsageToStripe,
  getBillingSummary,
  grantSubscriptionCredits,
  periodGrantIdempotencyKey,
  processStripeWebhook,
  recordUsageEvent,
  recordVoiceSessionStart,
  settleVoiceSessionUsage,
  startSubscriptionCheckout,
} from '../src/billing/store.js';
import { BillingError, computeStripeWebhookSignature, verifyStripeWebhookSignature } from '../src/billing/stripe.js';
import type { Env } from '../src/env.js';
import { resolveOpenAiApiKey, resolveVoiceKey } from '../src/live/interactions.js';
import { ALLOWED_USER_SECRETS, hostedSecretRejectedMessage, setSecret } from '../src/secrets.js';
import { createWorkerSessionToken, wakeFlyMachineIfConfigured } from '../src/tasks/cloud-worker.js';
import { ensureUserFlyMachine, suspendUserFlyMachine } from '../src/tasks/fly-machines.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');

function createTestD1(): D1Database {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    create table if not exists "session" (
      "id" text primary key,
      "expiresAt" text not null,
      "token" text not null unique,
      "createdAt" text not null,
      "updatedAt" text not null,
      "userAgent" text,
      "userId" text not null
    );
    create table if not exists user_secrets (
      user_id text not null,
      name text not null,
      value_enc text not null,
      updated_at integer not null,
      primary key (user_id, name)
    );
  `);
  const migrationSql = fs.readFileSync(
    path.join(MIGRATIONS_DIR, '0028_saas_billing_and_machines.sql'),
    'utf8',
  );
  sqlite.exec(migrationSql);

  const makeStmt = (sql: string, bound: unknown[] = []) => ({
    bind(...args: unknown[]) {
      return makeStmt(sql, args);
    },
    async first<T = Record<string, unknown>>() {
      const row = sqlite.prepare(sql).get(...(bound as never[])) as T | undefined;
      return row ?? null;
    },
    async all<T = Record<string, unknown>>() {
      const results = sqlite.prepare(sql).all(...(bound as never[])) as T[];
      return { results, success: true, meta: {} };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...(bound as never[]));
      return {
        success: true,
        meta: { changes: Number(info.changes ?? 0), last_row_id: Number(info.lastInsertRowid ?? 0) },
      };
    },
    _exec() {
      const info = sqlite.prepare(sql).run(...(bound as never[]));
      return {
        success: true,
        meta: { changes: Number(info.changes ?? 0), last_row_id: Number(info.lastInsertRowid ?? 0) },
      };
    },
  });

  return {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(stmts: Array<{ _exec?: () => unknown; run: () => Promise<unknown> }>) {
      sqlite.exec('begin');
      try {
        const results = [];
        for (const s of stmts) {
          results.push(s._exec ? s._exec() : await s.run());
        }
        sqlite.exec('commit');
        return results;
      } catch (err) {
        sqlite.exec('rollback');
        throw err;
      }
    },
  } as unknown as D1Database;
}

function makeEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    TASKS: {} as DurableObjectNamespace,
    CONFIRMATIONS: {} as DurableObjectNamespace,
    TEXT_SESSIONS: {} as DurableObjectNamespace,
    STRIPE_SECRET_KEY: 'sk_test_eevee',
    STRIPE_WEBHOOK_SECRET: 'whsec_test_eevee',
    STRIPE_PRICE_ID: 'price_test_eevee_29',
    GEMINI_API_KEY: 'AIza-hosted-key',
    OPENAI_API_KEY: 'sk-hosted-openai',
    ...overrides,
  };
}

test('single-plan pricing and credit math preserve healthy margins with generous allowances', () => {
  assert.equal(EEVEE_PLAN.priceUsdCents, 2900);
  assert.equal(EEVEE_PLAN.currency, 'usd');
  assert.equal(EEVEE_PLAN.monthlyCredits, 10_000);
  assert.equal(computeChatTurnCredits({ inputTokens: 2000, outputTokens: 300, roundsUsed: 1 }), 5);
  assert.equal(computeChatTurnCredits({ inputTokens: 0, outputTokens: 0, roundsUsed: 1 }), 3);
  assert.equal(computeVoiceCredits('gemini', 2.2), 60); // 3 billed mins * 20
  assert.equal(computeVoiceCredits('openai', 1.1), 90); // 2 billed mins * 45
  assert.equal(computeFlyTaskCredits(125_000), 6); // 3 billed mins * 2
  assert.equal(computeDictationCredits(65), 6); // 2 billed mins * 3
});

test('Stripe webhook signature verification validates valid signatures and rejects tampering or replay', async () => {
  const payload = JSON.stringify({ id: 'evt_1', type: 'invoice.paid' });
  const nowSec = 1_750_000_000;
  const sig = await computeStripeWebhookSignature(payload, 'whsec_secret', nowSec);

  assert.equal(await verifyStripeWebhookSignature(payload, sig, 'whsec_secret', nowSec + 10), true);
  assert.equal(await verifyStripeWebhookSignature(payload + ' ', sig, 'whsec_secret', nowSec + 10), false);
  assert.equal(await verifyStripeWebhookSignature(payload, sig, 'whsec_wrong', nowSec + 10), false);
  assert.equal(await verifyStripeWebhookSignature(payload, sig, 'whsec_secret', nowSec + 600), false);
});

test('idempotent webhooks and grants: checkout + invoice.paid + subscription.updated for same period grant once', async () => {
  const db = createTestD1();
  const env = makeEnv(db);
  const now = 1_750_000_000_000;
  const periodStartSec = Math.floor(now / 1000);
  const periodEndSec = periodStartSec + 30 * 24 * 3600;

  // Before subscription: strict no-free-tier enforcement blocks hosted access.
  const before = await checkHostedEntitlement(db, 'user-1', 1, now);
  assert.equal(before.allowed, false);
  assert.equal(before.code, 'subscription_required');

  const sendWebhook = async (event: Record<string, unknown>) => {
    const raw = JSON.stringify(event);
    const sig = await computeStripeWebhookSignature(raw, env.STRIPE_WEBHOOK_SECRET!, Math.floor(now / 1000));
    return processStripeWebhook(env, raw, sig, now);
  };

  // 1. checkout.session.completed
  const r1 = await sendWebhook({
    id: 'evt_checkout_1',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_1',
        customer: 'cus_1',
        subscription: 'sub_1',
        client_reference_id: 'user-1',
        current_period_start: periodStartSec,
        current_period_end: periodEndSec,
      },
    },
  });
  assert.equal(r1.duplicate, false);
  assert.equal(r1.granted, true);
  assert.equal(r1.shouldProvisionMachine, true);

  // 2. Exact replay of evt_checkout_1 -> duplicate, zero extra grants.
  const r1Dup = await sendWebhook({
    id: 'evt_checkout_1',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_1',
        customer: 'cus_1',
        subscription: 'sub_1',
        client_reference_id: 'user-1',
        current_period_start: periodStartSec,
        current_period_end: periodEndSec,
      },
    },
  });
  assert.equal(r1Dup.duplicate, true);

  // 3. invoice.paid for the SAME billing period -> converges on same period grant key, NO double grant!
  const r2 = await sendWebhook({
    id: 'evt_inv_1',
    type: 'invoice.paid',
    data: {
      object: {
        id: 'in_1',
        customer: 'cus_1',
        subscription: 'sub_1',
        lines: {
          data: [{ period: { start: periodStartSec, end: periodEndSec }, price: { id: 'price_test_eevee_29' } }],
        },
      },
    },
  });
  assert.equal(r2.duplicate, false);
  assert.equal(r2.granted, false);

  // 4. customer.subscription.updated for SAME period -> still NO double grant!
  const r3 = await sendWebhook({
    id: 'evt_sub_upd_1',
    type: 'customer.subscription.updated',
    data: {
      object: {
        id: 'sub_1',
        customer: 'cus_1',
        status: 'active',
        current_period_start: periodStartSec,
        current_period_end: periodEndSec,
        cancel_at_period_end: false,
      },
    },
  });
  assert.equal(r3.duplicate, false);
  assert.equal(r3.granted, false);

  const summary = await getBillingSummary(db, 'user-1', now + 1000);
  assert.equal(summary.active, true);
  assert.equal(summary.creditsGranted, 10_000);
  assert.equal(summary.creditsRemaining, 10_000);

  // 5. Enforces one plan per user: attempting a second checkout throws 409 already_subscribed.
  await assert.rejects(
    () =>
      startSubscriptionCheckout(env, {
        userId: 'user-1',
        email: 'u1@example.com',
        successUrl: 'https://eevee.work/settings?billing=success',
        cancelUrl: 'https://eevee.work/settings?billing=canceled',
        now: now + 1000,
      }),
    (err: unknown) => err instanceof BillingError && err.code === 'already_subscribed' && err.status === 409,
  );
});

test('idempotent metering deduplicates retries and bulk flushes to Stripe without duplicates (aggregate & stream)', async () => {
  const db = createTestD1();
  const env = makeEnv(db);
  const now = 1_750_000_000_000;
  const periodStart = now - 1000;
  const periodEnd = now + 30 * 24 * 3600 * 1000;

  await db
    .prepare(
      `insert into billing_subscriptions (
         user_id, stripe_customer_id, stripe_subscription_id, plan_id, status,
         current_period_start, current_period_end, cancel_at_period_end, created_at, updated_at
       ) values ('user-2', 'cus_2', 'sub_2', 'eevee_monthly', 'active', ?, ?, 0, ?, ?)`,
    )
    .bind(periodStart, periodEnd, periodStart, now)
    .run();

  await grantSubscriptionCredits(db, {
    userId: 'user-2',
    idempotencyKey: periodGrantIdempotencyKey('sub_2', periodStart),
    source: 'subscription_cycle',
    credits: 10_000,
    periodStart,
    periodEnd,
    now,
  });

  // Record 3 distinct chat turns + replay turn-1 twice + settle voice call twice.
  const u1 = await recordUsageEvent(db, {
    userId: 'user-2',
    idempotencyKey: 'chat:turn-1',
    kind: 'chat',
    credits: 6,
    now,
  });
  const u1Replay = await recordUsageEvent(db, {
    userId: 'user-2',
    idempotencyKey: 'chat:turn-1',
    kind: 'chat',
    credits: 6,
    now,
  });
  const u2 = await recordUsageEvent(db, {
    userId: 'user-2',
    idempotencyKey: 'chat:turn-2',
    kind: 'chat',
    credits: 8,
    now: now + 1000,
  });
  const u3 = await recordUsageEvent(db, {
    userId: 'user-2',
    idempotencyKey: 'fly_task:task-9:0',
    kind: 'fly_task',
    credits: 10,
    now: now + 2000,
  });

  await recordVoiceSessionStart(env, {
    interactionId: 'live_abc',
    userId: 'user-2',
    provider: 'gemini',
    model: 'gemini-live-duplex-1',
    now: now + 3000,
  });
  // Replay voice start -> duplicate
  const vStartDup = await recordVoiceSessionStart(env, {
    interactionId: 'live_abc',
    userId: 'user-2',
    provider: 'gemini',
    model: 'gemini-live-duplex-1',
    now: now + 3100,
  });
  // Settle 3-minute voice call (2 extra minutes * 20 = 40 credits) twice -> second is duplicate!
  const vEnd1 = await settleVoiceSessionUsage(env, {
    interactionId: 'live_abc',
    userId: 'user-2',
    durationSeconds: 165,
    now: now + 168_000,
  });
  const vEnd2 = await settleVoiceSessionUsage(env, {
    interactionId: 'live_abc',
    userId: 'user-2',
    durationSeconds: 165,
    now: now + 169_000,
  });

  assert.equal(u1.recorded, true);
  assert.equal(u1Replay.recorded, false);
  assert.equal(u1Replay.duplicate, true);
  assert.equal(u2.recorded, true);
  assert.equal(u3.recorded, true);
  assert.equal(vStartDup.duplicate, true);
  assert.equal(vEnd1.settled, true);
  assert.equal(vEnd1.additionalCredits, 40);
  assert.equal(vEnd2.duplicate, true);
  assert.equal(vEnd2.additionalCredits, 0);

  // Total expected: 6 + 8 + 10 + 20 (voice start) + 40 (voice overage) = 84 credits across 5 unique events.
  const summary = await getBillingSummary(db, 'user-2', now + 200_000);
  assert.equal(summary.creditsUsed, 84);
  assert.equal(summary.creditsRemaining, 9_916);
  assert.equal(summary.breakdown.chat, 14);
  assert.equal(summary.breakdown.voice, 60);
  assert.equal(summary.breakdown.fly_task, 10);

  // First flush fails transiently (HTTP 500) -> batch saved as failed with deterministic batchId.
  const stripeCalls: Array<{ url: string; idempotencyKey: string | null; body: string }> = [];
  let shouldFail = true;
  const mockStripeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = String(init?.body ?? '');
    stripeCalls.push({ url, idempotencyKey: headers['Idempotency-Key'] ?? null, body });
    if (shouldFail) {
      return Response.json({ error: { message: 'Temporary outage' } }, { status: 500 });
    }
    return Response.json({ object: 'billing.meter_event', identifier: headers['Idempotency-Key'] });
  };

  const failedFlush = await flushPendingUsageToStripe(env, { fetchImpl: mockStripeFetch, now: now + 210_000 });
  assert.equal(failedFlush.batchesFailed, 1);
  assert.equal(failedFlush.batchesSent, 0);
  const firstBatchId = failedFlush.batches[0]!.batchId;

  // Retry succeeds using the EXACT SAME batchId + Idempotency-Key (zero duplicates on Stripe!).
  shouldFail = false;
  const retryFlush = await flushPendingUsageToStripe(env, { fetchImpl: mockStripeFetch, now: now + 220_000 });
  assert.equal(retryFlush.batchesSent, 1);
  assert.equal(retryFlush.eventsReported, 5);
  assert.equal(retryFlush.creditsReported, 84);
  assert.equal(retryFlush.batches[0]!.batchId, firstBatchId);
  assert.equal(stripeCalls.length, 2);
  assert.equal(stripeCalls[0]!.idempotencyKey, firstBatchId);
  assert.equal(stripeCalls[1]!.idempotencyKey, firstBatchId);
  assert.match(stripeCalls[1]!.body, /payload%5Bvalue%5D=84/);

  // Re-flushing when nothing is pending makes ZERO Stripe calls!
  const noopFlush = await flushPendingUsageToStripe(env, { fetchImpl: mockStripeFetch, now: now + 230_000 });
  assert.equal(noopFlush.batchesProcessed, 0);
  assert.equal(stripeCalls.length, 2);

  // Test stream mode (/v2/billing/meter_event_session + /v2/billing/meter_event_stream).
  await recordUsageEvent(db, { userId: 'user-2', idempotencyKey: 'chat:stream-1', kind: 'chat', credits: 4, now: now + 240_000 });
  await recordUsageEvent(db, { userId: 'user-2', idempotencyKey: 'chat:stream-2', kind: 'chat', credits: 5, now: now + 241_000 });
  const streamUrls: string[] = [];
  let streamEventsCount = 0;
  const streamEnv = makeEnv(db, { STRIPE_METER_MODE: 'stream' });
  const streamFlush = await flushPendingUsageToStripe(streamEnv, {
    now: now + 250_000,
    fetchImpl: async (input, init) => {
      const url = String(input);
      streamUrls.push(url);
      if (url.endsWith('/v2/billing/meter_event_session')) {
        return Response.json({ authentication_token: 'mv_sess_tok' });
      }
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { events: unknown[] };
      streamEventsCount = parsed.events.length;
      return Response.json({ ok: true });
    },
  });
  assert.equal(streamFlush.batchesSent, 1);
  assert.equal(streamFlush.creditsReported, 9);
  assert.equal(streamEventsCount, 2);
  assert.deepEqual(streamUrls, [
    'https://api.stripe.com/v2/billing/meter_event_session',
    'https://api.stripe.com/v2/billing/meter_event_stream',
  ]);
});

test('usage limit exhaustion blocks hosted access with 402 usage_limit_reached', async () => {
  const db = createTestD1();
  const now = 1_750_000_000_000;
  const periodStart = now - 1000;
  const periodEnd = now + 30 * 24 * 3600 * 1000;

  await db
    .prepare(
      `insert into billing_subscriptions (
         user_id, stripe_customer_id, stripe_subscription_id, plan_id, status,
         current_period_start, current_period_end, cancel_at_period_end, created_at, updated_at
       ) values ('user-limit', 'cus_lim', 'sub_lim', 'eevee_monthly', 'active', ?, ?, 0, ?, ?)`,
    )
    .bind(periodStart, periodEnd, periodStart, now)
    .run();

  await grantSubscriptionCredits(db, {
    userId: 'user-limit',
    idempotencyKey: 'grant:sub_lim:1',
    source: 'subscription_cycle',
    credits: 100,
    periodStart,
    periodEnd,
    now,
  });

  await recordUsageEvent(db, {
    userId: 'user-limit',
    idempotencyKey: 'chat:burn-all',
    kind: 'chat',
    credits: 100,
    now,
  });

  await assert.rejects(
    () => assertHostedEntitlement(db, 'user-limit', 3, now + 1000),
    (err: unknown) => err instanceof BillingError && err.code === 'usage_limit_reached' && err.status === 402,
  );
});

test('per-user Fly Machine provisioning is idempotent, wakes user machine, and suspends on cancellation', async () => {
  const db = createTestD1();
  const env = makeEnv(db, {
    FLY_API_TOKEN: 'fly_platform_tok',
    FLY_APP_NAME: 'eevee-worker',
    FLY_WORKER_IMAGE: 'registry.fly.io/eevee-worker:v1',
    FLY_REGION: 'iad',
    BETTER_AUTH_URL: 'https://eevee.work',
  });

  const flyCalls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  const fakeFly: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    flyCalls.push({ method, url, body });
    if (method === 'GET' && url.endsWith('/machines')) return Response.json([]);
    if (method === 'POST' && url.endsWith('/volumes')) return Response.json({ id: 'vol_user_1' });
    if (method === 'POST' && url.endsWith('/machines')) return Response.json({ id: 'mach_user_1', region: 'iad' });
    if (url.endsWith('/start')) return Response.json({ ok: true });
    if (url.endsWith('/stop')) return Response.json({ ok: true });
    return Response.json({});
  };

  // Concurrent webhook/task calls only create a single volume and single machine.
  const [p1, pConcurrent] = await Promise.all([
    ensureUserFlyMachine(env, 'user-fly-1', {
      createWorkerToken: createWorkerSessionToken,
      fetchImpl: fakeFly,
    }),
    ensureUserFlyMachine(env, 'user-fly-1', {
      createWorkerToken: createWorkerSessionToken,
      fetchImpl: fakeFly,
    }),
  ]);
  const winner = p1.provisioned ? p1 : pConcurrent;
  const loser = p1.provisioned ? pConcurrent : p1;
  assert.equal(winner.provisioned, true);
  assert.equal(winner.created, true);
  assert.equal(winner.machine?.machineId, 'mach_user_1');
  assert.equal(winner.machine?.volumeId, 'vol_user_1');
  assert.equal(loser.created, false);
  assert.equal(flyCalls.length, 3); // 1 list + 1 volume + 1 machine
  const machineBody = flyCalls[2]?.body as { config?: { env?: Record<string, string> } } | undefined;
  assert.equal(machineBody?.config?.env?.EEVEE_WORKER_ID, 'fly-user-fly-1');

  // Second call is strictly idempotent -> zero extra Fly API calls!
  const p2 = await ensureUserFlyMachine(env, 'user-fly-1', {
    createWorkerToken: createWorkerSessionToken,
    fetchImpl: fakeFly,
  });
  assert.equal(p2.provisioned, true);
  assert.equal(p2.created, false);
  assert.equal(flyCalls.length, 3);

  // Auto-wake targets that user's dedicated Fly Machine.
  const wake = await wakeFlyMachineIfConfigured(env, 'user-fly-1', fakeFly);
  assert.equal(wake.woke, true);
  assert.equal(wake.machineId, 'mach_user_1');
  assert.equal(flyCalls[3]!.url, 'https://api.machines.dev/v1/apps/eevee-worker/machines/mach_user_1/start');

  // Suspending stops the machine cleanly.
  const stop = await suspendUserFlyMachine(env, 'user-fly-1', fakeFly);
  assert.equal(stop.stopped, true);
  assert.equal(flyCalls[4]!.url, 'https://api.machines.dev/v1/apps/eevee-worker/machines/mach_user_1/stop');
});

test('per-user Fly Machine provisioning adopts an existing machine on Fly instead of creating a duplicate', async () => {
  const db = createTestD1();
  const env = makeEnv(db, {
    FLY_API_TOKEN: 'fly_platform_tok',
    FLY_APP_NAME: 'eevee-worker',
    FLY_WORKER_IMAGE: 'registry.fly.io/eevee-worker:v1',
    FLY_REGION: 'iad',
    BETTER_AUTH_URL: 'https://eevee.work',
  });

  const flyCalls: Array<{ method: string; url: string }> = [];
  const fakeFly: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    flyCalls.push({ method, url });
    if (method === 'GET' && url.endsWith('/machines')) {
      return Response.json([
        {
          id: 'mach_existing_1',
          region: 'iad',
          state: 'stopped',
          config: {
            image: 'registry.fly.io/eevee-worker:v1',
            mounts: [{ volume: 'vol_existing_1', path: '/data' }],
            metadata: { eevee_user_id: 'user-fly-adopt', managed_by: 'eevee-saas' },
          },
        },
      ]);
    }
    throw new Error(`Unexpected Fly call: ${method} ${url}`);
  };

  const result = await ensureUserFlyMachine(env, 'user-fly-adopt', {
    createWorkerToken: createWorkerSessionToken,
    fetchImpl: fakeFly,
  });
  assert.equal(result.provisioned, true);
  assert.equal(result.created, false);
  assert.equal(result.machine?.machineId, 'mach_existing_1');
  assert.equal(result.machine?.volumeId, 'vol_existing_1');
  assert.equal(flyCalls.length, 1);
});

test('subtle Eevee plan awareness stays ultra-compact and non-spammy across plan states', () => {
  const now = Date.UTC(2026, 11, 20);
  const healthy = formatPlanAwarenessContext(
    {
      planId: 'eevee_monthly',
      planName: 'Eevee',
      priceUsdCents: 2900,
      currency: 'usd',
      interval: 'month',
      status: 'active',
      active: true,
      canUseHosted: true,
      hasCustomer: true,
      cancelAtPeriodEnd: false,
      currentPeriodStart: now - 10 * 86_400_000,
      currentPeriodEnd: now + 20 * 86_400_000,
      canceledAt: null,
      creditsGranted: 10_000,
      creditsUsed: 2400,
      creditsRemaining: 7600,
      usagePercent: 24,
      breakdown: { chat: 1000, voice: 1200, dictation: 100, fly_task: 100, proactive: 0 },
      noticeLevel: 'none',
    },
    now,
  );
  assert.ok(healthy.length < 100, `healthy plan hint should stay tiny, got ${healthy.length} chars`);
  assert.match(healthy, /24% used/);
  assert.match(healthy, /Mention only if asked/);

  const ending = formatPlanAwarenessContext(
    {
      planId: 'eevee_monthly',
      planName: 'Eevee',
      priceUsdCents: 2900,
      currency: 'usd',
      interval: 'month',
      status: 'active',
      active: true,
      canUseHosted: true,
      hasCustomer: true,
      cancelAtPeriodEnd: true,
      currentPeriodStart: now - 27 * 86_400_000,
      currentPeriodEnd: now + 3 * 86_400_000,
      canceledAt: now - 86_400_000,
      creditsGranted: 10_000,
      creditsUsed: 4200,
      creditsRemaining: 5800,
      usagePercent: 42,
      breakdown: { chat: 2000, voice: 2000, dictation: 0, fly_task: 200, proactive: 0 },
      noticeLevel: 'ending_soon',
    },
    now,
  );
  assert.match(ending, /ends in 3d/i);
  assert.match(ending, /never nag/i);
});

test('hosted-only secret policy rejects user API keys & Fly tokens while preserving CLI subscriptions', () => {
  const allowed = new Set<string>(ALLOWED_USER_SECRETS);
  assert.equal(allowed.has('CLAUDE_CODE_OAUTH_TOKEN'), true);
  assert.equal(allowed.has('CODEX_AUTH_JSON'), true);
  assert.equal(allowed.has('ANTIGRAVITY_OAUTH_TOKEN'), true);
  assert.equal(allowed.has('GEMINI_API_KEY'), false);
  assert.equal(allowed.has('OPENAI_API_KEY'), false);
  assert.equal(allowed.has('ANTHROPIC_API_KEY'), false);
  assert.equal(allowed.has('CHATGPT_OAUTH'), false);
  assert.equal(allowed.has('FLY_API_TOKEN'), false);

  assert.ok(hostedSecretRejectedMessage('GEMINI_API_KEY'));
  assert.ok(hostedSecretRejectedMessage('OPENAI_API_KEY'));
  assert.ok(hostedSecretRejectedMessage('FLY_API_TOKEN'));
  assert.equal(hostedSecretRejectedMessage('CLAUDE_CODE_OAUTH_TOKEN'), undefined);
});

test('hosted models are locked to gpt-live-1.2 for voice and gemini-helium for chat', () => {
  assert.equal(HOSTED_VOICE_MODEL, 'gpt-live-1.2');
  assert.equal(HOSTED_CHAT_MODEL, 'gemini-helium');
  assert.equal(EEVEE_PLAN.voiceModel, 'gpt-live-1.2');
  assert.equal(EEVEE_PLAN.chatModel, 'gemini-helium');
});

test('existing BYOK users get a 14-day migration grace period, can subscribe, and have old keys cleared automatically', async () => {
  const db = createTestD1();
  const kek = Buffer.alloc(32, 7).toString('base64');
  const env = makeEnv(db, {
    SECRETS_KEK: kek,
    GEMINI_API_KEY: '',
    OPENAI_API_KEY: '',
  });
  const now = Date.now();

  // Simulate an existing pre-SaaS user who already has API keys + Claude subscription saved.
  await setSecret(env, 'legacy-user', 'GEMINI_API_KEY', 'AIzaSyLegacyGeminiKey12345');
  await setSecret(env, 'legacy-user', 'OPENAI_API_KEY', 'sk-legacy-openai-key-12345');
  await setSecret(env, 'legacy-user', 'CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat-keep-me');

  // 1. User is NOT cut off immediately — automatically receives 14-day migration grace.
  const firstCheck = await checkHostedEntitlement(db, 'legacy-user', 45, now);
  assert.equal(firstCheck.allowed, true);
  assert.equal(firstCheck.summary.status, 'legacy_grace');
  assert.equal(firstCheck.summary.active, true);
  assert.equal(firstCheck.summary.legacyGrace, true);
  assert.equal(firstCheck.summary.creditsGranted, EEVEE_PLAN.monthlyCredits);
  assert.equal(firstCheck.summary.noticeLevel, 'legacy_migration');
  assert.deepEqual(firstCheck.summary.legacyKeysPresent, ['GEMINI_API_KEY', 'OPENAI_API_KEY']);

  // Calling getBillingSummary again does NOT double-grant migration credits.
  const secondSummary = await getBillingSummary(db, 'legacy-user', now + 60_000);
  assert.equal(secondSummary.creditsGranted, EEVEE_PLAN.monthlyCredits);

  // Subtle plan awareness context mentions migration without nagging.
  const hint = formatPlanAwarenessContext(secondSummary, now + 60_000);
  assert.match(hint, /migrating from legacy API keys/i);
  assert.match(hint, /never nag/i);

  // During legacy grace, if hosted server keys aren't populated yet, user's existing keys work as safe fallback.
  assert.equal(await resolveVoiceKey(env, 'legacy-user'), 'AIzaSyLegacyGeminiKey12345');
  assert.equal(await resolveOpenAiApiKey(env, 'legacy-user'), 'sk-legacy-openai-key-12345');

  // When hosted server keys ARE set, hosted server keys always take priority even during grace.
  const hostedEnv = makeEnv(db, {
    SECRETS_KEK: kek,
    GEMINI_API_KEY: 'AIzaHostedServerKey',
    OPENAI_API_KEY: 'sk-hosted-server-key',
  });
  assert.equal(await resolveVoiceKey(hostedEnv, 'legacy-user'), 'AIzaHostedServerKey');
  assert.equal(await resolveOpenAiApiKey(hostedEnv, 'legacy-user'), 'sk-hosted-server-key');

  // 2. Migrating user CAN start Stripe Checkout (must NOT throw 409 already_subscribed!).
  const checkout = await startSubscriptionCheckout(env, {
    userId: 'legacy-user',
    email: 'legacy@example.com',
    successUrl: 'https://eevee.work/settings?billing=success',
    cancelUrl: 'https://eevee.work/settings?billing=canceled',
    now: now + 2 * 86_400_000,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/customers')) return Response.json({ id: 'cus_legacy' });
      if (url.endsWith('/v1/checkout/sessions')) {
        return Response.json({ id: 'cs_legacy', url: 'https://checkout.stripe.com/c/pay/cs_legacy' });
      }
      throw new Error(`Unexpected Stripe URL: ${url}`);
    },
  });
  assert.equal(checkout.customerId, 'cus_legacy');

  // 3. Stripe webhook activates paid plan: upgrades to active, grants exact 10,000 paid credits (not 20,000!),
  //    and automatically wipes legacy API keys while preserving CLAUDE_CODE_OAUTH_TOKEN.
  const paidStart = Math.floor((now + 2 * 86_400_000) / 1000);
  const paidEnd = paidStart + 30 * 86_400;
  const payload = JSON.stringify({
    id: 'evt_legacy_checkout',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_legacy',
        customer: 'cus_legacy',
        subscription: 'sub_legacy_paid',
        client_reference_id: 'legacy-user',
        current_period_start: paidStart,
        current_period_end: paidEnd,
        metadata: { userId: 'legacy-user' },
      },
    },
  });
  const sig = await computeStripeWebhookSignature(payload, env.STRIPE_WEBHOOK_SECRET!, paidStart);
  const hook = await processStripeWebhook(env, payload, sig, paidStart * 1000);
  assert.equal(hook.action, 'checkout_activated');
  assert.equal(hook.granted, true);
  assert.equal(hook.legacyKeysCleared, 2);

  const paidSummary = await getBillingSummary(db, 'legacy-user', paidStart * 1000 + 1000);
  assert.equal(paidSummary.status, 'active');
  assert.equal(paidSummary.legacyGrace, undefined);
  assert.equal(paidSummary.creditsGranted, EEVEE_PLAN.monthlyCredits);

  // Confirm legacy API keys are gone and Claude subscription token survived.
  const remainingSecrets = await db
    .prepare('select name from user_secrets where user_id = ? order by name asc')
    .bind('legacy-user')
    .all<{ name: string }>();
  assert.deepEqual(
    (remainingSecrets.results ?? []).map((r) => r.name),
    ['CLAUDE_CODE_OAUTH_TOKEN'],
  );
});

test('legacy BYOK user is prompted to subscribe after the 14-day grace expires without re-enrolling', async () => {
  const db = createTestD1();
  const kek = Buffer.alloc(32, 9).toString('base64');
  const env = makeEnv(db, { SECRETS_KEK: kek });
  const now = 1_750_000_000_000;

  await setSecret(env, 'expired-legacy', 'GEMINI_API_KEY', 'AIzaSyOldKey');

  // Day 0: grace activates.
  const day0 = await checkHostedEntitlement(db, 'expired-legacy', 3, now);
  assert.equal(day0.allowed, true);
  assert.equal(day0.summary.legacyGrace, true);

  // Day 15: grace expired -> 402 subscription_required, NOT re-enrolled.
  const afterGrace = now + (LEGACY_MIGRATION_GRACE_DAYS + 1) * 86_400_000;
  const day15 = await checkHostedEntitlement(db, 'expired-legacy', 3, afterGrace);
  assert.equal(day15.allowed, false);
  assert.equal(day15.code, 'subscription_required');
  assert.match(day15.message ?? '', /migration period has ended/i);
  assert.equal(day15.summary.active, false);
  assert.equal(day15.summary.legacyGrace, undefined);
});

test('Stripe 2026-12-16.endive checkout.session.completed + invoice.paid + subscription.updated never double-grant (even across UTC midnight)', async () => {
  const db = createTestD1();
  const env = makeEnv(db);

  // Midnight UTC boundary: checkout arrives at 23:59:59 UTC (without period fields),
  // invoice.paid arrives 2s later at 00:00:01 UTC with parent.subscription_details!
  const midnightUtcMs = Date.UTC(2026, 11, 26, 0, 0, 0);
  const checkoutNowMs = midnightUtcMs - 1_000; // 23:59:59 UTC Dec 25
  const invoicePeriodStartSec = Math.floor((midnightUtcMs + 1_000) / 1000); // 00:00:01 UTC Dec 26
  const invoicePeriodEndSec = invoicePeriodStartSec + 30 * 86_400;

  const signAndProcess = async (evt: Record<string, unknown>, atMs: number) => {
    const raw = JSON.stringify(evt);
    const sig = await computeStripeWebhookSignature(raw, env.STRIPE_WEBHOOK_SECRET!, Math.floor(atMs / 1000));
    return processStripeWebhook(env, raw, sig, atMs);
  };

  // 1. checkout.session.completed (real Stripe payload: NO current_period_start / current_period_end)
  const rCheckout = await signAndProcess(
    {
      id: 'evt_endive_checkout',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_live_endive_1',
          customer: 'cus_endive_1',
          subscription: 'sub_endive_1',
          client_reference_id: 'user-endive',
          metadata: { userId: 'user-endive' },
        },
      },
    },
    checkoutNowMs,
  );
  assert.equal(rCheckout.action, 'checkout_activated');
  assert.equal(rCheckout.granted, true);

  // 2. invoice.paid (Stripe 2026-12-16.endive: NO top-level `subscription`; nested under `parent.subscription_details`)
  const rInvoice = await signAndProcess(
    {
      id: 'evt_endive_invoice_1',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_endive_1',
          customer: 'cus_endive_1',
          parent: {
            type: 'subscription_details',
            subscription_details: {
              subscription: 'sub_endive_1',
              metadata: { userId: 'user-endive' },
            },
          },
          lines: {
            data: [
              {
                period: { start: invoicePeriodStartSec, end: invoicePeriodEndSec },
                pricing: { price_details: { price: 'price_eevee_29_usd' } },
              },
            ],
          },
        },
      },
    },
    midnightUtcMs + 2_000,
  );
  assert.equal(rInvoice.action, 'invoice_granted');
  assert.equal(rInvoice.granted, false, 'invoice.paid must NOT double-grant after checkout.session.completed');

  // 3. customer.subscription.updated (Stripe 2026-12-16.endive: period lives on `items.data[0]`, not top-level)
  const rSub = await signAndProcess(
    {
      id: 'evt_endive_sub_1',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_endive_1',
          customer: 'cus_endive_1',
          status: 'active',
          cancel_at_period_end: false,
          items: {
            data: [
              {
                price: { id: 'price_eevee_29_usd' },
                current_period_start: invoicePeriodStartSec,
                current_period_end: invoicePeriodEndSec,
              },
            ],
          },
        },
      },
    },
    midnightUtcMs + 3_000,
  );
  assert.equal(rSub.action, 'subscription_synced');
  assert.equal(rSub.granted, false, 'subscription.updated must NOT double-grant for the same cycle');

  // Total credits granted for period 1 MUST be exactly 10,000 (not 20,000 or 30,000!)
  const summary1 = await getBillingSummary(db, 'user-endive', midnightUtcMs + 10_000);
  assert.equal(summary1.creditsGranted, EEVEE_PLAN.monthlyCredits);
  assert.equal(summary1.currentPeriodStart, invoicePeriodStartSec * 1000);
  assert.equal(summary1.currentPeriodEnd, invoicePeriodEndSec * 1000);

  // 4. Month 2 renewal invoice (30 days later) DOES grant a fresh 10,000 credits.
  const nextPeriodStartSec = invoicePeriodEndSec;
  const nextPeriodEndSec = nextPeriodStartSec + 30 * 86_400;
  const rRenewal = await signAndProcess(
    {
      id: 'evt_endive_invoice_2',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_endive_2',
          customer: 'cus_endive_1',
          parent: {
            type: 'subscription_details',
            subscription_details: {
              subscription: 'sub_endive_1',
              metadata: { userId: 'user-endive' },
            },
          },
          lines: {
            data: [
              {
                period: { start: nextPeriodStartSec, end: nextPeriodEndSec },
                pricing: { price_details: { price: 'price_eevee_29_usd' } },
              },
            ],
          },
        },
      },
    },
    nextPeriodStartSec * 1000 + 1_000,
  );
  assert.equal(rRenewal.granted, true);
  const summary2 = await getBillingSummary(db, 'user-endive', nextPeriodStartSec * 1000 + 5_000);
  assert.equal(summary2.creditsGranted, EEVEE_PLAN.monthlyCredits);
});

test('ops /v1/ops/secret-fingerprints returns deterministic 32-char HMAC fingerprints for pinned secrets', async () => {
  const { FINGERPRINT_MESSAGE, opsRoutes, secretFingerprint } = await import('../src/ops/secrets.js');
  const db = createTestD1();
  const env = makeEnv(db, {
    SECRETS_KEK: 'test-kek-value',
    BETTER_AUTH_SECRET: 'test-auth-secret',
  });
  const res = await opsRoutes.request('/v1/ops/secret-fingerprints', {}, env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = (await res.json()) as { message: string; fingerprints: Record<string, string | null> };
  assert.equal(body.message, FINGERPRINT_MESSAGE);
  assert.equal(body.fingerprints.SECRETS_KEK, await secretFingerprint('test-kek-value'));
  assert.equal(body.fingerprints.BETTER_AUTH_SECRET, await secretFingerprint('test-auth-secret'));
  assert.equal(body.fingerprints.SECRETS_KEK?.length, 32);
});
