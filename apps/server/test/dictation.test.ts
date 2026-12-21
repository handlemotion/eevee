import assert from 'node:assert/strict';
import test from 'node:test';
import { DICTATION_MODEL, dictationLanguages, type DictationGrant } from '@eevee/shared';
import { DictationError, mintDictationGrant } from '../src/dictation.js';
import type { Env } from '../src/env.js';
import { levelOf, pcmBase64, pcmChunker } from '../src/client/lib/dictation/pcm.js';
import {
  composeDictation,
  startDictation,
  type DictationEvents,
  type DictationOutcome,
  type DictationStream,
  type Microphone,
} from '../src/client/lib/dictation/session.js';

function fakeEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: {} as D1Database,
    TASKS: {} as DurableObjectNamespace,
    CONFIRMATIONS: {} as DurableObjectNamespace,
    TEXT_SESSIONS: {} as DurableObjectNamespace,
    ...overrides,
  };
}

test('dictationLanguages maps browser locales to up to 3 Gemini Transcribe Live 1 hints', () => {
  assert.deepEqual(dictationLanguages(['en-US', 'es-MX', 'zh-CN', 'fr-FR']), [
    'en-US',
    'es-419',
    'cmn-Hans-CN',
  ]);
  assert.deepEqual(dictationLanguages(['es', 'es-ES', 'zh-TW', 'invalid!!']), ['es-ES']);
});

test('mintDictationGrant mints ephemeral token locked to gemini-transcribe-live-1', async () => {
  let seenUrl = '';
  let seenKey = '';
  let seenBody: Record<string, unknown> = {};

  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seenUrl = String(url);
    seenKey = (init?.headers as Record<string, string>)['x-goog-api-key'] ?? '';
    seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(JSON.stringify({ name: 'auth_tokens/ephemeral-123' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const grant = await mintDictationGrant(fakeEnv({ GEMINI_API_KEY: 'server-key' }), {
    userKey: 'user-key',
    languages: ['en-US', 'pt-BR'],
    now: 1_700_000_000_000,
    fetchImpl: fakeFetch,
  });

  assert.equal(seenUrl, 'https://generativelanguage.googleapis.com/v1beta/auth_tokens');
  assert.equal(seenKey, 'user-key');
  assert.equal(grant.token, 'auth_tokens/ephemeral-123');
  assert.equal(grant.model, DICTATION_MODEL);
  assert.deepEqual(grant.languages, ['en-US', 'pt-BR']);
  const setup = seenBody.bidiGenerateContentSetup as {
    model: string;
    generationConfig: { responseModalities: string[] };
    inputAudioTranscription: { languageCodes?: string[] };
  };
  assert.equal(setup.model, `models/${DICTATION_MODEL}`);
  assert.deepEqual(setup.generationConfig.responseModalities, ['TEXT']);
  assert.deepEqual(setup.inputAudioTranscription.languageCodes, ['en-US', 'pt-BR']);
});

test('mintDictationGrant throws no_key when neither user nor server key is configured', async () => {
  await assert.rejects(
    () => mintDictationGrant(fakeEnv()),
    (err: unknown) => err instanceof DictationError && err.code === 'no_key' && err.status === 503,
  );
});

test('pcmChunker downsamples 48 kHz to 16 kHz Int16 chunks and encodes base64', () => {
  const chunks: Int16Array[] = [];
  const chunker = pcmChunker(48_000, (pcm) => chunks.push(pcm), 4);
  chunker.push(new Float32Array([0.5, 0.5, 0.5, -0.5, -0.5, -0.5, 0, 0, 0, 1, 1, 1]));
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]!.length, 4);
  assert.ok(chunks[0]![0]! > 16000);
  assert.ok(chunks[0]![1]! < -16000);
  assert.equal(chunks[0]![2], 0);
  assert.equal(chunks[0]![3], 32767);
  assert.ok(pcmBase64(chunks[0]!).length > 0);
  assert.equal(levelOf(new Float32Array(128)), 0);
  assert.ok(levelOf(new Float32Array(128).fill(0.25)) > 0.5);
});

test('composeDictation inserts spoken words at caret with clean spacing', () => {
  assert.deepEqual(composeDictation('Hello', ['world'], '!'), { text: 'Hello world!', caret: 11 });
  assert.deepEqual(composeDictation('Hello', ['there', 'friend'], 'how are you'), {
    text: 'Hello there friend how are you',
    caret: 18,
  });
  assert.deepEqual(composeDictation('Keep', [''], 'this'), { text: 'Keepthis', caret: 4 });
});

test('startDictation streams interim/final transcript and accepts or cancels cleanly', async () => {
  const grant: DictationGrant = {
    provider: 'google',
    model: DICTATION_MODEL,
    token: 'auth_tokens/test',
    apiVersion: 'v1beta',
    startBy: Date.now() + 60_000,
    expiresAt: Date.now() + 600_000,
    languages: ['en-US'],
  };

  let events: DictationEvents | undefined;
  let finished = false;
  let closed = false;
  let micStopped = false;
  const sent: Int16Array[] = [];
  const texts: string[] = [];

  const mic: Microphone = {
    async start(onAudio) {
      onAudio(new Int16Array([1, 2, 3]));
    },
    level: () => 0.42,
    stop() {
      micStopped = true;
    },
  };

  const outcome = await new Promise<DictationOutcome>((resolve) => {
    const controls = startDictation({
      before: 'Hey',
      after: '',
      microphone: mic,
      grant: async () => grant,
      transport: () => ({
        async open(_g, on): Promise<DictationStream> {
          events = on;
          return {
            send: (pcm) => sent.push(pcm),
            finish: () => {
              finished = true;
              on.final('turn on the lights');
              on.closed('lost');
            },
            close: () => {
              closed = true;
            },
          };
        },
      }),
      onText: (t) => texts.push(t),
      onListening: () => {
        assert.equal(controls.level(), 0.42);
        events?.interim('turn on');
        controls.accept();
      },
      onEnd: resolve,
    });
  });

  assert.equal(sent.length, 1);
  assert.equal(finished, true);
  assert.equal(closed, true);
  assert.equal(micStopped, true);
  assert.deepEqual(texts, ['Hey turn on', 'Hey turn on the lights']);
  assert.deepEqual(outcome, { kind: 'accepted', text: 'Hey turn on the lights', caret: 22 });
});
