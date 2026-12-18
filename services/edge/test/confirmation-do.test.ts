import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONFIRMATION_CLAIM_TIMEOUT_MS,
  type ConfirmationDecision,
  type NewConfirmationRequest,
} from '@granola/shared';
import { ConfirmationState, GateError } from '../src/safety/confirmation-state.js';
import { createMemoryStorage } from './shims/storage.js';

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
  return {
    confirmationId,
    status: 'approved',
    decidedAt: new Date().toISOString(),
    channel: 'notification',
  };
}

test('a prompt carries the words a human approves', async () => {
  const state = new ConfirmationState(createMemoryStorage(), 120);
  const prompt = await state.prompt(request());
  assert.match(prompt.spoken, /Order 1x Shoyu ramen from Ramen Ya for €14\.50\. Should I go ahead\?/);
  assert.equal(prompt.notification.title, 'Order 1x Shoyu ramen from Ramen Ya for €14.50');
  assert.equal((await state.listPending()).length, 1);
});

test('an Allow claims the request instead of finishing it', async () => {
  const state = new ConfirmationState(createMemoryStorage(), 120);
  const prompt = await state.prompt(request());

  const decided = await state.decide(approval(prompt.request.id));
  assert.equal(decided.status, 'pending', 'the action still has to run');
  assert.equal(decided.decision?.status, 'approved');
  assert.ok(decided.claimedAt);
  assert.ok(decided.claimId);
  assert.equal((await state.listPending()).length, 0, 'a claimed request is not waiting for a human');
});

test('a second approval of the same confirmation is refused', async () => {
  const state = new ConfirmationState(createMemoryStorage(), 120);
  const prompt = await state.prompt(request());

  const first = await state.decide(approval(prompt.request.id));
  assert.equal(first.decision?.status, 'approved');

  await assert.rejects(
    () => state.decide(approval(prompt.request.id)),
    (error: unknown) => error instanceof GateError && error.code === 'already_decided',
  );
});

test('two simultaneous approvals: exactly one wins', async () => {
  const state = new ConfirmationState(createMemoryStorage(), 120);
  const prompt = await state.prompt(request());

  const results = await Promise.allSettled([
    state.decide(approval(prompt.request.id)),
    state.decide(approval(prompt.request.id)),
  ]);

  const fulfilled = results.filter((result) => result.status === 'fulfilled');
  const rejected = results.filter((result) => result.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
});

test('an approval is single use', async () => {
  const state = new ConfirmationState(createMemoryStorage(), 120);
  const prompt = await state.prompt(request());
  await state.decide(approval(prompt.request.id));

  assert.equal(await state.consume(prompt.request.id), true);
  assert.equal(await state.consume(prompt.request.id), false, 'a consumed approval must not run twice');
});

test('an approval whose execution never finishes is marked failed, not left pending', async () => {
  let clock = 9_000_000;
  const state = new ConfirmationState(createMemoryStorage(), 120, () => clock);
  const prompt = await state.prompt(request());
  await state.decide(approval(prompt.request.id));

  clock += CONFIRMATION_CLAIM_TIMEOUT_MS + 1_000;

  const record = await state.get(prompt.request.id);
  assert.equal(record?.status, 'failed');
  assert.match(record?.failureReason ?? '', /did not finish within 60s/);
  assert.equal(await state.consume(prompt.request.id), false, 'a timed-out claim cannot run later');
  assert.equal((await state.listPending()).length, 0);
});

test('a failed execution can be recorded explicitly', async () => {
  const state = new ConfirmationState(createMemoryStorage(), 120);
  const prompt = await state.prompt(request());
  await state.decide(approval(prompt.request.id));

  assert.equal(await state.fail(prompt.request.id, 'payment adapter refused'), true);
  const record = await state.get(prompt.request.id);
  assert.equal(record?.status, 'failed');
  assert.equal(record?.failureReason, 'payment adapter refused');
  assert.equal(await state.fail(prompt.request.id, 'again'), false, 'a settled request cannot fail twice');
});

test('an execution that fails after it was consumed is recorded as failed', async () => {
  const state = new ConfirmationState(createMemoryStorage(), 120);
  const prompt = await state.prompt(request());
  await state.decide(approval(prompt.request.id));
  assert.equal(await state.consume(prompt.request.id), true);

  assert.equal(await state.fail(prompt.request.id, 'payment adapter refused'), true);
  const record = await state.get(prompt.request.id);
  assert.equal(record?.status, 'failed');
  assert.equal(record?.failureReason, 'payment adapter refused');
});

test('a denied request never runs', async () => {
  const state = new ConfirmationState(createMemoryStorage(), 120);
  const prompt = await state.prompt(request());
  const denied = await state.decide({ ...approval(prompt.request.id), status: 'denied' });
  assert.equal(denied.status, 'denied');
  assert.equal(await state.consume(prompt.request.id), false);
});

test('an expired request cannot be approved into a live action', async () => {
  let clock = 1_000_000;
  const state = new ConfirmationState(createMemoryStorage(), 60, () => clock);
  const prompt = await state.prompt(request());

  clock += 61_000;
  const decided = await state.decide(approval(prompt.request.id));
  assert.equal(decided.status, 'expired');
  assert.equal(await state.consume(prompt.request.id), false);
});

test('idempotency: claim once, refuse the second, replay the completed result', async () => {
  const state = new ConfirmationState(createMemoryStorage(), 120);

  const first = await state.claim('idem_test_1', 'place_order');
  assert.equal(first.outcome, 'claimed');

  const second = await state.claim('idem_test_1', 'place_order');
  assert.equal(second.outcome, 'in_flight');

  await state.complete('idem_test_1', { receiptId: 'rcpt_1' });
  const third = await state.claim('idem_test_1', 'place_order');
  assert.equal(third.outcome, 'completed');
  assert.match(third.outcome === 'completed' ? (third.record.resultJson ?? '') : '', /rcpt_1/);
});

test('a failed attempt can be retried deliberately', async () => {
  const state = new ConfirmationState(createMemoryStorage(), 120);
  await state.claim('idem_retry', 'send_email');
  await state.failRecord('idem_retry', 'smtp down');

  const retry = await state.claim('idem_retry', 'send_email');
  assert.equal(retry.outcome, 'claimed');
});

test('prune expires stale pending requests', async () => {
  let clock = 2_000_000;
  const state = new ConfirmationState(createMemoryStorage(), 30, () => clock);
  await state.prompt(request());
  clock += 31_000;

  const removed = await state.prune();
  assert.equal(removed, 1);
  assert.equal((await state.listPending()).length, 0);
});
