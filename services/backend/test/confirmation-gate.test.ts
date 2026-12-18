import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CONFIRMATION_CLAIM_TIMEOUT_MS, type ConfirmationDecision, type NewConfirmationRequest } from '@granola/shared';
import { ConfirmationError, ConfirmationGate } from '../src/safety/confirmation-gate.js';

async function gate(options: { ttlSeconds?: number; clock?: () => number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'granola-gate-'));
  return new ConfirmationGate(dir, options.ttlSeconds ?? 120, options.clock ?? Date.now);
}

function request(overrides: Partial<NewConfirmationRequest> = {}): NewConfirmationRequest {
  return {
    idempotencyKey: 'idem_test_1',
    toolName: 'place_order',
    actionKind: 'purchase',
    summary: 'Order 1x Shoyu ramen from Ramen Ya for €14.50',
    details: 'Merchant: Ramen Ya\nTotal: €14.50',
    amount: { amountMinor: 1450, currency: 'EUR' },
    ...overrides,
  };
}

function approval(confirmationId: string): ConfirmationDecision {
  return { confirmationId, status: 'approved', decidedAt: new Date().toISOString(), channel: 'notification' };
}

test('an Allow claims the request instead of finishing it', async () => {
  const g = await gate();
  const prompt = g.buildPrompt(request());
  assert.match(prompt.spoken, /Should I go ahead\?/);
  await g.create(prompt.request);

  const decided = await g.decide(approval(prompt.request.id));
  assert.equal(decided.status, 'pending', 'the action still has to run');
  assert.equal(decided.decision?.status, 'approved');
  assert.ok(decided.claimedAt, 'the claim is what blocks a second answer');
  assert.ok(decided.claimId);
  assert.equal((await g.listPending()).length, 0, 'a claimed request is not waiting for a human');
});

test('the claim is single use', async () => {
  const g = await gate();
  const prompt = g.buildPrompt(request());
  await g.create(prompt.request);
  await g.decide(approval(prompt.request.id));

  assert.equal(await g.consume(prompt.request.id), true);
  assert.equal(await g.consume(prompt.request.id), false, 'a consumed approval must not run twice');
});

test('a second answer is refused by the conditional write', async () => {
  const g = await gate();
  const prompt = g.buildPrompt(request());
  await g.create(prompt.request);

  const first = await g.decide(approval(prompt.request.id));
  assert.equal(first.decision?.status, 'approved');

  await assert.rejects(
    () => g.decide(approval(prompt.request.id)),
    (error: unknown) => error instanceof ConfirmationError && error.code === 'already_decided',
  );
});

test('two simultaneous answers: exactly one wins', async () => {
  const g = await gate();
  const prompt = g.buildPrompt(request());
  await g.create(prompt.request);

  const results = await Promise.allSettled([
    g.decide(approval(prompt.request.id)),
    g.decide(approval(prompt.request.id)),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
});

test('an approval whose execution never finishes is marked failed, not left pending', async () => {
  let clock = 5_000_000;
  const g = await gate({ clock: () => clock });
  const prompt = g.buildPrompt(request());
  await g.create(prompt.request);
  await g.decide(approval(prompt.request.id));

  clock += CONFIRMATION_CLAIM_TIMEOUT_MS + 1_000;

  const record = await g.get(prompt.request.id);
  assert.equal(record?.status, 'failed');
  assert.match(record?.failureReason ?? '', /did not finish within 60s/);
  assert.equal(await g.consume(prompt.request.id), false, 'a timed-out claim cannot be executed later');
  assert.equal((await g.listPending()).length, 0);
});

test('a failed execution can be recorded explicitly', async () => {
  const g = await gate();
  const prompt = g.buildPrompt(request());
  await g.create(prompt.request);
  await g.decide(approval(prompt.request.id));

  assert.equal(await g.fail(prompt.request.id, 'payment adapter refused'), true);
  const record = await g.get(prompt.request.id);
  assert.equal(record?.status, 'failed');
  assert.equal(record?.failureReason, 'payment adapter refused');
  assert.equal(await g.fail(prompt.request.id, 'again'), false, 'a settled request cannot fail twice');
});

test('an execution that fails after it was consumed is recorded as failed', async () => {
  const g = await gate();
  const prompt = g.buildPrompt(request());
  await g.create(prompt.request);
  await g.decide(approval(prompt.request.id));
  assert.equal(await g.consume(prompt.request.id), true);

  assert.equal(await g.fail(prompt.request.id, 'payment adapter refused'), true);
  const record = await g.get(prompt.request.id);
  assert.equal(record?.status, 'failed');
  assert.equal(record?.failureReason, 'payment adapter refused');
});

test('a denied request never runs', async () => {
  const g = await gate();
  const prompt = g.buildPrompt(request());
  await g.create(prompt.request);

  const denied = await g.decide({ ...approval(prompt.request.id), status: 'denied' });
  assert.equal(denied.status, 'denied');
  assert.equal(await g.consume(prompt.request.id), false);
});

test('an expired request cannot be approved into a live action', async () => {
  let clock = 1_000_000;
  const g = await gate({ ttlSeconds: 60, clock: () => clock });
  const prompt = g.buildPrompt(request());
  await g.create(prompt.request);

  clock += 61_000;
  const decided = await g.decide(approval(prompt.request.id));
  assert.equal(decided.status, 'expired');
  assert.equal(await g.consume(prompt.request.id), false);
});

test('prune expires stale requests and drops old terminal ones', async () => {
  let clock = 2_000_000;
  const g = await gate({ ttlSeconds: 30, clock: () => clock });
  const prompt = g.buildPrompt(request());
  await g.create(prompt.request);

  clock += 31_000;
  const removed = await g.prune();
  assert.equal(removed, 1);
  assert.equal((await g.get(prompt.request.id))?.status, 'expired');
});
