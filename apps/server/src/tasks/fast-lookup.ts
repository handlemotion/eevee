/**
 * Zero-VM fast path for pure read-only web/info lookups.
 *
 * When a delegated task only needs public factual or comparative web info (no Chrome
 * UI, no login, no checkout, no screenshots, no shell/git/files), running Exa search
 * + `gpt-6-luna` / `gpt-6.1-terra` directly inside the Cloudflare Worker returns an
 * answer in ~1–2s without waking a Fly Machine. Anything uncertain or interactive
 * falls back cleanly to the hosted Fly task engine.
 */

import { runExaAnswerSearch } from '../chat/search-quota.js';
import { runOpenAiLunaCompletion } from '../openai/responses-chat.js';
import { emptyLlmUsage, type LlmUsageMetrics } from '../telemetry/llm-usage.js';

export const FAST_LOOKUP_SIMPLE_MODEL = 'gpt-6-luna';
export const FAST_LOOKUP_RESEARCH_MODEL = 'gpt-6.1-terra';

export interface ZeroVmLookupClassification {
  eligible: boolean;
  reason: string;
  preferredModel: typeof FAST_LOOKUP_SIMPLE_MODEL | typeof FAST_LOOKUP_RESEARCH_MODEL;
  complexity: 'simple' | 'research';
}

const DISQUALIFYING_PATTERNS: Array<[string, RegExp]> = [
  ['login_or_portal', /\b(log\s?in|sign\s?in|portal|dashboard|my account|password|2fa|otp|authenticated|logged[- ]in|iniciar sesi[oó]n|mi cuenta)\b/i],
  ['checkout_or_booking', /\b(buy|purchase|order|checkout|add to cart|book|reserve|reservation|pay|payment|cancel subscription|refund|support ticket|submit|fill out|form|apply|compra(r)?|reserva(r)?|paga(r)?|carrito)\b/i],
  ['interactive_availability', /\b(seat map|seats?|movie times?|showtimes?|inventory|in stock|stock status|time slot|live price|shipped total|shipping quote|duty quote|duties|boletos?|asientos?)\b/i],
  ['visual_or_screenshot', /\b(screenshot|screen ?shot|capture|visual|look at the page|inspect the ui|image of|photo of|captura|pantalla)\b/i],
  ['coding_or_shell', /\b(code|repo|repository|git|github|pull request|\bpr\b|commit|branch|deploy|build|test|debug|script|terminal|shell|ssh|file|csv|pdf|xlsx|spreadsheet|download|upload|archive|zip)\b/i],
  ['explicit_browser', /\b(open (?:the )?(?:browser|site|page|store)|use (?:a |the )?browser|on (?:amazon|mercadolibre|ebay|mouser|digikey|seeed|best ?buy)|direct (?:buy|store|product) link|click|scroll|navigate)\b/i],
];

const LOOKUP_INTENT_PATTERN =
  /\b(what is|what's|who is|when is|where is|how much|how many|compare|comparison|difference between|vs\.?|versus|summary|summarize|explain|look up|lookup|find out|research|overview|latest|current|news|release date|price range|specs?|specifications?|hours|rating|reviews?|que es|cu[aá]l es|cu[aá]nto|compara|resumen|busca|investiga)\b/i;

const COMPLEX_LOOKUP_PATTERN =
  /\b(compare|comparison|difference between|vs\.?|versus|pros and cons|trade[- ]?offs?|deep|research|overview|summarize multiple|best \d+|top \d+|alternatives?)\b/i;

/**
 * Conservatively decides whether a task can be answered directly from the Worker
 * without waking a Fly Machine.
 */
export function classifyZeroVmLookup(input: {
  description: string;
  target?: 'auto' | 'cloud' | 'computer';
  inputNames?: string[];
}): ZeroVmLookupClassification {
  const desc = input.description.trim();
  if (!desc) {
    return { eligible: false, reason: 'empty_description', preferredModel: FAST_LOOKUP_SIMPLE_MODEL, complexity: 'simple' };
  }
  if (input.target === 'computer') {
    return { eligible: false, reason: 'computer_target', preferredModel: FAST_LOOKUP_SIMPLE_MODEL, complexity: 'simple' };
  }
  if (input.inputNames && input.inputNames.length > 0) {
    return { eligible: false, reason: 'has_sealed_inputs', preferredModel: FAST_LOOKUP_SIMPLE_MODEL, complexity: 'simple' };
  }

  for (const [reason, pattern] of DISQUALIFYING_PATTERNS) {
    if (pattern.test(desc)) {
      return { eligible: false, reason, preferredModel: FAST_LOOKUP_SIMPLE_MODEL, complexity: 'simple' };
    }
  }

  if (!LOOKUP_INTENT_PATTERN.test(desc)) {
    return { eligible: false, reason: 'no_read_only_lookup_intent', preferredModel: FAST_LOOKUP_SIMPLE_MODEL, complexity: 'simple' };
  }

  const isComplex = COMPLEX_LOOKUP_PATTERN.test(desc) || desc.length > 180;
  return {
    eligible: true,
    reason: isComplex ? 'read_only_research' : 'read_only_lookup',
    preferredModel: isComplex ? FAST_LOOKUP_RESEARCH_MODEL : FAST_LOOKUP_SIMPLE_MODEL,
    complexity: isComplex ? 'research' : 'simple',
  };
}

export interface ZeroVmLookupSource {
  title: string;
  url: string;
}

export type ZeroVmLookupResult =
  | {
      ok: true;
      answer: string;
      sources: ZeroVmLookupSource[];
      model: string;
      complexity: 'simple' | 'research';
      latencyMs: number;
      usage: LlmUsageMetrics;
      searchProvider: 'exa';
    }
  | {
      ok: false;
      fallbackReason: string;
      classification: ZeroVmLookupClassification;
    };

/**
 * Executes the zero-VM lookup using Exa `/answer` + `gpt-6-luna` / `gpt-6.1-terra`.
 * Returns `{ ok: false, fallbackReason }` on any failure so callers fall back seamlessly
 * to the hosted Fly task engine.
 */
export async function runZeroVmLookup(input: {
  description: string;
  target?: 'auto' | 'cloud' | 'computer';
  inputNames?: string[];
  exaApiKey?: string;
  openAiApiKey?: string;
  userId?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<ZeroVmLookupResult> {
  const classification = classifyZeroVmLookup({
    description: input.description,
    target: input.target,
    inputNames: input.inputNames,
  });
  if (!classification.eligible) {
    return { ok: false, fallbackReason: classification.reason, classification };
  }

  const exaApiKey = input.exaApiKey?.trim() || '';
  if (!exaApiKey) {
    return { ok: false, fallbackReason: 'exa_not_configured', classification };
  }

  const startedAt = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  const exaRes = await runExaAnswerSearch(exaApiKey, input.description.trim(), {
    systemPrompt:
      'Answer concisely with verified public facts and direct source URLs. If live interactive browsing is required, say so clearly.',
    today,
    reason: 'exa_primary',
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });

  if (!exaRes.ok) {
    return { ok: false, fallbackReason: `exa_error:${exaRes.error}`, classification };
  }

  const rawSummary = typeof exaRes.payload.summary === 'string' ? exaRes.payload.summary.trim() : '';
  const rawSources = Array.isArray(exaRes.payload.sources) ? exaRes.payload.sources : [];
  const sources: ZeroVmLookupSource[] = rawSources
    .map((s) => {
      if (!s || typeof s !== 'object') return null;
      const rec = s as { title?: unknown; url?: unknown };
      const url = typeof rec.url === 'string' ? rec.url.trim() : '';
      if (!url.startsWith('https://') && !url.startsWith('http://')) return null;
      const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : url;
      return { title, url };
    })
    .filter((s): s is ZeroVmLookupSource => s !== null)
    .slice(0, 6);

  if (!rawSummary || rawSummary === 'No results found.') {
    return { ok: false, fallbackReason: 'empty_search_results', classification };
  }

  let usage = emptyLlmUsage();
  let answer = rawSummary;
  const openAiApiKey = input.openAiApiKey?.trim() || '';

  if (openAiApiKey) {
    const synthesized = await runOpenAiLunaCompletion({
      apiKey: openAiApiKey,
      model: classification.preferredModel,
      reasoningEffort: classification.complexity === 'research' ? 'low' : 'none',
      maxOutputTokens: classification.complexity === 'research' ? 700 : 350,
      timeoutMs: input.timeoutMs ?? 8_000,
      feature: 'web_search',
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      systemInstruction:
        'You are synthesizing a direct, accurate, concise answer from verified web search results. ' +
        'Stick strictly to the provided facts. If the results are incomplete, outdated, or require opening a live interactive page to confirm, reply with exactly [NEEDS_BROWSER]. ' +
        'Do not add markdown links or preamble.',
      prompt: `Question:\n${input.description.trim()}\n\nSearch summary:\n${rawSummary.slice(0, 4_000)}\n\nSources:\n${sources.map((s, i) => `${i + 1}. ${s.title} — ${s.url}`).join('\n')}`,
      onUsage: (u) => {
        usage = u;
      },
    });

    if (synthesized?.includes('[NEEDS_BROWSER]')) {
      return { ok: false, fallbackReason: 'model_requested_browser', classification };
    }
    if (synthesized && synthesized.trim()) {
      answer = synthesized.trim();
    }
  }

  return {
    ok: true,
    answer,
    sources,
    model: openAiApiKey ? classification.preferredModel : 'exa-answer',
    complexity: classification.complexity,
    latencyMs: Math.max(0, Date.now() - startedAt),
    usage,
    searchProvider: 'exa',
  };
}
