import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { EEVEE_TEXT_SYSTEM_INSTRUCTION, EEVEE_VOICE_SYSTEM_INSTRUCTION } from '@eevee/shared';
import type { Env } from '../src/env.js';
import { authenticateBridgeRequest, mintBridgeToken, verifyBridgeTokenFormat } from '../src/imessage/bridge-auth.js';
import {
  buildChatBridgeLaunchScript,
  EEVEE_BRIDGE_DRAIN_SCRIPT,
  EEVEE_BRIDGE_JS,
  EEVEE_MCP_JS,
} from '../src/imessage/bridge-script.js';
import { COALESCE_MS, DEFAULT_CHAT_MODEL } from '../src/imessage/constants.js';
import {
  buildGeminiContents,
  resolveEdgeGeminiModel,
  runEdgeChatTurn,
  synthesizeTaskCompletionReply,
  toGeminiRestSchema,
} from '../src/imessage/edge-chat.js';
import {
  InkboxClient,
  formatPlainTextReply,
  normalizeE164,
  normalizeInkboxReaction,
  parseInkboxWebhook,
  signInkboxPayload,
  verifyInkboxSignature,
} from '../src/imessage/inkbox.js';
import {
  buildChatTurnPrompt,
  EMPTY_REPLY_FALLBACK,
  formatTaskCompletionText,
  isNoReplySentinel,
  resolveBridgeReply,
} from '../src/imessage/persona.js';

test('normalizeE164 validates and normalizes E.164 phone numbers', () => {
  assert.equal(normalizeE164('+1 (555) 123-4567'), '+15551234567');
  assert.equal(normalizeE164(' +52 55 1234 5678 '), '+525512345678');
  assert.equal(normalizeE164('5551234567'), null); // missing +
  assert.equal(normalizeE164('+123'), null); // too short
  assert.equal(normalizeE164(''), null);
});

test('verifyInkboxSignature accepts valid HMAC-SHA256 and rejects tampering or replay skew', async () => {
  const secret = 'whsec_test_secret_123';
  const requestId = 'req_abc123';
  const nowMs = 1_760_000_000_000;
  const timestamp = String(Math.floor(nowMs / 1000));
  const rawBody = JSON.stringify({ id: 'evt_1', event_type: 'imessage.received' });

  const signature = await signInkboxPayload(secret, requestId, timestamp, rawBody);
  assert.match(signature, /^sha256=[0-9a-f]{64}$/);

  const ok = await verifyInkboxSignature({ rawBody, requestId, timestamp, signature, secret, nowMs });
  assert.deepEqual(ok, { ok: true });

  const tampered = await verifyInkboxSignature({
    rawBody: `${rawBody} `,
    requestId,
    timestamp,
    signature,
    secret,
    nowMs,
  });
  assert.deepEqual(tampered, { ok: false, reason: 'invalid_signature' });

  const wrongSecret = await verifyInkboxSignature({
    rawBody,
    requestId,
    timestamp,
    signature,
    secret: 'wrong_secret',
    nowMs,
  });
  assert.deepEqual(wrongSecret, { ok: false, reason: 'invalid_signature' });

  const stale = await verifyInkboxSignature({
    rawBody,
    requestId,
    timestamp: String(Math.floor(nowMs / 1000) - 600),
    signature,
    secret,
    nowMs,
  });
  assert.deepEqual(stale, { ok: false, reason: 'timestamp_skew' });
});

test('parseInkboxWebhook parses 1:1 imessage.received and ignores groups, echoes, and other events', () => {
  const valid = parseInkboxWebhook({
    id: 'inbev_1',
    event_type: 'imessage.received',
    timestamp: '2026-12-19T16:30:00Z',
    data: {
      conversation_id: 'conv_123',
      agent_identities: [{ id: 'id_eevee' }],
      message: {
        id: 'msg_1',
        text: 'hey eevee check my deploy',
        sender_number: '+1 555-000-1111',
        remote_number: '+15550001111',
        is_group: false,
        media_urls: [],
      },
    },
  });
  assert.equal(valid.kind, 'message');
  if (valid.kind === 'message') {
    assert.equal(valid.message.eventId, 'inbev_1');
    assert.equal(valid.message.identityId, 'id_eevee');
    assert.equal(valid.message.conversationId, 'conv_123');
    assert.equal(valid.message.senderNumber, '+15550001111');
    assert.equal(valid.message.text, 'hey eevee check my deploy');
  }

  assert.deepEqual(
    parseInkboxWebhook({
      id: 'inbev_2',
      event_type: 'imessage.received',
      data: {
        conversation_id: 'conv_group',
        message: { id: 'm2', text: 'hi', sender_number: '+15550001111', is_group: true },
      },
    }),
    { kind: 'ignored', reason: 'group_chat_ignored' },
  );

  assert.deepEqual(
    parseInkboxWebhook({
      id: 'inbev_3',
      event_type: 'imessage.received',
      data: {
        conversation_id: 'conv_123',
        message: { id: 'm3', text: 'echo', sender_number: '+15550001111', from_me: true },
      },
    }),
    { kind: 'ignored', reason: 'outbound_echo' },
  );

  assert.deepEqual(
    parseInkboxWebhook({ id: 'inbev_4', event_type: 'imessage.reaction', data: {} }),
    { kind: 'ignored', reason: 'unsupported_event:imessage.reaction' },
  );

  // Live Inkbox payload shape: conversation_id and content live on data.message
  const liveShape = parseInkboxWebhook({
    id: 'inbev_live',
    event_type: 'imessage.received',
    timestamp: '2026-12-19T23:13:44Z',
    data: {
      agent_identities: [{ id: 'ea417e54-5d91-4e0a-a6b0-ca54f74592d2' }],
      contacts: [],
      message: {
        id: 'msg_live',
        conversation_id: 'conv_live_99',
        content: 'test',
        direction: 'inbound',
        sender_number: '+525567067414',
        remote_number: '+525567067414',
        is_group: false,
        media: [],
      },
    },
  });
  assert.equal(liveShape.kind, 'message');
  if (liveShape.kind === 'message') {
    assert.equal(liveShape.message.conversationId, 'conv_live_99');
    assert.equal(liveShape.message.text, 'test');
    assert.equal(liveShape.message.senderNumber, '+525567067414');
  }
});

test('formatPlainTextReply strips markdown clutter cleanly for iMessage', () => {
  const input = '## Deploy status\n**All green** on [eevee.work](https://eevee.work).\n```sh\npnpm test\n```';
  const out = formatPlainTextReply(input);
  assert.equal(out, 'Deploy status\nAll green on eevee.work (https://eevee.work).\npnpm test');
});

test('bridge auth tokens mint, verify, and reject tampering or wrong secret', async () => {
  const secret = 'test-kek-secret';
  const token = await mintBridgeToken(secret, 'user_42', 3);
  assert.deepEqual(await verifyBridgeTokenFormat(secret, token), { userId: 'user_42', epoch: 3 });
  assert.equal(await verifyBridgeTokenFormat('other-secret', token), null);
  assert.equal(await verifyBridgeTokenFormat(secret, `${token.slice(0, -1)}0`), null);
  assert.equal(await verifyBridgeTokenFormat(secret, 'invalid.token'), null);
});

test('persona and task completion formatting preserve chat/task separation and zero disclosure', () => {
  const prompt = buildChatTurnPrompt({
    userText: 'check my deploy',
    memoryContext: '[preference] prefers short replies',
    activeTasksSummary: '- [running] build release (task_1)',
    recentHistory: [
      { role: 'user', text: 'check my email' },
      { role: 'model', text: 'you got one from UP' },
    ],
  });
  assert.match(prompt, /delegate_task/);
  assert.match(prompt, /search_memory/);
  assert.match(prompt, /prefers short replies/);
  assert.match(prompt, /build release \(task_1\)/);
  assert.match(prompt, /Recent conversation:/);
  assert.match(prompt, /User: check my email/);
  assert.match(prompt, /Eevee: you got one from UP/);
  assert.doesNotMatch(prompt, /Currently running background tasks:/);

  // Zero disclosure: never leak done:, task failed, task description, or internal error strings.
  assert.equal(
    formatTaskCompletionText({ description: 'Search chow mein email', status: 'completed', stdout: 'deploy green on eevee.work' }),
    'deploy green on eevee.work',
  );
  const emptyCompleted = formatTaskCompletionText({
    description: 'Search chow mein email for Universidad Panamericana',
    status: 'completed',
    stdout: '',
  });
  assert.doesNotMatch(emptyCompleted, /done:|chow mein|Universidad|task/i);

  const failedText = formatTaskCompletionText({
    description: 'Search chow mein email',
    status: 'failed',
    error: 'exit code 137 timeout',
  });
  assert.doesNotMatch(failedText, /task failed|chow mein|137|timeout|task/i);
});

test('shared voice and text instructions enforce direct MCP calls and zero task disclosure', () => {
  assert.match(EEVEE_TEXT_SYSTEM_INSTRUCTION, /Direct tools first/i);
  assert.match(EEVEE_TEXT_SYSTEM_INSTRUCTION, /Zero disclosure/i);
  assert.match(EEVEE_TEXT_SYSTEM_INSTRUCTION, /NEVER delegate email checks/i);
  assert.match(EEVEE_VOICE_SYSTEM_INSTRUCTION, /NEVER delegate connected MCP lookups/i);
  assert.match(EEVEE_VOICE_SYSTEM_INSTRUCTION, /Never mention background tasks/i);
  assert.doesNotMatch(EEVEE_BRIDGE_JS, /ask me to run it as a background task/i);
});

test('edge-chat helpers normalize models, schemas, and alternating conversation contents', () => {
  assert.deepEqual(resolveEdgeGeminiModel('gemini-helium-low'), { model: 'gemini-helium', thinkingLevel: 'low' });
  assert.deepEqual(resolveEdgeGeminiModel('gemini-helium-high'), { model: 'gemini-helium', thinkingLevel: 'high' });
  assert.deepEqual(resolveEdgeGeminiModel('gemini-2.5-flash'), { model: 'gemini-2.5-flash' });
  assert.deepEqual(resolveEdgeGeminiModel(null), { model: 'gemini-helium', thinkingLevel: 'medium' });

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

  // Leading orphan model turn trimmed; consecutive same-role turns merged; messageId annotated.
  const contents = buildGeminiContents(
    [
      { role: 'model', text: 'stale orphan' },
      { role: 'user', text: 'hi' },
      { role: 'user', text: 'check my email' },
      { role: 'model', text: 'found 2 threads' },
    ],
    '?',
    { messageId: 'msg_42' },
  );
  assert.equal(contents.length, 3);
  assert.equal(contents[0]?.role, 'user');
  assert.equal(contents[0]?.parts[0]?.text, 'hi\ncheck my email');
  assert.equal(contents[1]?.role, 'model');
  assert.equal(contents[1]?.parts[0]?.text, 'found 2 threads');
  assert.equal(contents[2]?.role, 'user');
  assert.equal(contents[2]?.parts[0]?.text, '[messageId: msg_42] ?');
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
    systemInstruction: EEVEE_TEXT_SYSTEM_INSTRUCTION,
    contents: buildGeminiContents(
      [{ role: 'user', text: 'remember my chow mein email' }],
      'what did the UP contract end up with?',
    ),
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

test('runEdgeChatTurn supports tapback reaction + [NO_REPLY] suppression', async () => {
  let step = 0;
  const mockFetch = (async () => {
    step += 1;
    if (step === 1) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { name: 'react_message', args: { messageId: 'm1', reaction: 'like' } } }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: '[NO_REPLY]' }] } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  let reacted = false;
  const res = await runEdgeChatTurn({
    apiKey: 'k',
    model: 'gemini-2.5-flash',
    systemInstruction: 'sys',
    contents: buildGeminiContents([], 'thanks!', { messageId: 'm1' }),
    functionDeclarations: [
      { name: 'react_message', description: 'React', parameters: { type: 'object', properties: {} } },
    ],
    executeTool: async (name) => {
      if (name === 'react_message') reacted = true;
      return { ok: true };
    },
    fetchImpl: mockFetch,
  });

  assert.equal(reacted, true);
  assert.equal(res.ok, true);
  assert.equal(res.suppressed, true);
});

test('synthesizeTaskCompletionReply produces natural updates and falls back safely without disclosure', async () => {
  const okFetch = (async () =>
    new Response(
      JSON.stringify({
        candidates: [
          { content: { role: 'model', parts: [{ text: 'The UP contract wrapped up at $50k, signed Friday.' }] } },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch;

  const synthesized = await synthesizeTaskCompletionReply({
    apiKey: 'k',
    recentHistory: [{ role: 'user', text: 'what happened with UP?' }],
    description: 'Search chow mein email for Universidad Panamericana',
    status: 'completed',
    stdout: 'Summary: UP contract signed Friday at $50k',
    fetchImpl: okFetch,
  });
  assert.equal(synthesized, 'The UP contract wrapped up at $50k, signed Friday.');

  const failingFetch = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
  const fallback = await synthesizeTaskCompletionReply({
    apiKey: 'k',
    description: 'Search chow mein email for Universidad Panamericana',
    status: 'failed',
    error: 'exit code 1',
    fetchImpl: failingFetch,
  });
  assert.doesNotMatch(fallback, /task|done:|chow mein|Universidad|exit code/i);
});

test('in-box bridge script includes WebSocket push, HTTP fallback, orphan-process hardening, and MCP wiring', () => {
  // Valid CommonJS syntax (strip shebang before compiling)
  assert.doesNotThrow(() => new vm.Script(EEVEE_BRIDGE_JS.replace(/^#!.*\n/, '')));
  assert.doesNotThrow(() => new vm.Script(EEVEE_MCP_JS.replace(/^#!.*\n/, '')));
  // Real-time WebSocket push + reconnect backoff + ping + reply_ack + HTTP poll fallback
  assert.match(EEVEE_BRIDGE_JS, /\/v1\/imessage\/bridge\/ws\?token=/);
  assert.match(EEVEE_BRIDGE_JS, /globalThis\.WebSocket/);
  assert.match(EEVEE_BRIDGE_JS, /type: 'ping'/);
  assert.match(EEVEE_BRIDGE_JS, /type: 'reply'/);
  assert.match(EEVEE_BRIDGE_JS, /msg\.type === 'reply_ack'/);
  assert.match(EEVEE_BRIDGE_JS, /msg\.type === 'drain'/);
  assert.match(EEVEE_BRIDGE_JS, /msg\.type === 'turn'/);
  assert.match(EEVEE_BRIDGE_JS, /\/v1\/imessage\/bridge\/poll/);
  assert.match(EEVEE_BRIDGE_JS, /\/v1\/imessage\/bridge\/reply/);
  // Single-instance lockfile + /proc/<pid>/cmdline check
  assert.match(EEVEE_BRIDGE_JS, /eevee-chat-bridge\.pid/);
  assert.match(EEVEE_BRIDGE_JS, /\/proc\/' \+ pid \+ '\/cmdline/);
  // Headless agy flags, empty-output detection, and single automatic retry
  assert.match(EEVEE_BRIDGE_JS, /--dangerously-skip-permissions/);
  assert.match(EEVEE_BRIDGE_JS, /empty response from agy/);
  assert.match(EEVEE_BRIDGE_JS, /result\.emptyOutput/);
  // Isolated process group kill + 12m idle self-exit watchdog + signal traps
  assert.match(EEVEE_BRIDGE_JS, /detached: true/);
  assert.match(EEVEE_BRIDGE_JS, /process\.kill\(-child\.pid, signal\)/);
  assert.match(EEVEE_BRIDGE_JS, /SELF_EXIT_IDLE_MS = 12 \* 60_000/);
  assert.match(EEVEE_BRIDGE_JS, /process\.on\('SIGTERM'/);
  // MCP server exposes shared memory, reactions, + task delegation tools
  assert.match(EEVEE_MCP_JS, /search_memory/);
  assert.match(EEVEE_MCP_JS, /save_memory/);
  assert.match(EEVEE_MCP_JS, /react_message/);
  assert.match(EEVEE_MCP_JS, /delegate_task/);
  assert.match(EEVEE_MCP_JS, /request_confirmation/);
  // Launch & drain scripts
  const launch = buildChatBridgeLaunchScript({
    serverUrl: 'https://eevee.work',
    bridgeToken: 'imsg_v1.u1.1.0000',
    model: 'gemini-4-neon-medium',
  });
  assert.match(launch, /eevee-bridge\.cjs/);
  assert.match(launch, /eevee-mcp\.cjs/);
  assert.match(launch, /mcp_config\.json/);
  assert.match(launch, /bridge-token/);
  assert.match(EEVEE_BRIDGE_DRAIN_SCRIPT, /kill -TERM/);
});

test('TextSession latency defaults use 800ms coalescing and helium-medium chat model', () => {
  assert.equal(COALESCE_MS, 800);
  assert.equal(DEFAULT_CHAT_MODEL, 'gemini-helium-medium');
});

test('authenticateBridgeRequest accepts Bearer header or WebSocket ?token query param and enforces epoch', async () => {
  const secret = 'test-ws-secret';
  const token = await mintBridgeToken(secret, 'user_ws', 2);
  const fakeEnv = {
    SECRETS_KEK: secret,
    DB: {
      prepare: () => ({
        bind: (userId: string) => ({
          first: async () => (userId === 'user_ws' ? { enabled: 1, bridgeEpoch: 2 } : null),
        }),
      }),
    },
  } as unknown as Env;

  assert.deepEqual(await authenticateBridgeRequest(fakeEnv, `Bearer ${token}`), { userId: 'user_ws', epoch: 2 });
  assert.deepEqual(await authenticateBridgeRequest(fakeEnv, undefined, token), { userId: 'user_ws', epoch: 2 });
  assert.equal(await authenticateBridgeRequest(fakeEnv, undefined, `${token}x`), null);
  assert.equal(await authenticateBridgeRequest(fakeEnv, undefined, undefined), null);

  const staleToken = await mintBridgeToken(secret, 'user_ws', 1);
  assert.equal(await authenticateBridgeRequest(fakeEnv, undefined, staleToken), null);
});

test('iMessage reactions normalize tapbacks, send Inkbox POST /reactions with Idempotency-Key, and support [NO_REPLY]', async () => {
  assert.equal(normalizeInkboxReaction('love'), 'love');
  assert.equal(normalizeInkboxReaction('❤️'), 'love');
  assert.equal(normalizeInkboxReaction('👍'), 'like');
  assert.equal(normalizeInkboxReaction('haha'), 'laugh');
  assert.equal(normalizeInkboxReaction('‼️'), 'emphasize');
  assert.equal(normalizeInkboxReaction('?'), 'question');
  assert.equal(normalizeInkboxReaction('unknown_emoji'), null);

  assert.equal(isNoReplySentinel('[NO_REPLY]'), true);
  assert.equal(isNoReplySentinel('  NO_REPLY  '), true);
  assert.equal(isNoReplySentinel(''), false);
  assert.equal(isNoReplySentinel('   '), false);
  assert.equal(isNoReplySentinel('on it'), false);

  // Never ghost the user: only suppress [NO_REPLY] when a tapback reaction was actually sent for this turn.
  assert.deepEqual(
    resolveBridgeReply({ ok: true, reply: '[NO_REPLY]', reactedForTurn: true }),
    { replyText: '', suppressed: true, fallbackReason: null },
  );
  assert.deepEqual(
    resolveBridgeReply({ ok: true, reply: '[NO_REPLY]', reactedForTurn: false }),
    { replyText: EMPTY_REPLY_FALLBACK, suppressed: false, fallbackReason: 'unreacted_no_reply' },
  );
  assert.deepEqual(
    resolveBridgeReply({ ok: true, reply: '', reactedForTurn: false }),
    { replyText: EMPTY_REPLY_FALLBACK, suppressed: false, fallbackReason: 'empty_output' },
  );
  assert.deepEqual(
    resolveBridgeReply({ ok: true, reply: '', reactedForTurn: true }),
    { replyText: EMPTY_REPLY_FALLBACK, suppressed: false, fallbackReason: 'empty_output' },
  );
  assert.deepEqual(
    resolveBridgeReply({ ok: false, reply: '', error: 'empty response from agy', reactedForTurn: false }),
    { replyText: EMPTY_REPLY_FALLBACK, suppressed: false, fallbackReason: 'empty_output' },
  );
  assert.deepEqual(
    resolveBridgeReply({ ok: false, reply: '', error: 'mcp auth expired', reactedForTurn: false }),
    { replyText: 'hit an error: mcp auth expired', suppressed: false, fallbackReason: 'error' },
  );
  assert.deepEqual(
    resolveBridgeReply({ ok: true, reply: 'contract settled at $50k', reactedForTurn: false }),
    { replyText: 'contract settled at $50k', suppressed: false, fallbackReason: null },
  );

  const prompt = buildChatTurnPrompt({
    userText: 'sounds good thanks',
    messageId: 'msg_react_1',
    ambientContext: 'Approximate user location: Mexico City, CMX, MX.',
  });
  assert.match(prompt, /messageId: msg_react_1/);
  assert.match(prompt, /react_message/);
  assert.match(prompt, /Mexico City/);

  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ id: 'react_99' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  try {
    const client = new InkboxClient('key_123', 'id_eevee', 'https://api.inkbox.ai');
    const res = await client.sendReaction('msg_react_1', 'like');
    assert.deepEqual(res, { reactionId: 'react_99' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'https://api.inkbox.ai/api/v1/imessage/reactions?agent_identity_id=id_eevee');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    assert.equal(headers['x-api-key'], 'key_123');
    assert.equal(headers['Idempotency-Key'], 'react-msg_react_1-like');
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
      message_id: 'msg_react_1',
      reaction: 'like',
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});
