/**
 * Unified Gemini / LLM token usage extraction, cost estimation, and structured observability.
 *
 * Pure module (zero `cloudflare:workers` imports) so Workers, Durable Objects,
 * and Node unit tests can share exact metering and cost accounting.
 */

import { FAST_AGENT_PRICE_CHANGE_AT, GEMINI_4_CACHE_WRITE_AT } from '../chat/constants.js';

export type LlmFeature =
  | 'chat'
  | 'chat_route'
  | 'chat_reply_check'
  | 'chat_light_discarded'
  | 'web_search'
  | 'proactive_gate'
  | 'proactive_triage'
  | 'proactive_plan'
  | 'proactive_verify'
  | 'watch_check'
  | 'watch_gate'
  | 'memory_gate'
  | 'memory_consolidation'
  | 'task_completion'
  | 'task_title'
  | 'task_route'
  | 'task_decision'
  | 'task_llm'
  | 'agent_turn'
  | 'reflex_places'
  | 'world_extract'
  | 'world_gate'
  | 'world_draft'
  | 'email_gate'
  | 'email_summary';

export interface GeminiUsageMetadata {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  /** OpenAI / Anthropic / Gemini 4 total cache write tokens across TTL tiers. */
  cacheWriteTokenCount?: number;
  /** Subset of `cacheWriteTokenCount` written with 12h TTL (billed at 2.5x input on OpenAI). */
  cacheWrite12hTokenCount?: number;
  /** Subset of `cacheWriteTokenCount` written with 1h TTL (billed at 2.0x input on Anthropic). */
  cacheWrite1hTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
}

export interface LlmUsageMetrics {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface ModelPricingPer1M {
  inputUsd: number;
  cachedInputUsd: number;
  /** Input written to the cache (default 5m/30m TTL, 1.25x), when it costs more than plain input. */
  cacheWriteUsd?: number;
  /** Input written with 1h TTL (2.0x on Anthropic Claude 5.x). */
  cacheWrite1hUsd?: number;
  /** Input written with 12h TTL (2.5x on OpenAI GPT-6 family). */
  cacheWrite12hUsd?: number;
  outputUsd: number;
}

/**
 * Per-1M-token USD pricing table for hosted Gemini, OpenAI, and Anthropic models.
 * Cached input is 95% off on Gemini 4 and 90% off on Gemini 3 (ai.google.dev/gemini-api/docs/pricing).
 * From January 12, 2027 Gemini 4 bills implicit cache writes at 1.25x input (`GEMINI_4_CACHE_WRITE_AT`).
 */
export { GEMINI_4_CACHE_WRITE_AT };

const MODEL_PRICING_PER_1M: Record<string, ModelPricingPer1M> = {
  'gemini-helium': { inputUsd: 1.5, cachedInputUsd: 0.075, outputUsd: 7.5 },
  'gemini-4-hydrogen': { inputUsd: 1.5, cachedInputUsd: 0.075, outputUsd: 7.5 },
  'gemini-4-neon': { inputUsd: 3, cachedInputUsd: 0.15, outputUsd: 15 },
  'gemini-3.8-flash': { inputUsd: 0.75, cachedInputUsd: 0.075, outputUsd: 3.75 },
  'gemini-3.5-flash-lite': { inputUsd: 0.3, cachedInputUsd: 0.03, outputUsd: 2.5 },
  'gemini-decision-2': { inputUsd: 0.1, cachedInputUsd: 0.1, outputUsd: 0 },
  'gemini-2.5-pro': { inputUsd: 1.25, cachedInputUsd: 0.3125, outputUsd: 10.0 },
  'gemini-2.5-flash': { inputUsd: 0.3, cachedInputUsd: 0.075, outputUsd: 2.5 },
  'gemini-2.5-flash-lite': { inputUsd: 0.1, cachedInputUsd: 0.025, outputUsd: 0.4 },
  'gemini-embedding-1': { inputUsd: 0.15, cachedInputUsd: 0.15, outputUsd: 0 },
  'gpt-6-luna': { inputUsd: 0.1, cachedInputUsd: 0.01, cacheWriteUsd: 0.125, cacheWrite12hUsd: 0.25, outputUsd: 0.5 },
  'gpt-6.1-terra': { inputUsd: 1, cachedInputUsd: 0.05, cacheWriteUsd: 1.25, cacheWrite12hUsd: 2.5, outputUsd: 5 },
  'gpt-6.2-sol': { inputUsd: 2, cachedInputUsd: 0.1, cacheWriteUsd: 2.5, cacheWrite12hUsd: 5, outputUsd: 10 },
  'claude-haiku-5-5': { inputUsd: 0.1, cachedInputUsd: 0.01, cacheWriteUsd: 0.125, cacheWrite1hUsd: 0.2, outputUsd: 0.5 },
  'claude-sonnet-5-6': { inputUsd: 2, cachedInputUsd: 0.1, cacheWriteUsd: 2.5, cacheWrite1hUsd: 4.0, outputUsd: 10 },
  'claude-opus-5-6': { inputUsd: 4, cachedInputUsd: 0.2, cacheWriteUsd: 5, cacheWrite1hUsd: 8.0, outputUsd: 20 },
};

/** Claude Haiku 5.5 >100K prompt-length pricing tier (Anthropic applies this to the entire prompt when input > 100K). */
const CLAUDE_HAIKU_5_5_LONG_CONTEXT_THRESHOLD = 100_000;
const CLAUDE_HAIKU_5_5_LONG_PRICING: ModelPricingPer1M = {
  inputUsd: 0.5,
  cachedInputUsd: 0.05,
  cacheWriteUsd: 0.625,
  cacheWrite1hUsd: 1.0,
  outputUsd: 2.5,
};

/** 3.8 Flash from `FAST_AGENT_PRICE_CHANGE_AT`. */
const FAST_AGENT_PRICING_2027: ModelPricingPer1M = { inputUsd: 1.5, cachedInputUsd: 0.15, outputUsd: 7.5 };

const DEFAULT_PRICING: ModelPricingPer1M = MODEL_PRICING_PER_1M['gemini-helium']!;

export function getModelPricing(model: string, now = Date.now()): ModelPricingPer1M {
  const pricing = lookupModelPricing(model);
  if (pricing === MODEL_PRICING_PER_1M['gemini-3.8-flash'] && now >= FAST_AGENT_PRICE_CHANGE_AT) {
    return FAST_AGENT_PRICING_2027;
  }
  if (
    now >= GEMINI_4_CACHE_WRITE_AT &&
    (pricing === MODEL_PRICING_PER_1M['gemini-helium'] ||
      pricing === MODEL_PRICING_PER_1M['gemini-4-hydrogen'] ||
      pricing === MODEL_PRICING_PER_1M['gemini-4-neon'])
  ) {
    return { ...pricing, cacheWriteUsd: pricing.inputUsd * 1.25 };
  }
  return pricing;
}

function lookupModelPricing(model: string): ModelPricingPer1M {
  const key = model.trim().toLowerCase().replace(/-(low|medium|high)$/, '');
  if (MODEL_PRICING_PER_1M[key]) return MODEL_PRICING_PER_1M[key]!;
  if (key.includes('decision')) return MODEL_PRICING_PER_1M['gemini-decision-2']!;
  if (key.includes('claude-opus-5-6') || key.includes('opus-5-6')) return MODEL_PRICING_PER_1M['claude-opus-5-6']!;
  if (key.includes('claude-haiku-5-5') || key.includes('haiku-5-5')) return MODEL_PRICING_PER_1M['claude-haiku-5-5']!;
  if (key.includes('claude-sonnet-5-6') || key.includes('sonnet-5-6')) return MODEL_PRICING_PER_1M['claude-sonnet-5-6']!;
  if (key.includes('gpt-6.2-sol')) return MODEL_PRICING_PER_1M['gpt-6.2-sol']!;
  if (key.includes('gpt-6.1-terra')) return MODEL_PRICING_PER_1M['gpt-6.1-terra']!;
  if (key.includes('gpt-6-luna')) return MODEL_PRICING_PER_1M['gpt-6-luna']!;
  if (key.includes('4-neon')) return MODEL_PRICING_PER_1M['gemini-4-neon']!;
  if (key.includes('4-hydrogen')) return MODEL_PRICING_PER_1M['gemini-4-hydrogen']!;
  if (key.includes('3.8-flash')) return MODEL_PRICING_PER_1M['gemini-3.8-flash']!;
  if (key.includes('flash-lite')) return MODEL_PRICING_PER_1M['gemini-3.5-flash-lite']!;
  if (key.includes('flash')) return MODEL_PRICING_PER_1M['gemini-3.8-flash']!;
  return DEFAULT_PRICING;
}

function safeNonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

export function roundUsd(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return Math.round(amount * 1_000_000) / 1_000_000;
}

export function estimateLlmCostUsd(
  model: string,
  usage: {
    inputTokens: number;
    cachedInputTokens?: number;
    cacheWriteTokens?: number;
    cacheWrite1hTokens?: number;
    cacheWrite12hTokens?: number;
    outputTokens: number;
  },
  now = Date.now(),
): number {
  const basePricing = getModelPricing(model, now);
  const input = Math.max(0, usage.inputTokens);
  const pricing =
    basePricing === MODEL_PRICING_PER_1M['claude-haiku-5-5'] && input > CLAUDE_HAIKU_5_5_LONG_CONTEXT_THRESHOLD
      ? CLAUDE_HAIKU_5_5_LONG_PRICING
      : basePricing;
  const cached = Math.min(input, Math.max(0, usage.cachedInputTokens ?? 0));
  const written = Math.min(input - cached, Math.max(0, usage.cacheWriteTokens ?? 0));
  const written12h = Math.min(written, Math.max(0, usage.cacheWrite12hTokens ?? 0));
  const written1h = Math.min(written - written12h, Math.max(0, usage.cacheWrite1hTokens ?? 0));
  const writtenShort = written - written12h - written1h;
  const uncached = input - cached - written;
  const output = Math.max(0, usage.outputTokens);
  const cost =
    (uncached / 1_000_000) * pricing.inputUsd +
    (cached / 1_000_000) * pricing.cachedInputUsd +
    (writtenShort / 1_000_000) * (pricing.cacheWriteUsd ?? pricing.inputUsd) +
    (written1h / 1_000_000) * (pricing.cacheWrite1hUsd ?? pricing.cacheWriteUsd ?? pricing.inputUsd) +
    (written12h / 1_000_000) * (pricing.cacheWrite12hUsd ?? pricing.cacheWriteUsd ?? pricing.inputUsd) +
    (output / 1_000_000) * pricing.outputUsd;
  return roundUsd(cost);
}

export function emptyLlmUsage(): LlmUsageMetrics {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
  };
}

export function extractGeminiUsage(
  meta: GeminiUsageMetadata | undefined | null,
  model: string,
): LlmUsageMetrics {
  if (!meta) return emptyLlmUsage();
  const inputTokens = safeNonNegInt(meta.promptTokenCount);
  const cachedInputTokens = Math.min(inputTokens, safeNonNegInt(meta.cachedContentTokenCount));
  const candidateTokens = safeNonNegInt(meta.candidatesTokenCount);
  const thoughtTokens = safeNonNegInt(meta.thoughtsTokenCount);
  const outputTokens = candidateTokens + thoughtTokens;
  const totalTokens = Math.max(safeNonNegInt(meta.totalTokenCount), inputTokens + outputTokens);
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    thoughtTokens,
    totalTokens,
    estimatedCostUsd: estimateLlmCostUsd(model, {
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens: safeNonNegInt(meta.cacheWriteTokenCount),
      cacheWrite1hTokens: safeNonNegInt(meta.cacheWrite1hTokenCount),
      cacheWrite12hTokens: safeNonNegInt(meta.cacheWrite12hTokenCount),
      outputTokens,
    }),
  };
}

export function addLlmUsage(
  acc: LlmUsageMetrics,
  delta: LlmUsageMetrics,
): LlmUsageMetrics {
  return {
    inputTokens: acc.inputTokens + delta.inputTokens,
    cachedInputTokens: acc.cachedInputTokens + delta.cachedInputTokens,
    outputTokens: acc.outputTokens + delta.outputTokens,
    thoughtTokens: acc.thoughtTokens + delta.thoughtTokens,
    totalTokens: acc.totalTokens + delta.totalTokens,
    estimatedCostUsd: roundUsd(acc.estimatedCostUsd + delta.estimatedCostUsd),
  };
}

export function logLlmUsage(entry: {
  feature: LlmFeature;
  model: string;
  usage: LlmUsageMetrics;
  userId?: string;
  latencyMs?: number;
  rounds?: number;
  toolCalls?: number;
  meta?: Record<string, unknown>;
}): void {
  const cacheHitRate =
    entry.usage.inputTokens > 0
      ? Math.round((entry.usage.cachedInputTokens / entry.usage.inputTokens) * 1000) / 1000
      : 0;
  console.info(
    '[llm/usage]',
    JSON.stringify({
      feature: entry.feature,
      model: entry.model,
      ...(entry.userId ? { userId: entry.userId } : {}),
      inputTokens: entry.usage.inputTokens,
      cachedInputTokens: entry.usage.cachedInputTokens,
      cacheHitRate,
      outputTokens: entry.usage.outputTokens,
      thoughtTokens: entry.usage.thoughtTokens,
      totalTokens: entry.usage.totalTokens,
      estimatedCostUsd: entry.usage.estimatedCostUsd,
      ...(typeof entry.latencyMs === 'number' ? { latencyMs: Math.max(0, Math.round(entry.latencyMs)) } : {}),
      ...(typeof entry.rounds === 'number' ? { rounds: entry.rounds } : {}),
      ...(typeof entry.toolCalls === 'number' ? { toolCalls: entry.toolCalls } : {}),
      ...(entry.meta ? { meta: entry.meta } : {}),
    }),
  );
}
