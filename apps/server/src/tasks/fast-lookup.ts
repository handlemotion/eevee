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
import { runGeminiDecision } from '../proactive/decision-model.js';
import { emptyLlmUsage, type LlmUsageMetrics } from '../telemetry/llm-usage.js';

export const FAST_LOOKUP_SIMPLE_MODEL = 'gpt-6-luna';
export const FAST_LOOKUP_RESEARCH_MODEL = 'gpt-6.1-terra';

export interface ZeroVmLookupClassification {
  eligible: boolean;
  reason: string;
  preferredModel: typeof FAST_LOOKUP_SIMPLE_MODEL | typeof FAST_LOOKUP_RESEARCH_MODEL;
  complexity: 'simple' | 'research';
  /** Explicit public http(s) URLs eligible for direct Worker-side fetch without waking a VM. */
  directUrls?: string[];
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

const URL_READ_INTENT_PATTERN =
  /\b(read|check|extract|summarize|summary|tldr|tl;dr|key points|pricing|tiers|docs?|documentation|article|post|page|what does|what is|explain|lee|resume|resumen|revisa)\b/i;

const PRIVATE_OR_METADATA_HOST_RE =
  /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|100\.100\.100\.200|fd00:ec2::254|metadata\.google\.internal|metadata\.goog)$/i;

/** Extracts up to 2 explicit public http(s) URLs safe for direct Worker-side fetch. */
export function extractPublicUrls(description: string): string[] {
  const matches = description.match(/https?:\/\/[^\s<>"'`]+/gi) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?)}\]]+$/, '');
    try {
      const u = new URL(cleaned);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (!host || PRIVATE_OR_METADATA_HOST_RE.test(host) || host.endsWith('.local') || host.endsWith('.internal')) {
        continue;
      }
      const norm = u.toString();
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
        if (out.length >= 2) break;
      }
    } catch {
      // ignore malformed URL
    }
  }
  return out;
}

function stripHtmlForFastLookup(html: string): { title: string | null; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? titleMatch[1]!.replace(/\s+/g, ' ').trim() || null : null;
  const text = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:p|div|section|article|main|header|footer|aside|nav|li|ul|ol|tr|td|th|table|blockquote|pre|h[1-6]|br|hr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text };
}

const DIRECT_BOT_WALL_RE =
  /\b(?:just a moment\.\.\.|verify you are human|checking your browser|cf-turnstile|challenge-platform|attention required!\s*\|\s*cloudflare|access denied|datadome|perimeterx|please enable javascript)\b/i;

const DIRECT_SPA_SHELL_RE = /id=["'](?:root|app|__next|__nuxt)["']|__NEXT_DATA__|window\.__INITIAL_STATE__/i;

async function fetchPublicUrlDirectly(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<
  | { ok: true; title: string; url: string; content: string }
  | { ok: false; needsBrowser: boolean; reason: string }
> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; EeveeBot/1.0; +https://eevee.work)',
        accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
      },
      signal: ctrl.signal,
    });
    const finalUrl = res.url || url;
    try {
      const finalHost = new URL(finalUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (PRIVATE_OR_METADATA_HOST_RE.test(finalHost)) {
        return { ok: false, needsBrowser: false, reason: 'blocked_redirect_host' };
      }
    } catch {
      // ignore
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const isText =
      !ct || ct.startsWith('text/') || ct.includes('json') || ct.includes('xml') || ct.includes('xhtml');
    if (!isText) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, needsBrowser: true, reason: `non_text:${ct}` };
    }
    const raw = (await res.text()).slice(0, 512_000);
    if (ct.includes('json')) {
      return { ok: res.ok, title: finalUrl, url: finalUrl, content: raw.slice(0, 12_000) } as
        | { ok: true; title: string; url: string; content: string }
        | { ok: false; needsBrowser: boolean; reason: string };
    }
    const { title, text } = stripHtmlForFastLookup(raw);
    if (
      ((res.status === 403 || res.status === 429 || res.status === 503) && DIRECT_BOT_WALL_RE.test(raw)) ||
      DIRECT_BOT_WALL_RE.test(text.slice(0, 1_500)) ||
      (raw.length > 4_000 && text.length < 180 && DIRECT_SPA_SHELL_RE.test(raw))
    ) {
      return { ok: false, needsBrowser: true, reason: 'url_needs_browser' };
    }
    if (!res.ok || text.length < 40) {
      return { ok: false, needsBrowser: true, reason: `http_${res.status}` };
    }
    return { ok: true, title: title || finalUrl, url: finalUrl, content: text.slice(0, 12_000) };
  } catch (err) {
    return { ok: false, needsBrowser: true, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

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

  const directUrls = extractPublicUrls(desc);
  if (directUrls.length > 0 && (LOOKUP_INTENT_PATTERN.test(desc) || URL_READ_INTENT_PATTERN.test(desc))) {
    const isComplex = COMPLEX_LOOKUP_PATTERN.test(desc) || directUrls.length > 1 || desc.length > 180;
    return {
      eligible: true,
      reason: 'direct_url_read',
      preferredModel: isComplex ? FAST_LOOKUP_RESEARCH_MODEL : FAST_LOOKUP_SIMPLE_MODEL,
      complexity: isComplex ? 'research' : 'simple',
      directUrls,
    };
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
      searchProvider: 'exa' | 'direct_http';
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
  /** When set, verifies Exa `/answer` sufficiency in ~120ms via `gemini-decision-2` ($0 output) instead of running a redundant middle LLM re-synthesis. */
  geminiApiKey?: string;
  /** Optional pre-computed `gemini-decision-2` eligibility hint from `routeDelegatedTaskWithDecision`. */
  decisionRoute?: {
    eligible: boolean;
    complexity: 'simple' | 'research';
    vmProb?: number;
  };
  userId?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<ZeroVmLookupResult> {
  let classification = classifyZeroVmLookup({
    description: input.description,
    target: input.target,
    inputNames: input.inputNames,
  });
  // Allow a confident Decision 2 pre-route to unlock read-only lookups phrased in other languages
  // or tripped by soft keyword regexes (e.g. "explain exit code 137", "Amazon return policy"),
  // while always respecting hard safety disqualifiers (computer, sealed inputs, login, checkout, visual).
  const SOFT_REGEX_OVERRIDABLE = new Set([
    'no_read_only_lookup_intent',
    'coding_or_shell',
    'explicit_browser',
    'interactive_availability',
  ]);
  const canOverrideWithDecision =
    Boolean(input.decisionRoute?.eligible) &&
    (classification.reason === 'no_read_only_lookup_intent' ||
      (SOFT_REGEX_OVERRIDABLE.has(classification.reason) &&
        typeof input.decisionRoute?.vmProb === 'number' &&
        input.decisionRoute.vmProb <= 0.15));
  if (!classification.eligible && canOverrideWithDecision && input.decisionRoute) {
    const directUrls = extractPublicUrls(input.description);
    classification = {
      eligible: true,
      reason: directUrls.length > 0 ? 'direct_url_read' : 'decision_zero_vm_lookup',
      preferredModel:
        input.decisionRoute.complexity === 'research' ? FAST_LOOKUP_RESEARCH_MODEL : FAST_LOOKUP_SIMPLE_MODEL,
      complexity: input.decisionRoute.complexity,
      ...(directUrls.length > 0 ? { directUrls } : {}),
    };
  }
  if (!classification.eligible) {
    return { ok: false, fallbackReason: classification.reason, classification };
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const openAiApiKey = input.openAiApiKey?.trim() || '';
  const geminiApiKey = input.geminiApiKey?.trim() || '';

  // Direct Worker-side URL fetch fast path: skip Exa AND Fly VM for public page/doc/API reads.
  if (classification.directUrls && classification.directUrls.length > 0) {
    const fetched = await Promise.all(
      classification.directUrls.map((u) => fetchPublicUrlDirectly(u, input.timeoutMs ?? 8_000, fetchImpl)),
    );
    const okPages = fetched.filter((r): r is { ok: true; title: string; url: string; content: string } => r.ok);
    if (okPages.length === 0) {
      const firstFail = fetched.find((r): r is { ok: false; needsBrowser: boolean; reason: string } => !r.ok);
      return { ok: false, fallbackReason: firstFail?.reason || 'url_needs_browser', classification };
    }

    const sources: ZeroVmLookupSource[] = okPages.map((p) => ({ title: p.title, url: p.url }));
    const combinedText = okPages
      .map((p, i) => `Source ${i + 1}: ${p.title} (${p.url})\n${p.content.slice(0, 6_000)}`)
      .join('\n\n---\n\n');

    let usage = emptyLlmUsage();
    let answer = okPages.length === 1 ? okPages[0]!.content.slice(0, 3_500) : combinedText.slice(0, 4_500);
    let usedModel = 'direct-http';
    let verifiedByDecision = false;

    // Fast path: verify fetched public page sufficiency in ~120ms via Decision 2 ($0 output)
    // instead of spending ~800ms on a redundant middle generative synthesis call before chat replies.
    if (geminiApiKey) {
      const check = await runGeminiDecision({
        apiKey: geminiApiKey,
        ...(openAiApiKey ? { openaiApiKey: openAiApiKey } : {}),
        inputText: `Request:\n${input.description.trim().slice(0, 600)}\n\nFetched content:\n${combinedText.slice(0, 4_000)}`,
        feature: 'task_decision',
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        timeoutMs: Math.min(input.timeoutMs ?? 8_000, 2_500),
        questions: {
          answers_question: {
            type: 'noul',
            instructions: 'Does the Fetched content contain the concrete facts needed to answer the Request?',
          },
          needs_live_browser: {
            type: 'noul',
            instructions:
              'Is the Fetched content incomplete, JS-gated, blocked, or missing interactive page state that requires opening a real browser?',
          },
        },
      }).catch(() => null);

      if (check) {
        usage = check.usage;
        usedModel = check.model;
        verifiedByDecision = true;
        const answersProb = check.answers.answers_question?.noul ?? 1;
        const browserProb = check.answers.needs_live_browser?.noul ?? 0;
        if (browserProb >= 0.6 || answersProb < 0.45) {
          return { ok: false, fallbackReason: 'decision_requested_browser', classification };
        }
      }
    }

    if (!verifiedByDecision && openAiApiKey) {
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
          'You are answering a user request directly from the fetched public webpage text below. ' +
          'Stick strictly to the provided text. If the page content is incomplete, JS-gated, or requires opening a real browser to answer, reply with exactly [NEEDS_BROWSER]. ' +
          'Be concise and direct.',
        prompt: `Request:\n${input.description.trim()}\n\nFetched content:\n${combinedText}`,
        onUsage: (u) => {
          usage = u;
        },
      });

      if (synthesized?.includes('[NEEDS_BROWSER]')) {
        return { ok: false, fallbackReason: 'model_requested_browser', classification };
      }
      if (synthesized && synthesized.trim()) {
        answer = synthesized.trim();
        usedModel = classification.preferredModel;
      }
    }

    return {
      ok: true,
      answer,
      sources,
      model: usedModel,
      complexity: classification.complexity,
      latencyMs: Math.max(0, Date.now() - startedAt),
      usage,
      searchProvider: 'direct_http',
    };
  }

  const exaApiKey = input.exaApiKey?.trim() || '';
  if (!exaApiKey) {
    return { ok: false, fallbackReason: 'exa_not_configured', classification };
  }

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
  let usedModel = 'exa-answer';

  // Fast path: Exa `/answer` already synthesized `rawSummary`, and the outer chat agent will phrase
  // it in Eevee's voice. Verify completeness/browser-need with a single 120ms `gemini-decision-2`
  // pass ($0 output) instead of paying 600–1,450ms for a redundant middle generative call.
  let verifiedByDecision = false;
  if (geminiApiKey) {
    const check = await runGeminiDecision({
      apiKey: geminiApiKey,
      ...(openAiApiKey ? { openaiApiKey: openAiApiKey } : {}),
      inputText: `Question:\n${input.description.trim().slice(0, 600)}\n\nSearch summary:\n${rawSummary.slice(0, 3_500)}\n\nSources:\n${sources.map((s, i) => `${i + 1}. ${s.title} — ${s.url}`).join('\n')}`,
      feature: 'task_decision',
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      timeoutMs: Math.min(input.timeoutMs ?? 8_000, 2_500),
      questions: {
        answers_question: {
          type: 'noul',
          instructions: 'Does the Search summary directly and accurately answer the Question with concrete facts?',
        },
        needs_live_browser: {
          type: 'noul',
          instructions:
            'Are the search results incomplete, outdated, or missing live interactive data (such as real-time checkout totals, seat availability, or logged-in details) that require opening a real browser?',
        },
      },
    }).catch(() => null);

    if (check) {
      usage = check.usage;
      usedModel = check.model;
      verifiedByDecision = true;
      const answersProb = check.answers.answers_question?.noul ?? 1;
      const browserProb = check.answers.needs_live_browser?.noul ?? 0;
      if (browserProb >= 0.6 || answersProb < 0.45) {
        return { ok: false, fallbackReason: 'decision_requested_browser', classification };
      }
    }
  }

  if (!verifiedByDecision && openAiApiKey) {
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
      usedModel = classification.preferredModel;
    }
  }

  return {
    ok: true,
    answer,
    sources,
    model: usedModel,
    complexity: classification.complexity,
    latencyMs: Math.max(0, Date.now() - startedAt),
    usage,
    searchProvider: 'exa',
  };
}
