import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isReplyHidden, RECEIPT_TIMING, receiptForLatest, trackReceipt, type ChatReceipt } from '@eevee/shared';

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

test('Sent shows for a moment, then Read, and only then the typing bubble', (t) => {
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
