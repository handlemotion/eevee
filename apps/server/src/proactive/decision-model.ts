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
export const OPENAI_DECISION_MODEL = 'gpt-6-luna';
const OPENAI_DECISIONS_URL = 'https://api.openai.com/v1/decisions';

/**
 * Lightweight REST client for OpenAI's Decisions API (`POST /v1/decisions` on `gpt-6-luna`:
 * $0.10/1M uncached input, $0.01/1M cached input for prefixes >= 1,024 tokens, $0 output).
 * Normalized to the exact same `DecisionResponse` shape as `runGeminiDecision`.
 */
export async function runOpenAiDecision(input: {
  apiKey: string;
  inputText?: string;
  inputParts?: DecisionInputPart[];
  questions: Record<string, DecisionQuestionSpec>;
  model?: string;
  promptCacheKey?: string;
  feature?: LlmFeature;
  userId?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<DecisionResponse | null> {
  const apiKey = input.apiKey.trim();
  const text = input.inputText?.trim() ?? '';
  const parts = Array.isArray(input.inputParts) ? input.inputParts.filter(Boolean) : [];
  if (!apiKey || (!text && parts.length === 0) || Object.keys(input.questions).length === 0) return null;

  const contentParts: Array<Record<string, unknown>> = [];
  if (text) contentParts.push({ type: 'input_text', text });
  for (const p of parts) {
    if (p.type === 'text') {
      if (p.text.trim()) contentParts.push({ type: 'input_text', text: p.text });
    } else if ('data' in p && p.data) {
      contentParts.push({ type: 'input_image', image_url: `data:${p.mime_type || 'image/jpeg'};base64,${p.data}` });
    } else if ('uri' in p && p.uri) {
      contentParts.push({ type: 'input_image', image_url: p.uri });
    }
  }
  if (contentParts.length === 0) return null;

  const wireQuestions = Object.entries(input.questions).map(([name, q]) => {
    if (q.type === 'noul') {
      const instructions = [
        q.instructions,
        q.criteria?.true_description ? `Criteria for true:\n${q.criteria.true_description}` : undefined,
        q.criteria?.false_description ? `Criteria for false:\n${q.criteria.false_description}` : undefined,
      ]
        .filter(Boolean)
        .join('\n\n');
      return { type: 'predicate', name, instructions };
    }
    if (q.type === 'choice') {
      const entries = q.criteria
        ? Object.entries(q.criteria).map(([value, description]) => ({ value, description }))
        : (q.options ?? []).map((value) => ({ value }));
      return { type: 'choice', name, instructions: q.instructions, choices: entries };
    }
    return {
      type: 'score',
      name,
      instructions: q.instructions,
      levels: q.criteria.map((description, idx) => ({ label: String(idx), description })),
    };
  });

  const approxFallbackChars =
    text.length + parts.reduce((sum, p) => sum + (p.type === 'text' ? p.text.length : 1_200), 0);
  const model = input.model?.trim() || OPENAI_DECISION_MODEL;
  const doFetch = input.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    const res = await doFetch(OPENAI_DECISIONS_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        ...(input.promptCacheKey ? { prompt_cache_key: input.promptCacheKey } : {}),
        input: [{ role: 'user', content: contentParts }],
        questions: wireQuestions,
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const payload = (await res.json().catch(() => null)) as {
      answers?: Array<{
        type?: string;
        name?: string;
        probability?: number;
        noul?: number;
        choice?: string;
        score?: number;
        confidence?: number;
        probabilities?: Array<{ value: string; probability: number }> | Record<string, number>;
      }>;
      usage?: {
        input_tokens?: number;
        input_tokens_details?: { cached_tokens?: number };
      };
    } | null;
    if (!Array.isArray(payload?.answers)) return null;

    const answers: Record<string, DecisionAnswer> = {};
    for (const ans of payload.answers) {
      if (!ans || typeof ans.name !== 'string') continue;
      if (ans.type === 'predicate' || ans.type === 'noul') {
        const prob = typeof ans.probability === 'number' ? ans.probability : ans.noul;
        if (typeof prob === 'number' && Number.isFinite(prob)) {
          answers[ans.name] = { noul: prob, confidence: Math.max(prob, 1 - prob) };
        }
      } else if (ans.type === 'choice' || ans.type === 'score') {
        const probMap: Record<string, number> | undefined = Array.isArray(ans.probabilities)
          ? Object.fromEntries(ans.probabilities.map((p) => [p.value, p.probability]))
          : ans.probabilities && typeof ans.probabilities === 'object'
            ? ans.probabilities
            : undefined;
        answers[ans.name] = {
          ...(typeof ans.choice === 'string' ? { choice: ans.choice } : {}),
          ...(typeof ans.score === 'number' ? { score: ans.score } : {}),
          ...(typeof ans.confidence === 'number' ? { confidence: ans.confidence } : {}),
          ...(probMap ? { probabilities: probMap } : {}),
        };
      }
    }
    if (Object.keys(answers).length === 0) return null;

    const inputTokens = Math.max(
      1,
      Math.trunc(payload.usage?.input_tokens ?? Math.ceil(approxFallbackChars / 4)),
    );
    const cachedInputTokens = Math.min(
      inputTokens,
      Math.max(0, Math.trunc(payload.usage?.input_tokens_details?.cached_tokens ?? 0)),
    );
    const usage: LlmUsageMetrics = {
      inputTokens,
      cachedInputTokens,
      outputTokens: 0,
      thoughtTokens: 0,
      totalTokens: inputTokens,
      estimatedCostUsd: estimateLlmCostUsd(model, { inputTokens, cachedInputTokens, outputTokens: 0 }),
    };

    logLlmUsage({
      feature: input.feature ?? 'proactive_gate',
      model,
      usage,
      ...(input.userId ? { userId: input.userId } : {}),
      latencyMs: Date.now() - startedAt,
      meta: { provider: 'openai_decisions' },
    });

    return { answers, usage, model };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function runGeminiDecision(input: {
  apiKey?: string;
  /** Optional OpenAI API key for zero-output `/v1/decisions` (`gpt-6-luna`) fallback when Gemini is absent or fails. */
  openaiApiKey?: string;
  /** Optional cache key for OpenAI `/v1/decisions` ($0.01/1M cached input on prefixes >= 1,024 tokens). */
  promptCacheKey?: string;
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
  const apiKey = input.apiKey?.trim() ?? '';
  const openaiApiKey = input.openaiApiKey?.trim() ?? '';
  const text = input.inputText?.trim() ?? '';
  const parts = Array.isArray(input.inputParts) ? input.inputParts.filter(Boolean) : [];
  if ((!apiKey && !openaiApiKey) || (!text && parts.length === 0) || Object.keys(input.questions).length === 0) {
    return null;
  }

  const runOpenAiFallback = () =>
    openaiApiKey
      ? runOpenAiDecision({
          apiKey: openaiApiKey,
          ...(text ? { inputText: text } : {}),
          ...(parts.length > 0 ? { inputParts: parts } : {}),
          questions: input.questions,
          ...(input.promptCacheKey ? { promptCacheKey: input.promptCacheKey } : {}),
          ...(input.feature ? { feature: input.feature } : {}),
          ...(input.userId ? { userId: input.userId } : {}),
          ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        })
      : Promise.resolve(null);

  if (!apiKey) {
    return runOpenAiFallback();
  }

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
    if (!res.ok) return await runOpenAiFallback();
    const payload = (await res.json().catch(() => null)) as {
      answers?: Record<string, DecisionAnswer>;
      usageMetadata?: { promptTokenCount?: number; totalTokenCount?: number };
      usage?: { total_input_tokens?: number; input_tokens?: number; prompt_tokens?: number; total_tokens?: number };
    } | null;
    if (!payload?.answers || typeof payload.answers !== 'object') return await runOpenAiFallback();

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
    return await runOpenAiFallback();
  } finally {
    clearTimeout(timer);
  }
}
