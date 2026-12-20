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
