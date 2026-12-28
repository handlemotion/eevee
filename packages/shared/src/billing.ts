/**
 * Eevee SaaS single-plan economics, credit metering weights, and shared billing types.
 *
 * One plan per user, USD, no free tier:
 * - Price: $29.00 USD / month
 * - Monthly allowance: 10,000 credits (idempotently granted per billing period)
 * - Worst-case variable AI + Fly compute COGS is capped around ~$12.00/mo plus
 *   $1.50/mo dedicated 10 GB Fly volume, ~$0.35 CF infra, and $1.14 Stripe fee
 *   (~$15 max COGS => >=48% floor gross margin at 100% cap, ~70-78% typical margin).
 */

/** Platform-controlled hosted models (users do not select chat or voice models). */
export const HOSTED_CHAT_MODEL = 'gemini-helium' as const;
export const HOSTED_VOICE_MODEL = 'gpt-live-1.2' as const;

/** Number of days existing BYOK users keep uninterrupted access while migrating off saved API keys. */
export const LEGACY_MIGRATION_GRACE_DAYS = 14;

export const EEVEE_PLAN = {
  id: 'eevee_monthly',
  name: 'Eevee',
  priceUsdCents: 2900,
  currency: 'usd',
  interval: 'month',
  monthlyCredits: 10_000,
  stripeMeterEventName: 'eevee_usage_units',
  chatModel: HOSTED_CHAT_MODEL,
  voiceModel: HOSTED_VOICE_MODEL,
  rates: {
    /** Base credits per hosted chat turn (covers system context + orchestration). */
    chatBaseCredits: 3,
    /** Additional credits per 1,000 prompt input tokens. */
    chatPer1kInputTokens: 0.4,
    /** Additional credits per 1,000 output/thinking tokens. */
    chatPer1kOutputTokens: 2.0,
    /** Minimum credits per hosted chat turn. */
    chatMinCredits: 3,
    /** Maximum credits billed for a single hosted chat turn (prevents runaway single-turn spikes). */
    chatMaxCredits: 40,
    /** Credits per minute of hosted Gemini Live duplex voice (~500 min/mo capacity). */
    voiceGeminiPerMinute: 20,
    /** Credits per minute of hosted OpenAI GPT-Live / Realtime voice (~220 min/mo capacity). */
    voiceOpenAiPerMinute: 45,
    /** Credits per minute of hosted speech dictation. */
    dictationPerMinute: 3,
    /** Credits per active minute of per-user Fly Machine cloud task execution (~83 hrs/mo capacity). */
    flyMachinePerMinute: 2,
    /** Credits per $1 USD of hosted task LLM API spend (~$12.50 cap on 10,000 credits). */
    taskCreditsPerUsd: 800,
    /** Credits per LLM-powered proactive background check (zero-LLM reminders cost 0). */
    proactiveCheckCredits: 2,
  },
} as const;

/** Default per-task USD spend ceiling for Eevee's hosted task engine. */
export const DEFAULT_HOSTED_TASK_MAX_USD = 1.5;

export type SubscriptionStatus =
  | 'none'
  | 'legacy_grace'
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'incomplete';

export type UsageKind = 'chat' | 'voice' | 'dictation' | 'fly_task' | 'proactive';

export type BillingNoticeLevel =
  | 'none'
  | 'legacy_migration'
  | 'ending_soon'
  | 'usage_high'
  | 'usage_critical'
  | 'limit_reached'
  | 'past_due'
  | 'inactive';

export interface UsageBreakdown {
  chat: number;
  voice: number;
  dictation: number;
  fly_task: number;
  proactive: number;
}

export interface ManagedMachineSummary {
  provisioned: boolean;
  provider: 'fly';
  appName?: string;
  machineId?: string;
  volumeId?: string;
  region?: string;
  status: 'unprovisioned' | 'provisioning' | 'ready' | 'stopped' | 'suspended' | 'error';
  lastWokenAt?: number | null;
  lastError?: string | null;
}

export interface BillingSummary {
  planId: string;
  planName: string;
  priceUsdCents: number;
  currency: 'usd';
  interval: 'month';
  status: SubscriptionStatus;
  /** True when the user can actively use hosted chat, voice, dictation, and cloud machine. */
  active: boolean;
  /** True when active AND remaining credits > 0. */
  canUseHosted: boolean;
  hasCustomer: boolean;
  cancelAtPeriodEnd: boolean;
  currentPeriodStart: number | null;
  currentPeriodEnd: number | null;
  canceledAt: number | null;
  creditsGranted: number;
  creditsUsed: number;
  creditsRemaining: number;
  /** Integer percentage 0..100 of current period allowance consumed. */
  usagePercent: number;
  breakdown: UsageBreakdown;
  noticeLevel: BillingNoticeLevel;
  /** True while an existing pre-SaaS user with saved API keys is in their 14-day migration grace period. */
  legacyGrace?: boolean;
  /** Saved pre-SaaS BYOK secret names detected on the account (automatically removed upon subscribing). */
  legacyKeysPresent?: string[];
  /** Epoch ms when the legacy migration grace period ends. */
  graceEndsAt?: number | null;
  machine?: ManagedMachineSummary | null;
}

export function formatUsdPrice(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

/** Computes credit cost for a hosted chat turn from token usage (with safe bounds). */
export function computeChatTurnCredits(input?: {
  inputTokens?: number;
  outputTokens?: number;
  roundsUsed?: number;
}): number {
  const inTok = Math.max(0, Number(input?.inputTokens ?? 0) || 0);
  const outTok = Math.max(0, Number(input?.outputTokens ?? 0) || 0);
  const rounds = Math.max(1, Number(input?.roundsUsed ?? 1) || 1);
  if (inTok === 0 && outTok === 0) {
    return Math.min(EEVEE_PLAN.rates.chatMaxCredits, Math.max(EEVEE_PLAN.rates.chatMinCredits, EEVEE_PLAN.rates.chatBaseCredits + (rounds - 1)));
  }
  const raw =
    EEVEE_PLAN.rates.chatBaseCredits +
    (inTok / 1000) * EEVEE_PLAN.rates.chatPer1kInputTokens +
    (outTok / 1000) * EEVEE_PLAN.rates.chatPer1kOutputTokens;
  return Math.min(EEVEE_PLAN.rates.chatMaxCredits, Math.max(EEVEE_PLAN.rates.chatMinCredits, Math.ceil(raw)));
}

/** Computes credit cost for a hosted voice call given provider and billed minutes. */
export function computeVoiceCredits(provider: 'gemini' | 'openai', minutes: number): number {
  const safeMinutes = Math.max(1, Math.ceil(minutes));
  const rate = provider === 'openai' ? EEVEE_PLAN.rates.voiceOpenAiPerMinute : EEVEE_PLAN.rates.voiceGeminiPerMinute;
  return safeMinutes * rate;
}

/** Computes credit cost for a Fly Machine cloud task run given duration in ms. */
export function computeFlyTaskCredits(durationMs: number): number {
  const minutes = Math.max(1, Math.ceil(Math.max(0, durationMs) / 60_000));
  return minutes * EEVEE_PLAN.rates.flyMachinePerMinute;
}

/** Computes credit cost for hosted task LLM spend in USD (minimum 1 credit when costUsd > 0). */
export function computeTaskLlmCredits(costUsd: number): number {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 0;
  return Math.max(1, Math.ceil(costUsd * EEVEE_PLAN.rates.taskCreditsPerUsd));
}

/** Computes credit cost for a dictation session (minimum 1 credit, billed per started minute). */
export function computeDictationCredits(durationSeconds = 60): number {
  const minutes = Math.max(1, Math.ceil(Math.max(1, durationSeconds) / 60));
  return minutes * EEVEE_PLAN.rates.dictationPerMinute;
}

/** Classifies whether Eevee should be subtly aware of a billing/limit condition. */
export function computeBillingNoticeLevel(input: {
  status: SubscriptionStatus;
  active: boolean;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: number | null;
  creditsGranted: number;
  creditsUsed: number;
  now?: number;
}): BillingNoticeLevel {
  const now = input.now ?? Date.now();
  if (input.status === 'past_due') return 'past_due';
  if (!input.active) return 'inactive';
  if (input.creditsGranted > 0 && input.creditsUsed >= input.creditsGranted) return 'limit_reached';
  const pct = input.creditsGranted > 0 ? (input.creditsUsed / input.creditsGranted) * 100 : 0;
  if (pct >= 95) return 'usage_critical';
  if (input.status === 'legacy_grace') return 'legacy_migration';
  if (input.cancelAtPeriodEnd && input.currentPeriodEnd && input.currentPeriodEnd - now <= 7 * 24 * 60 * 60 * 1000) {
    return 'ending_soon';
  }
  if (pct >= 80) return 'usage_high';
  return 'none';
}
