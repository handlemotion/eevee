import assert from 'node:assert/strict';
import test from 'node:test';
import { TemplateMaintenance } from '../src/delegation/template-maintenance.js';
import { testLogger } from './shims/logger.js';

function maintenance(overrides: { intervalDays?: number; fail?: boolean } = {}) {
  let clock = 1_000_000_000_000;
  let refreshes = 0;
  const written: string[] = [];
  const subject = new TemplateMaintenance({
    template: {
      refresh: async () => {
        refreshes += 1;
        if (overrides.fail === true) throw new Error('boat said no');
      },
    },
    intervalDays: overrides.intervalDays ?? 30,
    now: () => clock,
    log: testLogger(),
    writeState: async (value) => {
      written.push(value);
    },
  });
  return {
    subject,
    written,
    refreshes: () => refreshes,
    advance: (days: number) => {
      clock += days * 24 * 60 * 60 * 1000;
    },
  };
}

test('the first sweep refreshes the base snapshot and records when', async () => {
  const { subject, written, refreshes } = maintenance();
  assert.equal(await subject.maybeRefresh(), true);
  assert.equal(refreshes(), 1);
  assert.equal(written.length, 1);
});

test('a second sweep inside the month does nothing', async () => {
  const { subject, refreshes, advance } = maintenance();
  await subject.maybeRefresh();
  advance(5);
  assert.equal(await subject.maybeRefresh(), false);
  assert.equal(refreshes(), 1);
  advance(26);
  assert.equal(await subject.maybeRefresh(), true, 'a month later it refreshes again');
  assert.equal(refreshes(), 2);
});

test('a seeded refresh time is respected across restarts', async () => {
  const { subject, refreshes, advance } = maintenance();
  subject.seed(1_000_000_000_000);
  advance(10);
  assert.equal(await subject.maybeRefresh(), false, 'ten days in, the base is still well inside retention');
  advance(21);
  assert.equal(await subject.maybeRefresh(), true);
  assert.equal(refreshes(), 1);
});

test('a failed refresh is reported and retried on the next sweep', async () => {
  const failing = maintenance({ fail: true });
  assert.equal(await failing.subject.maybeRefresh(), false);
  assert.equal(failing.subject.lastRefresh, undefined, 'a failure does not count as a refresh');
  assert.equal(await failing.subject.maybeRefresh(), false);
  assert.equal(failing.refreshes(), 2, 'it tries again rather than giving up for a month');
});
