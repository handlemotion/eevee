import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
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

test('persona and task completion formatting preserve chat/task separation and conciseness', () => {
  const prompt = buildChatTurnPrompt({
    userText: 'check my deploy',
    memoryContext: '[preference] prefers short replies',
    activeTasksSummary: '- [running] build release (task_1)',
  });
  assert.match(prompt, /delegate_task/);
  assert.match(prompt, /search_memory/);
  assert.match(prompt, /prefers short replies/);
  assert.match(prompt, /build release \(task_1\)/);

  assert.equal(
    formatTaskCompletionText({ description: 'check deploy', status: 'completed', stdout: 'deploy green on eevee.work' }),
    'deploy green on eevee.work',
  );
  assert.equal(
    formatTaskCompletionText({ description: 'check deploy', status: 'failed', error: 'timeout' }),
    'task failed (check deploy): timeout',
  );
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

test('TextSession latency defaults use 800ms coalescing and fast helium-low chat model', () => {
  assert.equal(COALESCE_MS, 800);
  assert.equal(DEFAULT_CHAT_MODEL, 'gemini-helium-low');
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
