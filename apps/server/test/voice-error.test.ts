import assert from 'node:assert/strict';
import { test } from 'node:test';
import { voiceErrorReason } from '../src/client/lib/voice-error.js';
import type { Env } from '../src/env.js';
import { createCloudLiveInteraction } from '../src/live/interactions.js';

function makeStubEnv(): Env {
  const results = {
    all: async () => ({ results: [] }),
    first: async () => null,
    run: async () => ({ success: true, meta: {} }),
  };
  return {
    DB: { prepare: () => ({ ...results, bind: () => results }), batch: async () => [] },
    OPENAI_API_KEY: 'sk-test-openai',
  } as unknown as Env;
}

const createWith = (response: Response) =>
  createCloudLiveInteraction(makeStubEnv(), 'user-1', {
    model: 'gpt-live-1.2',
    sdpOffer: 'v=0\r\n',
    fetchImpl: async () => response,
  });

test('voiceErrorReason drops the IPC and backend wrappers from desktop call errors', () => {
  assert.equal(
    voiceErrorReason(
      "Error invoking remote method 'granola:create-live-session': Error: Backend /v1/live/interactions failed (500): Could not create OpenAI GPT-Live session (429): Quota exceeded",
    ),
    'Could not create OpenAI GPT-Live session (429): Quota exceeded',
  );
  assert.equal(voiceErrorReason('Could not open the microphone: denied.'), 'Could not open the microphone: denied.');
});

test('a rejected voice session reports the provider message instead of its JSON body', async () => {
  await assert.rejects(
    createWith(Response.json({ error: { message: 'Quota exceeded', type: 'insufficient_quota' } }, { status: 429 })),
    { message: 'Could not create OpenAI GPT-Live session (429): Quota exceeded' },
  );
  await assert.rejects(createWith(new Response('upstream\n down', { status: 502 })), {
    message: 'Could not create OpenAI GPT-Live session (502): upstream down',
  });
});
