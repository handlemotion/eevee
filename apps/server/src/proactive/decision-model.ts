/**
 * Lightweight REST client for Google's Gemini Decisions API (`gemini-decision-2`).
 *
 * Evaluates closed-set yes/no (`noul`), choice, and rubric (`score`) questions
 * in a single forward pass with zero output tokens ($0.10/1M input tokens),
 * ideal for ultra-cheap proactive notification gating before running generative models.
 */

import { LIVE_INTERACTIONS_API_BASE } from '@eevee/shared';
import { DECISION_MODEL } from '../chat/constants.js';
import { estimateLlmCostUsd, logLlmUsage, type LlmFeature, type LlmUsageMetrics } from '../telemetry/llm-usage.js';

export type DecisionQuestionSpec =
  | {
      type: 'noul';
      instructions: string;
      criteria?: {
        true_description?: string;
        false_description?: string;
      };
    }
  | {
      type: 'choice';
      instructions: string;
      criteria?: Record<string, string>;
      options?: string[];
    }
  | {
      type: 'score';
      instructions: string;
      /** Level descriptions, lowest first. */
      criteria: string[];
    };

export interface DecisionAnswer {
  noul?: number;
  choice?: string;
  score?: number;
  confidence?: number;
  probabilities?: Record<string, number>;
}

export type DecisionInputPart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mime_type: string }
  | { type: 'image'; uri: string; mime_type: string };

export interface DecisionResponse {
  answers: Record<string, DecisionAnswer>;
  usage: LlmUsageMetrics;
  model: string;
}

const DEFAULT_DECISION_TIMEOUT_MS = 8_000;

export async function runGeminiDecision(input: {
  apiKey: string;
  inputText?: string;
  /** Optional multimodal input blocks (text + inline base64 or URI images) per Gemini Decisions API v1beta. */
  inputParts?: DecisionInputPart[];
  questions: Record<string, DecisionQuestionSpec>;
  model?: string;
  feature?: LlmFeature;
  userId?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<DecisionResponse | null> {
  const apiKey = input.apiKey.trim();
  const text = input.inputText?.trim() ?? '';
  const parts = Array.isArray(input.inputParts) ? input.inputParts.filter(Boolean) : [];
  if (!apiKey || (!text && parts.length === 0) || Object.keys(input.questions).length === 0) return null;

  const decisionInput: string | DecisionInputPart[] =
    parts.length > 0 ? (text ? [{ type: 'text', text }, ...parts] : parts) : text;
  const approxFallbackChars =
    text.length +
    parts.reduce((sum, p) => sum + (p.type === 'text' ? p.text.length : 1_200), 0);

  const model = input.model?.trim() || DECISION_MODEL;
  const doFetch = input.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    const res = await doFetch(`${LIVE_INTERACTIONS_API_BASE}/decisions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        model,
        input: decisionInput,
        questions: input.questions,
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const payload = (await res.json().catch(() => null)) as {
      answers?: Record<string, DecisionAnswer>;
      usageMetadata?: { promptTokenCount?: number; totalTokenCount?: number };
      usage?: { total_input_tokens?: number; input_tokens?: number; prompt_tokens?: number; total_tokens?: number };
    } | null;
    if (!payload?.answers || typeof payload.answers !== 'object') return null;

    const rawInputTokens =
      payload.usage?.total_input_tokens ??
      payload.usageMetadata?.promptTokenCount ??
      payload.usageMetadata?.totalTokenCount ??
      payload.usage?.input_tokens ??
      payload.usage?.prompt_tokens ??
      // Fallback estimate (~4 chars/token) if the API omits usage metadata
      Math.max(1, Math.ceil(approxFallbackChars / 4));
    const inputTokens = Math.max(0, Math.trunc(rawInputTokens));
    const usage: LlmUsageMetrics = {
      inputTokens,
      cachedInputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      totalTokens: inputTokens,
      estimatedCostUsd: estimateLlmCostUsd(model, { inputTokens, outputTokens: 0 }),
    };

    logLlmUsage({
      feature: input.feature ?? 'proactive_gate',
      model,
      usage,
      ...(input.userId ? { userId: input.userId } : {}),
      latencyMs: Date.now() - startedAt,
    });

    return { answers: payload.answers, usage, model };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
