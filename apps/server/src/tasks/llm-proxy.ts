/**
 * Authenticated, metered LLM proxy for Eevee's hosted task engine (`runner: 'eevee'`).
 *
 * Security & cost guarantees:
 * - Fly Machines NEVER receive `OPENAI_API_KEY` or `GEMINI_API_KEY`.
 * - Every call is authenticated by the task-scoped HMAC token (`task_v1.<userId>.<taskId>.<mac>`),
 *   which is automatically invalid once the task finishes, fails, or is cancelled.
 * - Only explicitly allowlisted hosted task models can be called (blocks prompt-injected model escalation).
 * - Enforces both the user's monthly credit allowance (`checkHostedEntitlement`) and a per-task USD spend cap.
 * - Meters exact upstream token usage into `usage_events` (`kind: 'fly_task'`) and logs `[llm/usage]`.
 */

import {
  DEFAULT_HOSTED_TASK_MAX_USD,
  EEVEE_PLAN,
  computeTaskLlmCredits,
} from '@eevee/shared';
import {
  checkHostedEntitlement,
  maybeScheduleBulkFlush,
  recordUsageEvent,
} from '../billing/store.js';
import type { Env } from '../env.js';
import {
  estimateLlmCostUsd,
  extractGeminiUsage,
  logLlmUsage,
  roundUsd,
  type GeminiUsageMetadata,
  type LlmUsageMetrics,
} from '../telemetry/llm-usage.js';
import type { VerifiedTaskToken } from './runtime-auth.js';
import { recordTaskLlmCallStats } from './economics.js';
import { runOpenAiDecision, type DecisionInputPart, type DecisionQuestionSpec } from '../proactive/decision-model.js';

export const HOSTED_TASK_DEFAULT_MODEL = 'gpt-6.1-terra';
export const HOSTED_TASK_CHEAP_MODEL = 'gpt-6-luna';
export const HOSTED_TASK_HAIKU_MODEL = 'claude-haiku-5-5';
export const HOSTED_TASK_ANTHROPIC_ADVISOR_MODEL = 'claude-sonnet-5-6';
export const HOSTED_TASK_ESCALATION_MODEL = 'gemini-helium';
export const HOSTED_TASK_DECISION_MODEL = 'gemini-decision-2';

export const ALLOWED_HOSTED_TASK_OPENAI_MODELS: ReadonlySet<string> = new Set([
  'gpt-6.1-terra',
  'gpt-6-luna',
]);

export const ALLOWED_HOSTED_TASK_ANTHROPIC_MODELS: ReadonlySet<string> = new Set([
  'claude-haiku-5-5',
]);

export const ALLOWED_HOSTED_TASK_ANTHROPIC_ADVISOR_MODELS: ReadonlySet<string> = new Set([
  'claude-sonnet-5-6',
  'claude-opus-5-6',
]);

export const ALLOWED_HOSTED_TASK_GOOGLE_MODELS: ReadonlySet<string> = new Set([
  'gemini-helium',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
]);

export const ALLOWED_HOSTED_TASK_DECISION_MODELS: ReadonlySet<string> = new Set([
  'gemini-decision-2',
]);

export function hasHostedTaskModelConfigured(env: Env): boolean {
  return Boolean(
    env.OPENAI_API_KEY?.trim() ||
      env.ANTHROPIC_API_KEY?.trim() ||
      env.GEMINI_API_KEY?.trim(),
  );
}

export function resolveHostedTaskDefaultModel(env: Env, accountModel?: string | null): string {
  const requested = accountModel?.trim() || env.EEVEE_TASK_MODEL?.trim() || '';
  if (requested) {
    if (ALLOWED_HOSTED_TASK_OPENAI_MODELS.has(requested) && env.OPENAI_API_KEY?.trim()) return requested;
    if (ALLOWED_HOSTED_TASK_ANTHROPIC_MODELS.has(requested) && env.ANTHROPIC_API_KEY?.trim()) return requested;
    if (ALLOWED_HOSTED_TASK_GOOGLE_MODELS.has(requested) && env.GEMINI_API_KEY?.trim()) return requested;
  }
  if (env.OPENAI_API_KEY?.trim()) return HOSTED_TASK_DEFAULT_MODEL;
  if (env.ANTHROPIC_API_KEY?.trim()) return HOSTED_TASK_HAIKU_MODEL;
  if (env.GEMINI_API_KEY?.trim()) return HOSTED_TASK_ESCALATION_MODEL;
  return HOSTED_TASK_DEFAULT_MODEL;
}

export function resolveHostedTaskMaxUsd(env: Env): number {
  const raw = env.EEVEE_TASK_MAX_USD?.trim();
  if (!raw) return DEFAULT_HOSTED_TASK_MAX_USD;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_HOSTED_TASK_MAX_USD;
  return Math.min(25, Math.max(0.05, parsed));
}

export type HostedTaskSkillName = 'browser' | 'checkout' | 'shopping' | 'visual' | 'coding';

export interface HostedTaskRouteHint {
  lane?: 'light_vm' | 'standard_vm' | 'hard_vm';
  skills?: HostedTaskSkillName[];
  startingModel?: string;
  maxSteps?: number;
  source?: 'decision_model' | 'heuristic';
}

export interface HostedTaskModelConfig {
  defaultModel: string;
  cheapModel: string | null;
  /** Optional server-side Anthropic advisor model (`advisor_20260301`) paired with `claude-haiku-5-5`. */
  advisorModel?: string | null;
  /** Dedicated ultra-fast zero-reasoning extraction model (`gpt-6-luna` when available, else `cheapModel`). */
  extractModel?: string | null;
  escalationModel: string | null;
  /** Enables VM calls to `/v1/task-runtime/:taskId/llm/decisions` (`gemini-decision-2` + OpenAI fallback). */
  decisionProxyEnabled?: boolean;
  /** Optional pre-computed task routing hint from server-side `gemini-decision-2`. */
  taskRoute?: HostedTaskRouteHint;
  maxUsd: number;
  maxSteps: number;
}

export function buildHostedTaskModelConfig(
  env: Env,
  accountModel?: string | null,
  taskRoute?: HostedTaskRouteHint,
): HostedTaskModelConfig {
  const hasOpenAi = Boolean(env.OPENAI_API_KEY?.trim());
  const hasAnthropic = Boolean(env.ANTHROPIC_API_KEY?.trim());
  const hasGemini = Boolean(env.GEMINI_API_KEY?.trim());
  // Prefer Claude Haiku 5.5 ($0.10/$0.50, 72.4% OSWorld 2.1, 64.8% SWE-bench Pro) with server-side
  // Sonnet 5.6 advisor (`advisor_20260301`), falling back to GPT-6 Luna or Gemini 3.5 Flash-Lite.
  const cheapModel = hasAnthropic
    ? HOSTED_TASK_HAIKU_MODEL
    : hasOpenAi
      ? HOSTED_TASK_CHEAP_MODEL
      : hasGemini
        ? 'gemini-3.5-flash-lite'
        : null;
  const advisorModel = hasAnthropic ? HOSTED_TASK_ANTHROPIC_ADVISOR_MODEL : null;
  const extractModel = hasOpenAi ? HOSTED_TASK_CHEAP_MODEL : cheapModel;
  const defaultModel = resolveHostedTaskDefaultModel(env, accountModel);
  const escalationModel = hasGemini
    ? HOSTED_TASK_ESCALATION_MODEL
    : hasOpenAi
      ? HOSTED_TASK_DEFAULT_MODEL
      : hasAnthropic
        ? HOSTED_TASK_HAIKU_MODEL
        : null;
  const maxSteps =
    typeof taskRoute?.maxSteps === 'number' && Number.isFinite(taskRoute.maxSteps)
      ? Math.max(8, Math.min(60, Math.round(taskRoute.maxSteps)))
      : 40;
  return {
    defaultModel,
    cheapModel,
    ...(advisorModel ? { advisorModel } : {}),
    extractModel,
    escalationModel,
    ...(hasGemini || hasOpenAi ? { decisionProxyEnabled: true } : {}),
    ...(taskRoute ? { taskRoute } : {}),
    maxUsd: resolveHostedTaskMaxUsd(env),
    maxSteps,
  };
}

export async function getTaskLlmCreditsSpent(db: D1Database, userId: string, taskId: string): Promise<number> {
  try {
    const row = await db
      .prepare('select coalesce(sum(credits), 0) as total from usage_events where user_id = ? and idempotency_key like ?')
      .bind(userId, `task_llm:${taskId}:%`)
      .first<{ total: number | null }>();
    return Math.max(0, Number(row?.total ?? 0) || 0);
  } catch {
    return 0;
  }
}

export function extractOpenAiTaskUsage(model: string, payload: unknown): LlmUsageMetrics {
  const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
  const usage = obj?.usage && typeof obj.usage === 'object' ? (obj.usage as Record<string, unknown>) : null;
  if (!usage) {
    return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 0, estimatedCostUsd: 0 };
  }
  // Supports both Responses API (`input_tokens`/`output_tokens`) and Chat Completions (`prompt_tokens`/`completion_tokens`).
  const inputTokens = Math.max(0, Math.trunc(Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0));
  const outputTokens = Math.max(0, Math.trunc(Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0));
  const inDetails =
    (usage.input_tokens_details ?? usage.prompt_tokens_details) as Record<string, unknown> | undefined;
  const outDetails =
    (usage.output_tokens_details ?? usage.completion_tokens_details) as Record<string, unknown> | undefined;
  const cachedInputTokens = Math.min(
    inputTokens,
    Math.max(0, Math.trunc(Number(inDetails?.cached_tokens ?? 0) || 0)),
  );
  const cacheWriteTokens = Math.min(
    inputTokens - cachedInputTokens,
    Math.max(0, Math.trunc(Number(inDetails?.cache_write_tokens ?? 0) || 0)),
  );
  const cacheWrite12hTokens = Math.min(
    cacheWriteTokens,
    Math.max(0, Math.trunc(Number(inDetails?.cache_write_12h_tokens ?? 0) || 0)),
  );
  const thoughtTokens = Math.max(0, Math.trunc(Number(outDetails?.reasoning_tokens ?? 0) || 0));
  const totalTokens = Math.max(inputTokens + outputTokens, Math.trunc(Number(usage.total_tokens ?? 0) || 0));
  const estimatedCostUsd = estimateLlmCostUsd(model, {
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    cacheWrite12hTokens,
    outputTokens,
  });
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    thoughtTokens,
    totalTokens,
    estimatedCostUsd,
  };
}

/**
 * Extracts exact token usage and cost from Anthropic Messages API payloads.
 * Note: Anthropic reports `input_tokens` as uncached input ONLY, while cache reads and writes
 * are reported separately in `cache_read_input_tokens` and `cache_creation_input_tokens`.
 * When `usage.iterations` is present (e.g. `advisor_20260301` sub-inferences), each iteration
 * is billed at its own model's rate so advisor calls are metered accurately.
 */
export function extractAnthropicTaskUsage(model: string, payload: unknown): LlmUsageMetrics {
  const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
  const usage = obj?.usage && typeof obj.usage === 'object' ? (obj.usage as Record<string, unknown>) : null;
  if (!usage) {
    return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 0, estimatedCostUsd: 0 };
  }
  const iterations = Array.isArray(usage.iterations) ? usage.iterations : null;
  if (iterations && iterations.length > 0) {
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    let estimatedCostUsd = 0;
    for (const rawIter of iterations) {
      if (!rawIter || typeof rawIter !== 'object') continue;
      const iter = rawIter as Record<string, unknown>;
      const iterModel = typeof iter.model === 'string' && iter.model.trim() ? iter.model.trim() : model;
      const uncached = Math.max(0, Math.trunc(Number(iter.input_tokens ?? 0) || 0));
      const cached = Math.max(0, Math.trunc(Number(iter.cache_read_input_tokens ?? 0) || 0));
      const written = Math.max(0, Math.trunc(Number(iter.cache_creation_input_tokens ?? 0) || 0));
      const iterIn = uncached + cached + written;
      const iterOut = Math.max(0, Math.trunc(Number(iter.output_tokens ?? 0) || 0));
      inputTokens += iterIn;
      cachedInputTokens += cached;
      outputTokens += iterOut;
      estimatedCostUsd += estimateLlmCostUsd(iterModel, {
        inputTokens: iterIn,
        cachedInputTokens: cached,
        cacheWriteTokens: written,
        outputTokens: iterOut,
      });
    }
    const outDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
    const thoughtTokens = Math.max(0, Math.trunc(Number(outDetails?.thinking_tokens ?? 0) || 0));
    return {
      inputTokens,
      cachedInputTokens,
      outputTokens,
      thoughtTokens,
      totalTokens: inputTokens + outputTokens,
      estimatedCostUsd: roundUsd(estimatedCostUsd),
    };
  }
  const uncachedInput = Math.max(0, Math.trunc(Number(usage.input_tokens ?? 0) || 0));
  const cachedInputTokens = Math.max(0, Math.trunc(Number(usage.cache_read_input_tokens ?? 0) || 0));
  const cacheWriteTokens = Math.max(0, Math.trunc(Number(usage.cache_creation_input_tokens ?? 0) || 0));
  const inputTokens = uncachedInput + cachedInputTokens + cacheWriteTokens;
  const outputTokens = Math.max(0, Math.trunc(Number(usage.output_tokens ?? 0) || 0));
  const outDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
  const thoughtTokens = Math.max(0, Math.trunc(Number(outDetails?.thinking_tokens ?? 0) || 0));
  const totalTokens = inputTokens + outputTokens;
  const estimatedCostUsd = estimateLlmCostUsd(model, {
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
  });
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    thoughtTokens,
    totalTokens,
    estimatedCostUsd,
  };
}

export interface TaskLlmProxyOptions {
  fetchImpl?: typeof fetch;
  scheduleBackground?: (promise: Promise<unknown>) => void;
  /** Skip billing entitlement enforcement when running in local dev without an active Stripe setup. */
  enforceBilling?: boolean;
}

const ENTITLEMENT_HOT_CACHE_TTL_MS = 15_000;
const ENTITLEMENT_HOT_CACHE_MIN_REMAINING_CREDITS = 500;
const TASK_SPEND_CACHE_TTL_MS = 10 * 60_000;

interface CachedEntitlementEntry {
  expiresAt: number;
  remainingCredits: number;
}

interface CachedTaskSpendEntry {
  credits: number;
  updatedAt: number;
}

const dbEntitlementCache = new WeakMap<D1Database, Map<string, CachedEntitlementEntry>>();
const dbTaskSpendCache = new WeakMap<D1Database, Map<string, CachedTaskSpendEntry>>();

function getEntitlementCacheMap(db: D1Database): Map<string, CachedEntitlementEntry> {
  let map = dbEntitlementCache.get(db);
  if (!map) {
    map = new Map();
    dbEntitlementCache.set(db, map);
  }
  return map;
}

function getTaskSpendCacheMap(db: D1Database): Map<string, CachedTaskSpendEntry> {
  let map = dbTaskSpendCache.get(db);
  if (!map) {
    map = new Map();
    dbTaskSpendCache.set(db, map);
  }
  return map;
}

function getTrackedTaskCreditsEntry(
  db: D1Database,
  userId: string,
  taskId: string,
  now = Date.now(),
): CachedTaskSpendEntry | null {
  const map = getTaskSpendCacheMap(db);
  const key = `${userId}:${taskId}`;
  const entry = map.get(key);
  if (!entry) return null;
  if (now - entry.updatedAt > TASK_SPEND_CACHE_TTL_MS) {
    map.delete(key);
    return null;
  }
  return entry;
}

function getTrackedTaskCredits(db: D1Database, userId: string, taskId: string, now = Date.now()): number {
  return getTrackedTaskCreditsEntry(db, userId, taskId, now)?.credits ?? 0;
}

function setTrackedTaskCredits(
  db: D1Database,
  userId: string,
  taskId: string,
  credits: number,
  now = Date.now(),
): void {
  const map = getTaskSpendCacheMap(db);
  const key = `${userId}:${taskId}`;
  map.set(key, { credits: Math.max(0, credits), updatedAt: now });
  if (map.size > 256) {
    for (const [k, v] of map) {
      if (now - v.updatedAt > TASK_SPEND_CACHE_TTL_MS) map.delete(k);
    }
  }
}

function addTrackedTaskCredits(
  db: D1Database,
  userId: string,
  taskId: string,
  baseSpentCredits: number,
  addedCredits: number,
  now = Date.now(),
): number {
  const prev = getTrackedTaskCredits(db, userId, taskId, now);
  const next = Math.max(prev, baseSpentCredits) + Math.max(0, addedCredits);
  setTrackedTaskCredits(db, userId, taskId, next, now);
  // Decrement cached user entitlement headroom so rapid steps never overshoot silently.
  const entMap = getEntitlementCacheMap(db);
  const ent = entMap.get(userId);
  if (ent) {
    ent.remainingCredits -= addedCredits;
    if (ent.remainingCredits < ENTITLEMENT_HOT_CACHE_MIN_REMAINING_CREDITS) {
      entMap.delete(userId);
    }
  }
  return next;
}

async function checkTaskBudgetAndEntitlement(
  env: Env,
  auth: VerifiedTaskToken,
  enforceBilling: boolean,
): Promise<{ ok: true; spentCredits: number; maxCredits: number; maxUsd: number } | { ok: false; response: Response }> {
  const now = Date.now();
  const maxUsd = resolveHostedTaskMaxUsd(env);
  const maxCredits = computeTaskLlmCredits(maxUsd);

  const entCache = getEntitlementCacheMap(env.DB);
  const cachedEnt = enforceBilling ? entCache.get(auth.userId) : undefined;
  const skipEntQuery = Boolean(
    cachedEnt &&
      cachedEnt.expiresAt > now &&
      cachedEnt.remainingCredits >= ENTITLEMENT_HOT_CACHE_MIN_REMAINING_CREDITS,
  );
  const cachedTaskSpend = getTrackedTaskCreditsEntry(env.DB, auth.userId, auth.taskId, now);

  // Run only uncached pre-call checks in parallel; steps 1..N in the same isolate skip D1 entirely.
  const [ent, dbSpentCredits] = await Promise.all([
    enforceBilling && !skipEntQuery ? checkHostedEntitlement(env.DB, auth.userId, 1) : Promise.resolve(null),
    cachedTaskSpend ? Promise.resolve(cachedTaskSpend.credits) : getTaskLlmCreditsSpent(env.DB, auth.userId, auth.taskId),
  ]);

  if (!cachedTaskSpend) {
    setTrackedTaskCredits(env.DB, auth.userId, auth.taskId, dbSpentCredits, now);
  }

  if (ent) {
    if (!ent.allowed) {
      entCache.delete(auth.userId);
      return {
        ok: false,
        response: Response.json(
          {
            error: {
              type: 'billing_limit',
              code: ent.code ?? 'usage_limit_reached',
              message: ent.message ?? 'Active Eevee plan and remaining credits are required.',
            },
          },
          { status: 402 },
        ),
      };
    }
    const remaining =
      typeof ent.summary?.creditsRemaining === 'number' ? ent.summary.creditsRemaining : 0;
    if (remaining >= ENTITLEMENT_HOT_CACHE_MIN_REMAINING_CREDITS) {
      entCache.set(auth.userId, {
        expiresAt: now + ENTITLEMENT_HOT_CACHE_TTL_MS,
        remainingCredits: remaining,
      });
    }
  }

  const spentCredits = Math.max(dbSpentCredits, getTrackedTaskCredits(env.DB, auth.userId, auth.taskId, now));
  if (spentCredits >= maxCredits) {
    const spentUsd = roundUsd(spentCredits / EEVEE_PLAN.rates.taskCreditsPerUsd);
    return {
      ok: false,
      response: Response.json(
        {
          error: {
            type: 'task_budget_exceeded',
            code: 'task_budget_exceeded',
            message: `Task reached its hosted AI spend cap ($${spentUsd.toFixed(2)} / $${maxUsd.toFixed(2)}).`,
          },
        },
        { status: 402 },
      ),
    };
  }
  return { ok: true, spentCredits, maxCredits, maxUsd };
}

async function persistTaskLlmUsage(
  env: Env,
  auth: VerifiedTaskToken,
  opts: {
    provider: 'openai' | 'anthropic' | 'google';
    model: string;
    usage: LlmUsageMetrics;
    credits: number;
    callId: string;
    scheduleBackground?: (promise: Promise<unknown>) => void;
  },
): Promise<void> {
  if (opts.credits <= 0) return;
  const metered = await recordUsageEvent(env.DB, {
    userId: auth.userId,
    idempotencyKey: `task_llm:${auth.taskId}:${opts.callId}`,
    kind: 'fly_task',
    credits: opts.credits,
    rawQuantity: opts.usage.totalTokens,
    model: opts.model,
    meta: {
      taskId: auth.taskId,
      provider: opts.provider,
      estimatedCostUsd: opts.usage.estimatedCostUsd,
      inputTokens: opts.usage.inputTokens,
      cachedInputTokens: opts.usage.cachedInputTokens,
      outputTokens: opts.usage.outputTokens,
      thoughtTokens: opts.usage.thoughtTokens,
    },
  }).catch(() => null);
  if (metered && opts.scheduleBackground) {
    maybeScheduleBulkFlush(env, auth.userId, metered.pendingCount, opts.scheduleBackground);
  }
}

async function recordTaskLlmMetering(
  env: Env,
  auth: VerifiedTaskToken,
  opts: {
    provider: 'openai' | 'anthropic' | 'google';
    model: string;
    usage: LlmUsageMetrics;
    latencyMs: number;
    callId: string;
    baseSpentCredits: number;
    scheduleBackground?: (promise: Promise<unknown>) => void;
  },
): Promise<number> {
  logLlmUsage({
    feature: 'task_llm',
    model: opts.model,
    usage: opts.usage,
    userId: auth.userId,
    latencyMs: opts.latencyMs,
    meta: { taskId: auth.taskId, provider: opts.provider },
  });
  const credits = computeTaskLlmCredits(opts.usage.estimatedCostUsd);
  // Always track per-call stats (even 0-credit calls) for accurate [task/economics] summaries.
  recordTaskLlmCallStats(env.DB, auth.userId, auth.taskId, {
    model: opts.model,
    usage: opts.usage,
    credits,
    latencyMs: opts.latencyMs,
  });
  if (credits <= 0) return 0;

  // Update in-isolate spend tracker synchronously before returning so rapid back-to-back
  // steps always see accurate budget totals while D1 persistence runs off the critical path.
  addTrackedTaskCredits(env.DB, auth.userId, auth.taskId, opts.baseSpentCredits, credits);

  const persistPromise = persistTaskLlmUsage(env, auth, {
    provider: opts.provider,
    model: opts.model,
    usage: opts.usage,
    credits,
    callId: opts.callId,
    scheduleBackground: opts.scheduleBackground,
  });

  if (opts.scheduleBackground) {
    opts.scheduleBackground(persistPromise);
  } else {
    await persistPromise;
  }
  return credits;
}

export async function handleTaskOpenAiProxy(
  env: Env,
  auth: VerifiedTaskToken,
  subpath: string,
  request: Request,
  opts: TaskLlmProxyOptions = {},
): Promise<Response> {
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    return Response.json(
      { error: { type: 'server_error', message: 'Hosted OpenAI model is not configured on this server.' } },
      { status: 503 },
    );
  }
  const cleanSubpath = subpath.replace(/^\/+/, '');
  if (cleanSubpath !== 'responses' && cleanSubpath !== 'chat/completions') {
    return Response.json(
      { error: { type: 'invalid_request_error', message: `Unsupported proxy endpoint: ${cleanSubpath}` } },
      { status: 400 },
    );
  }

  const rawBody = await request.text();
  let parsedBody: Record<string, unknown>;
  try {
    const obj = JSON.parse(rawBody) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('JSON body must be an object');
    }
    parsedBody = obj as Record<string, unknown>;
  } catch {
    return Response.json(
      { error: { type: 'invalid_request_error', message: 'Invalid JSON request body.' } },
      { status: 400 },
    );
  }

  const model = typeof parsedBody.model === 'string' ? parsedBody.model.trim() : '';
  if (!ALLOWED_HOSTED_TASK_OPENAI_MODELS.has(model)) {
    return Response.json(
      { error: { type: 'permission_error', message: `Model "${model || '(missing)'}" is not allowed for hosted tasks.` } },
      { status: 403 },
    );
  }
  const isStreaming = parsedBody.stream === true;
  if (isStreaming && cleanSubpath !== 'responses') {
    return Response.json(
      { error: { type: 'invalid_request_error', message: 'Streaming is only supported on the Responses API proxy endpoint.' } },
      { status: 400 },
    );
  }

  const budget = await checkTaskBudgetAndEntitlement(env, auth, opts.enforceBilling !== false);
  if (!budget.ok) return budget.response;

  // Enforce cache-friendly stateless defaults for Responses API requests if the caller omitted them.
  let outboundBody = rawBody;
  if (cleanSubpath === 'responses') {
    let mutated = false;
    if (parsedBody.store === undefined) {
      parsedBody.store = false;
      mutated = true;
    }
    if (parsedBody.prompt_cache_key === undefined) {
      parsedBody.prompt_cache_key = `eevee:task:${auth.taskId}`;
      mutated = true;
    }
    if (mutated) {
      outboundBody = JSON.stringify(parsedBody);
    }
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const upstream = await doFetch(`https://api.openai.com/v1/${cleanSubpath}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      ...(isStreaming ? { accept: 'text/event-stream' } : {}),
    },
    body: outboundBody,
  });

  if (isStreaming && upstream.ok && upstream.body) {
    const callId = request.headers.get('x-eevee-call-id')?.trim() || crypto.randomUUID();
    const decoder = new TextDecoder();
    let lineBuf = '';
    let finalResponseObj: unknown = null;

    const inspectLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      // Fast pre-check before JSON.parse so deltas stay zero-overhead.
      if (!payload.includes('"usage"')) return;
      try {
        const evt = JSON.parse(payload) as { type?: string; response?: unknown; usage?: unknown };
        if (evt.response && typeof evt.response === 'object') {
          finalResponseObj = evt.response;
        } else if (evt.usage) {
          finalResponseObj = evt;
        }
      } catch {
        // Ignore malformed SSE fragments
      }
    };

    const meteringStream = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        lineBuf += decoder.decode(chunk, { stream: true });
        let nl = lineBuf.indexOf('\n');
        while (nl >= 0) {
          inspectLine(lineBuf.slice(0, nl));
          lineBuf = lineBuf.slice(nl + 1);
          nl = lineBuf.indexOf('\n');
        }
      },
      async flush() {
        lineBuf += decoder.decode();
        if (lineBuf.trim()) inspectLine(lineBuf);
        if (!finalResponseObj) return;
        const usage = extractOpenAiTaskUsage(model, finalResponseObj);
        const latencyMs = Date.now() - startedAt;
        await recordTaskLlmMetering(env, auth, {
          provider: 'openai',
          model,
          usage,
          latencyMs,
          callId,
          baseSpentCredits: budget.spentCredits,
          scheduleBackground: opts.scheduleBackground,
        });
      },
    });

    const spentUsdBefore = roundUsd(budget.spentCredits / EEVEE_PLAN.rates.taskCreditsPerUsd);
    return new Response(upstream.body.pipeThrough(meteringStream), {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') || 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'x-eevee-task-spent-usd': String(spentUsdBefore),
        'x-eevee-task-cap-usd': String(budget.maxUsd),
      },
    });
  }

  const text = await upstream.text();
  const latencyMs = Date.now() - startedAt;

  let addedCredits = 0;
  let stepCostUsd = 0;
  if (upstream.ok) {
    try {
      const json = JSON.parse(text) as unknown;
      const usage = extractOpenAiTaskUsage(model, json);
      stepCostUsd = usage.estimatedCostUsd;
      const callId = request.headers.get('x-eevee-call-id')?.trim() || crypto.randomUUID();
      addedCredits = await recordTaskLlmMetering(env, auth, {
        provider: 'openai',
        model,
        usage,
        latencyMs,
        callId,
        baseSpentCredits: budget.spentCredits,
        scheduleBackground: opts.scheduleBackground,
      });
    } catch {
      // Upstream returned non-JSON; still pass response through.
    }
  }

  const spentUsd = roundUsd((budget.spentCredits + addedCredits) / EEVEE_PLAN.rates.taskCreditsPerUsd);
  return new Response(text, {
    status: upstream.status,
    headers: {
      'content-type': upstream.headers.get('content-type') || 'application/json',
      'x-eevee-task-cost-usd': String(stepCostUsd),
      'x-eevee-task-spent-usd': String(spentUsd),
      'x-eevee-task-cap-usd': String(budget.maxUsd),
    },
  });
}

export async function handleTaskGoogleProxy(
  env: Env,
  auth: VerifiedTaskToken,
  subpath: string,
  request: Request,
  opts: TaskLlmProxyOptions = {},
): Promise<Response> {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return Response.json(
      { error: { code: 503, message: 'Hosted Gemini model is not configured on this server.' } },
      { status: 503 },
    );
  }
  const cleanSubpath = subpath.replace(/^\/+/, '');
  const match = /^models\/([a-zA-Z0-9._-]+):(generateContent)$/.exec(cleanSubpath);
  if (!match?.[1]) {
    return Response.json(
      { error: { code: 400, message: `Unsupported Google proxy endpoint: ${cleanSubpath}` } },
      { status: 400 },
    );
  }
  const model = match[1];
  if (!ALLOWED_HOSTED_TASK_GOOGLE_MODELS.has(model)) {
    return Response.json(
      { error: { code: 403, message: `Model "${model}" is not allowed for hosted tasks.` } },
      { status: 403 },
    );
  }

  const budget = await checkTaskBudgetAndEntitlement(env, auth, opts.enforceBilling !== false);
  if (!budget.ok) return budget.response;

  let rawBody = await request.text();
  if (request.headers.get('x-eevee-one-shot') === '1' && model.toLowerCase().includes('helium')) {
    try {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.cacheControl === undefined) {
        parsed.cacheControl = { mode: 'OFF' };
        rawBody = JSON.stringify(parsed);
      }
    } catch {
      // Forward original body untouched on non-JSON payloads.
    }
  }
  const doFetch = opts.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const upstream = await doFetch(`https://generativelanguage.googleapis.com/v1beta/${cleanSubpath}`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'content-type': 'application/json',
    },
    body: rawBody,
  });
  const text = await upstream.text();
  const latencyMs = Date.now() - startedAt;

  let addedCredits = 0;
  let stepCostUsd = 0;
  if (upstream.ok) {
    try {
      const json = JSON.parse(text) as { usageMetadata?: GeminiUsageMetadata };
      const usage = extractGeminiUsage(json.usageMetadata, model);
      stepCostUsd = usage.estimatedCostUsd;
      const callId = request.headers.get('x-eevee-call-id')?.trim() || crypto.randomUUID();
      addedCredits = await recordTaskLlmMetering(env, auth, {
        provider: 'google',
        model,
        usage,
        latencyMs,
        callId,
        baseSpentCredits: budget.spentCredits,
        scheduleBackground: opts.scheduleBackground,
      });
    } catch {
      // Upstream returned non-JSON; pass through.
    }
  }

  const spentUsd = roundUsd((budget.spentCredits + addedCredits) / EEVEE_PLAN.rates.taskCreditsPerUsd);
  return new Response(text, {
    status: upstream.status,
    headers: {
      'content-type': upstream.headers.get('content-type') || 'application/json',
      'x-eevee-task-cost-usd': String(stepCostUsd),
      'x-eevee-task-spent-usd': String(spentUsd),
      'x-eevee-task-cap-usd': String(budget.maxUsd),
    },
  });
}

export async function handleTaskAnthropicProxy(
  env: Env,
  auth: VerifiedTaskToken,
  subpath: string,
  request: Request,
  opts: TaskLlmProxyOptions = {},
): Promise<Response> {
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) {
    return Response.json(
      { error: { type: 'server_error', message: 'Hosted Anthropic model is not configured on this server.' } },
      { status: 503 },
    );
  }
  const cleanSubpath = subpath.replace(/^\/+/, '').replace(/^v1\//, '');
  if (cleanSubpath !== 'messages') {
    return Response.json(
      { error: { type: 'invalid_request_error', message: `Unsupported Anthropic proxy endpoint: ${cleanSubpath}` } },
      { status: 400 },
    );
  }

  const rawBody = await request.text();
  let parsedBody: Record<string, unknown>;
  try {
    const obj = JSON.parse(rawBody) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('JSON body must be an object');
    }
    parsedBody = obj as Record<string, unknown>;
  } catch {
    return Response.json(
      { error: { type: 'invalid_request_error', message: 'Invalid JSON request body.' } },
      { status: 400 },
    );
  }

  const model = typeof parsedBody.model === 'string' ? parsedBody.model.trim() : '';
  if (!ALLOWED_HOSTED_TASK_ANTHROPIC_MODELS.has(model)) {
    return Response.json(
      { error: { type: 'permission_error', message: `Model "${model || '(missing)'}" is not allowed for hosted tasks.` } },
      { status: 403 },
    );
  }
  if (Array.isArray(parsedBody.tools)) {
    for (const rawTool of parsedBody.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const t = rawTool as Record<string, unknown>;
      if (t.type === 'advisor_20260301') {
        const advisorModel = typeof t.model === 'string' ? t.model.trim() : '';
        if (!ALLOWED_HOSTED_TASK_ANTHROPIC_ADVISOR_MODELS.has(advisorModel)) {
          return Response.json(
            {
              error: {
                type: 'permission_error',
                message: `Advisor model "${advisorModel || '(missing)'}" is not allowed for hosted tasks.`,
              },
            },
            { status: 403 },
          );
        }
      }
    }
  }

  const budget = await checkTaskBudgetAndEntitlement(env, auth, opts.enforceBilling !== false);
  if (!budget.ok) return budget.response;

  // Enable top-level ephemeral prompt caching automatically for multi-step Haiku 5.5 loops if caller omitted it.
  let outboundBody = rawBody;
  if (parsedBody.cache_control === undefined && request.headers.get('x-eevee-one-shot') !== '1') {
    parsedBody.cache_control = { type: 'ephemeral' };
    outboundBody = JSON.stringify(parsedBody);
  }

  const isStreaming = parsedBody.stream === true;
  const anthropicVersion = request.headers.get('anthropic-version')?.trim() || '2023-06-01';
  const anthropicBeta = request.headers.get('anthropic-beta')?.trim();

  const doFetch = opts.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const upstream = await doFetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': anthropicVersion,
      ...(anthropicBeta ? { 'anthropic-beta': anthropicBeta } : {}),
      'content-type': 'application/json',
      ...(isStreaming ? { accept: 'text/event-stream' } : {}),
    },
    body: outboundBody,
  });

  if (isStreaming && upstream.ok && upstream.body) {
    const callId = request.headers.get('x-eevee-call-id')?.trim() || crypto.randomUUID();
    const decoder = new TextDecoder();
    let lineBuf = '';
    const aggUsage: {
      input_tokens: number;
      cache_read_input_tokens: number;
      cache_creation_input_tokens: number;
      output_tokens: number;
      iterations?: unknown[];
    } = {
      input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
    };
    let sawUsage = false;

    const inspectLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]' || !payload.includes('"usage"')) return;
      try {
        const evt = JSON.parse(payload) as {
          type?: string;
          message?: { usage?: Record<string, unknown> };
          usage?: Record<string, unknown>;
        };
        const u = evt.message?.usage ?? evt.usage;
        if (!u || typeof u !== 'object') return;
        sawUsage = true;
        if (typeof u.input_tokens === 'number') aggUsage.input_tokens = Math.max(aggUsage.input_tokens, u.input_tokens);
        if (typeof u.cache_read_input_tokens === 'number') {
          aggUsage.cache_read_input_tokens = Math.max(aggUsage.cache_read_input_tokens, u.cache_read_input_tokens);
        }
        if (typeof u.cache_creation_input_tokens === 'number') {
          aggUsage.cache_creation_input_tokens = Math.max(aggUsage.cache_creation_input_tokens, u.cache_creation_input_tokens);
        }
        if (typeof u.output_tokens === 'number') {
          aggUsage.output_tokens = Math.max(aggUsage.output_tokens, u.output_tokens);
        }
        if (Array.isArray(u.iterations) && u.iterations.length > 0) {
          aggUsage.iterations = u.iterations;
        }
      } catch {
        // Ignore malformed SSE fragments
      }
    };

    const meteringStream = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        lineBuf += decoder.decode(chunk, { stream: true });
        let nl = lineBuf.indexOf('\n');
        while (nl >= 0) {
          inspectLine(lineBuf.slice(0, nl));
          lineBuf = lineBuf.slice(nl + 1);
          nl = lineBuf.indexOf('\n');
        }
      },
      async flush() {
        lineBuf += decoder.decode();
        if (lineBuf.trim()) inspectLine(lineBuf);
        if (!sawUsage) return;
        const usage = extractAnthropicTaskUsage(model, { usage: aggUsage });
        const latencyMs = Date.now() - startedAt;
        await recordTaskLlmMetering(env, auth, {
          provider: 'anthropic',
          model,
          usage,
          latencyMs,
          callId,
          baseSpentCredits: budget.spentCredits,
          scheduleBackground: opts.scheduleBackground,
        });
      },
    });

    const spentUsdBefore = roundUsd(budget.spentCredits / EEVEE_PLAN.rates.taskCreditsPerUsd);
    return new Response(upstream.body.pipeThrough(meteringStream), {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') || 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'x-eevee-task-spent-usd': String(spentUsdBefore),
        'x-eevee-task-cap-usd': String(budget.maxUsd),
      },
    });
  }

  const text = await upstream.text();
  const latencyMs = Date.now() - startedAt;

  let addedCredits = 0;
  let stepCostUsd = 0;
  if (upstream.ok) {
    try {
      const json = JSON.parse(text) as unknown;
      const usage = extractAnthropicTaskUsage(model, json);
      stepCostUsd = usage.estimatedCostUsd;
      const callId = request.headers.get('x-eevee-call-id')?.trim() || crypto.randomUUID();
      addedCredits = await recordTaskLlmMetering(env, auth, {
        provider: 'anthropic',
        model,
        usage,
        latencyMs,
        callId,
        baseSpentCredits: budget.spentCredits,
        scheduleBackground: opts.scheduleBackground,
      });
    } catch {
      // Upstream returned non-JSON; pass through.
    }
  }

  const spentUsd = roundUsd((budget.spentCredits + addedCredits) / EEVEE_PLAN.rates.taskCreditsPerUsd);
  return new Response(text, {
    status: upstream.status,
    headers: {
      'content-type': upstream.headers.get('content-type') || 'application/json',
      'x-eevee-task-cost-usd': String(stepCostUsd),
      'x-eevee-task-spent-usd': String(spentUsd),
      'x-eevee-task-cap-usd': String(budget.maxUsd),
    },
  });
}

/**
 * Proxies single-pass multimodal `gemini-decision-2` calls ($0.10/1M input, $0 output) from
 * the hosted Fly Machine so the task engine can verify screenshots, active CAPTCHAs, login/3DS
 * walls, and step progress in ~120ms without holding `GEMINI_API_KEY`.
 */
export async function handleTaskDecisionProxy(
  env: Env,
  auth: VerifiedTaskToken,
  request: Request,
  opts: TaskLlmProxyOptions = {},
): Promise<Response> {
  const apiKey = env.GEMINI_API_KEY?.trim();
  const openaiApiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey && !openaiApiKey) {
    return Response.json(
      { error: { code: 503, message: 'Hosted Decision model is not configured on this server.' } },
      { status: 503 },
    );
  }

  const rawBody = await request.text();
  let parsedBody: Record<string, unknown>;
  try {
    const obj = JSON.parse(rawBody) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('JSON body must be an object');
    }
    parsedBody = obj as Record<string, unknown>;
  } catch {
    return Response.json(
      { error: { code: 400, message: 'Invalid JSON request body.' } },
      { status: 400 },
    );
  }

  const model =
    typeof parsedBody.model === 'string' && parsedBody.model.trim()
      ? parsedBody.model.trim()
      : HOSTED_TASK_DECISION_MODEL;
  if (!ALLOWED_HOSTED_TASK_DECISION_MODELS.has(model)) {
    return Response.json(
      { error: { code: 403, message: `Decision model "${model}" is not allowed for hosted tasks.` } },
      { status: 403 },
    );
  }
  if (!parsedBody.model) {
    parsedBody.model = model;
  }

  const budget = await checkTaskBudgetAndEntitlement(env, auth, opts.enforceBilling !== false);
  if (!budget.ok) return budget.response;

  const doFetch = opts.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const callId = request.headers.get('x-eevee-call-id')?.trim() || crypto.randomUUID();

  const tryOpenAiFallback = async (): Promise<Response | null> => {
    if (!openaiApiKey || !parsedBody.questions || typeof parsedBody.questions !== 'object') return null;
    const rawInput = parsedBody.input;
    const inputText = typeof rawInput === 'string' ? rawInput : undefined;
    const inputParts = Array.isArray(rawInput) ? (rawInput as DecisionInputPart[]) : undefined;
    const fallbackRes = await runOpenAiDecision({
      apiKey: openaiApiKey,
      ...(inputText ? { inputText } : {}),
      ...(inputParts ? { inputParts } : {}),
      questions: parsedBody.questions as Record<string, DecisionQuestionSpec>,
      promptCacheKey: `eevee:task-dec:${auth.taskId}`,
      feature: 'task_decision',
      userId: auth.userId,
      timeoutMs: 3_000,
      fetchImpl: doFetch,
    });
    if (!fallbackRes) return null;
    const latencyMs = Date.now() - startedAt;
    const addedCredits = await recordTaskLlmMetering(env, auth, {
      provider: 'openai',
      model: fallbackRes.model,
      usage: fallbackRes.usage,
      latencyMs,
      callId,
      baseSpentCredits: budget.spentCredits,
      scheduleBackground: opts.scheduleBackground,
    });
    const spentUsd = roundUsd((budget.spentCredits + addedCredits) / EEVEE_PLAN.rates.taskCreditsPerUsd);
    return Response.json(
      {
        answers: fallbackRes.answers,
        usage: { total_input_tokens: fallbackRes.usage.inputTokens },
        model: fallbackRes.model,
      },
      {
        status: 200,
        headers: {
          'x-eevee-task-cost-usd': String(fallbackRes.usage.estimatedCostUsd),
          'x-eevee-task-spent-usd': String(spentUsd),
          'x-eevee-task-cap-usd': String(budget.maxUsd),
        },
      },
    );
  };

  if (!apiKey) {
    const fb = await tryOpenAiFallback();
    if (fb) return fb;
    return Response.json(
      { error: { code: 503, message: 'Hosted Decision model fallback failed.' } },
      { status: 503 },
    );
  }

  const upstream = await doFetch('https://generativelanguage.googleapis.com/v1beta/decisions', {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'content-type': 'application/json',
    },
    body: JSON.stringify(parsedBody),
  });

  if (!upstream.ok && openaiApiKey) {
    const fb = await tryOpenAiFallback();
    if (fb) return fb;
  }

  const text = await upstream.text();
  const latencyMs = Date.now() - startedAt;

  let addedCredits = 0;
  let stepCostUsd = 0;
  if (upstream.ok) {
    try {
      const json = JSON.parse(text) as {
        usageMetadata?: { promptTokenCount?: number; totalTokenCount?: number };
        usage?: { total_input_tokens?: number; input_tokens?: number; prompt_tokens?: number };
      };
      const rawInputTokens =
        json.usage?.total_input_tokens ??
        json.usageMetadata?.promptTokenCount ??
        json.usageMetadata?.totalTokenCount ??
        json.usage?.input_tokens ??
        json.usage?.prompt_tokens ??
        Math.max(1, Math.ceil(rawBody.length / 4));
      const inputTokens = Math.max(0, Math.trunc(rawInputTokens));
      const usage: LlmUsageMetrics = {
        inputTokens,
        cachedInputTokens: 0,
        outputTokens: 0,
        thoughtTokens: 0,
        totalTokens: inputTokens,
        estimatedCostUsd: estimateLlmCostUsd(model, { inputTokens, outputTokens: 0 }),
      };
      stepCostUsd = usage.estimatedCostUsd;
      addedCredits = await recordTaskLlmMetering(env, auth, {
        provider: 'google',
        model,
        usage,
        latencyMs,
        callId,
        baseSpentCredits: budget.spentCredits,
        scheduleBackground: opts.scheduleBackground,
      });
    } catch {
      // Upstream returned non-JSON; pass through.
    }
  }

  const spentUsd = roundUsd((budget.spentCredits + addedCredits) / EEVEE_PLAN.rates.taskCreditsPerUsd);
  return new Response(text, {
    status: upstream.status,
    headers: {
      'content-type': upstream.headers.get('content-type') || 'application/json',
      'x-eevee-task-cost-usd': String(stepCostUsd),
      'x-eevee-task-spent-usd': String(spentUsd),
      'x-eevee-task-cap-usd': String(budget.maxUsd),
    },
  });
}

const MAX_REMOTE_STATE_BYTES = 4 * 1024 * 1024;

function taskStateR2Key(userId: string, taskId: string): string {
  const safeUser = userId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'user';
  const safeTask = taskId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'task';
  return `eevee-state/${safeUser}/${safeTask}.json`;
}

/**
 * Mirrors a hosted task's scrubbed step checkpoint to Cloudflare R2 (`env.ARTIFACTS`)
 * so tasks survive Fly Machine crashes, OOMs, or machine replacements and can resume
 * cleanly on any fresh worker with an empty local volume.
 */
export async function handleTaskStatePut(
  env: Env,
  auth: VerifiedTaskToken,
  request: Request,
): Promise<Response> {
  if (!env.ARTIFACTS) {
    return new Response(null, { status: 204 });
  }
  const raw = await request.text();
  const byteLen = new TextEncoder().encode(raw).byteLength;
  if (byteLen === 0 || byteLen > MAX_REMOTE_STATE_BYTES) {
    return Response.json(
      { error: `State checkpoint must be between 1 byte and ${MAX_REMOTE_STATE_BYTES} bytes.` },
      { status: 413 },
    );
  }
  try {
    const parsed = JSON.parse(raw) as { version?: number; messages?: unknown };
    if (parsed?.version !== 1 || !Array.isArray(parsed.messages)) {
      return Response.json({ error: 'Invalid Eevee persisted state payload.' }, { status: 400 });
    }
  } catch {
    return Response.json({ error: 'Invalid JSON payload.' }, { status: 400 });
  }
  const key = taskStateR2Key(auth.userId, auth.taskId);
  await env.ARTIFACTS.put(key, raw, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { userId: auth.userId, taskId: auth.taskId },
  });
  return Response.json({ ok: true, key, bytes: byteLen });
}

/** Retrieves a hosted task's remote R2 checkpoint when local Fly volume state is absent. */
export async function handleTaskStateGet(
  env: Env,
  auth: VerifiedTaskToken,
): Promise<Response> {
  if (!env.ARTIFACTS) {
    return Response.json({ error: 'Remote state storage not configured.' }, { status: 404 });
  }
  const key = taskStateR2Key(auth.userId, auth.taskId);
  const obj = await env.ARTIFACTS.get(key);
  if (!obj) {
    return Response.json({ error: 'State checkpoint not found.' }, { status: 404 });
  }
  const body = await obj.text();
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
