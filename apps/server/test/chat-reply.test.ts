import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messageCopyText, parseReplyTo, toReplyTo, withReplyContext } from '@eevee/shared';

test('a quote is one plain line and stays short', () => {
  const quote = toReplyTo({ id: '1', role: 'assistant', text: '## Done\n\n- **Nov 14**: see [the note](https://a.co/x_y)\n- run `pnpm dev`' });
  assert.equal(quote.text, 'Done - Nov 14: see the note - run pnpm dev');
  const long = toReplyTo({ id: '1', role: 'user', text: 'a'.repeat(5000) });
  assert.equal(long.text.length, 1001);
  assert.deepEqual(parseReplyTo(long), long);
});

test('copy keeps line breaks and link addresses, and leaves what the person typed alone', () => {
  assert.equal(messageCopyText('assistant', '**Hi**\n[docs](https://a.co)'), 'Hi\ndocs (https://a.co)');
  assert.equal(messageCopyText('user', '**Hi**'), '**Hi**');
});

test('anything that is not a quote is rejected', () => {
  for (const bad of [null, 'x', {}, { id: '1', role: 'system', text: 'x' }, { id: '1', role: 'user', text: '' }, { id: 1, role: 'user', text: 'x' }]) {
    assert.equal(parseReplyTo(bad), undefined);
  }
});

test('Eevee reads what a reply answers', () => {
  assert.equal(withReplyContext('yes', undefined), 'yes');
  assert.equal(
    withReplyContext('yes', { id: '1', role: 'assistant', text: 'Say "go"?' }),
    '[Replying to your message: "Say \\"go\\"?"]\n\nyes',
  );
});
