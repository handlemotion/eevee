/**
 * Evaluation harness for Eevee's hosted task engine (`runner: 'eevee'`).
 *
 * Exercises 12 representative tasks across 5 categories (lookup, shopping, checkout,
 * visual, coding) and reports p50/p95 latency, step count, KV-cache hit rate,
 * Luna-vs-Terra routing split, Gemini escalation rate, zero-VM fast-path accuracy,
 * and estimated USD/task using the production pricing table (`estimateLlmCostUsd`).
 *
 * Usage:
 *   pnpm eval:tasks                  # Auto: offline if no API keys, live if keys set
 *   pnpm eval:tasks --offline        # Fast deterministic offline mode (CI-safe)
 *   pnpm eval:tasks --live           # Exercise live Exa + OpenAI fast-path lookups
 *   pnpm eval:tasks --json           # Machine-readable JSON summary on stdout
 */

import { pathToFileURL } from 'node:url';
import { estimateLlmCostUsd, roundUsd } from '../src/telemetry/llm-usage.js';
import { summarizeTaskEconomics, type TaskLlmCallSample } from '../src/tasks/economics.js';
import { classifyZeroVmLookup, runZeroVmLookup } from '../src/tasks/fast-lookup.js';

export type TaskEvalCategory = 'lookup' | 'shopping' | 'checkout' | 'visual' | 'coding';

export interface TaskEvalCase {
  id: string;
  category: TaskEvalCategory;
  description: string;
  expectZeroVmFastPath: boolean;
  /** Expected model trajectory for deterministic offline simulation. */
  simulatedCalls: Array<{
    model: 'gpt-6-luna' | 'claude-haiku-5-5' | 'gpt-6.1-terra' | 'gemini-helium' | 'gemini-decision-2';
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    latencyMs: number;
  }>;
}

export const TASK_EVAL_CORPUS: TaskEvalCase[] = [
  {
    id: 'lookup-release-date',
    category: 'lookup',
    description: 'What is the latest stable Node.js LTS release date and version?',
    expectZeroVmFastPath: true,
    simulatedCalls: [
      { model: 'gpt-6-luna', inputTokens: 1_200, cachedInputTokens: 0, outputTokens: 180, latencyMs: 650 },
    ],
  },
  {
    id: 'lookup-compare-gpus',
    category: 'lookup',
    description: 'Compare the specs and pros and cons of the M4 Pro vs M4 Max for local LLM inference',
    expectZeroVmFastPath: true,
    simulatedCalls: [
      { model: 'gpt-6.1-terra', inputTokens: 2_400, cachedInputTokens: 0, outputTokens: 420, latencyMs: 1_450 },
    ],
  },
  {
    id: 'lookup-airline-policy',
    category: 'lookup',
    description: 'Summarize Delta carry-on baggage dimensions and personal item policy',
    expectZeroVmFastPath: true,
    simulatedCalls: [
      { model: 'gpt-6-luna', inputTokens: 1_500, cachedInputTokens: 0, outputTokens: 220, latencyMs: 780 },
    ],
  },
  {
    id: 'shopping-direct-product',
    category: 'shopping',
    description: 'Find the exact shipped total for a Seeed Studio XIAO ESP32S3 on amazon with live price',
    expectZeroVmFastPath: false,
    simulatedCalls: [
      { model: 'gemini-decision-2', inputTokens: 600, cachedInputTokens: 0, outputTokens: 0, latencyMs: 120 },
      { model: 'claude-haiku-5-5', inputTokens: 4_500, cachedInputTokens: 0, outputTokens: 180, latencyMs: 720 },
      { model: 'claude-haiku-5-5', inputTokens: 6_200, cachedInputTokens: 4_000, outputTokens: 260, latencyMs: 850 },
      { model: 'claude-haiku-5-5', inputTokens: 7_100, cachedInputTokens: 5_800, outputTokens: 210, latencyMs: 760 },
      { model: 'claude-haiku-5-5', inputTokens: 8_000, cachedInputTokens: 6_800, outputTokens: 240, latencyMs: 800 },
    ],
  },
  {
    id: 'shopping-stock-check',
    category: 'shopping',
    description: 'Check if the Sony WH-1000XM5 is in stock at Best Buy near downtown Austin',
    expectZeroVmFastPath: false,
    simulatedCalls: [
      { model: 'gemini-decision-2', inputTokens: 550, cachedInputTokens: 0, outputTokens: 0, latencyMs: 120 },
      { model: 'claude-haiku-5-5', inputTokens: 5_000, cachedInputTokens: 0, outputTokens: 200, latencyMs: 760 },
      { model: 'claude-haiku-5-5', inputTokens: 6_400, cachedInputTokens: 4_800, outputTokens: 180, latencyMs: 710 },
      { model: 'claude-haiku-5-5', inputTokens: 7_200, cachedInputTokens: 6_000, outputTokens: 230, latencyMs: 740 },
    ],
  },
  {
    id: 'checkout-movie-seats',
    category: 'checkout',
    description: 'Open Cinemex Manacar showtimes for tonight at 8pm and pick 2 center seats in the seat map',
    expectZeroVmFastPath: false,
    simulatedCalls: [
      { model: 'gpt-6-luna', inputTokens: 5_200, cachedInputTokens: 0, outputTokens: 200, latencyMs: 1_000 },
      { model: 'gpt-6.1-terra', inputTokens: 7_500, cachedInputTokens: 4_800, outputTokens: 350, latencyMs: 2_100 },
      { model: 'gemini-helium', inputTokens: 9_000, cachedInputTokens: 3_000, outputTokens: 480, latencyMs: 2_600 },
      { model: 'gpt-6-luna', inputTokens: 10_200, cachedInputTokens: 8_200, outputTokens: 220, latencyMs: 1_050 },
      { model: 'gpt-6.1-terra', inputTokens: 11_000, cachedInputTokens: 9_200, outputTokens: 300, latencyMs: 1_750 },
    ],
  },
  {
    id: 'checkout-cancel-sub',
    category: 'checkout',
    description: 'Sign in to my account portal and cancel subscription before the renewal date',
    expectZeroVmFastPath: false,
    simulatedCalls: [
      { model: 'gpt-6-luna', inputTokens: 4_800, cachedInputTokens: 0, outputTokens: 160, latencyMs: 900 },
      { model: 'gpt-6.1-terra', inputTokens: 6_800, cachedInputTokens: 4_500, outputTokens: 280, latencyMs: 1_700 },
      { model: 'gpt-6-luna', inputTokens: 7_900, cachedInputTokens: 6_500, outputTokens: 210, latencyMs: 980 },
      { model: 'gpt-6-luna', inputTokens: 8_600, cachedInputTokens: 7_200, outputTokens: 200, latencyMs: 940 },
    ],
  },
  {
    id: 'visual-screenshot-landing',
    category: 'visual',
    description: 'Take a screenshot of our staging landing page and check if the hero button clips on mobile',
    expectZeroVmFastPath: false,
    simulatedCalls: [
      { model: 'gemini-decision-2', inputTokens: 580, cachedInputTokens: 0, outputTokens: 0, latencyMs: 120 },
      { model: 'claude-haiku-5-5', inputTokens: 4_200, cachedInputTokens: 0, outputTokens: 180, latencyMs: 740 },
      { model: 'claude-haiku-5-5', inputTokens: 6_800, cachedInputTokens: 4_000, outputTokens: 290, latencyMs: 880 },
      { model: 'gemini-decision-2', inputTokens: 1_200, cachedInputTokens: 0, outputTokens: 0, latencyMs: 130 },
    ],
  },
  {
    id: 'visual-chart-capture',
    category: 'visual',
    description: 'Capture a screenshot of the quarterly metrics dashboard and inspect the UI layout',
    expectZeroVmFastPath: false,
    simulatedCalls: [
      { model: 'gemini-decision-2', inputTokens: 580, cachedInputTokens: 0, outputTokens: 0, latencyMs: 120 },
      { model: 'claude-haiku-5-5', inputTokens: 4_600, cachedInputTokens: 0, outputTokens: 170, latencyMs: 720 },
      { model: 'claude-haiku-5-5', inputTokens: 7_200, cachedInputTokens: 4_400, outputTokens: 240, latencyMs: 810 },
      { model: 'gemini-decision-2', inputTokens: 1_200, cachedInputTokens: 0, outputTokens: 0, latencyMs: 130 },
    ],
  },
  {
    id: 'coding-fix-test',
    category: 'coding',
    description: 'Clone the repo, fix the failing unit test in auth.test.ts, and open a pull request',
    expectZeroVmFastPath: false,
    simulatedCalls: [
      { model: 'gpt-6-luna', inputTokens: 6_000, cachedInputTokens: 0, outputTokens: 220, latencyMs: 1_100 },
      { model: 'gpt-6.1-terra', inputTokens: 9_500, cachedInputTokens: 5_500, outputTokens: 620, latencyMs: 2_300 },
      { model: 'gpt-6.1-terra', inputTokens: 12_200, cachedInputTokens: 9_200, outputTokens: 540, latencyMs: 2_100 },
      { model: 'gpt-6-luna', inputTokens: 13_400, cachedInputTokens: 11_600, outputTokens: 260, latencyMs: 1_050 },
      { model: 'gpt-6-luna', inputTokens: 14_200, cachedInputTokens: 12_800, outputTokens: 190, latencyMs: 920 },
      { model: 'gpt-6.1-terra', inputTokens: 15_500, cachedInputTokens: 13_500, outputTokens: 310, latencyMs: 1_650 },
    ],
  },
  {
    id: 'coding-csv-report',
    category: 'coding',
    description: 'Run a python script to convert the exported CSV file into a clean summary spreadsheet',
    expectZeroVmFastPath: false,
    simulatedCalls: [
      { model: 'gpt-6-luna', inputTokens: 4_800, cachedInputTokens: 0, outputTokens: 250, latencyMs: 950 },
      { model: 'gpt-6.1-terra', inputTokens: 6_500, cachedInputTokens: 4_600, outputTokens: 480, latencyMs: 1_850 },
      { model: 'gpt-6-luna', inputTokens: 7_400, cachedInputTokens: 6_100, outputTokens: 190, latencyMs: 880 },
    ],
  },
  {
    id: 'lookup-weather-policy',
    category: 'lookup',
    description: 'What is the difference between HTTP/2 and HTTP/3 for mobile latency?',
    expectZeroVmFastPath: true,
    simulatedCalls: [
      { model: 'gpt-6.1-terra', inputTokens: 1_800, cachedInputTokens: 0, outputTokens: 360, latencyMs: 1_250 },
    ],
  },
  {
    id: 'lookup-cloudflare-limits',
    category: 'lookup',
    description: 'What is the current Cloudflare Workers free tier CPU time limit and request limit?',
    expectZeroVmFastPath: true,
    simulatedCalls: [
      { model: 'gpt-6-luna', inputTokens: 1_350, cachedInputTokens: 0, outputTokens: 190, latencyMs: 690 },
    ],
  },
  {
    id: 'lookup-spanish-hours',
    category: 'lookup',
    description: 'Cuál es el horario actual del Museo Nacional de Antropología en CDMX?',
    expectZeroVmFastPath: true,
    simulatedCalls: [
      { model: 'gpt-6-luna', inputTokens: 1_100, cachedInputTokens: 0, outputTokens: 160, latencyMs: 620 },
    ],
  },
];

export interface TaskEvalCategorySummary {
  count: number;
  p50LatencyMs: number;
  avgSteps: number;
  avgUsd: number;
  anomalies: number;
}

export interface TaskEvalCaseResult {
  id: string;
  category: TaskEvalCategory;
  mode: 'offline' | 'live';
  zeroVmFastPathExpected: boolean;
  zeroVmFastPathActual: boolean;
  zeroVmFastPathMatch: boolean;
  latencyMs: number;
  steps: number;
  cacheHitRate: number;
  lunaSteps: number;
  terraSteps: number;
  escalationCount: number;
  estimatedUsd: number;
  anomalies: number;
}

export interface TaskEvalSummary {
  mode: 'offline' | 'live';
  totalTasks: number;
  fastPathAccuracy: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  avgSteps: number;
  overallCacheHitRate: number;
  lunaSteps: number;
  terraSteps: number;
  escalationCount: number;
  lunaShare: number;
  escalationRate: number;
  avgUsdPerTask: number;
  totalUsd: number;
  totalAnomalies: number;
  byCategory: Record<TaskEvalCategory, TaskEvalCategorySummary>;
  results: TaskEvalCaseResult[];
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]!);
}

export async function runTaskEvalSuite(opts: {
  mode: 'offline' | 'live';
  corpus?: TaskEvalCase[];
  exaApiKey?: string;
  openAiApiKey?: string;
  fetchImpl?: typeof fetch;
}): Promise<TaskEvalSummary> {
  const corpus = opts.corpus ?? TASK_EVAL_CORPUS;
  const results: TaskEvalCaseResult[] = [];

  let totalInputTokens = 0;
  let totalCachedInputTokens = 0;
  let totalLuna = 0;
  let totalTerra = 0;
  let totalEscalations = 0;
  let totalSteps = 0;
  let totalUsd = 0;

  for (const item of corpus) {
    const cls = classifyZeroVmLookup({ description: item.description });
    let latencyMs = 0;
    let calls: TaskLlmCallSample[] = [];
    let usedMode: 'offline' | 'live' = 'offline';

    if (opts.mode === 'live' && cls.eligible && opts.exaApiKey) {
      const liveRes = await runZeroVmLookup({
        description: item.description,
        exaApiKey: opts.exaApiKey,
        openAiApiKey: opts.openAiApiKey,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
      if (liveRes.ok) {
        usedMode = 'live';
        latencyMs = liveRes.latencyMs;
        calls = [
          {
            model: liveRes.model,
            usage: liveRes.usage,
            credits: 0,
            latencyMs: liveRes.latencyMs,
          },
        ];
      }
    }

    if (calls.length === 0) {
      latencyMs = item.simulatedCalls.reduce((sum, c) => sum + c.latencyMs, 0);
      calls = item.simulatedCalls.map((c) => {
        const estimatedCostUsd = estimateLlmCostUsd(c.model, {
          inputTokens: c.inputTokens,
          cachedInputTokens: c.cachedInputTokens,
          outputTokens: c.outputTokens,
        });
        return {
          model: c.model,
          credits: 0,
          latencyMs: c.latencyMs,
          usage: {
            inputTokens: c.inputTokens,
            cachedInputTokens: c.cachedInputTokens,
            outputTokens: c.outputTokens,
            thoughtTokens: 0,
            totalTokens: c.inputTokens + c.outputTokens,
            estimatedCostUsd,
          },
        };
      });
    }

    const econ = summarizeTaskEconomics({
      taskId: item.id,
      status: 'completed',
      durationMs: latencyMs,
      calls,
    });

    totalInputTokens += econ.inputTokens;
    totalCachedInputTokens += econ.cachedInputTokens;
    totalLuna += econ.lunaSteps;
    totalTerra += econ.terraSteps;
    totalEscalations += econ.escalationCount;
    totalSteps += econ.steps;
    totalUsd += econ.totalUsd;

    results.push({
      id: item.id,
      category: item.category,
      mode: usedMode,
      zeroVmFastPathExpected: item.expectZeroVmFastPath,
      zeroVmFastPathActual: cls.eligible,
      zeroVmFastPathMatch: cls.eligible === item.expectZeroVmFastPath,
      latencyMs,
      steps: econ.steps,
      cacheHitRate: econ.cacheHitRate,
      lunaSteps: econ.lunaSteps,
      terraSteps: econ.terraSteps,
      escalationCount: econ.escalationCount,
      estimatedUsd: econ.totalUsd,
      anomalies: econ.anomalies.length,
    });
  }

  const latencies = results.map((r) => r.latencyMs);
  const openAiSteps = totalLuna + totalTerra;
  const matches = results.filter((r) => r.zeroVmFastPathMatch).length;
  const totalAnomalies = results.reduce((sum, r) => sum + r.anomalies, 0);

  const categories: TaskEvalCategory[] = ['lookup', 'shopping', 'checkout', 'visual', 'coding'];
  const byCategory = Object.fromEntries(
    categories.map((cat) => {
      const subset = results.filter((r) => r.category === cat);
      const count = subset.length;
      const catSteps = subset.reduce((s, r) => s + r.steps, 0);
      const catUsd = subset.reduce((s, r) => s + r.estimatedUsd, 0);
      const catAnom = subset.reduce((s, r) => s + r.anomalies, 0);
      return [
        cat,
        {
          count,
          p50LatencyMs: percentile(
            subset.map((r) => r.latencyMs),
            50,
          ),
          avgSteps: count > 0 ? Math.round((catSteps / count) * 100) / 100 : 0,
          avgUsd: count > 0 ? roundUsd(catUsd / count) : 0,
          anomalies: catAnom,
        },
      ];
    }),
  ) as Record<TaskEvalCategory, TaskEvalCategorySummary>;

  return {
    mode: opts.mode,
    totalTasks: results.length,
    fastPathAccuracy: results.length > 0 ? Math.round((matches / results.length) * 1000) / 1000 : 1,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    avgSteps: results.length > 0 ? Math.round((totalSteps / results.length) * 100) / 100 : 0,
    overallCacheHitRate:
      totalInputTokens > 0 ? Math.round((totalCachedInputTokens / totalInputTokens) * 1000) / 1000 : 0,
    lunaSteps: totalLuna,
    terraSteps: totalTerra,
    escalationCount: totalEscalations,
    lunaShare: openAiSteps > 0 ? Math.round((totalLuna / openAiSteps) * 1000) / 1000 : 0,
    escalationRate: totalSteps > 0 ? Math.round((totalEscalations / totalSteps) * 1000) / 1000 : 0,
    avgUsdPerTask: results.length > 0 ? roundUsd(totalUsd / results.length) : 0,
    totalUsd: roundUsd(totalUsd),
    totalAnomalies,
    byCategory,
    results,
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const forceOffline = args.has('--offline');
  const forceLive = args.has('--live');
  const jsonOut = args.has('--json');

  const exaApiKey = process.env.EXA_API_KEY?.trim() || '';
  const openAiApiKey = process.env.OPENAI_API_KEY?.trim() || '';
  const mode: 'offline' | 'live' = forceOffline
    ? 'offline'
    : forceLive || (exaApiKey && openAiApiKey)
      ? 'live'
      : 'offline';

  const summary = await runTaskEvalSuite({ mode, exaApiKey, openAiApiKey });

  if (jsonOut) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`Eevee Task Eval (${summary.mode}) — ${summary.totalTasks} tasks`);
    console.log('----------------------------------------------------------------------------------------');
    for (const r of summary.results) {
      const fp = r.zeroVmFastPathMatch ? (r.zeroVmFastPathActual ? 'FAST' : 'VM  ') : 'MISS';
      console.log(
        `${fp}  ${r.category.padEnd(8)}  ${r.id.padEnd(26)}  ${String(r.latencyMs).padStart(5)}ms  steps=${r.steps}  cache=${(r.cacheHitRate * 100).toFixed(0).padStart(3)}%  L=${r.lunaSteps}/T=${r.terraSteps}/G=${r.escalationCount}  $${r.estimatedUsd.toFixed(4)}`,
      );
    }
    console.log('----------------------------------------------------------------------------------------');
    console.log(
      `fast-path accuracy: ${(summary.fastPathAccuracy * 100).toFixed(1)}% | p50: ${summary.p50LatencyMs}ms | p95: ${summary.p95LatencyMs}ms | avg steps: ${summary.avgSteps}`,
    );
    console.log(
      `cache hit: ${(summary.overallCacheHitRate * 100).toFixed(1)}% | luna/terra: ${summary.lunaSteps}/${summary.terraSteps} (${(summary.lunaShare * 100).toFixed(1)}% luna) | escalations: ${summary.escalationCount} (${(summary.escalationRate * 100).toFixed(1)}%) | anomalies: ${summary.totalAnomalies} | avg $/task: $${summary.avgUsdPerTask.toFixed(4)} (total $${summary.totalUsd.toFixed(4)})`,
    );
    const catSummary = Object.entries(summary.byCategory)
      .map(([cat, s]) => `${cat}(n=${s.count}, p50=${s.p50LatencyMs}ms, $${s.avgUsd.toFixed(4)})`)
      .join(' | ');
    console.log(`categories: ${catSummary}`);
  }

  if (summary.fastPathAccuracy < 1) {
    process.exitCode = 1;
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  await main();
}
