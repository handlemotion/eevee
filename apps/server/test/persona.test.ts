import assert from 'node:assert/strict';
import test from 'node:test';
import { dropCannedLines, EEVEE_CHAT_SYSTEM_INSTRUCTION, EEVEE_CORE_STYLE_RULES, EEVEE_TEXTING_RULES } from '@eevee/shared';
import { runUnifiedChatTurn } from '../src/chat/agent.js';
import type { Env } from '../src/env.js';

function fakeEnv(): Env {
  const stmt = { all: async () => ({ results: [] }), first: async () => null, run: async () => ({ success: true, meta: {} }) };
  return { DB: { prepare: () => ({ ...stmt, bind: () => stmt }), batch: async () => [] } } as unknown as Env;
}

const modelReply = (...parts: unknown[]) =>
  Response.json({ candidates: [{ content: { role: 'model', parts } }] });

test('canned openers and closers go, real content stays', () => {
  assert.equal(dropCannedLines('Great question! mac mini, easily'), 'mac mini, easily');
  assert.equal(dropCannedLines('it lands at 4:41. Let me know if you need anything else!'), 'it lands at 4:41.');
  assert.equal(dropCannedLines('booked\n\nhope that helps!'), 'booked');
  // Alone, or carrying something specific, they are the message.
  assert.equal(dropCannedLines('of course!'), 'of course!');
  assert.equal(dropCannedLines('sure, 8pm works'), 'sure, 8pm works');
  assert.equal(dropCannedLines('let me know if you want the 8pm show instead'), 'let me know if you want the 8pm show instead');
});

test('Eevee can text in separate messages via send_message followed by her final reply', async () => {
  let round = 0;
  const result = await runUnifiedChatTurn({
    env: fakeEnv(),
    userId: 'user-1',
    apiKey: 'test-key',
    enableDecisionRouting: false,
    messages: [{ id: 'u1', role: 'user', text: 'we finally shipped the redesign today!!' }],
    fetchImpl: async (input) => {
      if (!/enerateContent/.test(String(input))) return new Response(null, { status: 404 });
      round += 1;
      return round === 1
        ? modelReply({ functionCall: { name: 'send_message', args: { text: '**huge**, congrats' } } })
        : modelReply({ text: "how's it holding up out there so far" });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.reply, "how's it holding up out there so far");
  assert.deepEqual(result.messages, [
    { text: 'huge, congrats' },
    { text: "how's it holding up out there so far" },
  ]);
});

test('send_message supports [NO_REPLY] as final turn and per-message reply_to_message_id', async () => {
  let round = 0;
  const result = await runUnifiedChatTurn({
    env: fakeEnv(),
    userId: 'user-1',
    apiKey: 'test-key',
    enableDecisionRouting: false,
    messages: [
      { id: 'u1', role: 'user', text: 'what time is my flight?' },
      { id: 'u2', role: 'user', text: 'also should i name it Nimbus or Fernway?' },
    ],
    fetchImpl: async (input) => {
      if (!/enerateContent/.test(String(input))) return new Response(null, { status: 404 });
      round += 1;
      if (round === 1) {
        return modelReply(
          { functionCall: { name: 'send_message', args: { text: '8:05 am, gate b14', reply_to_message_id: 'u1' } } },
          { functionCall: { name: 'send_message', args: { text: 'fernway, easily' } } },
        );
      }
      return modelReply({ text: '[NO_REPLY]' });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.reply, '');
  assert.deepEqual(result.messages, [
    { text: '8:05 am, gate b14', replyTo: { id: 'u1', role: 'user', text: 'what time is my flight?' } },
    { text: 'fernway, easily' },
  ]);
});

test('a normal multi-paragraph reply stays one single message', async () => {
  const multiParagraph = "four things and you're set:\n\n- board: ESP32-S3\n- amp: MAX98357A\n\naround $700 MXN all in";
  const result = await runUnifiedChatTurn({
    env: fakeEnv(),
    userId: 'user-1',
    apiKey: 'test-key',
    enableDecisionRouting: false,
    messages: [{ id: 'u1', role: 'user', text: 'which parts do i order?' }],
    fetchImpl: async (input) => {
      if (!/enerateContent/.test(String(input))) return new Response(null, { status: 404 });
      return modelReply({ text: multiParagraph });
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.messages, [{ text: multiParagraph }]);
});

test('persona rules lock reply language to the user even across foreign-language sources and separate messages', () => {
  assert.match(EEVEE_CORE_STYLE_RULES, /NEVER switch languages because an email/i);
  assert.match(EEVEE_TEXTING_RULES, /language of their latest message across every message/i);
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /same language as the user's latest message/i);
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /send_message with one ultra-short confirmation first/i);
});

test('send_message delivers immediately before slow background tools finish and pauses typing', async () => {
  const events: string[] = [];
  let round = 0;
  const result = await runUnifiedChatTurn({
    env: fakeEnv(),
    userId: 'user-1',
    apiKey: 'test-key',
    enableDecisionRouting: false,
    messages: [{ id: 'u1', role: 'user', text: 'make a 100% off promo code for wok' }],
    onSendMessage: async (msg, index) => {
      events.push(`msg:${index}:${msg.text}`);
    },
    onTypingChange: (active) => {
      events.push(`typing:${active}`);
    },
    fetchImpl: async (input) => {
      if (!/enerateContent/.test(String(input))) return new Response(null, { status: 404 });
      round += 1;
      if (round === 1) {
        return modelReply(
          { functionCall: { name: 'send_message', args: { text: 'on it' } } },
          { functionCall: { name: 'list_tasks', args: {} } },
        );
      }
      return modelReply({ text: 'done, code is WOK100' });
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(events.slice(0, 2), ['typing:false', 'msg:0:on it']);
  assert.deepEqual(result.messages, [{ text: 'on it' }, { text: 'done, code is WOK100' }]);
});

test('persona rules treat casual service requests as actions instead of DIY how-to advice', () => {
  assert.match(EEVEE_CORE_STYLE_RULES, /treat casual asks for something in the user's account, product, or connected service/i);
  assert.match(EEVEE_CORE_STYLE_RULES, /not conceptual how-to questions/i);
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /treat casual asks for something in the user's account, product, or service/i);
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /instead of giving DIY advice/i);
});
