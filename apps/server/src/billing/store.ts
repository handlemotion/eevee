/**
 * Eevee SaaS billing store, idempotent grant ledger, idempotent usage metering,
 * atomic bulk Stripe meter flushing, and webhook processor.
 */

import {
  EEVEE_PLAN,
  LEGACY_MIGRATION_GRACE_DAYS,
  computeBillingNoticeLevel,
  computeVoiceCredits,
  type BillingSummary,
  type ManagedMachineSummary,
  type SubscriptionStatus,
  type UsageBreakdown,
  type UsageKind,
} from '@eevee/shared';
import type { Env } from '../env.js';
import { intVar } from '../env.js';
import {
  BillingError,
  createStripeCheckoutSession,
  createStripeCustomer,
  createStripePortalSession,
  isStripeConfigured,
  sendStripeBulkMeterEvents,
  stripeMeterEventName,
  verifyStripeWebhookSignature,
} from './stripe.js';

const ACTIVE_STATUSES = new Set<SubscriptionStatus>(['active', 'trialing']);
const DEFAULT_FLUSH_THRESHOLD_EVENTS = 10;
const DEFAULT_FLUSH_BATCH_SIZE = 100;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const LEGACY_GRACE_MS = LEGACY_MIGRATION_GRACE_DAYS * 24 * 60 * 60 * 1000;

export interface SubscriptionRow {
  userId: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  stripePriceId: string | null;
  planId: string;
  status: SubscriptionStatus;
  currentPeriodStart: number | null;
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface GrantCreditsInput {
  userId: string;
  idempotencyKey: string;
  source: 'subscription_cycle' | 'checkout' | 'manual_adjustment' | 'dev_seed' | 'legacy_grace';
  credits: number;
  periodStart: number;
  periodEnd: number;
  stripeInvoiceId?: string | null;
  stripeCreditGrantId?: string | null;
  now?: number;
}

export interface GrantCreditsResult {
  granted: boolean;
  duplicate: boolean;
  grantId: string;
  creditsGranted: number;
}

export interface RecordUsageInput {
  userId: string;
  idempotencyKey: string;
  kind: UsageKind;
  credits: number;
  rawQuantity?: number;
  model?: string | null;
  meta?: Record<string, unknown>;
  now?: number;
}

export interface RecordUsageResult {
  recorded: boolean;
  duplicate: boolean;
  credits: number;
  idempotencyKey: string;
  pendingCount?: number;
}

export interface BulkFlushBatchOutcome {
  batchId: string;
  userId: string;
  stripeCustomerId: string;
  eventCount: number;
  totalCredits: number;
  status: 'sent' | 'failed';
  mode?: 'aggregate' | 'stream';
  error?: string;
}

export interface BulkFlushResult {
  batchesProcessed: number;
  batchesSent: number;
  batchesFailed: number;
  eventsReported: number;
  creditsReported: number;
  batches: BulkFlushBatchOutcome[];
}

export interface EntitlementCheckResult {
  allowed: boolean;
  code?: 'subscription_required' | 'usage_limit_reached';
  message?: string;
  summary: BillingSummary;
}

export interface WebhookProcessResult {
  ok: boolean;
  eventId: string;
  eventType: string;
  duplicate: boolean;
  action?: string;
  userId?: string;
  granted?: boolean;
  legacyKeysCleared?: number;
  shouldProvisionMachine?: boolean;
  shouldSuspendMachine?: boolean;
}

function normalizeStatus(raw: string | null | undefined): SubscriptionStatus {
  switch (raw) {
    case 'legacy_grace':
    case 'active':
    case 'trialing':
    case 'past_due':
    case 'canceled':
    case 'unpaid':
    case 'incomplete':
      return raw;
    default:
      return 'none';
  }
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export function periodGrantIdempotencyKey(subscriptionId: string, periodStartMs: number): string {
  const utcDay = Math.floor(Math.trunc(periodStartMs) / ONE_DAY_MS);
  return `grant:${subscriptionId}:day:${utcDay}`;
}

export async function getSubscriptionRow(db: D1Database, userId: string): Promise<SubscriptionRow | null> {
  const row = await db
    .prepare(
      `select user_id as userId,
              stripe_customer_id as stripeCustomerId,
              stripe_subscription_id as stripeSubscriptionId,
              stripe_price_id as stripePriceId,
              plan_id as planId,
              status,
              current_period_start as currentPeriodStart,
              current_period_end as currentPeriodEnd,
              cancel_at_period_end as cancelAtPeriodEnd,
              canceled_at as canceledAt,
              created_at as createdAt,
              updated_at as updatedAt
       from billing_subscriptions
       where user_id = ?`,
    )
    .bind(userId)
    .first<{
      userId: string;
      stripeCustomerId: string | null;
      stripeSubscriptionId: string | null;
      stripePriceId: string | null;
      planId: string;
      status: string;
      currentPeriodStart: number | null;
      currentPeriodEnd: number | null;
      cancelAtPeriodEnd: number;
      canceledAt: number | null;
      createdAt: number;
      updatedAt: number;
    }>();

  if (!row) return null;
  return {
    ...row,
    status: normalizeStatus(row.status),
    cancelAtPeriodEnd: row.cancelAtPeriodEnd === 1,
  };
}

export async function findUserIdByStripeCustomerOrSub(
  db: D1Database,
  opts: { customerId?: string | null; subscriptionId?: string | null },
): Promise<string | null> {
  if (opts.subscriptionId) {
    const bySub = await db
      .prepare('select user_id as userId from billing_subscriptions where stripe_subscription_id = ?')
      .bind(opts.subscriptionId)
      .first<{ userId: string }>();
    if (bySub?.userId) return bySub.userId;
  }
  if (opts.customerId) {
    const byCust = await db
      .prepare('select user_id as userId from billing_subscriptions where stripe_customer_id = ?')
      .bind(opts.customerId)
      .first<{ userId: string }>();
    if (byCust?.userId) return byCust.userId;
  }
  return null;
}

export async function upsertSubscription(
  db: D1Database,
  input: {
    userId: string;
    stripeCustomerId?: string | null;
    stripeSubscriptionId?: string | null;
    stripePriceId?: string | null;
    planId?: string;
    status: SubscriptionStatus;
    currentPeriodStart?: number | null;
    currentPeriodEnd?: number | null;
    cancelAtPeriodEnd?: boolean;
    canceledAt?: number | null;
    now?: number;
  },
): Promise<SubscriptionRow> {
  const now = input.now ?? Date.now();
  const existing = await getSubscriptionRow(db, input.userId);
  const next: SubscriptionRow = {
    userId: input.userId,
    stripeCustomerId:
      input.stripeCustomerId !== undefined ? input.stripeCustomerId : (existing?.stripeCustomerId ?? null),
    stripeSubscriptionId:
      input.stripeSubscriptionId !== undefined
        ? input.stripeSubscriptionId
        : (existing?.stripeSubscriptionId ?? null),
    stripePriceId: input.stripePriceId !== undefined ? input.stripePriceId : (existing?.stripePriceId ?? null),
    planId: input.planId ?? existing?.planId ?? EEVEE_PLAN.id,
    status: input.status,
    currentPeriodStart:
      input.currentPeriodStart !== undefined ? input.currentPeriodStart : (existing?.currentPeriodStart ?? null),
    currentPeriodEnd:
      input.currentPeriodEnd !== undefined ? input.currentPeriodEnd : (existing?.currentPeriodEnd ?? null),
    cancelAtPeriodEnd:
      input.cancelAtPeriodEnd !== undefined ? input.cancelAtPeriodEnd : (existing?.cancelAtPeriodEnd ?? false),
    canceledAt: input.canceledAt !== undefined ? input.canceledAt : (existing?.canceledAt ?? null),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  await db
    .prepare(
      `insert into billing_subscriptions (
         user_id, stripe_customer_id, stripe_subscription_id, stripe_price_id,
         plan_id, status, current_period_start, current_period_end,
         cancel_at_period_end, canceled_at, created_at, updated_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(user_id) do update set
         stripe_customer_id = coalesce(excluded.stripe_customer_id, billing_subscriptions.stripe_customer_id),
         stripe_subscription_id = coalesce(excluded.stripe_subscription_id, billing_subscriptions.stripe_subscription_id),
         stripe_price_id = coalesce(excluded.stripe_price_id, billing_subscriptions.stripe_price_id),
         plan_id = excluded.plan_id,
         status = excluded.status,
         current_period_start = excluded.current_period_start,
         current_period_end = excluded.current_period_end,
         cancel_at_period_end = excluded.cancel_at_period_end,
         canceled_at = excluded.canceled_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      next.userId,
      next.stripeCustomerId,
      next.stripeSubscriptionId,
      next.stripePriceId,
      next.planId,
      next.status,
      next.currentPeriodStart,
      next.currentPeriodEnd,
      next.cancelAtPeriodEnd ? 1 : 0,
      next.canceledAt,
      next.createdAt,
      next.updatedAt,
    )
    .run();

  return next;
}

/**
 * Idempotently grants usage credits for a billing period.
 * Repeated calls with the same `idempotencyKey` (or overlapping within 24h for the
 * same subscription cycle across `checkout.session.completed` + `invoice.paid`) are strict no-ops.
 */
export async function grantSubscriptionCredits(
  db: D1Database,
  input: GrantCreditsInput,
): Promise<GrantCreditsResult> {
  const now = input.now ?? Date.now();
  const credits = Math.max(0, Math.trunc(input.credits));
  const grantId = crypto.randomUUID();

  // Cross-midnight guard: if checkout.session.completed ran at 23:59:59 UTC and invoice.paid
  // carries 00:00:01 UTC (or vice versa) for the same subscription, treat as the same cycle.
  const subKeyMatch = /^grant:([^:]+):day:\d+$/.exec(input.idempotencyKey);
  if (subKeyMatch && (input.source === 'checkout' || input.source === 'subscription_cycle')) {
    const subPrefix = `grant:${subKeyMatch[1]}:day:%`;
    const nearby = await db
      .prepare(
        `select id, credits_granted as creditsGranted
         from billing_grants
         where user_id = ?
           and idempotency_key like ?
           and abs(period_start - ?) <= ?
         limit 1`,
      )
      .bind(input.userId, subPrefix, input.periodStart, ONE_DAY_MS)
      .first<{ id: string; creditsGranted: number }>();

    if (nearby) {
      if (input.source === 'subscription_cycle') {
        await db
          .prepare(
            `update billing_grants
             set period_start = ?,
                 period_end = ?,
                 stripe_invoice_id = coalesce(?, stripe_invoice_id)
             where id = ?`,
          )
          .bind(input.periodStart, input.periodEnd, input.stripeInvoiceId ?? null, nearby.id)
          .run();
      }
      return {
        granted: false,
        duplicate: true,
        grantId: nearby.id,
        creditsGranted: nearby.creditsGranted,
      };
    }
  }

  const res = await db
    .prepare(
      `insert or ignore into billing_grants (
         id, user_id, idempotency_key, source, stripe_invoice_id,
         stripe_credit_grant_id, credits_granted, period_start, period_end, created_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      grantId,
      input.userId,
      input.idempotencyKey,
      input.source,
      input.stripeInvoiceId ?? null,
      input.stripeCreditGrantId ?? null,
      credits,
      input.periodStart,
      input.periodEnd,
      now,
    )
    .run();

  const inserted = (res.meta?.changes ?? 0) > 0;
  if (inserted) {
    return {
      granted: true,
      duplicate: false,
      grantId,
      creditsGranted: credits,
    };
  }

  const existing = await db
    .prepare('select id, credits_granted as creditsGranted from billing_grants where idempotency_key = ?')
    .bind(input.idempotencyKey)
    .first<{ id: string; creditsGranted: number }>();

  if (existing && input.source === 'subscription_cycle') {
    await db
      .prepare(
        `update billing_grants
         set period_start = ?,
             period_end = ?,
             stripe_invoice_id = coalesce(?, stripe_invoice_id)
         where id = ?`,
      )
      .bind(input.periodStart, input.periodEnd, input.stripeInvoiceId ?? null, existing.id)
      .run();
  }

  return {
    granted: false,
    duplicate: true,
    grantId: existing?.id ?? grantId,
    creditsGranted: existing?.creditsGranted ?? credits,
  };
}

export async function loadManagedMachineSummary(
  db: D1Database,
  userId: string,
): Promise<ManagedMachineSummary | null> {
  try {
    const row = await db
      .prepare(
        `select provider, app_name as appName, machine_id as machineId, volume_id as volumeId,
                region, status, last_woken_at as lastWokenAt, last_error as lastError
         from user_machines
         where user_id = ?`,
      )
      .bind(userId)
      .first<{
        provider: string;
        appName: string;
        machineId: string;
        volumeId: string | null;
        region: string;
        status: string;
        lastWokenAt: number | null;
        lastError: string | null;
      }>();

    if (!row) {
      return {
        provisioned: false,
        provider: 'fly',
        status: 'unprovisioned',
      };
    }

    const validStatus =
      row.status === 'provisioning' ||
      row.status === 'ready' ||
      row.status === 'stopped' ||
      row.status === 'suspended' ||
      row.status === 'error'
        ? row.status
        : 'ready';

    return {
      provisioned: Boolean(row.machineId),
      provider: 'fly',
      appName: row.appName,
      machineId: row.machineId,
      ...(row.volumeId ? { volumeId: row.volumeId } : {}),
      region: row.region,
      status: validStatus,
      lastWokenAt: row.lastWokenAt,
      lastError: row.lastError,
    };
  } catch {
    return null;
  }
}

/**
 * Detects pre-SaaS BYOK credentials saved by an existing user so they receive a
 * smooth migration grace period rather than an instant cutoff.
 */
export async function listLegacyByokSecretNames(db: D1Database, userId: string): Promise<string[]> {
  try {
    const res = await db
      .prepare(
        `select name
         from user_secrets
         where user_id = ?
           and name in ('GEMINI_API_KEY', 'OPENAI_API_KEY', 'CHATGPT_OAUTH')
         order by name asc`,
      )
      .bind(userId)
      .all<{ name: string }>();
    return (res.results ?? []).map((r) => r.name);
  } catch {
    return [];
  }
}

/**
 * Removes legacy BYOK API keys & manual Fly credentials once a user migrates onto
 * the hosted Eevee plan. Subscription tokens (Claude Code, Codex, Antigravity) and
 * integration secrets (1Password, LG TV) are preserved.
 */
export async function clearLegacyUserSecrets(db: D1Database, userId: string): Promise<number> {
  try {
    const res = await db
      .prepare(
        `delete from user_secrets
         where user_id = ?
           and name in (
             'GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
             'CHATGPT_OAUTH', 'BOAT_OAUTH', 'BOAT_SNAPSHOT',
             'FLY_API_TOKEN', 'FLY_APP_NAME', 'FLY_MACHINE_ID'
           )`,
      )
      .bind(userId)
      .run();
    return res.meta?.changes ?? 0;
  } catch {
    return 0;
  }
}

/**
 * True when an existing user with saved BYOK secrets is currently inside their
 * 14-day migration grace period. Used only as a safe fallback if server keys are
 * not yet populated during staged rollout.
 */
export async function isUserInLegacyGrace(
  db: D1Database,
  userId: string,
  now = Date.now(),
): Promise<boolean> {
  const sub = await getSubscriptionRow(db, userId);
  if (sub) {
    return sub.status === 'legacy_grace' && sub.currentPeriodEnd !== null && sub.currentPeriodEnd > now;
  }
  const legacyKeys = await listLegacyByokSecretNames(db, userId);
  return legacyKeys.length > 0;
}

async function ensureLegacyGraceIfEligible(
  db: D1Database,
  userId: string,
  existing: SubscriptionRow | null,
  now: number,
): Promise<{ sub: SubscriptionRow | null; legacyKeys: string[] }> {
  // Already on a paid, past-due, canceled, or already-enrolled grace subscription.
  if (existing && (existing.status !== 'none' || existing.stripeSubscriptionId || existing.canceledAt)) {
    const legacyKeys =
      existing.status === 'legacy_grace' ? await listLegacyByokSecretNames(db, userId) : [];
    return { sub: existing, legacyKeys };
  }

  const legacyKeys = await listLegacyByokSecretNames(db, userId);
  if (legacyKeys.length === 0) {
    return { sub: existing, legacyKeys: [] };
  }

  const periodStart = now;
  const periodEnd = now + LEGACY_GRACE_MS;

  if (!existing) {
    await db
      .prepare(
        `insert or ignore into billing_subscriptions (
           user_id, stripe_customer_id, stripe_subscription_id, stripe_price_id,
           plan_id, status, current_period_start, current_period_end,
           cancel_at_period_end, canceled_at, created_at, updated_at
         ) values (?, null, null, null, ?, 'legacy_grace', ?, ?, 1, null, ?, ?)`,
      )
      .bind(userId, EEVEE_PLAN.id, periodStart, periodEnd, now, now)
      .run();
  } else {
    await db
      .prepare(
        `update billing_subscriptions
         set status = 'legacy_grace',
             current_period_start = ?,
             current_period_end = ?,
             cancel_at_period_end = 1,
             updated_at = ?
         where user_id = ? and status = 'none'`,
      )
      .bind(periodStart, periodEnd, now, userId)
      .run();
  }

  const enrolled = await getSubscriptionRow(db, userId);
  if (
    enrolled &&
    enrolled.status === 'legacy_grace' &&
    enrolled.currentPeriodStart !== null &&
    enrolled.currentPeriodEnd !== null
  ) {
    await grantSubscriptionCredits(db, {
      userId,
      idempotencyKey: `grant:legacy_grace:${userId}`,
      source: 'legacy_grace',
      credits: EEVEE_PLAN.monthlyCredits,
      periodStart: enrolled.currentPeriodStart,
      periodEnd: enrolled.currentPeriodEnd,
      now,
    });
  }

  return { sub: enrolled, legacyKeys };
}

export async function getBillingSummary(
  db: D1Database,
  userId: string,
  now = Date.now(),
): Promise<BillingSummary> {
  const [initialSub, machine] = await Promise.all([
    getSubscriptionRow(db, userId),
    loadManagedMachineSummary(db, userId),
  ]);
  const { sub, legacyKeys } = await ensureLegacyGraceIfEligible(db, userId, initialSub, now);

  const status: SubscriptionStatus = sub?.status ?? 'none';
  const periodStart = sub?.currentPeriodStart ?? null;
  const periodEnd = sub?.currentPeriodEnd ?? null;
  const withinPeriod = periodEnd === null ? true : periodEnd > now;
  const legacyGraceActive = status === 'legacy_grace' && periodEnd !== null && periodEnd > now;
  const active = (ACTIVE_STATUSES.has(status) && withinPeriod) || legacyGraceActive;

  let creditsGranted = 0;
  let creditsUsed = 0;
  const breakdown: UsageBreakdown = {
    chat: 0,
    voice: 0,
    dictation: 0,
    fly_task: 0,
    proactive: 0,
  };

  if (periodStart !== null && periodEnd !== null) {
    const [grantAgg, usageRows] = await Promise.all([
      db
        .prepare(
          `select coalesce(sum(credits_granted), 0) as total
           from billing_grants
           where user_id = ?
             and period_end > ?
             and period_start <= ?
             and (? = 'legacy_grace' or source != 'legacy_grace')`,
        )
        .bind(userId, periodStart, periodEnd, status)
        .first<{ total: number }>(),
      db
        .prepare(
          `select kind, coalesce(sum(credits), 0) as total
           from usage_events
           where user_id = ? and period_start = ? and period_end = ?
           group by kind`,
        )
        .bind(userId, periodStart, periodEnd)
        .all<{ kind: string; total: number }>(),
    ]);

    creditsGranted = Math.max(0, Number(grantAgg?.total ?? 0) || 0);
    for (const row of usageRows.results ?? []) {
      const val = Math.max(0, Number(row.total ?? 0) || 0);
      creditsUsed += val;
      if (row.kind in breakdown) {
        breakdown[row.kind as UsageKind] = val;
      }
    }
  }

  const creditsRemaining = Math.max(0, creditsGranted - creditsUsed);
  const usagePercent =
    creditsGranted > 0 ? Math.min(100, Math.round((creditsUsed / creditsGranted) * 100)) : 0;
  const noticeLevel = computeBillingNoticeLevel({
    status,
    active,
    cancelAtPeriodEnd: Boolean(sub?.cancelAtPeriodEnd),
    currentPeriodEnd: periodEnd,
    creditsGranted,
    creditsUsed,
    now,
  });

  return {
    planId: sub?.planId ?? EEVEE_PLAN.id,
    planName: EEVEE_PLAN.name,
    priceUsdCents: EEVEE_PLAN.priceUsdCents,
    currency: EEVEE_PLAN.currency,
    interval: EEVEE_PLAN.interval,
    status,
    active,
    canUseHosted: active && creditsRemaining > 0,
    hasCustomer: Boolean(sub?.stripeCustomerId),
    cancelAtPeriodEnd: Boolean(sub?.cancelAtPeriodEnd),
    currentPeriodStart: periodStart,
    currentPeriodEnd: periodEnd,
    canceledAt: sub?.canceledAt ?? null,
    creditsGranted,
    creditsUsed,
    creditsRemaining,
    usagePercent,
    breakdown,
    noticeLevel,
    ...(legacyGraceActive ? { legacyGrace: true } : {}),
    ...(legacyKeys.length > 0 ? { legacyKeysPresent: legacyKeys } : {}),
    ...(status === 'legacy_grace' ? { graceEndsAt: periodEnd } : {}),
    ...(machine ? { machine } : {}),
  };
}

/**
 * Checks whether a user can execute a hosted Eevee action (chat, voice, dictation, Fly task).
 * Strict single-plan enforcement: no free tier (existing pre-SaaS BYOK users receive a
 * 14-day migration grace window so they are never cut off abruptly).
 */
export async function checkHostedEntitlement(
  db: D1Database,
  userId: string,
  requiredCredits = 1,
  now = Date.now(),
): Promise<EntitlementCheckResult> {
  const summary = await getBillingSummary(db, userId, now);
  if (!summary.active) {
    const msg =
      summary.status === 'past_due'
        ? 'Your Eevee payment is past due. Update your billing details in Settings to continue.'
        : summary.status === 'legacy_grace'
          ? 'Your API-key migration period has ended. Subscribe to Eevee ($29/mo) in Settings to continue — your old API keys will be removed automatically.'
          : 'An active Eevee plan ($29/mo) is required for hosted chat, voice, and Eevee’s Machine.';
    return {
      allowed: false,
      code: 'subscription_required',
      message: msg,
      summary,
    };
  }
  if (summary.creditsRemaining < requiredCredits) {
    const resetDate = summary.currentPeriodEnd
      ? new Date(summary.currentPeriodEnd).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
      : null;
    return {
      allowed: false,
      code: 'usage_limit_reached',
      message: summary.legacyGrace
        ? 'You’ve used your migration allowance. Subscribe to Eevee ($29/mo) in Settings to continue.'
        : resetDate
          ? `You’ve reached your monthly Eevee allowance. It resets on ${resetDate}.`
          : 'You’ve reached your monthly Eevee allowance for this billing period.',
      summary,
    };
  }
  return { allowed: true, summary };
}

export async function assertHostedEntitlement(
  db: D1Database,
  userId: string,
  requiredCredits = 1,
  now = Date.now(),
): Promise<BillingSummary> {
  const check = await checkHostedEntitlement(db, userId, requiredCredits, now);
  if (!check.allowed) {
    throw new BillingError(
      check.code ?? 'subscription_required',
      check.message ?? 'Active Eevee subscription required.',
      402,
      { billing: check.summary },
    );
  }
  return check.summary;
}

/**
 * Records a billable usage event idempotently via `UNIQUE(idempotency_key)`.
 * Duplicate retries return `{ recorded: false, duplicate: true }` and never double-count.
 */
export async function recordUsageEvent(
  db: D1Database,
  input: RecordUsageInput,
): Promise<RecordUsageResult> {
  const now = input.now ?? Date.now();
  const credits = Math.max(0, Math.trunc(input.credits));
  if (credits === 0) {
    return { recorded: false, duplicate: false, credits: 0, idempotencyKey: input.idempotencyKey };
  }

  const sub = await getSubscriptionRow(db, input.userId);
  const periodStart = sub?.currentPeriodStart ?? now;
  const periodEnd = sub?.currentPeriodEnd ?? now + THIRTY_DAYS_MS;
  const stripeStatus = sub?.stripeCustomerId ? 'pending' : 'skipped';

  const id = crypto.randomUUID();
  const res = await db
    .prepare(
      `insert or ignore into usage_events (
         id, user_id, idempotency_key, kind, credits, raw_quantity, model, meta_json,
         period_start, period_end, stripe_status, created_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.userId,
      input.idempotencyKey,
      input.kind,
      credits,
      input.rawQuantity ?? 0,
      input.model ?? null,
      input.meta ? JSON.stringify(input.meta) : null,
      periodStart,
      periodEnd,
      stripeStatus,
      now,
    )
    .run();

  const recorded = (res.meta?.changes ?? 0) > 0;
  if (!recorded) {
    return {
      recorded: false,
      duplicate: true,
      credits,
      idempotencyKey: input.idempotencyKey,
    };
  }

  let pendingCount = 0;
  if (stripeStatus === 'pending') {
    const row = await db
      .prepare("select count(*) as c from usage_events where user_id = ? and stripe_status = 'pending'")
      .bind(input.userId)
      .first<{ c: number }>()
      .catch(() => ({ c: 0 }));
    pendingCount = Number(row?.c ?? 0) || 0;
  }

  return {
    recorded: true,
    duplicate: false,
    credits,
    idempotencyKey: input.idempotencyKey,
    pendingCount,
  };
}

/**
 * Triggers a background bulk Stripe flush when pending events reach the configured threshold.
 */
export function maybeScheduleBulkFlush(
  env: Env,
  userId: string,
  pendingCount: number | undefined,
  waitUntil?: (p: Promise<unknown>) => void,
): void {
  if (!isStripeConfigured(env)) return;
  const threshold = intVar(env.STRIPE_METER_FLUSH_THRESHOLD, DEFAULT_FLUSH_THRESHOLD_EVENTS);
  if ((pendingCount ?? 0) < threshold) return;
  const promise = flushPendingUsageToStripe(env, { userId }).catch((err) => {
    console.error('[billing] background meter flush failed:', err instanceof Error ? err.message : String(err));
  });
  if (waitUntil) {
    waitUntil(promise);
  } else {
    void promise;
  }
}

/**
 * Atomically claims pending `usage_events` per customer into `billing_meter_batches`
 * and reports them in bulk to Stripe with deterministic idempotency keys.
 *
 * Also retries any previously failed batches using their original `batch.id` as the
 * Stripe `identifier` + `Idempotency-Key` so retries never create duplicate charges.
 */
export async function flushPendingUsageToStripe(
  env: Env,
  opts: {
    userId?: string;
    batchSize?: number;
    now?: number;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<BulkFlushResult> {
  if (!isStripeConfigured(env)) {
    return {
      batchesProcessed: 0,
      batchesSent: 0,
      batchesFailed: 0,
      eventsReported: 0,
      creditsReported: 0,
      batches: [],
    };
  }

  const now = opts.now ?? Date.now();
  const batchSize = Math.min(100, Math.max(1, opts.batchSize ?? DEFAULT_FLUSH_BATCH_SIZE));
  const eventName = stripeMeterEventName(env);
  const outcomes: BulkFlushBatchOutcome[] = [];

  // 1. Retry previously failed batches first (preserving their original batchId for idempotency).
  const failedQuery = opts.userId
    ? env.DB.prepare(
        `select id, user_id as userId, stripe_customer_id as stripeCustomerId,
                meter_event_name as meterEventName, event_count as eventCount, total_credits as totalCredits
         from billing_meter_batches
         where status = 'failed' and attempts < 5 and user_id = ?
         order by created_at asc
         limit 20`,
      ).bind(opts.userId)
    : env.DB.prepare(
        `select id, user_id as userId, stripe_customer_id as stripeCustomerId,
                meter_event_name as meterEventName, event_count as eventCount, total_credits as totalCredits
         from billing_meter_batches
         where status = 'failed' and attempts < 5
         order by created_at asc
         limit 20`,
      );

  const failedBatches = (
    await failedQuery.all<{
      id: string;
      userId: string;
      stripeCustomerId: string;
      meterEventName: string;
      eventCount: number;
      totalCredits: number;
    }>()
  ).results ?? [];

  for (const fb of failedBatches) {
    const itemsRes = await env.DB.prepare(
      `select idempotency_key as idempotencyKey, credits, created_at as createdAt
       from usage_events
       where stripe_batch_id = ?`,
    )
      .bind(fb.id)
      .all<{ idempotencyKey: string; credits: number; createdAt: number }>();

    const items = (itemsRes.results ?? []).map((it) => ({
      idempotencyKey: it.idempotencyKey,
      stripeCustomerId: fb.stripeCustomerId,
      credits: it.credits,
      timestampSeconds: Math.floor(it.createdAt / 1000),
    }));

    try {
      const sent = await sendStripeBulkMeterEvents(
        env,
        {
          batchId: fb.id,
          eventName: fb.meterEventName,
          stripeCustomerId: fb.stripeCustomerId,
          totalCredits: fb.totalCredits,
          timestampSeconds: Math.floor(now / 1000),
          items,
        },
        opts.fetchImpl,
      );

      await env.DB.batch([
        env.DB.prepare(
          `update billing_meter_batches
           set status = 'sent', attempts = attempts + 1, stripe_response_json = ?, error = null, sent_at = ?
           where id = ?`,
        ).bind(JSON.stringify(sent.raw).slice(0, 4000), now, fb.id),
        env.DB.prepare(
          `update usage_events
           set stripe_status = 'reported', stripe_event_identifier = ?, reported_at = ?
           where stripe_batch_id = ?`,
        ).bind(sent.identifier, now, fb.id),
      ]);

      outcomes.push({
        batchId: fb.id,
        userId: fb.userId,
        stripeCustomerId: fb.stripeCustomerId,
        eventCount: fb.eventCount,
        totalCredits: fb.totalCredits,
        status: 'sent',
        mode: sent.mode,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await env.DB.prepare(
        `update billing_meter_batches
         set status = 'failed', attempts = attempts + 1, error = ?
         where id = ?`,
      )
        .bind(message.slice(0, 500), fb.id)
        .run();

      outcomes.push({
        batchId: fb.id,
        userId: fb.userId,
        stripeCustomerId: fb.stripeCustomerId,
        eventCount: fb.eventCount,
        totalCredits: fb.totalCredits,
        status: 'failed',
        error: message,
      });
    }
  }

  // 2. Claim new pending usage events per customer and report in bulk.
  const pendingUsersQuery = opts.userId
    ? env.DB.prepare(
        `select distinct u.user_id as userId, s.stripe_customer_id as stripeCustomerId
         from usage_events u
         join billing_subscriptions s on s.user_id = u.user_id
         where u.stripe_status = 'pending' and s.stripe_customer_id is not null and u.user_id = ?
         limit 50`,
      ).bind(opts.userId)
    : env.DB.prepare(
        `select distinct u.user_id as userId, s.stripe_customer_id as stripeCustomerId
         from usage_events u
         join billing_subscriptions s on s.user_id = u.user_id
         where u.stripe_status = 'pending' and s.stripe_customer_id is not null
         limit 50`,
      );

  const pendingUsers = (
    await pendingUsersQuery.all<{ userId: string; stripeCustomerId: string }>()
  ).results ?? [];

  for (const target of pendingUsers) {
    const candidateRows = (
      await env.DB.prepare(
        `select id, idempotency_key as idempotencyKey, credits, created_at as createdAt
         from usage_events
         where user_id = ? and stripe_status = 'pending'
         order by created_at asc
         limit ?`,
      )
        .bind(target.userId, batchSize)
        .all<{ id: string; idempotencyKey: string; credits: number; createdAt: number }>()
    ).results ?? [];

    if (candidateRows.length === 0) continue;

    const batchId = `eevee_batch_${crypto.randomUUID().replace(/-/g, '')}`;
    const claimStmts = candidateRows.map((row) =>
      env.DB.prepare(
        `update usage_events
         set stripe_status = 'reporting', stripe_batch_id = ?
         where id = ? and stripe_status = 'pending'`,
      ).bind(batchId, row.id),
    );

    await env.DB.batch(claimStmts);

    // Re-read the exact rows claimed by this batchId (concurrent-flush safe).
    const claimedRows = (
      await env.DB.prepare(
        `select id, idempotency_key as idempotencyKey, credits, created_at as createdAt
         from usage_events
         where stripe_batch_id = ? and stripe_status = 'reporting'
         order by created_at asc`,
      )
        .bind(batchId)
        .all<{ id: string; idempotencyKey: string; credits: number; createdAt: number }>()
    ).results ?? [];

    if (claimedRows.length === 0) continue;

    const totalCredits = claimedRows.reduce((acc, r) => acc + r.credits, 0);
    await env.DB.prepare(
      `insert into billing_meter_batches (
         id, user_id, stripe_customer_id, meter_event_name, event_count, total_credits,
         status, attempts, created_at
       ) values (?, ?, ?, ?, ?, ?, 'pending', 0, ?)`,
    )
      .bind(batchId, target.userId, target.stripeCustomerId, eventName, claimedRows.length, totalCredits, now)
      .run();

    try {
      const sent = await sendStripeBulkMeterEvents(
        env,
        {
          batchId,
          eventName,
          stripeCustomerId: target.stripeCustomerId,
          totalCredits,
          timestampSeconds: Math.floor(now / 1000),
          items: claimedRows.map((r) => ({
            idempotencyKey: r.idempotencyKey,
            stripeCustomerId: target.stripeCustomerId,
            credits: r.credits,
            timestampSeconds: Math.floor(r.createdAt / 1000),
          })),
        },
        opts.fetchImpl,
      );

      await env.DB.batch([
        env.DB.prepare(
          `update billing_meter_batches
           set status = 'sent', attempts = attempts + 1, stripe_response_json = ?, sent_at = ?
           where id = ?`,
        ).bind(JSON.stringify(sent.raw).slice(0, 4000), now, batchId),
        env.DB.prepare(
          `update usage_events
           set stripe_status = 'reported', stripe_event_identifier = ?, reported_at = ?
           where stripe_batch_id = ?`,
        ).bind(sent.identifier, now, batchId),
      ]);

      outcomes.push({
        batchId,
        userId: target.userId,
        stripeCustomerId: target.stripeCustomerId,
        eventCount: claimedRows.length,
        totalCredits,
        status: 'sent',
        mode: sent.mode,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await env.DB.prepare(
        `update billing_meter_batches
         set status = 'failed', attempts = attempts + 1, error = ?
         where id = ?`,
      )
        .bind(message.slice(0, 500), batchId)
        .run();

      outcomes.push({
        batchId,
        userId: target.userId,
        stripeCustomerId: target.stripeCustomerId,
        eventCount: claimedRows.length,
        totalCredits,
        status: 'failed',
        error: message,
      });
    }
  }

  let batchesSent = 0;
  let batchesFailed = 0;
  let eventsReported = 0;
  let creditsReported = 0;
  for (const o of outcomes) {
    if (o.status === 'sent') {
      batchesSent += 1;
      eventsReported += o.eventCount;
      creditsReported += o.totalCredits;
    } else {
      batchesFailed += 1;
    }
  }

  return {
    batchesProcessed: outcomes.length,
    batchesSent,
    batchesFailed,
    eventsReported,
    creditsReported,
    batches: outcomes,
  };
}

/**
 * Starts a Stripe Checkout session for the single $29/mo USD Eevee plan.
 * Strictly enforces one active plan per user.
 */
export async function startSubscriptionCheckout(
  env: Env,
  input: {
    userId: string;
    email: string;
    name?: string;
    successUrl: string;
    cancelUrl: string;
    now?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<{ url: string; sessionId: string; customerId: string }> {
  const now = input.now ?? Date.now();
  const existing = await getSubscriptionRow(env.DB, input.userId);
  if (
    existing &&
    ACTIVE_STATUSES.has(existing.status) &&
    (!existing.currentPeriodEnd || existing.currentPeriodEnd > now)
  ) {
    throw new BillingError(
      'already_subscribed',
      'You already have an active Eevee plan. Open billing portal to manage it.',
      409,
    );
  }

  let customerId = existing?.stripeCustomerId ?? null;
  if (!customerId) {
    const created = await createStripeCustomer(
      env,
      { userId: input.userId, email: input.email, ...(input.name ? { name: input.name } : {}) },
      input.fetchImpl,
    );
    customerId = created.id;
    await upsertSubscription(env.DB, {
      userId: input.userId,
      stripeCustomerId: customerId,
      status: existing?.status ?? 'none',
    });
  }

  const session = await createStripeCheckoutSession(
    env,
    {
      customerId,
      userId: input.userId,
      successUrl: input.successUrl,
      cancelUrl: input.cancelUrl,
    },
    input.fetchImpl,
  );

  return { url: session.url, sessionId: session.id, customerId };
}

export async function startBillingPortal(
  env: Env,
  input: { userId: string; returnUrl: string; fetchImpl?: typeof fetch },
): Promise<{ url: string }> {
  const existing = await getSubscriptionRow(env.DB, input.userId);
  if (!existing?.stripeCustomerId) {
    throw new BillingError('no_billing_customer', 'Subscribe to Eevee first to manage billing.', 400);
  }
  const session = await createStripePortalSession(
    env,
    { customerId: existing.stripeCustomerId, returnUrl: input.returnUrl },
    input.fetchImpl,
  );
  return { url: session.url };
}

/**
 * Records start of a voice session and charges the minimum 1-minute base idempotently.
 */
export async function recordVoiceSessionStart(
  env: Env,
  input: {
    interactionId: string;
    userId: string;
    provider: 'gemini' | 'openai';
    model: string;
    now?: number;
    waitUntil?: (p: Promise<unknown>) => void;
  },
): Promise<RecordUsageResult> {
  const now = input.now ?? Date.now();
  await env.DB.prepare(
    `insert or ignore into voice_sessions (
       interaction_id, user_id, provider, model, started_at, billed_minutes
     ) values (?, ?, ?, ?, ?, 1)`,
  )
    .bind(input.interactionId, input.userId, input.provider, input.model, now)
    .run();

  const baseCredits = computeVoiceCredits(input.provider, 1);
  const usage = await recordUsageEvent(env.DB, {
    userId: input.userId,
    idempotencyKey: `voice:${input.interactionId}:start`,
    kind: 'voice',
    credits: baseCredits,
    rawQuantity: 60,
    model: input.model,
    meta: { interactionId: input.interactionId, provider: input.provider, phase: 'start', minutes: 1 },
    now,
  });
  maybeScheduleBulkFlush(env, input.userId, usage.pendingCount, input.waitUntil);
  return usage;
}

/**
 * Settles additional minutes for a completed voice session idempotently.
 * Safe to invoke repeatedly from `/revoke` or `/end`.
 */
export async function settleVoiceSessionUsage(
  env: Env,
  input: {
    interactionId: string;
    userId: string;
    durationSeconds?: number;
    now?: number;
    waitUntil?: (p: Promise<unknown>) => void;
  },
): Promise<{ settled: boolean; totalMinutes: number; additionalCredits: number; duplicate: boolean }> {
  const now = input.now ?? Date.now();
  const row = await env.DB.prepare(
    `select provider, model, started_at as startedAt, ended_at as endedAt, billed_minutes as billedMinutes
     from voice_sessions
     where interaction_id = ? and user_id = ?`,
  )
    .bind(input.interactionId, input.userId)
    .first<{
      provider: string;
      model: string;
      startedAt: number;
      endedAt: number | null;
      billedMinutes: number;
    }>();

  if (!row) {
    return { settled: false, totalMinutes: 0, additionalCredits: 0, duplicate: false };
  }

  const elapsedSeconds = Math.max(1, Math.round((now - row.startedAt) / 1000));
  const effectiveSeconds =
    typeof input.durationSeconds === 'number' && Number.isFinite(input.durationSeconds) && input.durationSeconds > 0
      ? Math.min(Math.max(Math.round(input.durationSeconds), 1), elapsedSeconds + 60)
      : elapsedSeconds;
  const totalMinutes = Math.max(1, Math.ceil(effectiveSeconds / 60));

  await env.DB.prepare(
    `update voice_sessions
     set ended_at = coalesce(ended_at, ?), billed_minutes = max(billed_minutes, ?)
     where interaction_id = ? and user_id = ?`,
  )
    .bind(now, totalMinutes, input.interactionId, input.userId)
    .run();

  if (totalMinutes <= 1) {
    return { settled: true, totalMinutes: 1, additionalCredits: 0, duplicate: false };
  }

  const provider: 'gemini' | 'openai' = row.provider === 'openai' ? 'openai' : 'gemini';
  const extraMinutes = totalMinutes - 1;
  const extraCredits = computeVoiceCredits(provider, extraMinutes);
  const usage = await recordUsageEvent(env.DB, {
    userId: input.userId,
    idempotencyKey: `voice:${input.interactionId}:overage`,
    kind: 'voice',
    credits: extraCredits,
    rawQuantity: extraMinutes * 60,
    model: row.model,
    meta: {
      interactionId: input.interactionId,
      provider,
      phase: 'overage',
      extraMinutes,
      totalMinutes,
    },
    now,
  });
  maybeScheduleBulkFlush(env, input.userId, usage.pendingCount, input.waitUntil);

  return {
    settled: usage.recorded,
    totalMinutes,
    additionalCredits: usage.recorded ? extraCredits : 0,
    duplicate: usage.duplicate,
  };
}

function toEpochMs(secondsOrMs: unknown): number | null {
  if (typeof secondsOrMs !== 'number' || !Number.isFinite(secondsOrMs) || secondsOrMs <= 0) return null;
  // Stripe sends Unix seconds (< 1e12); convert to epoch ms.
  return secondsOrMs < 1_000_000_000_000 ? Math.trunc(secondsOrMs * 1000) : Math.trunc(secondsOrMs);
}

/**
 * Verifies and idempotently processes Stripe webhook events:
 * - `checkout.session.completed`
 * - `invoice.paid` / `invoice.payment_succeeded`
 * - `customer.subscription.created` / `customer.subscription.updated`
 * - `customer.subscription.deleted`
 * - `invoice.payment_failed`
 */
export async function processStripeWebhook(
  env: Env,
  rawBody: string,
  signatureHeader: string | null | undefined,
  now = Date.now(),
): Promise<WebhookProcessResult> {
  const secret = env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret) {
    throw new BillingError('webhook_not_configured', 'STRIPE_WEBHOOK_SECRET is not configured.', 503);
  }
  const verified = await verifyStripeWebhookSignature(rawBody, signatureHeader, secret, Math.floor(now / 1000));
  if (!verified) {
    throw new BillingError('invalid_signature', 'Invalid Stripe webhook signature.', 400);
  }

  let event: {
    id?: string;
    type?: string;
    data?: { object?: Record<string, unknown> };
  };
  try {
    event = JSON.parse(rawBody) as typeof event;
  } catch {
    throw new BillingError('invalid_payload', 'Webhook body is not valid JSON.', 400);
  }

  const eventId = typeof event.id === 'string' && event.id.trim() ? event.id.trim() : '';
  const eventType = typeof event.type === 'string' && event.type.trim() ? event.type.trim() : '';
  const obj = event.data?.object ?? {};
  if (!eventId || !eventType) {
    throw new BillingError('invalid_payload', 'Stripe webhook missing id or type.', 400);
  }

  // Idempotent event gate: if already processed, return immediately with duplicate: true.
  const insertEvent = await env.DB.prepare(
    'insert or ignore into stripe_webhook_events (event_id, event_type, processed_at) values (?, ?, ?)',
  )
    .bind(eventId, eventType, now)
    .run();
  if ((insertEvent.meta?.changes ?? 0) === 0) {
    return { ok: true, eventId, eventType, duplicate: true };
  }

  const asRecord = (v: unknown): Record<string, unknown> | null =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  const asId = (v: unknown): string | null => {
    if (typeof v === 'string' && v.trim()) return v.trim();
    const rec = asRecord(v);
    return rec && typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : null;
  };

  const metadata = asRecord(obj.metadata) ?? {};
  const customerId = asId(obj.customer);
  const parentSubDetails = asRecord(asRecord(obj.parent)?.subscription_details);
  const legacySubDetails = asRecord(obj.subscription_details);
  const linesData = Array.isArray(asRecord(obj.lines)?.data)
    ? ((asRecord(obj.lines)!.data as unknown[]).map(asRecord).filter(Boolean) as Record<string, unknown>[])
    : [];
  const firstLine = linesData[0] ?? null;
  const firstLineSubId = asId(asRecord(asRecord(firstLine?.parent)?.subscription_item_details)?.subscription);

  // Stripe API 2026-12-16.endive places invoice subscription ID under `parent.subscription_details.subscription`
  // (and line items under `parent.subscription_item_details.subscription`), while older API versions set `obj.subscription`.
  const subscriptionId = eventType.startsWith('customer.subscription.')
    ? asId(obj.id)
    : (asId(obj.subscription) ?? asId(parentSubDetails?.subscription) ?? firstLineSubId);

  const parentSubMeta = asRecord(parentSubDetails?.metadata);
  const legacySubMeta = asRecord(legacySubDetails?.metadata);
  const userId: string | null =
    (typeof metadata.userId === 'string' && metadata.userId.trim()) ||
    (typeof obj.client_reference_id === 'string' && obj.client_reference_id.trim()) ||
    (typeof parentSubMeta?.userId === 'string' && parentSubMeta.userId.trim()) ||
    (typeof legacySubMeta?.userId === 'string' && legacySubMeta.userId.trim()) ||
    (await findUserIdByStripeCustomerOrSub(env.DB, { customerId, subscriptionId }));

  if (!userId) {
    return { ok: true, eventId, eventType, duplicate: false, action: 'ignored_unknown_user' };
  }

  if (eventType === 'checkout.session.completed') {
    const existingSub = await getSubscriptionRow(env.DB, userId);
    const sameSubExistingPeriod =
      existingSub &&
      subscriptionId &&
      existingSub.stripeSubscriptionId === subscriptionId &&
      existingSub.currentPeriodStart !== null &&
      existingSub.currentPeriodEnd !== null;
    const periodStart =
      toEpochMs(obj.current_period_start) ??
      (sameSubExistingPeriod ? existingSub.currentPeriodStart! : now);
    const periodEnd =
      toEpochMs(obj.current_period_end) ??
      (sameSubExistingPeriod ? existingSub.currentPeriodEnd! : periodStart + THIRTY_DAYS_MS);
    const subKey = subscriptionId || `checkout_${String(obj.id ?? eventId)}`;

    await upsertSubscription(env.DB, {
      userId,
      stripeCustomerId: customerId,
      stripeSubscriptionId: subscriptionId,
      stripePriceId: existingSub?.stripePriceId ?? env.STRIPE_PRICE_ID?.trim() ?? null,
      status: 'active',
      currentPeriodStart: periodStart,
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      now,
    });

    const [grant, legacyKeysCleared] = await Promise.all([
      grantSubscriptionCredits(env.DB, {
        userId,
        idempotencyKey: periodGrantIdempotencyKey(subKey, periodStart),
        source: 'checkout',
        credits: EEVEE_PLAN.monthlyCredits,
        periodStart,
        periodEnd,
        now,
      }),
      clearLegacyUserSecrets(env.DB, userId),
    ]);

    return {
      ok: true,
      eventId,
      eventType,
      duplicate: false,
      action: 'checkout_activated',
      userId,
      granted: grant.granted,
      legacyKeysCleared,
      shouldProvisionMachine: true,
    };
  }

  if (eventType === 'invoice.paid' || eventType === 'invoice.payment_succeeded') {
    const linePeriod = asRecord(firstLine?.period);
    const periodStart =
      toEpochMs(linePeriod?.start) ?? toEpochMs(obj.period_start) ?? now;
    const periodEnd =
      toEpochMs(linePeriod?.end) ?? toEpochMs(obj.period_end) ?? periodStart + THIRTY_DAYS_MS;
    const priceId =
      asId(asRecord(asRecord(firstLine?.pricing)?.price_details)?.price) ??
      asId(firstLine?.price) ??
      env.STRIPE_PRICE_ID?.trim() ??
      null;
    const invoiceId = asId(obj.id);
    const subKey = subscriptionId || invoiceId || eventId;

    await upsertSubscription(env.DB, {
      userId,
      stripeCustomerId: customerId,
      stripeSubscriptionId: subscriptionId,
      stripePriceId: priceId,
      status: 'active',
      currentPeriodStart: periodStart,
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd: false,
      now,
    });

    const [grant, legacyKeysCleared] = await Promise.all([
      grantSubscriptionCredits(env.DB, {
        userId,
        idempotencyKey: periodGrantIdempotencyKey(subKey, periodStart),
        source: 'subscription_cycle',
        credits: EEVEE_PLAN.monthlyCredits,
        periodStart,
        periodEnd,
        stripeInvoiceId: invoiceId,
        now,
      }),
      clearLegacyUserSecrets(env.DB, userId),
    ]);

    return {
      ok: true,
      eventId,
      eventType,
      duplicate: false,
      action: 'invoice_granted',
      userId,
      granted: grant.granted,
      legacyKeysCleared,
      shouldProvisionMachine: true,
    };
  }

  if (eventType === 'customer.subscription.created' || eventType === 'customer.subscription.updated') {
    const status = normalizeStatus(typeof obj.status === 'string' ? obj.status : 'none');
    const itemsData = Array.isArray(asRecord(obj.items)?.data)
      ? ((asRecord(obj.items)!.data as unknown[]).map(asRecord).filter(Boolean) as Record<string, unknown>[])
      : [];
    const firstItem = itemsData[0] ?? null;
    // Stripe API 2026-12-16.endive stores billing period on subscription items (`items.data[0]`).
    const periodStart = toEpochMs(firstItem?.current_period_start) ?? toEpochMs(obj.current_period_start);
    const periodEnd = toEpochMs(firstItem?.current_period_end) ?? toEpochMs(obj.current_period_end);
    const cancelAtPeriodEnd = obj.cancel_at_period_end === true;
    const canceledAt = toEpochMs(obj.canceled_at);
    const priceId = asId(firstItem?.price) ?? asId(firstItem?.plan);

    await upsertSubscription(env.DB, {
      userId,
      stripeCustomerId: customerId,
      stripeSubscriptionId: subscriptionId,
      stripePriceId: priceId,
      status,
      ...(periodStart !== null ? { currentPeriodStart: periodStart } : {}),
      ...(periodEnd !== null ? { currentPeriodEnd: periodEnd } : {}),
      cancelAtPeriodEnd,
      canceledAt,
      now,
    });

    let granted = false;
    let legacyKeysCleared = 0;
    if (ACTIVE_STATUSES.has(status)) {
      legacyKeysCleared = await clearLegacyUserSecrets(env.DB, userId);
      if (subscriptionId && periodStart !== null && periodEnd !== null) {
        const grant = await grantSubscriptionCredits(env.DB, {
          userId,
          idempotencyKey: periodGrantIdempotencyKey(subscriptionId, periodStart),
          source: 'subscription_cycle',
          credits: EEVEE_PLAN.monthlyCredits,
          periodStart,
          periodEnd,
          now,
        });
        granted = grant.granted;
      }
    }

    return {
      ok: true,
      eventId,
      eventType,
      duplicate: false,
      action: 'subscription_synced',
      userId,
      granted,
      legacyKeysCleared,
      shouldProvisionMachine: ACTIVE_STATUSES.has(status),
      shouldSuspendMachine: status === 'canceled' || status === 'unpaid',
    };
  }

  if (eventType === 'customer.subscription.deleted') {
    await upsertSubscription(env.DB, {
      userId,
      stripeCustomerId: customerId,
      stripeSubscriptionId: subscriptionId,
      status: 'canceled',
      cancelAtPeriodEnd: true,
      canceledAt: toEpochMs(obj.canceled_at) ?? now,
      now,
    });

    return {
      ok: true,
      eventId,
      eventType,
      duplicate: false,
      action: 'subscription_canceled',
      userId,
      shouldSuspendMachine: true,
    };
  }

  if (eventType === 'invoice.payment_failed') {
    await upsertSubscription(env.DB, {
      userId,
      stripeCustomerId: customerId,
      stripeSubscriptionId: subscriptionId,
      status: 'past_due',
      now,
    });

    return {
      ok: true,
      eventId,
      eventType,
      duplicate: false,
      action: 'payment_failed',
      userId,
    };
  }

  return { ok: true, eventId, eventType, duplicate: false, action: 'ignored_event_type', userId };
}

export interface UsageTelemetryBucket {
  key: string;
  calls: number;
  credits: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheHitRate: number;
  outputTokens: number;
  thoughtTokens: number;
  estimatedCostUsd: number;
}

export interface UserUsageTelemetry {
  windowDays: number;
  sinceMs: number;
  totals: Omit<UsageTelemetryBucket, 'key'>;
  byKind: UsageTelemetryBucket[];
  byModel: UsageTelemetryBucket[];
}

function makeEmptyBucket(key: string): UsageTelemetryBucket {
  return {
    key,
    calls: 0,
    credits: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheHitRate: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    estimatedCostUsd: 0,
  };
}

function finalizeBucket(b: UsageTelemetryBucket): UsageTelemetryBucket {
  return {
    ...b,
    cacheHitRate: b.inputTokens > 0 ? Math.round((b.cachedInputTokens / b.inputTokens) * 1000) / 1000 : 0,
    estimatedCostUsd: Math.round(b.estimatedCostUsd * 1_000_000) / 1_000_000,
  };
}

/**
 * Aggregates a user's recent metered usage events by kind and by model, including
 * input/cached/output/thought tokens and estimated USD cost for spend observability.
 */
export async function getUserUsageTelemetry(
  db: D1Database,
  userId: string,
  opts?: { days?: number; now?: number },
): Promise<UserUsageTelemetry> {
  const now = opts?.now ?? Date.now();
  const windowDays = Math.max(1, Math.min(90, Math.trunc(opts?.days ?? 7)));
  const sinceMs = now - windowDays * 24 * 60 * 60 * 1000;

  const res = await db
    .prepare(
      `select kind, model, credits, meta_json as metaJson
       from usage_events
       where user_id = ? and created_at >= ?
       order by created_at desc
       limit 2000`,
    )
    .bind(userId, sinceMs)
    .all<{ kind: string; model: string | null; credits: number; metaJson: string | null }>();

  const totals = makeEmptyBucket('total');
  const byKindMap = new Map<string, UsageTelemetryBucket>();
  const byModelMap = new Map<string, UsageTelemetryBucket>();

  const addInto = (
    bucket: UsageTelemetryBucket,
    credits: number,
    u: { inputTokens: number; cachedInputTokens: number; outputTokens: number; thoughtTokens: number; estimatedCostUsd: number },
  ) => {
    bucket.calls += 1;
    bucket.credits += credits;
    bucket.inputTokens += u.inputTokens;
    bucket.cachedInputTokens += u.cachedInputTokens;
    bucket.outputTokens += u.outputTokens;
    bucket.thoughtTokens += u.thoughtTokens;
    bucket.estimatedCostUsd += u.estimatedCostUsd;
  };

  for (const row of res.results ?? []) {
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    let thoughtTokens = 0;
    let estimatedCostUsd = 0;

    if (row.metaJson) {
      try {
        const parsed = JSON.parse(row.metaJson) as {
          usage?: {
            inputTokens?: unknown;
            cachedInputTokens?: unknown;
            outputTokens?: unknown;
            thoughtTokens?: unknown;
            estimatedCostUsd?: unknown;
          };
        };
        const u = parsed?.usage;
        if (u && typeof u === 'object') {
          if (typeof u.inputTokens === 'number' && Number.isFinite(u.inputTokens)) inputTokens = Math.max(0, Math.trunc(u.inputTokens));
          if (typeof u.cachedInputTokens === 'number' && Number.isFinite(u.cachedInputTokens)) cachedInputTokens = Math.max(0, Math.trunc(u.cachedInputTokens));
          if (typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens)) outputTokens = Math.max(0, Math.trunc(u.outputTokens));
          if (typeof u.thoughtTokens === 'number' && Number.isFinite(u.thoughtTokens)) thoughtTokens = Math.max(0, Math.trunc(u.thoughtTokens));
          if (typeof u.estimatedCostUsd === 'number' && Number.isFinite(u.estimatedCostUsd)) estimatedCostUsd = Math.max(0, u.estimatedCostUsd);
        }
      } catch {
        // ignore malformed meta_json
      }
    }

    const credits = typeof row.credits === 'number' && Number.isFinite(row.credits) ? row.credits : 0;
    const delta = { inputTokens, cachedInputTokens, outputTokens, thoughtTokens, estimatedCostUsd };
    addInto(totals, credits, delta);

    const kindKey = row.kind || 'unknown';
    const kindBucket = byKindMap.get(kindKey) ?? makeEmptyBucket(kindKey);
    addInto(kindBucket, credits, delta);
    byKindMap.set(kindKey, kindBucket);

    const modelKey = row.model?.trim() || 'unattributed';
    const modelBucket = byModelMap.get(modelKey) ?? makeEmptyBucket(modelKey);
    addInto(modelBucket, credits, delta);
    byModelMap.set(modelKey, modelBucket);
  }

  const finalTotals = finalizeBucket(totals);
  const { key: _omit, ...totalsWithoutKey } = finalTotals;

  return {
    windowDays,
    sinceMs,
    totals: totalsWithoutKey,
    byKind: Array.from(byKindMap.values())
      .map(finalizeBucket)
      .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.credits - a.credits),
    byModel: Array.from(byModelMap.values())
      .map(finalizeBucket)
      .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.inputTokens - a.inputTokens),
  };
}
