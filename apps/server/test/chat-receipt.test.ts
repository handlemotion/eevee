import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isPermanentHttpStatus,
  isReplyHidden,
  isRetryableTransportError,
  outboxRetryDelayMs,
  RECEIPT_TIMING,
  receiptForLatest,
  receiptLabel,
  trackReceipt,
  withTransientRetry,
  type ChatReceipt,
} from '@eevee/shared';

function setup(t: { mock: { timers: { enable(o: { apis: ('setTimeout' | 'Date')[] }): void } } }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const seen: string[] = [];
  let last: ChatReceipt | null = null;
  const tracker = trackReceipt({ messageId: 'm', replyId: 'r' }, (receipt) => {
    last = receipt;
    seen.push(receipt.phase);
  });
  const hidden = () => isReplyHidden({ id: 'r', kind: 'assistant', text: '', streaming: true }, last);
  return { tracker, seen, hidden };
}

test('Sending shows while in-flight, then Sent for a moment, then Read, and only then the typing bubble', (t) => {
  assert.equal(receiptLabel('sending'), 'Sending');
  assert.equal(receiptLabel('sent'), 'Sent');
  assert.equal(receiptLabel('read'), 'Read');
  const { tracker, seen, hidden } = setup(t);
  tracker.opened(); // The stream can open before the save comes back.
  tracker.delivered();
  assert.deepEqual(seen, ['sending', 'sent']);
  t.mock.timers.tick(RECEIPT_TIMING.sentMs);
  assert.deepEqual(seen, ['sending', 'sent', 'read']);
  assert.equal(hidden(), true);
  t.mock.timers.tick(RECEIPT_TIMING.typingDelayMs);
  assert.deepEqual(seen, ['sending', 'sent', 'read', 'typing']);
  assert.equal(hidden(), false);
});

test('a message Eevee never got to stays on Sent', (t) => {
  const { tracker, seen } = setup(t);
  tracker.failed();
  tracker.delivered();
  t.mock.timers.tick(10_000);
  assert.deepEqual(seen, ['sending', 'sent']);
});

test('a fast reply marks the message read at once and never shows typing', (t) => {
  const { tracker, seen } = setup(t);
  tracker.delivered();
  tracker.opened();
  tracker.replied();
  t.mock.timers.tick(10_000);
  assert.deepEqual(seen, ['sending', 'sent', 'read']);
});

test('a newer message silences the old receipt, and anything after the message hides it', (t) => {
  const { tracker, seen } = setup(t);
  tracker.opened();
  tracker.cancel();
  tracker.delivered();
  t.mock.timers.tick(10_000);
  assert.deepEqual(seen, ['sending', 'sent']);

  const receipt: ChatReceipt = { messageId: 'm', replyId: 'r', phase: 'read' };
  const mine = { id: 'm', kind: 'user' };
  assert.equal(receiptForLatest([mine], receipt), receipt);
  assert.equal(receiptForLatest([mine, { id: 'r', kind: 'assistant' }], receipt), null);
  assert.equal(receiptForLatest([mine, { id: 'later', kind: 'user' }], receipt), null);
});

test('restoring a receipt from an active server turn advances read to typing cleanly', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const seen: string[] = [];
  const tracker = trackReceipt({ messageId: 'm2', replyId: 'r2', initialPhase: 'read' }, (r) => {
    seen.push(r.phase);
  });
  assert.deepEqual(seen, ['read']);
  t.mock.timers.tick(RECEIPT_TIMING.typingDelayMs);
  assert.deepEqual(seen, ['read', 'typing']);
  tracker.cancel();
});

test('setTyping(false) pauses the typing bubble while tools run and setTyping(true) resumes it', (t) => {
  const { tracker, seen, hidden } = setup(t);
  tracker.delivered();
  tracker.opened();
  // Tool starts before sentMs elapses: receipt still advances to read, but stops before typing.
  tracker.setTyping(false);
  t.mock.timers.tick(RECEIPT_TIMING.sentMs + RECEIPT_TIMING.typingDelayMs * 2);
  assert.deepEqual(seen, ['sending', 'sent', 'read']);
  assert.equal(hidden(), true);

  // When Eevee resumes composing, typing appears immediately.
  tracker.setTyping(true);
  assert.deepEqual(seen, ['sending', 'sent', 'read', 'typing']);
  assert.equal(hidden(), false);

  // If another tool runs while typing, typing drops back to read.
  tracker.setTyping(false);
  assert.deepEqual(seen, ['sending', 'sent', 'read', 'typing', 'read']);
  assert.equal(hidden(), true);

  // Once replied, setTyping(true) is a no-op.
  tracker.replied();
  tracker.setTyping(true);
  t.mock.timers.tick(10_000);
  assert.deepEqual(seen, ['sending', 'sent', 'read', 'typing', 'read']);
});

test('outbox retry helpers back off on network/5xx errors and never retry permanent 4xx errors', async () => {
  assert.equal(outboxRetryDelayMs(0), 1_000);
  assert.equal(outboxRetryDelayMs(1), 2_000);
  assert.equal(outboxRetryDelayMs(10), 30_000);

  assert.equal(isPermanentHttpStatus(402), true);
  assert.equal(isPermanentHttpStatus(400), true);
  assert.equal(isPermanentHttpStatus(503), false);
  assert.equal(isPermanentHttpStatus(429), false);

  assert.equal(isRetryableTransportError(new TypeError('fetch failed: The network connection was lost.')), true);
  assert.equal(isRetryableTransportError(Object.assign(new Error('503'), { status: 503 })), true);
  assert.equal(isRetryableTransportError(Object.assign(new Error('402'), { status: 402 })), false);

  let attempts = 0;
  const result = await withTransientRetry(
    async () => {
      attempts += 1;
      if (attempts < 3) throw new TypeError('fetch failed: The network connection was lost.');
      return 'ok';
    },
    { maxAttempts: 3, baseDelayMs: 1, sleep: async () => undefined },
  );
  assert.equal(result, 'ok');
  assert.equal(attempts, 3);

  let permanentAttempts = 0;
  await assert.rejects(
    withTransientRetry(
      async () => {
        permanentAttempts += 1;
        throw Object.assign(new Error('Payment required'), { status: 402 });
      },
      { maxAttempts: 3, baseDelayMs: 1, sleep: async () => undefined },
    ),
  );
  assert.equal(permanentAttempts, 1);
});
