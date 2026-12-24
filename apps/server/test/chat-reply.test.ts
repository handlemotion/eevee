import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  collectThread,
  messageCopyText,
  parseReplyTo,
  replyConnectorMode,
  replyJoin,
  replyOpening,
  replyCountByRoot,
  replySummaryLabel,
  threadRootId,
  toReplyTo,
  withReplyContext,
} from '@eevee/shared';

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

test('thread helpers group replies under one root and pick adjacent vs quoted connectors', () => {
  const root = { id: 'r1', kind: 'assistant' as const, text: 'Root message', at: 1 };
  const quote = toReplyTo({ id: 'r1', role: 'assistant', text: 'Root message' });
  const rUser = { id: 'm2', kind: 'user' as const, text: 'On it', at: 2, replyTo: quote };
  const rAssistant = { id: 'm3', kind: 'assistant' as const, text: 'Nice', at: 3, replyTo: quote };
  const unrelated = { id: 'm4', kind: 'user' as const, text: 'Something else', at: 4 };
  const laterReply = { id: 'm5', kind: 'user' as const, text: 'One more thing', at: 5, replyTo: quote };

  assert.equal(threadRootId(root), 'r1');
  assert.equal(threadRootId(rUser), 'r1');
  assert.equal(replyConnectorMode(root, rUser), 'adjacent');
  assert.equal(replyConnectorMode(rUser, rAssistant), 'adjacent');
  assert.equal(replyConnectorMode(unrelated, laterReply), 'quoted');
  assert.equal(replyConnectorMode(rAssistant, unrelated), 'none');

  const counts = replyCountByRoot([root, rUser, rAssistant, unrelated, laterReply]);
  assert.equal(counts.get('r1'), 3);
  assert.equal(replySummaryLabel(1), '1 Reply');
  assert.equal(replySummaryLabel(3), '3 Replies');

  const thread = collectThread([root, rUser, rAssistant, unrelated, laterReply], 'r1');
  assert.equal(thread.root?.id, 'r1');
  assert.deepEqual(thread.replies.map((m) => m.id), ['m2', 'm3', 'm5']);
  assert.equal(thread.rootQuote?.id, 'r1');
});

test('a reply joins the bubble above it, or a quote when a divider or another message is between', () => {
  const replyTo = { id: 'm1', role: 'assistant', text: 'oak or white?' } as const;
  const base = { link: 'adjacent', parentSide: 'right', replyTo, flushTop: false } as const;
  assert.deepEqual(replyJoin(base), { quote: null, from: 'right' });
  assert.deepEqual(replyJoin({ ...base, flushTop: true }), { quote: replyTo, from: 'left' });
  assert.deepEqual(replyJoin({ ...base, link: 'quoted', parentSide: 'left' }), { quote: replyTo, from: 'left' });
  assert.equal(replyJoin({ ...base, link: 'none', parentSide: null }), null);
});

test('a reply line aims at what the message opens with', () => {
  assert.equal(replyOpening(0, true), 'bubble');
  assert.equal(replyOpening(0, false), 'card');
  assert.equal(replyOpening(1, true), 'card');
  assert.equal(replyOpening(2, true), 238);
  assert.equal(replyOpening(3, false), 360);
});
