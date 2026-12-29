import assert from 'node:assert/strict';
import test from 'node:test';
import { EEVEE_CHAT_SYSTEM_INSTRUCTION, isLegacyDefaultChatInstruction, stripChatMarkdown } from '@eevee/shared';
import {
  buildMultimodalGeminiContents,
  resolveChatThinkingLevel,
  resolveUnifiedChatSystemInstruction,
  runUnifiedChatTurn,
} from '../src/chat/agent.js';
import { renderChatText } from '../src/client/lib/chat-markdown.js';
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

test('chat persona upgrades legacy default instructions and enforces proactive, no-markdown texting style', () => {
  const legacyDesktopPrompt =
    'You are Eevee, a concise, helpful, capable personal desktop assistant. Use clear markdown formatting when helpful and answer directly without filler.';
  assert.equal(isLegacyDefaultChatInstruction(legacyDesktopPrompt), true);
  assert.equal(resolveUnifiedChatSystemInstruction(legacyDesktopPrompt), EEVEE_CHAT_SYSTEM_INSTRUCTION);
  assert.equal(resolveUnifiedChatSystemInstruction(undefined), EEVEE_CHAT_SYSTEM_INSTRUCTION);
  assert.equal(resolveUnifiedChatSystemInstruction('Custom pirate persona.'), 'Custom pirate persona.');

  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /NO markdown styling/i);
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /Text like a real person/i);
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /Act like a real personal assistant/i);
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /open a support ticket/i);
});

test('stripChatMarkdown removes bold, italics, inline code, and headings while keeping plain bullets', () => {
  const raw = [
    '### Refund options',
    'It is **not automatically refundable** under *Google One* terms (`one.google.com`).',
    '* **Google Play**: 48-hour window at [Play](https://play.google.com/store/account/orderhistory)',
    '- Check foo_bar_baz and 2 * 3 = 6',
  ].join('\n');

  const chatPlain = stripChatMarkdown(raw, { preserveLinks: true });
  assert.doesNotMatch(chatPlain, /\*\*|###|`/);
  assert.match(chatPlain, /^Refund options\n/);
  assert.match(chatPlain, /not automatically refundable under Google One terms \(one\.google\.com\)/);
  assert.match(chatPlain, /- Google Play: 48-hour window at \[Play\]\(https:\/\/play\.google\.com\/store\/account\/orderhistory\)/);
  assert.match(chatPlain, /foo_bar_baz and 2 \* 3 = 6/);

  const plainText = stripChatMarkdown(raw);
  assert.match(plainText, /Play \(https:\/\/play\.google\.com\/store\/account\/orderhistory\)/);
});

test('runUnifiedChatTurn upgrades legacy desktop systemInstruction and strips markdown from replies', async () => {
  const env = makeStubEnv();
  let capturedSystem = '';
  const mockFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      systemInstruction?: { parts?: Array<{ text?: string }> };
    };
    capturedSystem = body.systemInstruction?.parts?.[0]?.text ?? '';
    return Response.json({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [
              {
                text: 'Looks like **Google One** has a *48-hour* window on `play.google.com` — want me to try opening a ticket for u?',
              },
            ],
          },
        },
      ],
    });
  };

  const result = await runUnifiedChatTurn({
    env,
    userId: 'user-1',
    apiKey: 'test-key',
    messages: [{ role: 'user', text: 'can u check if i can get a refund' }],
    systemInstruction:
      'You are Eevee, a concise, helpful, capable personal desktop assistant. Use clear markdown formatting when helpful and answer directly without filler.',
    fetchImpl: mockFetch,
  });

  assert.equal(result.ok, true);
  assert.match(capturedSystem, /NO markdown styling/i);
  assert.doesNotMatch(capturedSystem, /Use clear markdown formatting/i);
  assert.equal(
    result.reply,
    'Looks like Google One has a 48-hour window on play.google.com, want me to try opening a ticket for u?',
  );
});

test('renderChatText renders bullets and links without bold, italic, code, or heading styling', () => {
  const html = renderChatText(
    '### Quick check\n\nIt is **not refundable** on `one.google.com` with *exceptions*.\n\n- **Play**: https://play.google.com/store\n- [Apple](https://reportaproblem.apple.com) <script>alert(1)</script>',
  );
  assert.doesNotMatch(html, /<strong>|<em>|<code>|<script>|md-heading/);
  assert.match(html, /<p>Quick check<\/p>/);
  assert.match(html, /not refundable on one\.google\.com with exceptions\./);
  assert.match(html, /<ul><li><span class="eevee-lead">Play:<\/span> <a href="#" data-external-href="https:\/\/play\.google\.com\/store">https:\/\/play\.google\.com\/store<\/a><\/li>/);
  assert.match(html, /<a href="#" data-external-href="https:\/\/reportaproblem\.apple\.com">Apple<\/a> &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('runUnifiedChatTurn forwards conditional watch fields to schedule_check_in and preserves leading proactive replies', async () => {
  const createdWatches: Record<string, unknown>[] = [];
  const baseEnv = makeStubEnv();
  const env = {
    ...baseEnv,
    TEXT_SESSIONS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.endsWith('/proactive/context')) {
            return Response.json({
              watches: [
                {
                  id: 'w-flight',
                  kind: 'flight',
                  title: 'UA123 status',
                  details: 'Watch flight UA123 for delays',
                  condition: 'flight delayed or gate changes',
                  dueAt: Date.now() + 1_800_000,
                  sourceRef: 'UA123',
                  state: 'active',
                  createdAt: Date.now() - 60_000,
                  updatedAt: Date.now() - 60_000,
                },
              ],
              recentAlerts: [
                {
                  id: 'a-alex',
                  fingerprint: 'alex-reply',
                  category: 'reply',
                  urgency: 'timely',
                  title: 'Alex replied',
                  text: 'Alex just replied on the Q4 deck thread asking if Thursday at 3pm works.',
                  status: 'sent',
                  sentAt: Date.now() - 300_000,
                  expiresAt: null,
                },
              ],
            });
          }
          if (url.endsWith('/proactive/watches') && init?.method === 'POST') {
            const payload = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
            createdWatches.push(payload);
            return Response.json({ ok: true, watch: { id: 'w-new', ...payload } });
          }
          return Response.json({ ok: true });
        },
      }),
    },
  } as unknown as Env;

  let capturedPromptText = '';
  let round = 0;
  const mockFetch: typeof fetch = async (_url, init) => {
    round += 1;
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      systemInstruction?: { parts?: Array<{ text?: string }> };
      contents?: Array<{ role?: string; parts?: Array<{ text?: string }> }>;
    };
    if (round === 1) {
      const sys = body.systemInstruction?.parts?.[0]?.text ?? '';
      const contentTexts = (body.contents ?? []).flatMap((c) => (c.parts ?? []).map((p) => p.text ?? '')).join('\n');
      capturedPromptText = `${sys}\n${contentTexts}`;
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'schedule_check_in',
                    args: {
                      title: 'Alex reply on Q4 deck',
                      details: 'Check Gmail thread with Alex',
                      condition: 'Alex replies by Thursday',
                      kind: 'reply',
                      dueAtIso: '2026-12-22T18:00:00Z',
                      repeatEveryMinutes: 60,
                      expiresAtIso: '2026-12-24T23:59:00Z',
                      resolveOnTrigger: true,
                      notifyOnExpiry: true,
                    },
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
            parts: [{ text: 'got it, i will ping you if he replies by thursday.' }],
          },
        },
      ],
    });
  };

  const result = await runUnifiedChatTurn({
    env,
    userId: 'user-1',
    apiKey: 'test-key',
    messages: [
      { role: 'model', text: 'Alex just replied on the Q4 deck thread asking if Thursday at 3pm works.' },
      { role: 'user', text: 'let me know if he replies again by thursday' },
    ],
    fetchImpl: mockFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(createdWatches.length, 1);
  assert.equal(createdWatches[0]!.condition, 'Alex replies by Thursday');
  assert.equal(createdWatches[0]!.kind, 'reply');
  assert.equal(createdWatches[0]!.repeatEveryMinutes, 60);
  assert.equal(createdWatches[0]!.resolveOnTrigger, true);
  assert.equal(createdWatches[0]!.notifyOnExpiry, true);
  assert.match(capturedPromptText, /Recent message you just sent the user/);
  assert.match(capturedPromptText, /Alex just replied on the Q4 deck thread/);
  assert.match(capturedPromptText, /UA123 status/);
});

test('runUnifiedChatTurn keeps delegate_task target=auto on cloud even when a desktop is connected', async () => {
  const { evaluateInlineDelegationRedirect, selectAdaptiveThinkingLevel } = await import('../src/chat/routing.js');
  const macRow = {
    id: 'mac-1',
    name: "Rodrigo's MacBook Pro",
    platform: 'darwin-arm64',
    capabilities: JSON.stringify(['cua', 'computer-tasks']),
    lastSeenAt: Date.now(),
  };

  // Interactive seat-map check should get medium thinking and never be redirected inline
  assert.equal(
    selectAdaptiveThinkingLevel('auto', [
      { role: 'user', text: 'check seats please are there 3 together? nothing near the screen' },
    ]),
    'medium',
  );
  assert.equal(
    selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: "isn't this task worthy?" }]),
    'medium',
  );
  const guard = evaluateInlineDelegationRedirect({
    task: 'Check the 8 pm and 10 pm live seat maps at Cinemex Manacar for 3 seats together away from the screen',
    target: 'auto',
    availableToolNames: ['web_search', 'delegate_task'],
  });
  assert.equal(guard.shouldRedirectInline, false);

  // Chat prompt must enforce immediate browser delegation & action integrity
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /live seat maps/i);
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /Action integrity/i);

  const capturedPayloads: Array<Record<string, unknown>> = [];
  const env = {
    ...makeStubEnv({
      onTaskCreate: (payload) => {
        capturedPayloads.push(payload);
        return { status: 202, body: { taskId: 'task-cloud-1', status: 'queued' } };
      },
    }),
    DB: {
      prepare: (sql: string) => {
        const isComputersQuery = /\bfrom\s+computers\b/i.test(sql);
        const all = async () => ({ results: isComputersQuery ? [macRow] : [] });
        const first = async () => null;
        const run = async () => ({ success: true, meta: {} });
        return {
          bind: () => ({ all, first, run }),
          all,
          first,
          run,
        };
      },
      batch: async () => [],
    } as unknown as D1Database,
  } as unknown as Env;

  let callCount = 0;
  const fetchImpl: typeof fetch = async () => {
    callCount++;
    if (callCount === 1) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'delegate_task',
                      args: {
                        task: 'Check the 8 pm and 10 pm seat maps at Cinemex Manacar for 3 seats together away from the screen',
                        target: 'auto',
                      },
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'on it, checking the 8 pm and 10 pm seat maps now.' }],
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const result = await runUnifiedChatTurn({
    env,
    userId: 'u1',
    apiKey: 'test-key',
    messages: [{ role: 'user', text: 'check seats please are there 3 together? nothing near the screen' }],
    fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(capturedPayloads.length, 1);
  assert.equal(capturedPayloads[0]!.target, 'cloud');
  assert.equal(capturedPayloads[0]!.computerId, undefined);
  assert.equal(result.startedTasks.length, 1);
  assert.equal(result.startedTasks[0]!.target, 'cloud');
});

test('runUnifiedChatTurn recovers when gemini-helium stream returns thought-only or empty parts on low thinking', async () => {
  const calls: Array<{ url: string; thinkingLevel?: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes(':embedContent')) {
      return new Response(JSON.stringify({ embedding: { values: [0.1, 0.2] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
    };
    calls.push({ url, thinkingLevel: body.generationConfig?.thinkingConfig?.thinkingLevel });

    if (calls.length === 1) {
      // Simulate HTTP 200 SSE stream with only a thought part and zero visible text.
      const sse = `data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'thinking...' }] }, finishReason: 'STOP' }],
      })}\n\n`;
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }

    return new Response(
      JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'yeah im here, what do you need?' }] } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const deltas: string[] = [];
  const result = await runUnifiedChatTurn({
    env: makeStubEnv(),
    userId: 'u1',
    apiKey: 'test-key',
    messages: [{ role: 'user', text: 'u good?' }],
    onTextDelta: (d) => deltas.push(d),
    fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(result.reply, 'yeah im here, what do you need?');
  assert.equal(calls.length, 2);
  assert.match(calls[0]!.url, /:streamGenerateContent\?alt=sse$/);
  assert.equal(calls[0]!.thinkingLevel, 'low');
  assert.match(calls[1]!.url, /:generateContent$/);
  assert.equal(calls[1]!.thinkingLevel, 'medium');
});

test('runUnifiedChatTurn surfaces inline SSE error objects instead of returning empty ok', async () => {
  const fetchImpl: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes(':embedContent')) {
      return new Response(JSON.stringify({ embedding: { values: [0.1, 0.2] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const sse = `data: ${JSON.stringify({ error: { code: 503, message: 'Service temporarily overloaded' } })}\n\n`;
    return new Response(sse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };

  const result = await runUnifiedChatTurn({
    env: makeStubEnv(),
    userId: 'u1',
    apiKey: 'test-key',
    messages: [{ role: 'user', text: 'u good?' }],
    onTextDelta: () => {},
    fetchImpl,
  });

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /Service temporarily overloaded/);
});

test('runUnifiedChatTurn recovers from PROHIBITED_CONTENT caused by an older image in chat history', async () => {
  const seenPayloads: Array<{ hasInlineData: boolean; turnCount: number }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes(':embedContent')) {
      return new Response(JSON.stringify({ embedding: { values: [0.1, 0.2] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      contents?: Array<{ role: string; parts: Array<{ text?: string; inlineData?: unknown }> }>;
    };
    const contents = body.contents ?? [];
    const hasInlineData = contents.some((c) => c.parts.some((p) => Boolean(p.inlineData)));
    seenPayloads.push({ hasInlineData, turnCount: contents.length });

    if (hasInlineData) {
      const sse = `data: ${JSON.stringify({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } })}\n\n`;
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }

    return new Response(
      JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'alive and here, what do you need?' }] } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const result = await runUnifiedChatTurn({
    env: makeStubEnv(),
    userId: 'u1',
    apiKey: 'test-key',
    messages: [
      {
        role: 'user',
        text: 'look at this earlier screenshot',
        attachments: [{ mimeType: 'image/png', dataBase64: 'AAAA' }],
      },
      { role: 'model', text: 'got it' },
      { role: 'user', text: 'u good?' },
    ],
    onTextDelta: () => {},
    fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(result.reply, 'alive and here, what do you need?');
  assert.equal(seenPayloads.length, 2);
  assert.equal(seenPayloads[0]!.hasInlineData, true);
  assert.equal(seenPayloads[1]!.hasInlineData, false);
  assert.equal(seenPayloads[1]!.turnCount, 3);
});
