import assert from 'node:assert/strict';
import test from 'node:test';
import { STANDARD_CHAT_MODEL } from '../src/chat/constants.js';
import { routeChatTurnWithDecision } from '../src/chat/decision-router.js';
import { runEdgeChatTurn } from '../src/chat/edge-chat.js';
import { getModelPricing } from '../src/telemetry/llm-usage.js';

type Item = Record<string, any>;
const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"q":"dana"}' };
const reasoning = { type: 'reasoning', id: 'rs_1', encrypted_content: 'sealed' };
const message = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

/** Runs a turn against scripted OpenAI rounds (a number is an HTTP error) and one Gemini reply. */
async function run(rounds: Array<Item[] | number>, stream = false) {
  const openai: Item[] = [];
  const gemini: Item[] = [];
  const deltas: string[] = [];
  const result = await runEdgeChatTurn({
    apiKey: 'g',
    openaiApiKey: 'o',
    model: STANDARD_CHAT_MODEL,
    fallbackModel: 'gemini-helium',
    thinkingLevel: 'low',
    systemInstruction: 'You are Eevee',
    contents: [
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ text: 'hey' }] },
      { role: 'user', parts: [{ text: '[clock]' }, { text: 'who is dana' }] },
    ],
    functionDeclarations: [{ name: 'lookup', description: 'Look up', parameters: { type: 'object', properties: {} } }],
    executeTool: async () => ({ found: 'Dana Ruiz' }),
    ...(stream ? { onTextDelta: (d: string) => deltas.push(d) } : {}),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).includes('generativelanguage')) {
        gemini.push(body);
        return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'from gemini' }] } }] });
      }
      openai.push(body);
      const output = rounds.shift()!;
      if (typeof output === 'number') return Response.json({ error: { message: 'down' } }, { status: output });
      const response = {
        status: 'completed',
        output,
        usage: { input_tokens: 1_000, output_tokens: 50, input_tokens_details: { cached_tokens: 600, cache_write_tokens: 300 }, output_tokens_details: { reasoning_tokens: 20 } },
      };
      if (!body.stream) return Response.json(response);
      const events = output.flatMap((item) => [
        { type: 'response.output_item.added', item },
        ...(item.type === 'message' ? [{ type: 'response.output_text.delta', delta: item.content[0].text }] : []),
        { type: 'response.output_item.done', item },
      ]);
      return new Response([...events, { type: 'response.completed', response }].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  return { result, openai, gemini, shown: deltas.join('') };
}

for (const stream of [false, true]) {
  test(`an OpenAI turn runs tools and keeps its reasoning between rounds (${stream ? 'streamed' : 'whole'})`, async () => {
    const { result, openai, shown } = await run([[reasoning, call], [message('your lawyer')]], stream);
    assert.equal(result.reply, 'your lawyer');
    assert.equal(shown, stream ? 'your lawyer' : '');
    assert.deepEqual(openai[1]!.input.slice(-3), [
      reasoning,
      call,
      { type: 'function_call_output', call_id: 'call_1', output: '{"found":"Dana Ruiz"}' },
    ]);
  });
}

test('the cached prefix ends before the message that carries the clock and uses explicit cache mode', async () => {
  const { openai } = await run([[message('ok')]]);
  const marked = openai[0]!.input.flatMap((i: Item) => i.content.filter((c: Item) => c.prompt_cache_breakpoint).map((c: Item) => c.text));
  assert.deepEqual(marked, ['You are Eevee', 'hi']);
  assert.deepEqual(openai[0]!.prompt_cache_options, { mode: 'explicit' });
});

test('OpenAI forwards prompt_cache_key, 12h TTL, maps minimal -> none, and drops breakpoints when cacheControlOff is set', async () => {
  const sent: Item[] = [];
  const makeFetch = (): typeof fetch => async (_url, init) => {
    sent.push(JSON.parse(String(init?.body ?? '{}')) as Item);
    return Response.json({
      status: 'completed',
      output: [message('ok')],
      usage: {
        input_tokens: 1000,
        output_tokens: 50,
        input_tokens_details: {
          cached_tokens: 200,
          cache_write_tokens: 500,
          cache_write_tokens_details: { ttl_12h_tokens: 500, ttl_30m_tokens: 0 },
        },
      },
    });
  };
  const r1 = await runEdgeChatTurn({
    apiKey: 'g',
    openaiApiKey: 'o',
    model: STANDARD_CHAT_MODEL,
    thinkingLevel: 'minimal',
    promptCacheKey: 'user:u1:chat',
    promptCacheTtl: '12h',
    systemInstruction: 'You are Eevee',
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    functionDeclarations: [],
    executeTool: async () => ({}),
    fetchImpl: makeFetch(),
  });
  await runEdgeChatTurn({
    apiKey: 'g',
    openaiApiKey: 'o',
    model: STANDARD_CHAT_MODEL,
    thinkingLevel: 'low',
    promptCacheKey: 'user:u1:chat',
    promptCacheTtl: '12h',
    cacheControlOff: true,
    systemInstruction: 'You are Eevee',
    contents: [{ role: 'user', parts: [{ text: 'one-shot' }] }],
    functionDeclarations: [],
    executeTool: async () => ({}),
    fetchImpl: makeFetch(),
  });
  assert.deepEqual(sent[0]!.prompt_cache_options, { mode: 'explicit', ttl: '12h' });
  assert.deepEqual(sent[0]!.reasoning, { effort: 'none' });
  assert.equal(sent[0]!.prompt_cache_key, 'user:u1:chat');
  assert.deepEqual(sent[0]!.text, { verbosity: 'low' });
  assert.equal(sent[0]!.input[0].content[0].prompt_cache_breakpoint?.mode, 'explicit');
  const price = getModelPricing(STANDARD_CHAT_MODEL);
  const expected12h = (300 * price.inputUsd + 200 * price.cachedInputUsd + 500 * price.cacheWrite12hUsd! + 50 * price.outputUsd) / 1_000_000;
  assert.ok(Math.abs(r1.usage!.estimatedCostUsd - expected12h) < 1e-6);

  assert.deepEqual(sent[1]!.prompt_cache_options, { mode: 'explicit' });
  assert.equal(sent[1]!.prompt_cache_key, undefined);
  assert.equal(sent[1]!.input[0].content[0].prompt_cache_breakpoint, undefined);
});

test('OpenAI enables tool_search + defer_loading on large toolsets and downgrades older images to detail low', async () => {
  const { toOpenAiInput } = await import('../src/openai/edge-adapter.js');
  const input = toOpenAiInput('sys', [
    { role: 'user', parts: [{ text: 'old pic' }, { inlineData: { mimeType: 'image/png', data: 'AAA' } }] },
    { role: 'model', parts: [{ text: 'got it' }] },
    { role: 'user', parts: [{ text: 'new pic' }, { inlineData: { mimeType: 'image/png', data: 'BBB' } }] },
  ]);
  const imgs = input.flatMap((i: Item) => (Array.isArray(i.content) ? i.content.filter((c: Item) => c.type === 'input_image') : []));
  assert.equal(imgs.length, 2);
  assert.equal(imgs[0]!.detail, 'low');
  assert.equal(imgs[1]!.detail, undefined);

  // Verify functionResponse without id still pairs to the preceding model turn's call_id by name.
  const paired = toOpenAiInput('sys', [
    { role: 'user', parts: [{ text: 'click it' }] },
    { role: 'model', parts: [{ functionCall: { name: 'click', args: {}, id: 'call_xyz' }, openaiItem: { type: 'function_call', call_id: 'call_xyz', name: 'click', arguments: '{}' } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'click', response: { ok: true } } }] },
  ]);
  assert.equal(paired.at(-1)!.call_id, 'call_xyz');

  // Large toolset on gpt-6.1-terra enables tool_search and defers MCP + rare built-ins.
  let capturedTools: Item[] = [];
  const decls = [
    ...Array.from({ length: 14 }, (_, i) => ({ name: `core_${i}`, description: 'core', parameters: { type: 'object', properties: {} } })),
    { name: 'request_payment_approval', description: 'pay', parameters: { type: 'object', properties: {} } },
    { name: 'mcp_gmail_search', description: 'gmail', parameters: { type: 'object', properties: {} } },
  ];
  await runEdgeChatTurn({
    apiKey: 'g',
    openaiApiKey: 'o',
    model: STANDARD_CHAT_MODEL,
    thinkingLevel: 'low',
    systemInstruction: 'sys',
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    functionDeclarations: decls,
    executeTool: async () => ({}),
    fetchImpl: async (_url, init) => {
      capturedTools = (JSON.parse(String(init?.body ?? '{}')) as { tools?: Item[] }).tools ?? [];
      return Response.json({ status: 'completed', output: [message('ok')] });
    },
  });
  assert.deepEqual(capturedTools[0], { type: 'tool_search' });
  assert.equal(capturedTools.find((t) => t.name === 'mcp_gmail_search')?.defer_loading, true);
  assert.equal(capturedTools.find((t) => t.name === 'request_payment_approval')?.defer_loading, true);
  assert.equal(capturedTools.find((t) => t.name === 'core_0')?.defer_loading, undefined);
});

test('cache writes are priced above plain input', async () => {
  const { result } = await run([[message('ok')]]);
  const price = getModelPricing(STANDARD_CHAT_MODEL);
  const expected = (100 * price.inputUsd + 600 * price.cachedInputUsd + 300 * price.cacheWriteUsd! + 50 * price.outputUsd) / 1_000_000;
  assert.ok(Math.abs(result.usage!.estimatedCostUsd - expected) < 1e-6);
});

for (const status of [401, 429, 500]) {
  test(`Gemini answers when OpenAI returns ${status}, even halfway through a turn`, async () => {
    const { result, gemini } = await run([[reasoning, call], status]);
    assert.equal(result.reply, 'from gemini');
    const parts = gemini[0]!.contents.flatMap((c: Item) => c.parts);
    assert.ok(!JSON.stringify(parts).includes('openaiItem') && !JSON.stringify(parts).includes('sealed'));
    const replayed = parts.find((p: Item) => p.functionCall);
    assert.equal(replayed.thoughtSignature, 'skip_thought_signature_validator');
  });
}

test('turns route to OpenAI models only when a key is set', async () => {
  const route = (choice: string, openai: boolean) =>
    routeChatTurnWithDecision({
      apiKey: 'k',
      openai,
      fallbackThinkingLevel: 'medium',
      messages: [{ role: 'user', text: 'hey' }],
      fetchImpl: async () =>
        Response.json({ answers: { tier: { choice, confidence: 0.95 }, needs_care: { noul: 0 }, needs_deep_thinking: { noul: 0 } } }),
    }).then((r) => r.model);
  assert.deepEqual(await Promise.all([route('simple', true), route('standard', true), route('complex', true)]), ['gpt-6-luna', 'gpt-6.1-terra', 'gemini-helium']);
  assert.match(await route('simple', false), /^gemini/);
  assert.match(await route('standard', false), /^gemini/);
});
