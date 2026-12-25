/**
 * Unified Gemini / LLM token usage extraction, cost estimation, and structured observability.
 *
 * Pure module (zero `cloudflare:workers` imports) so Workers, Durable Objects,
 * and Node unit tests can share exact metering and cost accounting.
 */

export type LlmFeature =
  | 'chat'
  | 'chat_route'
  | 'web_search'
  | 'proactive_gate'
  | 'proactive_triage'
  | 'proactive_plan'
  | 'proactive_verify'
  | 'memory_gate'
  | 'memory_consolidation'
  | 'task_completion'
  | 'task_title'
  | 'agent_turn'
  | 'reflex_places';

export interface GeminiUsageMetadata {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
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
  outputUsd: number;
}

/**
 * Per-1M-token USD pricing table for hosted Gemini models.
 * Cached input reflects Google's 75% implicit/explicit context caching discount.
 */
const MODEL_PRICING_PER_1M: Record<string, ModelPricingPer1M> = {
  'gemini-helium': { inputUsd: 1.5, cachedInputUsd: 0.375, outputUsd: 7.5 },
  'gemini-3.8-flash': { inputUsd: 0.75, cachedInputUsd: 0.1875, outputUsd: 3.75 },
  'gemini-3.5-flash-lite': { inputUsd: 0.3, cachedInputUsd: 0.075, outputUsd: 2.5 },
  'gemini-decision-2': { inputUsd: 0.1, cachedInputUsd: 0.1, outputUsd: 0 },
  'gemini-2.5-pro': { inputUsd: 1.25, cachedInputUsd: 0.3125, outputUsd: 10.0 },
  'gemini-2.5-flash': { inputUsd: 0.3, cachedInputUsd: 0.075, outputUsd: 2.5 },
  'gemini-2.5-flash-lite': { inputUsd: 0.1, cachedInputUsd: 0.025, outputUsd: 0.4 },
  'gemini-embedding-1': { inputUsd: 0.15, cachedInputUsd: 0.15, outputUsd: 0 },
};

const DEFAULT_PRICING: ModelPricingPer1M = MODEL_PRICING_PER_1M['gemini-helium']!;

export function getModelPricing(model: string): ModelPricingPer1M {
  const key = model.trim().toLowerCase().replace(/-(low|medium|high)$/, '');
  if (MODEL_PRICING_PER_1M[key]) return MODEL_PRICING_PER_1M[key]!;
  if (key.includes('decision')) return MODEL_PRICING_PER_1M['gemini-decision-2']!;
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
    outputTokens: number;
  },
): number {
  const pricing = getModelPricing(model);
  const input = Math.max(0, usage.inputTokens);
  const cached = Math.min(input, Math.max(0, usage.cachedInputTokens ?? 0));
  const uncached = Math.max(0, input - cached);
  const output = Math.max(0, usage.outputTokens);
  const cost =
    (uncached / 1_000_000) * pricing.inputUsd +
    (cached / 1_000_000) * pricing.cachedInputUsd +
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
    estimatedCostUsd: estimateLlmCostUsd(model, { inputTokens, cachedInputTokens, outputTokens }),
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
