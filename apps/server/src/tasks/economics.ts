/**
 * Per-task unit-economics aggregation, structured logging (`[task/economics]`),
 * and anomaly/regression detection for Eevee's hosted task engine.
 *
 * Pure module (zero `cloudflare:workers` imports) so Cloudflare Workers,
 * eval scripts, and Node unit tests share exact accounting and thresholds.
 */

import { roundUsd, type LlmUsageMetrics } from '../telemetry/llm-usage.js';

export type TaskModelBucket = 'luna' | 'haiku' | 'terra' | 'gemini_escalation' | 'decision' | 'other';

export interface TaskEconomicsThresholds {
  /** Minimum steps before flagging low KV-cache hit rate. */
  minStepsForCacheAlert: number;
  /** Minimum cumulative prompt tokens before flagging low KV-cache hit rate. */
  minInputTokensForCacheAlert: number;
  /** Minimum acceptable cache hit rate (0..1) on multi-step tasks. */
  minCacheHitRate: number;
  /** Minimum steps before flagging high escalation rate. */
  minStepsForEscalationAlert: number;
  /** Maximum acceptable Gemini escalation step ratio (0..1). */
  maxEscalationRate: number;
  /** Maximum expected USD spend per task before alerting. */
  maxCostUsd: number;
  /** Maximum expected LLM call/step count per task before alerting. */
  maxSteps: number;
}

export const DEFAULT_TASK_ECONOMICS_THRESHOLDS: TaskEconomicsThresholds = {
  minStepsForCacheAlert: 4,
  minInputTokensForCacheAlert: 10_000,
  minCacheHitRate: 0.3,
  minStepsForEscalationAlert: 3,
  maxEscalationRate: 0.35,
  maxCostUsd: 1.5,
  maxSteps: 30,
};

export interface TaskEconomicsAnomaly {
  code: 'low_cache_hit_rate' | 'high_escalation_rate' | 'high_cost_usd' | 'excessive_steps';
  severity: 'warn' | 'critical';
  message: string;
  actual: number;
  threshold: number;
}

export interface TaskLlmCallSample {
  model: string;
  usage: LlmUsageMetrics;
  credits: number;
  latencyMs?: number;
}

export interface TaskEconomicsSummary {
  taskId: string;
  userId?: string;
  status?: 'completed' | 'failed' | 'cancelled';
  durationMs?: number | null;
  steps: number;
  totalUsd: number;
  totalCredits: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cacheHitRate: number;
  lunaSteps: number;
  haikuSteps?: number;
  terraSteps: number;
  escalationCount: number;
  decisionSteps?: number;
  otherSteps: number;
  /** Fraction of Luna+Haiku+Terra steps handled by Luna (0..1), or null when neither ran. */
  lunaShare: number | null;
  /** Fraction of cheap (Luna + Haiku) steps out of Luna+Haiku+Terra (0..1), or null when none ran. */
  cheapShare?: number | null;
  /** Ratio `lunaSteps / terraSteps` when terraSteps > 0, else null. */
  lunaTerraRatio: number | null;
  /** Fraction of total steps escalated to Gemini (0..1). */
  escalationRate: number;
  anomalies: TaskEconomicsAnomaly[];
}

export function classifyTaskModelBucket(model: string): TaskModelBucket {
  const key = model.trim().toLowerCase();
  if (key.includes('decision')) return 'decision';
  if (key.includes('claude-haiku') || key.includes('haiku')) return 'haiku';
  if (key.includes('gpt-6-luna') || key.includes('luna')) return 'luna';
  if (key.includes('gpt-6.1-terra') || key.includes('terra')) return 'terra';
  if (key.includes('gemini')) return 'gemini_escalation';
  return 'other';
}

export function detectTaskEconomicsAnomalies(
  summary: Omit<TaskEconomicsSummary, 'anomalies'>,
  overrides?: Partial<TaskEconomicsThresholds>,
): TaskEconomicsAnomaly[] {
  const t: TaskEconomicsThresholds = { ...DEFAULT_TASK_ECONOMICS_THRESHOLDS, ...overrides };
  const anomalies: TaskEconomicsAnomaly[] = [];

  if (
    summary.steps >= t.minStepsForCacheAlert &&
    summary.inputTokens >= t.minInputTokensForCacheAlert &&
    summary.cacheHitRate < t.minCacheHitRate
  ) {
    anomalies.push({
      code: 'low_cache_hit_rate',
      severity: summary.cacheHitRate < t.minCacheHitRate / 2 ? 'critical' : 'warn',
      message: `Low KV-cache hit rate (${(summary.cacheHitRate * 100).toFixed(1)}% < ${(t.minCacheHitRate * 100).toFixed(0)}%) across ${summary.steps} steps.`,
      actual: summary.cacheHitRate,
      threshold: t.minCacheHitRate,
    });
  }

  if (summary.steps >= t.minStepsForEscalationAlert && summary.escalationRate > t.maxEscalationRate) {
    anomalies.push({
      code: 'high_escalation_rate',
      severity: summary.escalationRate > 0.6 ? 'critical' : 'warn',
      message: `High Gemini escalation rate (${(summary.escalationRate * 100).toFixed(1)}% > ${(t.maxEscalationRate * 100).toFixed(0)}%).`,
      actual: summary.escalationRate,
      threshold: t.maxEscalationRate,
    });
  }

  if (summary.totalUsd > t.maxCostUsd) {
    anomalies.push({
      code: 'high_cost_usd',
      severity: summary.totalUsd > t.maxCostUsd * 2 ? 'critical' : 'warn',
      message: `High task LLM spend ($${summary.totalUsd.toFixed(4)} > $${t.maxCostUsd.toFixed(2)}).`,
      actual: summary.totalUsd,
      threshold: t.maxCostUsd,
    });
  }

  if (summary.steps > t.maxSteps) {
    anomalies.push({
      code: 'excessive_steps',
      severity: summary.steps > Math.round(t.maxSteps * 1.5) ? 'critical' : 'warn',
      message: `Excessive LLM step count (${summary.steps} > ${t.maxSteps}).`,
      actual: summary.steps,
      threshold: t.maxSteps,
    });
  }

  return anomalies;
}

export function summarizeTaskEconomics(input: {
  taskId: string;
  userId?: string;
  status?: 'completed' | 'failed' | 'cancelled';
  durationMs?: number | null;
  calls: TaskLlmCallSample[];
  thresholds?: Partial<TaskEconomicsThresholds>;
}): TaskEconomicsSummary {
  let steps = 0;
  let totalUsd = 0;
  let totalCredits = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let thoughtTokens = 0;
  let lunaSteps = 0;
  let haikuSteps = 0;
  let terraSteps = 0;
  let escalationCount = 0;
  let decisionSteps = 0;
  let otherSteps = 0;

  for (const call of input.calls) {
    steps += 1;
    totalUsd += Math.max(0, call.usage.estimatedCostUsd || 0);
    totalCredits += Math.max(0, Math.round(call.credits || 0));
    inputTokens += Math.max(0, call.usage.inputTokens || 0);
    cachedInputTokens += Math.max(0, Math.min(call.usage.inputTokens || 0, call.usage.cachedInputTokens || 0));
    outputTokens += Math.max(0, call.usage.outputTokens || 0);
    thoughtTokens += Math.max(0, call.usage.thoughtTokens || 0);

    const bucket = classifyTaskModelBucket(call.model);
    if (bucket === 'luna') lunaSteps += 1;
    else if (bucket === 'haiku') haikuSteps += 1;
    else if (bucket === 'terra') terraSteps += 1;
    else if (bucket === 'gemini_escalation') escalationCount += 1;
    else if (bucket === 'decision') decisionSteps += 1;
    else otherSteps += 1;
  }

  const cacheHitRate = inputTokens > 0 ? Math.round((cachedInputTokens / inputTokens) * 1000) / 1000 : 0;
  const openAiSteps = lunaSteps + terraSteps;
  const primarySteps = lunaSteps + haikuSteps + terraSteps;
  const lunaShare = openAiSteps > 0 ? Math.round((lunaSteps / openAiSteps) * 1000) / 1000 : null;
  const cheapShare = primarySteps > 0 ? Math.round(((lunaSteps + haikuSteps) / primarySteps) * 1000) / 1000 : null;
  const lunaTerraRatio = terraSteps > 0 ? Math.round((lunaSteps / terraSteps) * 1000) / 1000 : null;
  const generativeSteps = Math.max(0, steps - decisionSteps);
  const escalationRate = generativeSteps > 0 ? Math.round((escalationCount / generativeSteps) * 1000) / 1000 : 0;

  const base: Omit<TaskEconomicsSummary, 'anomalies'> = {
    taskId: input.taskId,
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.status ? { status: input.status } : {}),
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    steps,
    totalUsd: roundUsd(totalUsd),
    totalCredits,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    thoughtTokens,
    cacheHitRate,
    lunaSteps,
    ...(haikuSteps > 0 ? { haikuSteps } : {}),
    terraSteps,
    escalationCount,
    ...(decisionSteps > 0 ? { decisionSteps } : {}),
    otherSteps,
    lunaShare,
    ...(haikuSteps > 0 ? { cheapShare } : {}),
    lunaTerraRatio,
    escalationRate,
  };

  return {
    ...base,
    anomalies: detectTaskEconomicsAnomalies(base, input.thresholds),
  };
}

const MAX_TRACKED_TASKS = 512;
const TRACKED_TASK_TTL_MS = 60 * 60_000;

interface TrackedTaskCalls {
  updatedAt: number;
  calls: TaskLlmCallSample[];
}

const dbCallCache = new WeakMap<object, Map<string, TrackedTaskCalls>>();

function getCallMap(db: object): Map<string, TrackedTaskCalls> {
  let map = dbCallCache.get(db);
  if (!map) {
    map = new Map();
    dbCallCache.set(db, map);
  }
  return map;
}

export function recordTaskLlmCallStats(
  db: object,
  userId: string,
  taskId: string,
  sample: TaskLlmCallSample,
  now = Date.now(),
): void {
  const map = getCallMap(db);
  const key = `${userId}:${taskId}`;
  let entry = map.get(key);
  if (!entry || now - entry.updatedAt > TRACKED_TASK_TTL_MS) {
    entry = { updatedAt: now, calls: [] };
    map.set(key, entry);
  }
  entry.updatedAt = now;
  entry.calls.push(sample);

  if (map.size > MAX_TRACKED_TASKS) {
    for (const [k, v] of map) {
      if (now - v.updatedAt > TRACKED_TASK_TTL_MS) map.delete(k);
    }
  }
}

export function getInMemoryTaskCalls(
  db: object,
  userId: string,
  taskId: string,
  now = Date.now(),
): TaskLlmCallSample[] {
  const map = getCallMap(db);
  const key = `${userId}:${taskId}`;
  const entry = map.get(key);
  if (!entry) return [];
  if (now - entry.updatedAt > TRACKED_TASK_TTL_MS) {
    map.delete(key);
    return [];
  }
  return entry.calls.slice();
}

export function clearInMemoryTaskCalls(db: object, userId: string, taskId: string): void {
  getCallMap(db).delete(`${userId}:${taskId}`);
}

interface UsageEventRow {
  model: string | null;
  credits: number | null;
  meta_json: string | null;
}

/**
 * Loads `task_llm` call samples from D1 `usage_events` so task completion logs
 * remain accurate even when completion lands on a different Worker isolate.
 */
export async function loadTaskEconomicsCallsFromDb(
  db: D1Database,
  userId: string,
  taskId: string,
): Promise<TaskLlmCallSample[]> {
  try {
    const { results } = await db
      .prepare(
        'select model, credits, meta_json from usage_events where user_id = ? and idempotency_key like ? order by created_at asc',
      )
      .bind(userId, `task_llm:${taskId}:%`)
      .all<UsageEventRow>();
    const calls: TaskLlmCallSample[] = [];
    for (const row of results ?? []) {
      let meta: Record<string, unknown> = {};
      if (row.meta_json) {
        try {
          const parsed = JSON.parse(row.meta_json) as unknown;
          if (parsed && typeof parsed === 'object') meta = parsed as Record<string, unknown>;
        } catch {
          meta = {};
        }
      }
      const inputTokens = Math.max(0, Math.trunc(Number(meta.inputTokens ?? 0) || 0));
      const cachedInputTokens = Math.max(0, Math.trunc(Number(meta.cachedInputTokens ?? 0) || 0));
      const outputTokens = Math.max(0, Math.trunc(Number(meta.outputTokens ?? 0) || 0));
      const thoughtTokens = Math.max(0, Math.trunc(Number(meta.thoughtTokens ?? 0) || 0));
      const estimatedCostUsd = Math.max(0, Number(meta.estimatedCostUsd ?? 0) || 0);
      calls.push({
        model: row.model ?? 'unknown',
        credits: Math.max(0, Number(row.credits ?? 0) || 0),
        usage: {
          inputTokens,
          cachedInputTokens,
          outputTokens,
          thoughtTokens,
          totalTokens: inputTokens + outputTokens,
          estimatedCostUsd,
        },
      });
    }
    return calls;
  } catch {
    return [];
  }
}

export function emitTaskEconomicsLog(summary: TaskEconomicsSummary): void {
  console.info('[task/economics]', JSON.stringify(summary));
  if (summary.anomalies.length > 0) {
    console.warn(
      '[task/economics:alert]',
      JSON.stringify({
        taskId: summary.taskId,
        ...(summary.userId ? { userId: summary.userId } : {}),
        totalUsd: summary.totalUsd,
        steps: summary.steps,
        cacheHitRate: summary.cacheHitRate,
        escalationRate: summary.escalationRate,
        anomalies: summary.anomalies,
      }),
    );
  }
}

/**
 * Loads calls (preferring D1 for cross-isolate completeness, falling back to the
 * in-isolate tracker), emits `[task/economics]`, and clears in-memory state.
 */
export async function finalizeAndLogTaskEconomics(input: {
  db: D1Database;
  userId: string;
  taskId: string;
  status: 'completed' | 'failed' | 'cancelled';
  durationMs?: number | null;
  thresholds?: Partial<TaskEconomicsThresholds>;
}): Promise<TaskEconomicsSummary | null> {
  const dbCalls = await loadTaskEconomicsCallsFromDb(input.db, input.userId, input.taskId);
  const memCalls = getInMemoryTaskCalls(input.db, input.userId, input.taskId);
  const calls = dbCalls.length >= memCalls.length ? dbCalls : memCalls;
  clearInMemoryTaskCalls(input.db, input.userId, input.taskId);
  if (calls.length === 0) return null;

  const summary = summarizeTaskEconomics({
    taskId: input.taskId,
    userId: input.userId,
    status: input.status,
    durationMs: input.durationMs,
    calls,
    thresholds: input.thresholds,
  });
  emitTaskEconomicsLog(summary);
  return summary;
}
