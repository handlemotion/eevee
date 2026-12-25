import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StreamQuality } from '../src/client/lib/stream-quality.js';

const feed = (q: StreamQuality, windows: number, frames: number, bytes: number) => {
  for (let i = 0; i < windows; i++) q.next(frames, bytes);
  return q.level;
};

test('heavy motion that falls behind gets lighter, one step at a time', () => {
  const q = new StreamQuality();
  assert.equal(feed(q, 1, 4, 500_000), 6);
  assert.equal(feed(q, 1, 4, 500_000), 3);
  assert.equal(feed(q, 2, 4, 500_000), 1);
  assert.equal(feed(q, 10, 4, 500_000), 1);
});

test('a page load, a spinner and a still screen keep the sharp picture', () => {
  const q = new StreamQuality();
  for (let i = 0; i < 20; i++) {
    q.next(3, 300_000);
    q.next(0, 0);
  }
  assert.equal(q.level, 6);
  assert.equal(feed(q, 20, 4, 8_000), 6);
});

test('it sharpens again once motion is smooth, and waits longer after a failed try', () => {
  const q = new StreamQuality();
  feed(q, 2, 4, 500_000);
  assert.equal(feed(q, 15, 12, 500_000), 3);
  assert.equal(feed(q, 1, 12, 500_000), 6);
  assert.equal(feed(q, 2, 4, 500_000), 3);
  assert.equal(feed(q, 31, 12, 500_000), 3);
  assert.equal(feed(q, 1, 12, 500_000), 6);
});
