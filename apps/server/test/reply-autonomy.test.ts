import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectThread, replyNeedsQuote, type ReplyTo } from '@eevee/shared';
import { runUnifiedChatTurn } from '../src/chat/agent.js';
import type { Env } from '../src/env.js';

const quote: ReplyTo = { id: 'links', role: 'assistant', text: 'want me to pull the shipped total?' };
const history = [
  { id: 'old', role: 'user' as const, text: 'what time is my flight?' },
  { id: 'links', role: 'model' as const, text: quote.text },
];
const oneReply = [...history, { id: 'yes', role: 'user' as const, text: 'yes, with prices', replyTo: quote }];
const twoWaiting = [...oneReply, { id: 'gate', role: 'user' as const, text: 'also, what gate?' }];

test('one waiting message needs no quote; an older topic or one of several does', () => {
  assert.equal(replyNeedsQuote(oneReply, ['yes', 'links']), false);
  assert.equal(replyNeedsQuote(oneReply, ['links']), false);
  assert.equal(replyNeedsQuote(oneReply, ['old']), true);
  assert.equal(replyNeedsQuote(twoWaiting, ['yes', 'links']), true);
  assert.equal(replyNeedsQuote([{ id: 'hi', role: 'user' }], ['hi']), false);
});

/** Runs a turn in which the model asks to quote `target`. */
async function turnQuoting(messages: typeof twoWaiting | typeof oneReply, target: string) {
  const stmt = { all: async () => ({ results: [] }), first: async () => null, run: async () => ({ success: true, meta: {} }) };
  const env = { DB: { prepare: () => ({ ...stmt, bind: () => stmt }), batch: async () => [] } } as unknown as Env;
  let round = 0;
  const reply = (part: unknown) => Response.json({ candidates: [{ content: { role: 'model', parts: [part] } }] });
  return runUnifiedChatTurn({
    env,
    userId: 'user-1',
    apiKey: 'test-key',
    messages,
    fetchImpl: async (input) => {
      if (!/enerateContent/.test(String(input))) return new Response(null, { status: 404 });
      round += 1;
      return round === 1
        ? reply({ functionCall: { name: 'reply_to_message', args: { message_id: target } } })
        : reply({ text: 'on it, pulling the totals.' });
    },
  });
}

test('Eevee quoting the only message at hand is dropped, and her answer still goes out', async () => {
  const result = await turnQuoting(oneReply, 'yes');
  assert.equal(result.reply, 'on it, pulling the totals.');
  assert.equal(result.replyTo, undefined);
});

test('Eevee can still pick one of several waiting messages', async () => {
  const result = await turnQuoting(twoWaiting, 'gate');
  assert.equal(result.replyTo?.id, 'gate');
});

test('an open thread shows the plain answer to a reply, and nothing after it', () => {
  const thread = collectThread(
    [
      { id: 'links', kind: 'assistant', text: 'links', at: 1 },
      { id: 'yes', kind: 'user', text: 'yes', at: 2, replyTo: quote },
      { id: 'answer', kind: 'assistant', text: 'on it', at: 3 },
      { id: 'later', kind: 'assistant', text: 'unrelated', at: 4 },
    ],
    'links',
  );
  assert.deepEqual(thread.replies.map((m) => m.id), ['yes', 'answer']);
});
