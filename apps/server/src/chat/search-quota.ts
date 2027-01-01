/**
 * Monthly Google Search grounding quota tracker and Exa Answer fallback.
 *
 * Pure module (zero `cloudflare:workers` imports) so Workers, Durable Objects,
 * and Node unit tests can share quota tracking and fallback execution.
 */

import type { UserLocation } from '@eevee/shared';
import { emptyLlmUsage, logLlmUsage, roundUsd } from '../telemetry/llm-usage.js';

export const GOOGLE_GROUNDING_PROVIDER = 'google_grounding';
export const GOOGLE_GROUNDING_FREE_MONTHLY_LIMIT = 5_000;
export const EXA_ANSWER_URL = 'https://api.exa.ai/answer';
export const EXA_SEARCH_URL = 'https://api.exa.ai/search';
export const EXA_ANSWER_MODEL = 'exa';
/** List price for Exa `/answer` ($5 / 1,000 requests), used when `costDollars.total` is omitted. */
export const EXA_ANSWER_FALLBACK_COST_USD = 0.005;
/** List price for Exa `/search` `type: "lite"` ($4 / 1,000 requests, ~134ms p50). */
export const EXA_SEARCH_LITE_FALLBACK_COST_USD = 0.004;
/** List price for Exa `/search` `type: "auto"` ($7 / 1,000 requests, live-crawl capable). */
export const EXA_SEARCH_AUTO_FALLBACK_COST_USD = 0.007;
const MAX_SOURCES = 8;

const FRESH_OR_LIVE_QUERY_RE =
  /\b(today|tonight|right now|currently|live|latest|breaking|just happened|this week|yesterday|score|scores|standings|match|game|weather|forecast|temperature|flight status|exchange rate|stock price|share price|crypto price|traffic|open now|hours today|showtimes?|hoy|ahorita|ahora mismo|en vivo|últimas noticias|ultimas noticias|marcador|partido|clima|pron[oó]stico|tipo de cambio|precio hoy)\b/i;

/** Returns true when a web query needs live/real-time indexing where Exa `lite` cache may lag. */
export function isFreshOrLiveSearchQuery(query: string): boolean {
  return FRESH_OR_LIVE_QUERY_RE.test(query);
}

function buildExaUserLocation(location: UserLocation | null | undefined): Record<string, unknown> | undefined {
  if (!location) return undefined;
  const country = typeof location.country === 'string' && /^[A-Za-z]{2}$/.test(location.country.trim())
    ? location.country.trim().toUpperCase()
    : undefined;
  const hasCoords =
    typeof location.latitude === 'number' &&
    Number.isFinite(location.latitude) &&
    typeof location.longitude === 'number' &&
    Number.isFinite(location.longitude);
  if (!country && !hasCoords) return undefined;
  return {
    ...(country ? { country } : {}),
    ...(hasCoords ? { latitude: Math.round(location.latitude! * 10_000) / 10_000, longitude: Math.round(location.longitude! * 10_000) / 10_000 } : {}),
  };
}

const initializedDbs = new WeakSet<D1Database>();

export function currentUtcMonth(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 7);
}

export async function ensureSearchQuotaTable(db: D1Database): Promise<void> {
  if (initializedDbs.has(db)) return;
  await db
    .prepare(
      `create table if not exists search_quota_monthly (
        provider text not null,
        month text not null,
        used integer not null default 0,
        updated_at integer not null,
        primary key (provider, month)
      )`,
    )
    .run();
  initializedDbs.add(db);
}

export async function getGoogleGroundingMonthlyUsage(
  db: D1Database,
  now = Date.now(),
): Promise<number> {
  try {
    await ensureSearchQuotaTable(db);
    const row = await db
      .prepare('select used from search_quota_monthly where provider = ? and month = ?')
      .bind(GOOGLE_GROUNDING_PROVIDER, currentUtcMonth(now))
      .first<{ used?: number }>();
    const used = typeof row?.used === 'number' && Number.isFinite(row.used) ? Math.trunc(row.used) : 0;
    return Math.max(0, used);
  } catch {
    return 0;
  }
}

export async function recordGoogleGroundingUsage(
  db: D1Database,
  queries: number,
  now = Date.now(),
): Promise<number> {
  const delta = Math.max(1, Math.trunc(Number.isFinite(queries) ? queries : 1));
  try {
    await ensureSearchQuotaTable(db);
    const row = await db
      .prepare(
        `insert into search_quota_monthly (provider, month, used, updated_at)
         values (?, ?, ?, ?)
         on conflict (provider, month) do update set
           used = used + excluded.used,
           updated_at = excluded.updated_at
         returning used`,
      )
      .bind(GOOGLE_GROUNDING_PROVIDER, currentUtcMonth(now), delta, now)
      .first<{ used?: number }>();
    return typeof row?.used === 'number' && Number.isFinite(row.used) ? Math.max(0, Math.trunc(row.used)) : delta;
  } catch {
    return 0;
  }
}

export function isGoogleQuotaFallbackError(status: number, message: string): boolean {
  if (status === 429) return true;
  return status === 403 && /quota|billing|limit|exceeded/i.test(message);
}

interface ExaAnswerCitation {
  url?: unknown;
  title?: unknown;
}

interface ExaAnswerResponse {
  answer?: unknown;
  requestId?: unknown;
  citations?: ExaAnswerCitation[];
  costDollars?: {
    total?: unknown;
  };
  error?: unknown;
  message?: unknown;
}

interface ExaSearchResultItem {
  url?: unknown;
  title?: unknown;
  publishedDate?: unknown;
  highlights?: unknown;
  text?: unknown;
}

interface ExaSearchResponse {
  results?: ExaSearchResultItem[];
  requestId?: unknown;
  costDollars?: {
    total?: unknown;
  };
  error?: unknown;
  message?: unknown;
}

/**
 * Fast, direct Exa `/search` retrieval (`type: "lite"` ~$4/1k, ~134ms p50, or `type: "auto"` ~$7/1k)
 * returning verbatim highlights + canonical URLs directly to Eevee's outer chat model,
 * eliminating Exa `/answer`'s redundant inner LLM synthesis pass.
 */
function invokeFetch(
  fetchImpl: typeof fetch | undefined,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  return fetchImpl && fetchImpl !== globalThis.fetch
    ? fetchImpl(input, init)
    : globalThis.fetch(input, init);
}

export async function runExaLiteSearch(
  exaApiKey: string,
  query: string,
  opts: {
    today: string;
    searchType?: 'lite' | 'auto';
    numResults?: number;
    maxHighlightChars?: number;
    location?: UserLocation | null;
    reason: 'exa_primary' | 'monthly_limit_reached' | 'no_gemini_key' | `gemini_${number}`;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8_000);
  const startedAt = Date.now();
  const searchType = opts.searchType ?? 'lite';
  const numResults = Math.max(1, Math.min(opts.numResults ?? 5, 8));
  const maxCharacters = Math.max(200, Math.min(opts.maxHighlightChars ?? 800, 1_500));
  const userLocation = buildExaUserLocation(opts.location);

  try {
    const res = await invokeFetch(opts.fetchImpl, EXA_SEARCH_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': exaApiKey,
      },
      body: JSON.stringify({
        query,
        type: searchType,
        numResults,
        ...(userLocation ? { userLocation } : {}),
        contents: {
          highlights: { maxCharacters },
        },
      }),
      signal: controller.signal,
    });

    const data = (await res.json().catch(() => null)) as ExaSearchResponse | null;
    if (!res.ok) {
      const msg =
        (typeof data?.error === 'string' && data.error) ||
        (typeof data?.message === 'string' && data.message) ||
        `HTTP ${res.status}`;
      return { ok: false, error: `Exa search failed (${res.status}): ${msg}` };
    }

    const seenUrls = new Set<string>();
    const sources: Array<{ title: string; url: string }> = [];
    const snippets: string[] = [];

    for (const item of Array.isArray(data?.results) ? data.results : []) {
      const url = typeof item?.url === 'string' ? item.url.trim() : '';
      const validUrl = Boolean(url && /^https?:\/\//i.test(url));
      const title =
        typeof item?.title === 'string' && item.title.trim() ? item.title.trim() : validUrl ? url : '';
      if (validUrl) {
        const key = url.toLowerCase();
        if (!seenUrls.has(key) && sources.length < MAX_SOURCES) {
          seenUrls.add(key);
          sources.push({ title: title || url, url });
        }
      }
      const rawHighlights = Array.isArray(item?.highlights)
        ? item.highlights.filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
        : [];
      const excerpt = (
        rawHighlights.length > 0
          ? rawHighlights.join(' … ')
          : typeof item?.text === 'string'
            ? item.text
            : ''
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxCharacters);
      const rawDate = typeof item?.publishedDate === 'string' ? item.publishedDate.trim() : '';
      const dateMatch = /^(\d{4}-\d{2}-\d{2})/.exec(rawDate);
      const datePrefix = dateMatch ? `[${dateMatch[1]}] ` : '';
      if (excerpt) {
        snippets.push(title ? `${datePrefix}${title}: ${excerpt}` : `${datePrefix}${excerpt}`);
      }
    }

    const summary = snippets.join('\n\n').slice(0, 3_600).trim();
    const fallbackCost =
      searchType === 'auto' ? EXA_SEARCH_AUTO_FALLBACK_COST_USD : EXA_SEARCH_LITE_FALLBACK_COST_USD;
    const rawCost = data?.costDollars?.total;
    const estimatedCostUsd =
      typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0
        ? roundUsd(rawCost)
        : fallbackCost;

    logLlmUsage({
      feature: 'web_search',
      model: `exa-search-${searchType}`,
      usage: { ...emptyLlmUsage(), estimatedCostUsd },
      latencyMs: Date.now() - startedAt,
      meta: {
        provider: 'exa',
        searchType,
        reason: opts.reason,
        ...(typeof data?.requestId === 'string' && data.requestId ? { requestId: data.requestId } : {}),
      },
    });

    return {
      ok: true,
      payload: {
        query,
        asOf:
          searchType === 'auto'
            ? `${opts.today}, live results. Trust them over what you remember, even when they are newer. Only state claims supported by these snippets; verify any other product or premise before stating or denying it.`
            : `${opts.today}, indexed web snippets (check [YYYY-MM-DD] dates when shown). Trust recent snippets over what you remember, and never fill gaps or deny uncovered products/premises from memory without calling web_search.`,
        summary: summary || 'No results found.',
        ...(sources.length > 0 ? { sources } : {}),
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function runExaAnswerSearch(
  exaApiKey: string,
  query: string,
  opts: {
    systemPrompt: string;
    today: string;
    reason: 'exa_primary' | 'monthly_limit_reached' | 'no_gemini_key' | `gemini_${number}`;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 10_000);
  const startedAt = Date.now();

  try {
    const res = await invokeFetch(opts.fetchImpl, EXA_ANSWER_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': exaApiKey,
      },
      // Pin model to `exa` and keep `text: false` so citations never bloat token usage or cost.
      body: JSON.stringify({
        query,
        model: EXA_ANSWER_MODEL,
        text: false,
        systemPrompt: opts.systemPrompt,
      }),
      signal: controller.signal,
    });

    const data = (await res.json().catch(() => null)) as ExaAnswerResponse | null;
    if (!res.ok) {
      const msg =
        (typeof data?.error === 'string' && data.error) ||
        (typeof data?.message === 'string' && data.message) ||
        `HTTP ${res.status}`;
      return { ok: false, error: `Exa search failed (${res.status}): ${msg}` };
    }

    const summary = typeof data?.answer === 'string' ? data.answer.trim() : '';
    const seenUrls = new Set<string>();
    const sources: Array<{ title: string; url: string }> = [];
    for (const citation of Array.isArray(data?.citations) ? data.citations : []) {
      const url = typeof citation?.url === 'string' ? citation.url.trim() : '';
      if (!url || !/^https?:\/\//i.test(url)) continue;
      const key = url.toLowerCase();
      if (seenUrls.has(key)) continue;
      seenUrls.add(key);
      const title =
        typeof citation?.title === 'string' && citation.title.trim() ? citation.title.trim() : url;
      sources.push({ title, url });
      if (sources.length >= MAX_SOURCES) break;
    }

    const rawCost = data?.costDollars?.total;
    const estimatedCostUsd =
      typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0
        ? roundUsd(rawCost)
        : EXA_ANSWER_FALLBACK_COST_USD;

    logLlmUsage({
      feature: 'web_search',
      model: 'exa-answer',
      usage: { ...emptyLlmUsage(), estimatedCostUsd },
      latencyMs: Date.now() - startedAt,
      meta: {
        provider: 'exa',
        reason: opts.reason,
        ...(typeof data?.requestId === 'string' && data.requestId ? { requestId: data.requestId } : {}),
      },
    });

    return {
      ok: true,
      payload: {
        query,
        asOf: `${opts.today}, live results. Trust them over what you remember, even when they are newer.`,
        summary: summary || 'No results found.',
        ...(sources.length > 0 ? { sources } : {}),
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}
