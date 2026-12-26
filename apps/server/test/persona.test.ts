import assert from 'node:assert/strict';
import test from 'node:test';
import { dropCannedLines, splitChatBubbles } from '@eevee/shared';

test('short paragraphs become separate bubbles', () => {
  assert.deepEqual(splitChatBubbles('insane shader usage\n\nthe home screen stutters though'), [
    'insane shader usage',
    'the home screen stutters though',
  ]);
  assert.deepEqual(splitChatBubbles('one line\nand another'), ['one line\nand another']);
});

test('lists, code, long paragraphs and long answers stay in one bubble', () => {
  for (const text of [
    'two options:\n\n- a: cheap\n- b: nice\n\ni would get b',
    'run this\n\n```sh\nls\n\npwd\n```',
    `short\n\n${'long '.repeat(80).trim()}`,
    'a\n\nb\n\nc\n\nd',
  ]) {
    assert.deepEqual(splitChatBubbles(text), [text]);
  }
});

test('canned openers and closers go, real content stays', () => {
  assert.equal(dropCannedLines('Great question! mac mini, easily'), 'mac mini, easily');
  assert.equal(dropCannedLines('it lands at 4:41. Let me know if you need anything else!'), 'it lands at 4:41.');
  assert.equal(dropCannedLines('booked\n\nhope that helps!'), 'booked');
  // Alone, or carrying something specific, they are the message.
  assert.equal(dropCannedLines('of course!'), 'of course!');
  assert.equal(dropCannedLines('sure, 8pm works'), 'sure, 8pm works');
  assert.equal(dropCannedLines('let me know if you want the 8pm show instead'), 'let me know if you want the 8pm show instead');
});
