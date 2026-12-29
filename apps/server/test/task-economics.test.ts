import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyTaskModelBucket,
  clearInMemoryTaskCalls,
  detectTaskEconomicsAnomalies,
  emitTaskEconomicsLog,
  finalizeAndLogTaskEconomics,
  recordTaskLlmCallStats,
  summarizeTaskEconomics,
} from '../src/tasks/economics.js';

function makeUsage(inputTokens: number, cachedInputTokens: number, outputTokens: number, estimatedCostUsd: number) {
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    thoughtTokens: 0,
    totalTokens: inputTokens + outputTokens,
    estimatedCostUsd,
  };
}

test('classifyTaskModelBucket groups Luna, Terra, and Gemini escalations', () => {
  assert.equal(classifyTaskModelBucket('gpt-6-luna'), 'luna');
  assert.equal(classifyTaskModelBucket('gpt-6.1-terra'), 'terra');
  assert.equal(classifyTaskModelBucket('gemini-helium'), 'gemini_escalation');
  assert.equal(classifyTaskModelBucket('gemini-3.8-flash'), 'gemini_escalation');
  assert.equal(classifyTaskModelBucket('unknown-model'), 'other');
});

test('summarizeTaskEconomics aggregates USD, credits, cache hit rate, and model ratios', () => {
  const summary = summarizeTaskEconomics({
    taskId: 't_1',
    userId: 'u_1',
    status: 'completed',
    durationMs: 12_345,
    calls: [
      { model: 'gpt-6-luna', credits: 1, usage: makeUsage(4_000, 0, 200, 0.0005) },
      { model: 'gpt-6.1-terra', credits: 5, usage: makeUsage(6_000, 4_000, 300, 0.0037) },
      { model: 'gpt-6-luna', credits: 1, usage: makeUsage(7_000, 5_600, 200, 0.0003) },
      { model: 'gemini-helium', credits: 8, usage: makeUsage(8_000, 4_000, 400, 0.0093) },
    ],
  });

  assert.equal(summary.steps, 4);
  assert.equal(summary.totalCredits, 15);
  assert.equal(summary.totalUsd, 0.0138);
  assert.equal(summary.inputTokens, 25_000);
  assert.equal(summary.cachedInputTokens, 13_600);
  assert.equal(summary.cacheHitRate, 0.544);
  assert.equal(summary.lunaSteps, 2);
  assert.equal(summary.terraSteps, 1);
  assert.equal(summary.escalationCount, 1);
  assert.equal(summary.lunaShare, 0.667);
  assert.equal(summary.lunaTerraRatio, 2);
  assert.equal(summary.escalationRate, 0.25);
  assert.equal(summary.anomalies.length, 0);
});

test('detectTaskEconomicsAnomalies flags low cache hit, high escalation, high cost, and excessive steps', () => {
  const anomalies = detectTaskEconomicsAnomalies({
    taskId: 't_anom',
    steps: 32,
    totalUsd: 2.25,
    totalCredits: 225,
    inputTokens: 120_000,
    cachedInputTokens: 10_000,
    outputTokens: 5_000,
    thoughtTokens: 0,
    cacheHitRate: 0.083,
    lunaSteps: 10,
    terraSteps: 8,
    escalationCount: 14,
    otherSteps: 0,
    lunaShare: 0.556,
    lunaTerraRatio: 1.25,
    escalationRate: 0.438,
  });

  const codes = new Set(anomalies.map((a) => a.code));
  assert.ok(codes.has('low_cache_hit_rate'));
  assert.ok(codes.has('high_escalation_rate'));
  assert.ok(codes.has('high_cost_usd'));
  assert.ok(codes.has('excessive_steps'));
  assert.equal(anomalies.find((a) => a.code === 'low_cache_hit_rate')?.severity, 'critical');
});

test('finalizeAndLogTaskEconomics falls back to in-memory calls and emits structured logs', async () => {
  const fakeDb = {
    prepare() {
      return {
        bind() {
          return {
            async all() {
              return { results: [] };
            },
          };
        },
      };
    },
  } as unknown as D1Database;

  recordTaskLlmCallStats(fakeDb, 'u_mem', 't_mem', {
    model: 'gpt-6-luna',
    credits: 1,
    usage: makeUsage(2_000, 1_500, 100, 0.0002),
  });

  const infoLines: string[] = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    infoLines.push(args.map((a) => String(a)).join(' '));
  };
  try {
    const summary = await finalizeAndLogTaskEconomics({
      db: fakeDb,
      userId: 'u_mem',
      taskId: 't_mem',
      status: 'completed',
      durationMs: 2_000,
    });
    assert.ok(summary);
    assert.equal(summary.steps, 1);
    assert.equal(summary.lunaSteps, 1);
    assert.ok(infoLines.some((line) => line.startsWith('[task/economics]') && line.includes('"taskId":"t_mem"')));
  } finally {
    console.info = origInfo;
    clearInMemoryTaskCalls(fakeDb, 'u_mem', 't_mem');
  }
});

test('emitTaskEconomicsLog emits alert warning when anomalies exist', () => {
  const warns: string[] = [];
  const infos: string[] = [];
  const origWarn = console.warn;
  const origInfo = console.info;
  console.warn = (...args: unknown[]) => warns.push(args.map((a) => String(a)).join(' '));
  console.info = (...args: unknown[]) => infos.push(args.map((a) => String(a)).join(' '));
  try {
    emitTaskEconomicsLog(
      summarizeTaskEconomics({
        taskId: 't_warn',
        calls: [
          { model: 'gemini-helium', credits: 60, usage: makeUsage(15_000, 0, 2_000, 0.6) },
          { model: 'gemini-helium', credits: 60, usage: makeUsage(15_000, 0, 2_000, 0.6) },
          { model: 'gemini-helium', credits: 60, usage: makeUsage(15_000, 0, 2_000, 0.6) },
          { model: 'gemini-helium', credits: 60, usage: makeUsage(15_000, 0, 2_000, 0.6) },
        ],
      }),
    );
    assert.equal(infos.length, 1);
    assert.equal(warns.length, 1);
    assert.ok(warns[0]!.startsWith('[task/economics:alert]'));
  } finally {
    console.warn = origWarn;
    console.info = origInfo;
  }
});
