import assert from 'node:assert/strict';
import test from 'node:test';
import { percentile, runTaskEvalSuite, TASK_EVAL_CORPUS } from '../scripts/task-eval.js';

test('TASK_EVAL_CORPUS covers lookup, shopping, checkout, visual, and coding (10-15 tasks)', () => {
  assert.ok(TASK_EVAL_CORPUS.length >= 10 && TASK_EVAL_CORPUS.length <= 15);
  const categories = new Set(TASK_EVAL_CORPUS.map((t) => t.category));
  assert.deepEqual(
    [...categories].sort(),
    ['checkout', 'coding', 'lookup', 'shopping', 'visual'],
  );
});

test('percentile computes p50 and p95 cleanly', () => {
  assert.equal(percentile([], 50), 0);
  assert.equal(percentile([100, 200, 300, 400, 500], 50), 300);
  assert.equal(percentile([100, 200, 300, 400, 500], 95), 500);
});

test('runTaskEvalSuite runs offline mode with 100% fast-path accuracy and positive unit-economics metrics', async () => {
  const summary = await runTaskEvalSuite({ mode: 'offline' });
  assert.equal(summary.mode, 'offline');
  assert.equal(summary.totalTasks, TASK_EVAL_CORPUS.length);
  assert.equal(summary.fastPathAccuracy, 1);
  assert.ok(summary.p50LatencyMs > 0);
  assert.ok(summary.p95LatencyMs >= summary.p50LatencyMs);
  assert.ok(summary.overallCacheHitRate > 0.3);
  assert.ok(summary.lunaSteps > 0);
  assert.ok(summary.terraSteps > 0);
  assert.ok(summary.escalationCount > 0);
  assert.ok(summary.totalUsd > 0);
  assert.ok(summary.avgUsdPerTask > 0);
  assert.equal(summary.totalAnomalies, 0);
  assert.ok(summary.byCategory.lookup.count >= 4);
  assert.ok(summary.byCategory.checkout.count >= 2);
});
