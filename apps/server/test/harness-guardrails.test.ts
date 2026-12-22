import assert from 'node:assert/strict';
import test from 'node:test';
import {
  runEdgeChatTurn,
  truncateToolResult,
  type GeminiContent,
  type GeminiContentPart,
} from '../src/imessage/edge-chat.js';

function makeGeminiResponse(parts: GeminiContentPart[]): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { role: 'model', parts } }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

test('truncateToolResult passes small payloads untouched and truncates oversized payloads safely', () => {
  const small = { ok: true, items: ['a', 'b'], count: 2 };
  const unchanged = truncateToolResult(small, 500);
  assert.strictEqual(unchanged, small);

  const oversized = {
    ok: true,
    status: 200,
    id: 'msg-42',
    body: 'x'.repeat(2_500),
    nested: { detail: 'quote "heavy" payload\n'.repeat(200) },
  };
  const maxChars = 600;
  const truncated = truncateToolResult(oversized, maxChars);

  assert.equal(truncated.truncated, true);
  assert.equal(truncated.ok, true);
  assert.equal(truncated.status, 200);
  assert.equal(truncated.id, 'msg-42');
  assert.equal(truncated.originalChars, JSON.stringify(oversized).length);
  assert.equal(typeof truncated.preview, 'string');
  assert.ok((truncated.preview as string).length > 0);
  assert.match(String(truncated.note), /Tool output truncated/);
  assert.ok(
    JSON.stringify(truncated).length <= maxChars,
    `expected truncated JSON (${JSON.stringify(truncated).length}) <= ${maxChars}`,
  );
});

test('runEdgeChatTurn enforces per-tool timeout and lets the model recover on the next round', async () => {
  const capturedBodies: Array<{ contents: GeminiContent[] }> = [];
  let fetchCount = 0;

  const mockFetch: typeof fetch = async (_input, init) => {
    fetchCount += 1;
    if (typeof init?.body === 'string') {
      capturedBodies.push(JSON.parse(init.body) as { contents: GeminiContent[] });
    }

    if (fetchCount === 1) {
      return makeGeminiResponse([
        { functionCall: { name: 'slow_mcp_tool', args: { query: 'status' }, id: 'fc-1' } },
      ]);
    }

    return makeGeminiResponse([
      { text: 'The lookup timed out, so here is what I know without it.' },
    ]);
  };

  let releaseSlowTool: (() => void) | undefined;
  let toolExecutions = 0;
  const result = await runEdgeChatTurn({
    apiKey: 'test-key',
    model: 'gemini-2.5-flash',
    systemInstruction: 'Be helpful.',
    contents: [{ role: 'user', parts: [{ text: 'Check status' }] }],
    functionDeclarations: [
      {
        name: 'slow_mcp_tool',
        description: 'Slow tool',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ],
    toolTimeoutMs: 40,
    fetchImpl: mockFetch,
    executeTool: async () => {
      toolExecutions += 1;
      await new Promise<void>((resolve) => {
        releaseSlowTool = resolve;
      });
      return { ok: true };
    },
  });

  // Clean up the pending promise from the timed-out tool so nothing lingers.
  releaseSlowTool?.();

  assert.equal(result.ok, true);
  assert.equal(result.roundsUsed, 2);
  assert.equal(result.toolCallsUsed, 1);
  assert.equal(toolExecutions, 1);
  assert.match(result.reply, /timed out/i);

  // Verify the second round received the timeout error response for slow_mcp_tool.
  const secondRoundContents = capturedBodies[1]?.contents ?? [];
  const toolResponseTurn = secondRoundContents[secondRoundContents.length - 1];
  const fnResp = toolResponseTurn?.parts[0]?.functionResponse;
  assert.equal(fnResp?.name, 'slow_mcp_tool');
  assert.match(
    String(fnResp?.response?.error ?? ''),
    /Tool "slow_mcp_tool" timed out after 40ms/,
  );
});

test('runEdgeChatTurn blocks duplicate tool calls with identical canonical args across rounds and in parallel', async () => {
  const capturedBodies: Array<{ contents: GeminiContent[] }> = [];
  let fetchCount = 0;

  const mockFetch: typeof fetch = async (_input, init) => {
    fetchCount += 1;
    if (typeof init?.body === 'string') {
      capturedBodies.push(JSON.parse(init.body) as { contents: GeminiContent[] });
    }

    if (fetchCount === 1) {
      // Two identical calls in the same parallel round (with reordered keys)
      return makeGeminiResponse([
        {
          functionCall: {
            name: 'search_inbox',
            args: { query: 'flight', filter: { unread: true, limit: 5 } },
            id: 'fc-1',
          },
        },
        {
          functionCall: {
            name: 'search_inbox',
            args: { filter: { limit: 5, unread: true }, query: 'flight' },
            id: 'fc-2',
          },
        },
      ]);
    }

    if (fetchCount === 2) {
      // Same canonical call repeated in round 2, plus a different-args call that should execute.
      return makeGeminiResponse([
        {
          functionCall: {
            name: 'search_inbox',
            args: { filter: { unread: true, limit: 5 }, query: 'flight' },
            id: 'fc-3',
          },
        },
        {
          functionCall: {
            name: 'search_inbox',
            args: { query: 'hotel', filter: { unread: true, limit: 5 } },
            id: 'fc-4',
          },
        },
      ]);
    }

    return makeGeminiResponse([{ text: 'Found your flight and hotel emails.' }]);
  };

  const executedCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const result = await runEdgeChatTurn({
    apiKey: 'test-key',
    model: 'gemini-2.5-flash',
    systemInstruction: 'Be helpful.',
    contents: [{ role: 'user', parts: [{ text: 'Find my travel emails' }] }],
    functionDeclarations: [
      {
        name: 'search_inbox',
        description: 'Search inbox',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ],
    fetchImpl: mockFetch,
    executeTool: async (name, args) => {
      executedCalls.push({ name, args });
      return { ok: true, query: args.query };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.roundsUsed, 3);
  assert.equal(result.reply, 'Found your flight and hotel emails.');

  // Only 2 actual executions: flight (first call) and hotel (distinct args in round 2).
  assert.equal(executedCalls.length, 2);
  assert.equal(executedCalls[0]?.args.query, 'flight');
  assert.equal(executedCalls[1]?.args.query, 'hotel');

  // Verify round 1's second parallel call got the duplicate error.
  const round2Contents = capturedBodies[1]?.contents ?? [];
  const round1Responses = round2Contents[round2Contents.length - 1]?.parts ?? [];
  assert.equal(round1Responses[0]?.functionResponse?.response?.ok, true);
  assert.match(
    String(round1Responses[1]?.functionResponse?.response?.error ?? ''),
    /Duplicate tool call already executed/,
  );

  // Verify round 2's repeated call got the duplicate error while distinct args succeeded.
  const round3Contents = capturedBodies[2]?.contents ?? [];
  const round2Responses = round3Contents[round3Contents.length - 1]?.parts ?? [];
  assert.match(
    String(round2Responses[0]?.functionResponse?.response?.error ?? ''),
    /Duplicate tool call already executed/,
  );
  assert.equal(round2Responses[1]?.functionResponse?.response?.ok, true);
  assert.equal(round2Responses[1]?.functionResponse?.response?.query, 'hotel');
});
