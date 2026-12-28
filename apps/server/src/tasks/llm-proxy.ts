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

export const HOSTED_TASK_DEFAULT_MODEL = 'gpt-6.1-terra';
export const HOSTED_TASK_CHEAP_MODEL = 'gpt-6-luna';
export const HOSTED_TASK_ESCALATION_MODEL = 'gemini-helium';

export const ALLOWED_HOSTED_TASK_OPENAI_MODELS: ReadonlySet<string> = new Set([
  'gpt-6.1-terra',
  'gpt-6-luna',
]);

export const ALLOWED_HOSTED_TASK_GOOGLE_MODELS: ReadonlySet<string> = new Set([
  'gemini-helium',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
]);

export function hasHostedTaskModelConfigured(env: Env): boolean {
  return Boolean(env.OPENAI_API_KEY?.trim() || env.GEMINI_API_KEY?.trim());
}

export function resolveHostedTaskDefaultModel(env: Env, accountModel?: string | null): string {
  const requested = accountModel?.trim() || env.EEVEE_TASK_MODEL?.trim() || '';
  if (requested) {
    if (ALLOWED_HOSTED_TASK_OPENAI_MODELS.has(requested) && env.OPENAI_API_KEY?.trim()) return requested;
    if (ALLOWED_HOSTED_TASK_GOOGLE_MODELS.has(requested) && env.GEMINI_API_KEY?.trim()) return requested;
  }
  if (env.OPENAI_API_KEY?.trim()) return HOSTED_TASK_DEFAULT_MODEL;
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

export interface HostedTaskModelConfig {
  defaultModel: string;
  cheapModel: string | null;
  escalationModel: string | null;
  maxUsd: number;
  maxSteps: number;
}

export function buildHostedTaskModelConfig(env: Env, accountModel?: string | null): HostedTaskModelConfig {
  const hasOpenAi = Boolean(env.OPENAI_API_KEY?.trim());
  const hasGemini = Boolean(env.GEMINI_API_KEY?.trim());
  return {
    defaultModel: resolveHostedTaskDefaultModel(env, accountModel),
    cheapModel: hasOpenAi ? HOSTED_TASK_CHEAP_MODEL : hasGemini ? 'gemini-3.5-flash-lite' : null,
    escalationModel: hasGemini ? HOSTED_TASK_ESCALATION_MODEL : hasOpenAi ? HOSTED_TASK_DEFAULT_MODEL : null,
    maxUsd: resolveHostedTaskMaxUsd(env),
    maxSteps: 40,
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
  const thoughtTokens = Math.max(0, Math.trunc(Number(outDetails?.reasoning_tokens ?? 0) || 0));
  const totalTokens = Math.max(inputTokens + outputTokens, Math.trunc(Number(usage.total_tokens ?? 0) || 0));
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

async function checkTaskBudgetAndEntitlement(
  env: Env,
  auth: VerifiedTaskToken,
  enforceBilling: boolean,
): Promise<{ ok: true; spentCredits: number; maxCredits: number; maxUsd: number } | { ok: false; response: Response }> {
  if (enforceBilling) {
    const ent = await checkHostedEntitlement(env.DB, auth.userId, 1);
    if (!ent.allowed) {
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
  }
  const maxUsd = resolveHostedTaskMaxUsd(env);
  const maxCredits = computeTaskLlmCredits(maxUsd);
  const spentCredits = await getTaskLlmCreditsSpent(env.DB, auth.userId, auth.taskId);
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

async function recordTaskLlmMetering(
  env: Env,
  auth: VerifiedTaskToken,
  opts: {
    provider: 'openai' | 'google';
    model: string;
    usage: LlmUsageMetrics;
    latencyMs: number;
    callId: string;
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
  if (credits <= 0) return 0;
  const metered = await recordUsageEvent(env.DB, {
    userId: auth.userId,
    idempotencyKey: `task_llm:${auth.taskId}:${opts.callId}`,
    kind: 'fly_task',
    credits,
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
  if (parsedBody.stream === true) {
    return Response.json(
      { error: { type: 'invalid_request_error', message: 'Hosted task proxy uses non-streaming JSON steps for exact metering.' } },
      { status: 400 },
    );
  }

  const budget = await checkTaskBudgetAndEntitlement(env, auth, opts.enforceBilling !== false);
  if (!budget.ok) return budget.response;

  const doFetch = opts.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const upstream = await doFetch(`https://api.openai.com/v1/${cleanSubpath}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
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

  const rawBody = await request.text();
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
