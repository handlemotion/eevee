import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_LIVE_TOOLS,
  LIVE_INTERACTIONS_API_BASE,
  buildEffectiveSystemInstruction,
  createLiveInteraction,
  revokeInteractionToken,
  validateGeminiApiKey,
} from '../src/live/interactions.js';
import { connectOpenAiLive } from '../src/session/openai-realtime.js';

const NOW = 1_750_000_000_000;

test('createLiveInteraction creates a gemini-live-duplex-1 interaction and mints an ephemeral auth_token without leaking the API key', async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

  const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = String(url);
    calls.push({ url: urlStr, init });
    if (urlStr.endsWith('/interactions')) {
      return new Response(JSON.stringify({ id: 'int_duplex_42' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (urlStr.endsWith('/interactions/int_duplex_42/auth_tokens')) {
      return new Response(
        JSON.stringify({
          auth_token: 'auth_tokens/abcdef0123456789',
          expires_at: new Date(NOW + 900_000).toISOString(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected URL: ${urlStr}`);
  }) as unknown as typeof fetch;

  const grant = await createLiveInteraction({
    apiKey: 'AIzaSySuperSecretKeyNeverLeak',
    model: 'gemini-live-duplex-1',
    voice: 'Fola',
    timeZone: 'America/Mexico_City',
    thinkingLevel: 'low',
    systemInstruction: 'Be concise.',
    memoryContext: 'User prefers espresso.',
    fetchImpl: fakeFetch,
    now: NOW,
  });

  assert.equal(calls.length, 2);

  // Step 1: POST /v1beta/interactions
  const [createCall, tokenCall] = calls;
  assert.equal(createCall?.url, `${LIVE_INTERACTIONS_API_BASE}/interactions`);
  assert.equal(createCall?.init?.method, 'POST');
  const createHeaders = (createCall?.init?.headers ?? {}) as Record<string, string>;
  assert.equal(createHeaders['x-goog-api-key'], 'AIzaSySuperSecretKeyNeverLeak');
  assert.ok(!createCall?.url.includes('AIzaSySuperSecretKeyNeverLeak'));

  const createBody = JSON.parse(String(createCall?.init?.body)) as Record<string, unknown>;
  assert.equal(createBody.model, 'gemini-live-duplex-1');
  assert.equal(createBody.store, false);
  assert.equal(createBody.input, 'User prefers espresso.');
  assert.equal(createBody.input_mode, 'silent');
  assert.match(String(createBody.system_instruction), /Be concise\./);
  assert.match(String(createBody.system_instruction), /end_call/);
  assert.match(String(createBody.system_instruction), /Current local time:/);
  assert.match(String(createBody.system_instruction), /America\/Mexico_City/);
  assert.match(String(createBody.system_instruction), /stay completely silent/i);
  assert.ok(
    Array.isArray(createBody.tools) &&
      createBody.tools.some((t) => (t as { type?: string }).type === 'google_search') &&
      createBody.tools.some((t) => (t as { type?: string; name?: string }).type === 'function' && (t as { name?: string }).name === 'end_call'),
    'default tools include both google_search and end_call',
  );
  assert.deepEqual(createBody.generation_config, {
    thinking_level: 'low',
    speech_config: [{ voice: 'Fola', language: 'en-US' }],
  });

  // Step 2: POST /v1beta/interactions/{id}/auth_tokens
  assert.equal(tokenCall?.url, `${LIVE_INTERACTIONS_API_BASE}/interactions/int_duplex_42/auth_tokens`);
  const tokenHeaders = (tokenCall?.init?.headers ?? {}) as Record<string, string>;
  assert.equal(tokenHeaders['x-goog-api-key'], 'AIzaSySuperSecretKeyNeverLeak');

  // Grant returned to renderer must contain ONLY ephemeral token, never the master API key.
  assert.equal(grant.interactionId, 'int_duplex_42');
  assert.equal(grant.authToken, 'auth_tokens/abcdef0123456789');
  assert.ok(!JSON.stringify(grant).includes('AIzaSySuperSecretKeyNeverLeak'));
});

test('validateGeminiApiKey returns valid on 200 and a clean error message on 400/401', async () => {
  const okFetch = (async () => new Response('{"models":[]}', { status: 200 })) as unknown as typeof fetch;
  assert.deepEqual(await validateGeminiApiKey('AIzaSyValidKey', okFetch), { valid: true });

  const badFetch = (async () =>
    new Response(JSON.stringify({ error: { message: 'API key not valid.' } }), { status: 400 })) as unknown as typeof fetch;
  const bad = await validateGeminiApiKey('AIzaSyBadKey', badFetch);
  assert.equal(bad.valid, false);
  assert.match(bad.error ?? '', /API key not valid/);
});

test('revokeInteractionToken strips auth_tokens/ prefix and calls DELETE', async () => {
  let deletedUrl = '';
  let deletedMethod = '';
  const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    deletedUrl = String(url);
    deletedMethod = init?.method ?? '';
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

  await revokeInteractionToken('AIzaSyKey', 'int_99', 'auth_tokens/deadbeef', fakeFetch);
  assert.equal(deletedMethod, 'DELETE');
  assert.equal(deletedUrl, `${LIVE_INTERACTIONS_API_BASE}/interactions/int_99/auth_tokens/deadbeef`);
});

test('buildEffectiveSystemInstruction upgrades legacy saved prompts with end_call capability and zero-filler rules', () => {
  const legacyPrompt =
    'You are Granola. When the conversation is finished, say a brief goodbye and call end_call so the call closes cleanly.';
  const effective = buildEffectiveSystemInstruction(legacyPrompt, DEFAULT_LIVE_TOOLS);
  assert.match(effective, /does not close the call/i);
  assert.match(effective, /never claim you cannot end/i);
  assert.match(effective, /MUST call the end_call tool/i);
  assert.match(effective, /colgar/i);
  assert.match(effective, /stay completely silent/i);
});

test('connectOpenAiLive exchanges WebRTC SDP via /v1/live/sessions and translates GPT-Live oai-events', async () => {
  const sentMessages: Array<Record<string, unknown>> = [];
  let remoteSdp = '';
  let dcHandlers: {
    onmessage?: (ev: { data: string }) => void;
    onclose?: () => void;
  } = {};

  const fakeDc = {
    readyState: 'open',
    send(raw: string) {
      sentMessages.push(JSON.parse(raw) as Record<string, unknown>);
    },
    close() {
      this.readyState = 'closed';
      dcHandlers.onclose?.();
    },
    set onmessage(fn: ((ev: { data: string }) => void) | undefined) {
      dcHandlers.onmessage = fn;
    },
    get onmessage() {
      return dcHandlers.onmessage;
    },
    set onclose(fn: (() => void) | undefined) {
      dcHandlers.onclose = fn;
    },
    get onclose() {
      return dcHandlers.onclose;
    },
  };

  const fakePc = {
    iceGatheringState: 'complete',
    localDescription: { sdp: 'v=0\r\ns=client-offer\r\n' },
    ontrack: null as unknown,
    addTrack() {},
    addEventListener() {},
    removeEventListener() {},
    createDataChannel(label: string) {
      assert.equal(label, 'oai-events');
      return fakeDc;
    },
    async createOffer() {
      return { type: 'offer', sdp: 'v=0\r\ns=client-offer\r\n' };
    },
    async setLocalDescription(desc: { sdp?: string }) {
      this.localDescription = { sdp: desc.sdp ?? '' };
    },
    async setRemoteDescription(desc: { type: string; sdp: string }) {
      assert.equal(desc.type, 'answer');
      remoteSdp = desc.sdp;
    },
    close() {},
  };

  let exchangedOffer = '';
  const logs: string[] = [];
  const { grant, connection } = await connectOpenAiLive({
    mediaStream: {
      getTracks: () => [],
      getAudioTracks: () => [],
    } as unknown as MediaStream,
    audioElement: { srcObject: null },
    createPeerConnection: () => fakePc as unknown as RTCPeerConnection,
    transcriptFlushMs: 20,
    onLog: (msg) => logs.push(msg),
    exchangeSdp: async (sdpOffer) => {
      exchangedOffer = sdpOffer;
      return {
        provider: 'openai',
        protocol: 'openai-live',
        interactionId: 'live_test_1',
        authToken: '',
        sdpAnswer: 'v=0\r\ns=openai-answer\r\n',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        model: 'gpt-live-1.2',
        voice: 'marin',
        thinkingLevel: 'low',
      };
    },
  });

  assert.equal(exchangedOffer, 'v=0\r\ns=client-offer\r\n');
  assert.equal(remoteSdp, 'v=0\r\ns=openai-answer\r\n');
  assert.equal(grant.interactionId, 'live_test_1');

  const received: Array<Record<string, unknown>> = [];
  const collectDone = (async () => {
    for await (const ev of connection.receive()) {
      received.push(ev as Record<string, unknown>);
    }
  })();

  dcHandlers.onmessage?.({ data: JSON.stringify({ type: 'session.started', session: { id: 'live_test_1' } }) });
  dcHandlers.onmessage?.({ data: JSON.stringify({ type: 'session.input_transcript.delta', delta: 'Hey Eevee' }) });
  dcHandlers.onmessage?.({ data: JSON.stringify({ type: 'session.output_transcript.delta', delta: 'Hey!' }) });
  // Non-fatal responses_validation_failed should NOT emit an error event that kills the call.
  dcHandlers.onmessage?.({
    data: JSON.stringify({
      type: 'error',
      error: { code: 'responses_validation_failed', message: 'non-fatal warning' },
    }),
  });
  dcHandlers.onmessage?.({
    data: JSON.stringify({
      type: 'response.event',
      delegation_id: 'del_1',
      event: {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          call_id: 'call_end_1',
          name: 'end_call',
          arguments: '{"reason":"user_goodbye"}',
        },
      },
    }),
  });

  // Normal tool results trigger response.create so GPT-Live can speak the tool result.
  await connection.send({
    event_type: 'function_result',
    call_id: 'call_timer_1',
    name: 'set_timer',
    result: { ok: true },
  } as never);

  assert.equal(sentMessages[0]?.type, 'response.item.create');
  assert.equal(sentMessages[1]?.type, 'response.create');

  // end_call must NOT emit response.create (which would trigger an extra billed backend turn right at hangup).
  await connection.send({
    event_type: 'function_result',
    call_id: 'call_end_1',
    name: 'end_call',
    result: { ended: true },
  } as never);

  assert.equal(sentMessages[2]?.type, 'response.item.create');
  assert.equal(sentMessages.length, 3);

  // Graceful close sends session.close and closes cleanly when session.closed arrives.
  const completePromise = connection.complete();
  assert.equal(sentMessages[3]?.type, 'session.close');
  dcHandlers.onmessage?.({ data: JSON.stringify({ type: 'session.closed', reason: 'close_requested' }) });
  await completePromise;
  await collectDone;

  assert.equal(received.some((e) => e.event_type === 'interaction.connected'), true);
  assert.equal(received.some((e) => e.event_type === 'output.transcript.delta' && e.source === 'user' && e.delta === 'Hey Eevee'), true);
  assert.equal(received.some((e) => e.event_type === 'output.transcript.delta' && e.source === 'model' && e.delta === 'Hey!'), true);
  assert.equal(received.some((e) => e.event_type === 'function_call' && e.name === 'end_call' && e.call_id === 'call_end_1'), true);
  assert.equal(received.some((e) => e.event_type === 'error'), false);
  assert.equal(logs.some((line) => line.includes('responses_validation_failed') && line.includes('non-fatal warning')), true);
});
