/**
 * Monthly Google Search grounding quota tracker and Exa Answer fallback.
 *
 * Pure module (zero `cloudflare:workers` imports) so Workers, Durable Objects,
 * and Node unit tests can share quota tracking and fallback execution.
 */

import { emptyLlmUsage, logLlmUsage, roundUsd } from '../telemetry/llm-usage.js';

export const GOOGLE_GROUNDING_PROVIDER = 'google_grounding';
export const GOOGLE_GROUNDING_FREE_MONTHLY_LIMIT = 5_000;
export const EXA_ANSWER_URL = 'https://api.exa.ai/answer';
export const EXA_ANSWER_MODEL = 'exa';
/** List price for Exa `/answer` ($5 / 1,000 requests), used when `costDollars.total` is omitted. */
export const EXA_ANSWER_FALLBACK_COST_USD = 0.005;
const MAX_SOURCES = 8;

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
  const doFetch = opts.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 10_000);
  const startedAt = Date.now();

  try {
    const res = await doFetch(EXA_ANSWER_URL, {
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
