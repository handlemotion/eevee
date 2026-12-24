import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRfbGreeting } from '../src/rfb-greeting.js';

const VERSION = 'RFB 003.008\n';

test('the VNC greeting is settled here and reaches the viewer in one piece, however it is split', () => {
  const server = Buffer.concat([Buffer.from(VERSION), Buffer.from([2, 16, 1, 0, 0, 0, 0]), Buffer.from('init')]);
  for (const size of [1, 5, server.length]) {
    const replies: Buffer[] = [];
    const greeting = createRfbGreeting((data) => replies.push(data));
    const seen: Buffer[] = [];
    for (let i = 0; i < server.length; i += size) {
      const out = greeting.fromServer(server.subarray(i, i + size));
      assert.ok(out);
      if (out.length > 0) seen.push(out);
    }
    assert.deepEqual(Buffer.concat(replies), Buffer.concat([Buffer.from(VERSION), Buffer.from([1, 1])]));
    assert.deepEqual(
      Buffer.concat(seen),
      Buffer.concat([Buffer.from(VERSION), Buffer.from([1, 1, 0, 0, 0, 0]), Buffer.from('init')]),
    );
  }
});

test("the viewer's own greeting never reaches the VNC server", () => {
  const greeting = createRfbGreeting(() => {});
  assert.equal(greeting.fromViewer(Buffer.from(VERSION)).length, 0);
  assert.equal(greeting.fromViewer(Buffer.from([1])).length, 0);
  assert.deepEqual(greeting.fromViewer(Buffer.from([1, 3, 0])), Buffer.from([3, 0]));
  assert.deepEqual(greeting.fromViewer(Buffer.from([5])), Buffer.from([5]));
});

test('a VNC server that wants a password is refused', () => {
  const greeting = createRfbGreeting(() => {});
  assert.equal(greeting.fromServer(Buffer.concat([Buffer.from(VERSION), Buffer.from([1, 2])])), null);
});
