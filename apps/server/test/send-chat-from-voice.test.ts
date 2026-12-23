import assert from 'node:assert/strict';
import test from 'node:test';
import { SEND_CHAT_MESSAGE_TOOL_NAME } from '@eevee/shared';
import type { UnifiedChatInput, UnifiedChatResult } from '../src/chat/agent.js';
import type { Env } from '../src/env.js';
import { createCloudLiveInteraction } from '../src/live/interactions.js';
import { executeSendChatFromVoice } from '../src/live/send-chat.js';

function makeStubEnv(opts?: {
  geminiKey?: string;
  openAiKey?: string;
  recentChatRows?: Array<{ role: string; text: string }>;
  settingsJson?: string;
}) {
  const insertedMessages: Array<{
    id: string;
    userId: string;
    role: string;
    text: string;
    source: string;
  }> = [];
  const broadcasts: Array<Record<string, unknown>> = [];

  const env = {
    ...(opts?.geminiKey !== undefined ? { GEMINI_API_KEY: opts.geminiKey } : {}),
    ...(opts?.openAiKey !== undefined ? { OPENAI_API_KEY: opts.openAiKey } : {}),
    DB: {
      prepare(sql: string) {
        const lower = sql.toLowerCase();
        const makeResult = (args: unknown[]) => ({
          async all() {
            if (lower.includes('from chat_messages')) {
              return { results: opts?.recentChatRows ?? [] };
            }
            return { results: [] };
          },
          async first() {
            if (lower.includes('from user_settings') && opts?.settingsJson) {
              return { settings_json: opts.settingsJson };
            }
            return null;
          },
          async run() {
            if (lower.includes('insert into chat_messages')) {
              insertedMessages.push({
                id: String(args[0] ?? ''),
                userId: String(args[1] ?? ''),
                role: String(args[2] ?? ''),
                text: String(args[3] ?? ''),
                source: String(args[4] ?? ''),
              });
            }
            return { success: true, meta: { changes: 1 } };
          },
        });
        return {
          bind(...args: unknown[]) {
            return makeResult(args);
          },
          ...makeResult([]),
        };
      },
      batch: async () => [],
    } as unknown as D1Database,
    TEXT_SESSIONS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async (url: string, init?: RequestInit) => {
            if (url.includes('/chat/broadcast') && init?.body) {
              broadcasts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
            }
            return Response.json({ ok: true });
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  } as unknown as Env;

  return { env, insertedMessages, broadcasts };
}

test('createCloudLiveInteraction registers send_chat_message tool and prompt guidance for Gemini and GPT-Live', async () => {
  const { env } = makeStubEnv({ geminiKey: 'test-gem-key', openAiKey: 'test-oai-key' });

  let geminiBody: Record<string, unknown> | null = null;
  const geminiFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/interactions')) {
      geminiBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return Response.json({ id: 'int_123' });
    }
    if (u.includes('/auth_tokens')) {
      return Response.json({ auth_token: 'tok_123', expires_at: new Date(Date.now() + 60_000).toISOString() });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

  await createCloudLiveInteraction(env, 'u1', {
    model: 'gemini-live-duplex-1',
    fetchImpl: geminiFetch,
  });

  assert.ok(geminiBody, 'expected Gemini Live create request');
  const gemTools = (geminiBody as { tools?: Array<{ name?: string }> }).tools ?? [];
  assert.ok(
    gemTools.some((t) => t.name === SEND_CHAT_MESSAGE_TOOL_NAME),
    'Gemini Live should include send_chat_message tool',
  );
  assert.match(
    String((geminiBody as { system_instruction?: string }).system_instruction ?? ''),
    /send_chat_message/,
  );

  let gptLiveBody: Record<string, unknown> | null = null;
  const gptLiveFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).includes('/v1/live/sessions')) {
      gptLiveBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return Response.json({
        session: { id: 'live_abc' },
        transport: { type: 'webrtc', sdp: 'v=0\r\nanswer' },
      });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

  await createCloudLiveInteraction(env, 'u1', {
    model: 'gpt-live-1.2',
    sdpOffer: 'v=0\r\noffer',
    fetchImpl: gptLiveFetch,
  });

  assert.ok(gptLiveBody, 'expected GPT-Live create request');
  const session = (gptLiveBody as {
    session?: {
      instructions?: string;
      delegation?: { responses?: { tools?: Array<{ name?: string }> } };
    };
  }).session;
  const respTools = session?.delegation?.responses?.tools ?? [];
  assert.ok(
    respTools.some((t) => t.name === SEND_CHAT_MESSAGE_TOOL_NAME),
    'GPT-Live delegation tools should include send_chat_message',
  );
  assert.match(String(session?.instructions ?? ''), /send_chat_message/);
});

test('executeSendChatFromVoice routes through chat Eevee by default and broadcasts a plain assistant bubble', async () => {
  const { env, insertedMessages, broadcasts } = makeStubEnv({
    geminiKey: 'test-gem-key',
    recentChatRows: [
      { role: 'assistant', text: 'hey what is up' },
      { role: 'user', text: 'looking for ramen in Roma Norte' },
    ],
  });

  let capturedInput: UnifiedChatInput | null = null;
  const mockRunChatTurn = async (input: UnifiedChatInput): Promise<UnifiedChatResult> => {
    capturedInput = input;
    return {
      ok: true,
      reply: '**Deigo Ramen** is open till 11pm: [Maps](https://maps.google.com/?q=Deigo+Ramen)',
      modelUsed: 'gemini-test',
      thinkingLevel: 'low',
      searchQueries: [],
      startedTasks: [],
      inputRequests: [],
      roundsUsed: 1,
      toolCallsUsed: 0,
    };
  };

  const result = await executeSendChatFromVoice({
    env,
    userId: 'u1',
    input: {
      content: 'Deigo Ramen is open until 11pm at Hamburgo 70 https://maps.google.com/?q=Deigo+Ramen',
      context: 'User asked for ramen nearby and said send it to me through chat',
    },
    sessionId: 'live_call_1',
    runChatTurnImpl: mockRunChatTurn,
  });

  assert.equal(result.ok, true);
  assert.equal(result.delivered, true);
  assert.equal(result.mode, 'chat_eevee');
  assert.ok(capturedInput, 'expected runUnifiedChatTurn to be called');
  assert.equal((capturedInput as UnifiedChatInput).mode, 'fast');
  assert.equal((capturedInput as UnifiedChatInput).messages.length, 3);
  assert.equal((capturedInput as UnifiedChatInput).messages[0]?.text, 'looking for ramen in Roma Norte');
  assert.equal((capturedInput as UnifiedChatInput).messages[1]?.role, 'model');
  assert.match((capturedInput as UnifiedChatInput).messages[2]?.text ?? '', /Deigo Ramen/);

  // Only the assistant bubble should be persisted & broadcast — no fake user bubble.
  assert.equal(insertedMessages.length, 1);
  assert.equal(insertedMessages[0]?.role, 'assistant');
  assert.equal(
    insertedMessages[0]?.text,
    'Deigo Ramen is open till 11pm: [Maps](https://maps.google.com/?q=Deigo+Ramen)',
  );

  assert.equal(broadcasts.length, 1);
  const event = broadcasts[0]?.event as {
    type?: string;
    messages?: Array<{ role?: string; text?: string }>;
  };
  assert.equal(event.type, 'chat.upsert');
  assert.equal(event.messages?.[0]?.role, 'assistant');
  assert.equal(
    event.messages?.[0]?.text,
    'Deigo Ramen is open till 11pm: [Maps](https://maps.google.com/?q=Deigo+Ramen)',
  );
});

test('executeSendChatFromVoice supports verbatim direct delivery without calling chat model', async () => {
  const { env, insertedMessages } = makeStubEnv({ geminiKey: 'test-gem-key' });
  let chatCalled = false;

  const result = await executeSendChatFromVoice({
    env,
    userId: 'u1',
    input: {
      content: 'https://eevee.work/settings',
      verbatim: true,
    },
    runChatTurnImpl: async () => {
      chatCalled = true;
      throw new Error('should not call runUnifiedChatTurn in verbatim mode');
    },
  });

  assert.equal(chatCalled, false);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'direct');
  assert.equal(insertedMessages.length, 1);
  assert.equal(insertedMessages[0]?.text, 'https://eevee.work/settings');
});

test('executeSendChatFromVoice falls back to chat-rule-sanitized delivery if chat model errors or has no key', async () => {
  const { env, insertedMessages } = makeStubEnv({ geminiKey: 'test-gem-key' });

  const result = await executeSendChatFromVoice({
    env,
    userId: 'u1',
    input: {
      content: '**Flight AM402** — leaves at *7:15pm* from Terminal 2',
    },
    runChatTurnImpl: async () => {
      throw new Error('upstream 503');
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.delivered, true);
  assert.equal(result.mode, 'direct_fallback');
  assert.equal(insertedMessages.length, 1);
  assert.equal(insertedMessages[0]?.text, 'Flight AM402, leaves at 7:15pm from Terminal 2');
});

test('executeSendChatFromVoice returns sending on soft timeout while waitUntil finishes delivery', async () => {
  const { env, insertedMessages } = makeStubEnv({ geminiKey: 'test-gem-key' });
  const bgPromises: Promise<unknown>[] = [];

  const result = await executeSendChatFromVoice({
    env,
    userId: 'u1',
    input: { content: 'summarize my 3pm meeting and drop it in chat' },
    softTimeoutMs: 25,
    waitUntil: (p) => {
      bgPromises.push(p);
    },
    runChatTurnImpl: async () => {
      await new Promise((r) => setTimeout(r, 70));
      return {
        ok: true,
        reply: 'your 3pm is with Ana about Q3 launch timing.',
        modelUsed: 'gemini-test',
        thinkingLevel: 'low',
        searchQueries: [],
        startedTasks: [],
        inputRequests: [],
        roundsUsed: 1,
        toolCallsUsed: 1,
      };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.delivered, false);
  assert.equal(result.status, 'sending');
  assert.equal(bgPromises.length, 1);

  await Promise.all(bgPromises);
  assert.equal(insertedMessages.length, 1);
  assert.equal(insertedMessages[0]?.text, 'your 3pm is with Ana about Q3 launch timing.');
});

test('executeSendChatFromVoice rejects empty content', async () => {
  const { env } = makeStubEnv();
  const result = await executeSendChatFromVoice({
    env,
    userId: 'u1',
    input: { content: '   ' },
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /content is required/i);
});
