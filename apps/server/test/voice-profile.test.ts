import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SPEAKER_EMBEDDING_MODEL_ID,
  classifyToolSensitivity,
  l2Normalize,
  validateVoiceEmbeddings,
} from '@eevee/shared';
import { createCloudLiveInteraction } from '../src/live/interactions.js';
import type { Env } from '../src/env.js';

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = join(here, '..');

test('0022_voice_profiles.sql defines voice_profiles table with known_speakers_json and require_voice_auth default', () => {
  const sql = readFileSync(join(serverRoot, 'migrations', '0022_voice_profiles.sql'), 'utf8');
  assert.match(sql, /create table if not exists voice_profiles/i);
  assert.match(sql, /embeddings_json text not null/i);
  assert.match(sql, /known_speakers_json text not null default '\[\]'/i);
  assert.match(sql, /require_voice_auth integer not null default 1/i);
});

test('server index wires /v1/voice-profile routes, settings overview summary, and voice_not_verified defense-in-depth', () => {
  const src = readFileSync(join(serverRoot, 'src', 'index.ts'), 'utf8');
  assert.match(src, /app\.use\('\/v1\/voice-profile', requireUser\)/);
  assert.match(src, /app\.get\('\/v1\/voice-profile'/);
  assert.match(src, /app\.put\('\/v1\/voice-profile'/);
  assert.match(src, /app\.patch\('\/v1\/voice-profile\/settings'/);
  assert.match(src, /app\.delete\('\/v1\/voice-profile\/speakers\/:speakerId'/);
  assert.match(src, /app\.delete\('\/v1\/voice-profile'/);
  assert.match(src, /voiceProfile:\s*summarizeVoiceProfile\(voiceProfile\)/);
  assert.match(src, /code:\s*'voice_not_verified'/);
});

test('createCloudLiveInteraction includes speaker recognition and owner authorization guidance for GPT-Live 1.2', async () => {
  let capturedBody: Record<string, unknown> | undefined;
  const fakeFetch: typeof fetch = async (_url, init) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        session: { id: 'live_speaker_test_1' },
        transport: { type: 'webrtc', sdp: 'v=0\r\ns=-\r\n' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const fakeStmt = {
    bind() {
      return this;
    },
    async first() {
      return null;
    },
    async all() {
      return { results: [] };
    },
    async run() {
      return { success: true };
    },
  };
  const fakeDb = {
    prepare() {
      return fakeStmt;
    },
  } as unknown as D1Database;

  const env = {
    DB: fakeDb,
    OPENAI_API_KEY: 'sk-test-key',
  } as unknown as Env;

  const grant = await createCloudLiveInteraction(env, 'user_1', {
    model: 'gpt-live-1.2',
    sdpOffer: 'v=0\r\ns=offer\r\n',
    speakerRecognition: {
      enabled: true,
      ownerName: 'Rodrigo',
      enrolled: true,
      protectSensitiveTools: true,
    },
    fetchImpl: fakeFetch,
  });

  assert.equal(grant.model, 'gpt-live-1.2');
  const session = capturedBody?.session as { instructions?: string } | undefined;
  assert.ok(session?.instructions);
  assert.match(session.instructions, /Multi-speaker room & side-conversation awareness:/);
  assert.match(session.instructions, /only Rodrigo's verified voice can authorize purchases/);
});

test('voice profile validation and sensitive tool classification behave consistently on server', () => {
  const vec = l2Normalize(Array.from({ length: 192 }, (_, i) => ((i % 7) - 3) / 3));
  const validated = validateVoiceEmbeddings([vec]);
  assert.equal(validated.ok, true);
  if (validated.ok) {
    assert.equal(validated.dim, 192);
  }
  assert.equal(SPEAKER_EMBEDDING_MODEL_ID, '3dspeaker-campplus-en-voxceleb-16k');
  assert.equal(classifyToolSensitivity('delegate_task', { task: 'buy headphones' }).tier, 'sensitive');
  assert.equal(classifyToolSensitivity('set_timer', { seconds: 60 }).tier, 'open');
});
