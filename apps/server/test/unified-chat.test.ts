import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMultimodalGeminiContents,
  resolveChatThinkingLevel,
  runUnifiedChatTurn,
} from '../src/chat/agent.js';
import type { Env } from '../src/env.js';

function makeStubEnv(opts?: {
  onTaskCreate?: (payload: Record<string, unknown>) => { status: number; body: Record<string, unknown> };
}): Env {
  const emptyAll = async () => ({ results: [] });
  const emptyFirst = async () => null;
  const emptyRun = async () => ({ success: true, meta: {} });
  const makeStmt = () => ({
    bind: () => ({
      all: emptyAll,
      first: emptyFirst,
      run: emptyRun,
    }),
    all: emptyAll,
    first: emptyFirst,
    run: emptyRun,
  });

  return {
    DB: {
      prepare: () => makeStmt(),
      batch: async () => [],
    } as unknown as D1Database,
    TASKS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async (_url: string, init?: RequestInit) => {
            const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            const res = opts?.onTaskCreate
              ? opts.onTaskCreate(payload)
              : { status: 202, body: { taskId: 'task-agy-1', status: 'provisioning' } };
            return Response.json(res.body, { status: res.status });
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
    CONFIRMATIONS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async () => Response.json({ ok: true }),
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  } as unknown as Env;
}

test('resolveChatThinkingLevel defaults to medium and supports high/low', () => {
  assert.equal(resolveChatThinkingLevel(undefined), 'medium');
  assert.equal(resolveChatThinkingLevel('auto'), 'medium');
  assert.equal(resolveChatThinkingLevel('deep'), 'high');
  assert.equal(resolveChatThinkingLevel('fast'), 'low');
});

test('buildMultimodalGeminiContents preserves inline images and enforces user/model alternation', () => {
  const contents = buildMultimodalGeminiContents([
    { role: 'model', text: 'orphan leading model turn' },
    { role: 'user', text: 'first' },
    {
      role: 'user',
      text: 'with screenshot',
      attachments: [{ mimeType: 'image/png', dataBase64: 'AAAA' }],
    },
    { role: 'model', text: 'got it' },
  ]);

  assert.equal(contents.length, 2);
  assert.equal(contents[0]!.role, 'user');
  assert.equal(contents[0]!.parts.length, 3);
  assert.deepEqual(contents[0]!.parts[2], { inlineData: { mimeType: 'image/png', data: 'AAAA' } });
  assert.equal(contents[1]!.role, 'model');
});

test('runUnifiedChatTurn uses gemini-helium medium by default and delegates heavy work to TaskCoordinator', async () => {
  const delegated: Record<string, unknown>[] = [];
  const env = makeStubEnv({
    onTaskCreate: (payload) => {
      delegated.push(payload);
      return { status: 202, body: { taskId: 'task-agy-42', status: 'provisioning' } };
    },
  });

  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  let callIndex = 0;
  const mockFetch: typeof fetch = async (url, init) => {
    callIndex += 1;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    requests.push({ url: String(url), body });

    if (callIndex === 1) {
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'delegate_task',
                    args: { task: 'Book a table at Noma for Friday at 8pm', target: 'cloud' },
                  },
                },
              ],
            },
          },
        ],
      });
    }

    return Response.json({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: 'On it—I will check availability for Friday at 8pm and let you know.' }],
          },
        },
      ],
    });
  };

  const result = await runUnifiedChatTurn({
    env,
    userId: 'user-1',
    apiKey: 'test-key',
    messages: [{ role: 'user', text: 'Book a table at Noma for Friday at 8pm' }],
    mode: 'auto',
    fetchImpl: mockFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.modelUsed, 'gemini-helium');
  assert.equal(result.thinkingLevel, 'medium');
  assert.equal(result.toolCallsUsed, 1);
  assert.equal(delegated.length, 1);
  assert.equal(delegated[0]!.description, 'Book a table at Noma for Friday at 8pm');
  assert.deepEqual(result.startedTasks, [
    {
      taskId: 'task-agy-42',
      description: 'Book a table at Noma for Friday at 8pm',
      target: 'cloud',
      status: 'provisioning',
    },
  ]);
  assert.match(requests[0]!.url, /models\/gemini-helium:generateContent/);
  assert.deepEqual(
    (requests[0]!.body.generationConfig as { thinkingConfig?: { thinkingLevel?: string } })?.thinkingConfig,
    { thinkingLevel: 'medium' },
  );
});

test('runUnifiedChatTurn falls back cleanly to gemini-3.5-flash-lite if helium returns 404', async () => {
  const env = makeStubEnv();
  const urls: string[] = [];
  let attempt = 0;

  const mockFetch: typeof fetch = async (url) => {
    attempt += 1;
    urls.push(String(url));
    if (attempt === 1) {
      return Response.json({ error: { code: 404, message: 'model not found' } }, { status: 404 });
    }
    return Response.json({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Fallback reply works.' }] } }],
    });
  };

  const result = await runUnifiedChatTurn({
    env,
    userId: 'user-1',
    apiKey: 'test-key',
    messages: [{ role: 'user', text: 'Hello' }],
    mode: 'deep',
    fetchImpl: mockFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.modelUsed, 'gemini-3.5-flash-lite');
  assert.equal(result.thinkingLevel, 'high');
  assert.equal(result.reply, 'Fallback reply works.');
  assert.match(urls[0]!, /gemini-helium:generateContent/);
  assert.match(urls[1]!, /gemini-3\.5-flash-lite:generateContent/);
});

test('runUnifiedChatTurn invokes fetch without binding `this` to an options object (Workers Illegal invocation guard)', async () => {
  const env = makeStubEnv();
  // Mimic Cloudflare Workers workerd native fetch, which throws TypeError: Illegal invocation
  // if invoked as `opts.fetchImpl(...)` with `this === opts`.
  const strictFetch = async function (this: unknown) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");
    }
    return Response.json({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Workers-safe fetch!' }] } }],
    });
  } as unknown as typeof fetch;

  const result = await runUnifiedChatTurn({
    env,
    userId: 'user-1',
    apiKey: 'test-key',
    messages: [{ role: 'user', text: 'hi eevee whats new?' }],
    fetchImpl: strictFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.reply, 'Workers-safe fetch!');
});
