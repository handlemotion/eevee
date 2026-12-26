import assert from 'node:assert/strict';
import test from 'node:test';
import { EEVEE_CHAT_SYSTEM_INSTRUCTION, EEVEE_VOICE_SYSTEM_INSTRUCTION } from '@eevee/shared';
import { isNoReplySentinel } from '../src/chat/constants.js';
import {
  resolveEdgeGeminiModel,
  runEdgeChatTurn,
  toGeminiRestSchema,
} from '../src/chat/edge-chat.js';

test('shared voice and chat instructions enforce direct MCP calls and zero task disclosure', () => {
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /Inline tools first/i);
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /Never disclose internal backend plumbing/i);
  assert.match(EEVEE_VOICE_SYSTEM_INSTRUCTION, /NEVER delegate connected MCP lookups/i);
  assert.match(EEVEE_VOICE_SYSTEM_INSTRUCTION, /Never mention background tasks/i);
});

test('edge-chat helpers normalize models, schemas, and [NO_REPLY] sentinels', () => {
  assert.deepEqual(resolveEdgeGeminiModel('gemini-helium-low'), { model: 'gemini-helium', thinkingLevel: 'low' });
  assert.deepEqual(resolveEdgeGeminiModel('gemini-helium-high'), { model: 'gemini-helium', thinkingLevel: 'high' });
  assert.deepEqual(resolveEdgeGeminiModel('gemini-2.5-flash'), { model: 'gemini-2.5-flash' });
  assert.deepEqual(resolveEdgeGeminiModel(null), { model: 'gemini-helium', thinkingLevel: 'medium' });

  assert.equal(isNoReplySentinel('[NO_REPLY]'), true);
  assert.equal(isNoReplySentinel('  NO_REPLY  '), true);
  assert.equal(isNoReplySentinel(''), false);
  assert.equal(isNoReplySentinel('   '), false);
  assert.equal(isNoReplySentinel('on it'), false);

  const schema = toGeminiRestSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    title: 'SearchEmail',
    additionalProperties: false,
    properties: {
      query: { type: 'string', default: 'inbox' },
      tags: { type: 'array' },
      mode: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
      kind: { enum: ['email', 'drive', 42] },
    },
    required: ['query', 'missing_field'],
  });
  assert.equal(schema.$schema, undefined);
  assert.equal(schema.title, undefined);
  assert.equal(schema.additionalProperties, undefined);
  assert.deepEqual(schema.required, ['query']);
  const props = schema.properties as Record<string, Record<string, unknown>>;
  assert.equal(props.query?.default, undefined);
  assert.deepEqual(props.tags?.items, { type: 'string' });
  assert.ok(Array.isArray(props.mode?.anyOf));
  assert.equal(props.mode?.oneOf, undefined);
  assert.deepEqual(props.kind?.enum, ['email', 'drive']);
});

test('runEdgeChatTurn runs parallel MCP tool rounds, preserves thoughtSignature, filters thoughts, and falls back on 404', async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let callIndex = 0;

  const mockFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    requests.push({ url: String(url), body });
    callIndex += 1;

    // First call hits 404 on helium -> verify automatic fallback to gemini-2.5-flash.
    if (callIndex === 1) {
      return new Response(JSON.stringify({ error: { message: 'Model not found' } }), { status: 404 });
    }
    // Second call (fallback model) requests two parallel MCP calls with thought + thoughtSignature.
    if (callIndex === 2) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  { text: 'internal reasoning to hide', thought: true },
                  {
                    functionCall: { name: 'mcp_wok_search_emails', args: { query: 'Universidad Panamericana' } },
                    thoughtSignature: 'sig_abc',
                  },
                  {
                    functionCall: { name: 'mcp_wok_get_thread', args: { id: 'thr_1' } },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    // Third call returns final text alongside a thought part that must be filtered out.
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { text: 'secret chain of thought', thought: true },
                { text: 'The contract was signed for $50k on Friday.' },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const result = await runEdgeChatTurn({
    apiKey: 'test_key',
    model: 'gemini-helium',
    thinkingLevel: 'low',
    fallbackModel: 'gemini-2.5-flash',
    systemInstruction: EEVEE_CHAT_SYSTEM_INSTRUCTION,
    contents: [
      { role: 'user', parts: [{ text: 'what did the UP contract end up with?' }] },
    ],
    functionDeclarations: [
      { name: 'mcp_wok_search_emails', description: 'Search email', parameters: { type: 'object', properties: {} } },
      { name: 'mcp_wok_get_thread', description: 'Get thread', parameters: { type: 'object', properties: {} } },
    ],
    executeTool: async (name, args) => {
      toolCalls.push({ name, args });
      // Return a non-object array for one tool to verify object wrapping.
      if (name === 'mcp_wok_search_emails') return ['thr_1'] as unknown as Record<string, unknown>;
      return { subject: 'UP Wee Trust', summary: 'Signed for $50k on Friday.' };
    },
    fetchImpl: mockFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.modelUsed, 'gemini-2.5-flash');
  assert.equal(result.toolCallsUsed, 2);
  assert.equal(result.reply, 'The contract was signed for $50k on Friday.');
  assert.doesNotMatch(result.reply, /secret chain of thought|internal reasoning/);

  assert.match(requests[0]!.url, /gemini-helium:generateContent/);
  assert.match(requests[1]!.url, /gemini-2\.5-flash:generateContent/);
  assert.equal((requests[1]!.body.generationConfig as Record<string, unknown> | undefined)?.thinkingConfig, undefined);

  // Verify modelParts (including thoughtSignature) were preserved verbatim and array result was wrapped.
  const round2Contents = requests[2]!.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  const modelMsg = round2Contents.find((c) => c.role === 'model');
  assert.equal(modelMsg?.parts[1]?.thoughtSignature, 'sig_abc');
  const toolRespMsg = round2Contents[round2Contents.length - 1];
  assert.equal(toolRespMsg?.role, 'user');
  const searchResp = (toolRespMsg?.parts[0]?.functionResponse as { response: Record<string, unknown> }).response;
  assert.deepEqual(searchResp, { result: ['thr_1'] });
  assert.equal(toolCalls.length, 2);
});

test('runEdgeChatTurn marks [NO_REPLY] as suppressed', async () => {
  const mockFetch = (async () =>
    new Response(
      JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: '[NO_REPLY]' }] } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch;

  const res = await runEdgeChatTurn({
    apiKey: 'k',
    model: 'gemini-2.5-flash',
    systemInstruction: 'sys',
    contents: [{ role: 'user', parts: [{ text: 'check if anything urgent happened' }] }],
    functionDeclarations: [],
    executeTool: async () => ({ ok: true }),
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.suppressed, true);
});

test('a turn that runs late after a tool answers from what it found', async () => {
  let calls = 0;
  const result = await runEdgeChatTurn({
    apiKey: 'k',
    model: 'gemini-helium',
    thinkingLevel: 'low',
    systemInstruction: 's',
    contents: [{ role: 'user', parts: [{ text: 'score?' }] }],
    functionDeclarations: [{ name: 'web_search', description: 'd', parameters: { type: 'OBJECT' } }],
    executeTool: async () => ({ summary: '2-1' }),
    answerByMs: 60,
    timeoutMs: 5_000,
    fetchImpl: async (_url, init) => {
      calls += 1;
      const reply = (parts: unknown[]) => Response.json({ candidates: [{ content: { role: 'model', parts } }] });
      if (calls === 1) return reply([{ functionCall: { name: 'web_search', args: { query: 'score' } } }]);
      if (calls === 2) {
        // Hangs until the turn gives up on it.
        return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
      }
      assert.match(String(init!.body), /2-1/);
      return reply([{ text: 'it ended 2-1' }]);
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.reply, 'it ended 2-1');
  assert.equal(calls, 3);
});

test('per-tool timeout override lets slow delegate_task succeed beyond default toolTimeoutMs', async () => {
  let calls = 0;
  const result = await runEdgeChatTurn({
    apiKey: 'k',
    model: 'gemini-helium',
    thinkingLevel: 'low',
    systemInstruction: 's',
    contents: [{ role: 'user', parts: [{ text: 'search amazon' }] }],
    functionDeclarations: [{ name: 'delegate_task', description: 'd', parameters: { type: 'OBJECT' } }],
    toolTimeoutMs: 25,
    toolTimeouts: { delegate_task: 500 },
    executeTool: async () => {
      await new Promise((r) => setTimeout(r, 80));
      return { ok: true, taskId: 'task-slow-ok' };
    },
    timeoutMs: 5_000,
    fetchImpl: async (_url, init) => {
      calls += 1;
      const reply = (parts: unknown[]) => Response.json({ candidates: [{ content: { role: 'model', parts } }] });
      if (calls === 1) return reply([{ functionCall: { name: 'delegate_task', args: { task: 'search amazon' } } }]);
      assert.match(String(init!.body), /task-slow-ok/);
      assert.doesNotMatch(String(init!.body), /timed out/i);
      return reply([{ text: '[NO_REPLY]' }]);
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.suppressed, true);
  assert.equal(calls, 2);
});

test('onToolTimeout overrides the payload sent back to the model when a tool times out', async () => {
  let calls = 0;
  let capturedCustomCall: string | undefined;
  const result = await runEdgeChatTurn({
    apiKey: 'k',
    model: 'gemini-helium',
    thinkingLevel: 'low',
    systemInstruction: 's',
    contents: [{ role: 'user', parts: [{ text: 'search amazon' }] }],
    functionDeclarations: [{ name: 'delegate_task', description: 'd', parameters: { type: 'OBJECT' } }],
    toolTimeoutMs: 25,
    onToolTimeout: (name, ms) => {
      capturedCustomCall = `${name}:${ms}`;
      return { error: 'still starting in background — do not relay search queries' };
    },
    executeTool: async () => {
      await new Promise((r) => setTimeout(r, 120));
      return { ok: true };
    },
    timeoutMs: 5_000,
    fetchImpl: async (_url, init) => {
      calls += 1;
      const reply = (parts: unknown[]) => Response.json({ candidates: [{ content: { role: 'model', parts } }] });
      if (calls === 1) return reply([{ functionCall: { name: 'delegate_task', args: { task: 'search amazon' } } }]);
      assert.match(String(init!.body), /do not relay search queries/);
      assert.doesNotMatch(String(init!.body), /Try another approach/);
      return reply([{ text: 'starting that now' }]);
    },
  });
  assert.equal(capturedCustomCall, 'delegate_task:25');
  assert.equal(result.ok, true);
  assert.equal(result.reply, 'starting that now');
});
