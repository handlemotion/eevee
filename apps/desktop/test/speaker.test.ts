import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  SPEAKER_EMBEDDING_MODEL_ID,
  SpeakerTracker,
  buildEffectiveVoiceSystemInstruction,
  classifyToolSensitivity,
  speakerCosineSimilarity,
  detectDirectAddressToEevee,
  detectReaddressEevee,
  l2Normalize,
  scoreAgainstEmbeddings,
  validateVoiceEmbeddings,
  type VoiceProfile,
} from '@eevee/shared';
import type { LiveInteractionGrant } from '../src/live/interactions.js';
import { LiveSession, type LiveConnectionLike } from '../src/session/live-session.js';
import { WakeAudioRingBuffer } from '../src/speaker/onnx-engine.js';
import { VoiceProfileStore } from '../src/speaker/profile-store.js';

function makeDeterministicVector(seed: number, dim = 64): number[] {
  const vec = new Array<number>(dim);
  let state = seed >>> 0;
  for (let i = 0; i < dim; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    vec[i] = (state / 0xffffffff) * 2 - 1;
  }
  return l2Normalize(vec);
}

function mixVectors(base: number[], noise: number[], baseWeight: number): number[] {
  const out = new Array<number>(base.length);
  for (let i = 0; i < base.length; i++) {
    out[i] = base[i]! * baseWeight + noise[i]! * (1 - baseWeight);
  }
  return l2Normalize(out);
}

function makeOwnerProfile(ownerVec: number[], overrides?: Partial<VoiceProfile>): VoiceProfile {
  const mic2 = mixVectors(ownerVec, makeDeterministicVector(999), 0.88);
  return {
    label: 'Rodrigo',
    modelId: SPEAKER_EMBEDDING_MODEL_ID,
    dim: ownerVec.length,
    embeddings: [ownerVec, mic2],
    requireVoiceAuth: true,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

test('speaker math helpers normalize, score multi-mic references, and validate embeddings', () => {
  const a = makeDeterministicVector(1, 64);
  const b = makeDeterministicVector(2, 64);
  const nearA = mixVectors(a, b, 0.9);

  assert.ok(Math.abs(speakerCosineSimilarity(a, a) - 1) < 1e-6);
  assert.ok(speakerCosineSimilarity(a, nearA) > 0.9);
  assert.ok(Math.abs(speakerCosineSimilarity(a, b)) < 0.35);

  const multiScore = scoreAgainstEmbeddings(nearA, [a, mixVectors(a, b, 0.85)]);
  assert.ok(multiScore > 0.9);

  const valid = validateVoiceEmbeddings([a, nearA]);
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.dim, 64);
    assert.equal(valid.embeddings.length, 2);
  }

  const badZero = validateVoiceEmbeddings([new Array(64).fill(0)]);
  assert.equal(badZero.ok, false);
  const badDim = validateVoiceEmbeddings([[1, 2, 3]]);
  assert.equal(badDim.ok, false);
});

test('classifyToolSensitivity keeps everyday utilities open and locks down purchases, tasks, and private tools', () => {
  assert.equal(classifyToolSensitivity('set_timer').tier, 'open');
  assert.equal(classifyToolSensitivity('find_places').tier, 'open');
  assert.equal(classifyToolSensitivity('tv_control').tier, 'open');
  assert.equal(classifyToolSensitivity('mcp_home_media_control').tier, 'open');
  assert.equal(classifyToolSensitivity('end_call').tier, 'open');

  const buyTask = classifyToolSensitivity('delegate_task', { task: 'Buy a USB-C cable on Amazon' });
  assert.equal(buyTask.tier, 'sensitive');
  assert.equal(buyTask.isFinancialOrIrreversible, true);

  const spanishBuy = classifyToolSensitivity('delegate_task', { task: 'Cómprame un cargador en Mercado Libre' });
  assert.equal(spanishBuy.tier, 'sensitive');
  assert.equal(spanishBuy.isFinancialOrIrreversible, true);

  const gmail = classifyToolSensitivity('mcp_gmail_send_message');
  assert.equal(gmail.tier, 'sensitive');
  assert.equal(classifyToolSensitivity('search_memory').tier, 'sensitive');
});

test('SpeakerTracker enforces deterministic voice authorization for sensitive tools and blocks guest piggybacking', () => {
  let fakeNow = 100_000;
  const ownerVec = makeDeterministicVector(101, 64);
  const guestVec = makeDeterministicVector(202, 64);
  const noisyVec = makeDeterministicVector(303, 64);

  const tracker = new SpeakerTracker({ now: () => fakeNow });
  tracker.setOwnerProfile(makeOwnerProfile(ownerVec));

  // 1. Owner asks to buy something (1.4s clean speech, strong match) -> ALLOWED.
  const ownerObs = tracker.observeEmbedding({
    embedding: mixVectors(ownerVec, noisyVec, 0.92),
    voicedMs: 1400,
  });
  assert.equal(ownerObs.observation.role, 'owner');
  const buyByOwner = tracker.authorizeToolCall('delegate_task', { task: 'Buy coffee beans on Amazon' });
  assert.equal(buyByOwner.allowed, true);
  assert.equal(buyByOwner.reason, 'owner_verified');

  // 2. Two seconds later, a guest in the room asks to buy a PlayStation -> HARD BLOCKED!
  fakeNow += 2_000;
  const guestObs = tracker.observeEmbedding({
    embedding: guestVec,
    voicedMs: 1500,
  });
  assert.equal(guestObs.observation.role, 'guest');
  assert.equal(guestObs.observation.label, 'Guest 1');
  const buyByGuest = tracker.authorizeToolCall('delegate_task', { task: 'Buy a PS5 on Amazon' });
  assert.equal(buyByGuest.allowed, false);
  assert.equal(buyByGuest.reason, 'guest_speaker');
  assert.equal(buyByGuest.isFinancialOrIrreversible, true);

  // 3. Same guest asks to set a timer -> OPEN utility still allowed!
  const timerByGuest = tracker.authorizeToolCall('set_timer', { seconds: 300 });
  assert.equal(timerByGuest.allowed, true);
  assert.equal(timerByGuest.reason, 'open_tool');

  // 4. Owner speaks again but clip is too short (< 700ms) -> blocked until enough voiced speech arrives.
  fakeNow += 12_000;
  tracker.observeEmbedding({
    embedding: mixVectors(ownerVec, noisyVec, 0.72),
    voicedMs: 550,
  });
  const shortOwner = tracker.authorizeToolCall('delegate_task', { task: 'Order dinner' });
  assert.equal(shortOwner.allowed, false);
  assert.equal(shortOwner.reason, 'insufficient_audio');
});

test('SpeakerTracker detects two-person side conversations after Eevee answers and keeps post-thanks hang-up intact', () => {
  let fakeNow = 200_000;
  const ownerVec = makeDeterministicVector(11, 64);
  const friendVec = makeDeterministicVector(22, 64);

  const tracker = new SpeakerTracker({ now: () => fakeNow });
  tracker.setOwnerProfile(makeOwnerProfile(ownerVec));

  // Owner asks Eevee a question.
  tracker.noteUserTranscript('Hey Eevee, what time does the movie start?', fakeNow);
  tracker.observeEmbedding({ embedding: ownerVec, voicedMs: 1600, at: fakeNow });

  // Eevee answers.
  fakeNow += 2_000;
  tracker.noteModelSpoke(fakeNow);

  // Owner says thanks and starts sign-off.
  fakeNow += 1_000;
  tracker.observeEmbedding({ embedding: ownerVec, voicedMs: 900, at: fakeNow });
  tracker.noteSignOffStarted();

  // Friend immediately starts talking to Owner ("Nice, let's grab tacos first").
  fakeNow += 600;
  const friendTurn = tracker.observeEmbedding({ embedding: friendVec, voicedMs: 1500, at: fakeNow });
  assert.equal(friendTurn.state.multiSpeakerRoom, true);
  assert.equal(friendTurn.state.sideConversationLikely, true);
  assert.ok(friendTurn.contextHint?.includes('talking back and forth to each other'));

  // Friend's side-conversation remark must NOT cancel auto-close!
  assert.equal(tracker.shouldCancelAutoCloseOnSpeech("Nice, let's grab tacos before the movie"), false);

  // Explicitly calling Eevee back DOES cancel auto-close.
  assert.equal(tracker.shouldCancelAutoCloseOnSpeech('Wait Eevee, what about parking?'), true);
  assert.equal(detectDirectAddressToEevee('Hey Eevee, check parking'), true);
  assert.equal(detectReaddressEevee('Actually one more thing'), true);
  assert.equal(detectReaddressEevee('Do you want to drive or walk?'), false);
});

test('LiveSession keeps post-thanks auto-close active when multi-speaker chatter is not addressing Eevee and supports sendContext', async () => {
  const listeners: Array<(event: unknown) => void> = [];
  const queued: unknown[] = [];
  const sent: unknown[] = [];
  let ended = false;
  let completedCalls = 0;

  const pushEvent = (ev: unknown) => {
    const waiter = listeners.shift();
    if (waiter) waiter(ev);
    else queued.push(ev);
  };
  const endStream = () => {
    ended = true;
    while (listeners.length > 0) listeners.shift()?.(undefined);
  };

  const connection: LiveConnectionLike = {
    transport: { setAudioEnabled: (e) => e },
    async *receive() {
      while (!ended) {
        if (queued.length > 0) {
          yield queued.shift();
          continue;
        }
        const next = await new Promise<unknown>((resolve) => listeners.push(resolve));
        if (next === undefined && ended) break;
        if (next !== undefined) yield next;
      }
    },
    async send(ev: never) {
      sent.push(ev);
    },
    async complete() {
      completedCalls += 1;
      endStream();
    },
    detach() {
      endStream();
    },
  };

  const fakeGrant: LiveInteractionGrant = {
    interactionId: 'live_test_speaker',
    authToken: '',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    model: 'gpt-live-1.2',
    voice: 'marin',
    thinkingLevel: 'low',
  };

  const session = new LiveSession({
    createGrant: async () => fakeGrant,
    audioElement: { srcObject: null },
    autoCloseGraceMs: 40,
    autoCloseMaxWaitMs: 120,
    connectInteraction: async () => ({ connection }),
    // Multi-speaker guard: only cancel if speech re-addresses Eevee.
    shouldCancelAutoCloseOnSpeech: (text) => Boolean(text && detectReaddressEevee(text)),
    callbacks: { onState: () => undefined },
  });

  await session.start({} as MediaStream);
  await session.sendContext('[Voice context: Active speaker is Rodrigo (verified owner).]');
  assert.deepEqual(sent[0], {
    text: '[Voice context: Active speaker is Rodrigo (verified owner).]',
    input_mode: 'silent',
  });

  // Person A wraps up with Eevee.
  pushEvent({ event_type: 'output.transcript.start', transcript_id: 'u1', source: 'user' });
  pushEvent({ event_type: 'output.transcript.delta', transcript_id: 'u1', text: 'Thanks Eevee!' });
  pushEvent({ event_type: 'output.transcript.stop', transcript_id: 'u1' });
  await new Promise((r) => setTimeout(r, 20));

  // Person B starts chatting with Person A (not addressing Eevee).
  pushEvent({ event_type: 'output.transcript.start', transcript_id: 'u2', source: 'user' });
  pushEvent({ event_type: 'output.transcript.delta', transcript_id: 'u2', text: 'Cool, should we head out at six?' });
  pushEvent({ event_type: 'output.transcript.stop', transcript_id: 'u2' });

  await new Promise((r) => setTimeout(r, 170));
  assert.equal(completedCalls, 1, 'side conversation after thanks must NOT keep call open');
  assert.equal(session.state, 'closed');
});

test('WakeAudioRingBuffer preserves trailing window and VoiceProfileStore persists & reloads cleanly', () => {
  const ring = new WakeAudioRingBuffer(100, 16_000); // 1600 samples
  const chunk1 = new Float32Array(1000).fill(0.25);
  const chunk2 = new Float32Array(1000).fill(0.75);
  ring.push(chunk1);
  ring.push(chunk2);
  const snap = ring.snapshot();
  assert.equal(snap.length, 1600);
  assert.equal(snap[0], 0.25);
  assert.equal(snap[600], 0.75);
  assert.equal(snap[1599], 0.75);

  const dir = mkdtempSync(join(tmpdir(), 'eevee-voice-profile-'));
  try {
    const store = new VoiceProfileStore(dir);
    assert.equal(store.get(), null);
    const vec = makeDeterministicVector(77, 64);
    const saved = store.save(makeOwnerProfile(vec));
    assert.equal(saved.label, 'Rodrigo');
    assert.equal(saved.embeddings.length, 2);

    const reloaded = new VoiceProfileStore(dir).get();
    assert.ok(reloaded);
    assert.equal(reloaded.label, 'Rodrigo');
    assert.equal(reloaded.requireVoiceAuth, true);

    store.setRequireVoiceAuth(false);
    assert.equal(new VoiceProfileStore(dir).get()?.requireVoiceAuth, false);

    store.clear();
    assert.equal(new VoiceProfileStore(dir).get(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildEffectiveVoiceSystemInstruction appends speaker awareness & voice auth guidance when enabled', () => {
  const prompt = buildEffectiveVoiceSystemInstruction(
    'You are Eevee.',
    [{ type: 'function', name: 'end_call' }],
    {
      speakerRecognition: {
        enabled: true,
        ownerName: 'Rodrigo',
        enrolled: true,
        protectSensitiveTools: true,
      },
    },
  );
  assert.match(prompt, /Multi-speaker room & side-conversation awareness:/);
  assert.match(prompt, /only Rodrigo's verified voice can authorize purchases/);
  assert.match(prompt, /remember_speaker_voice/);
});

test('SpeakerTracker dynamically learns named household voices without ever granting owner permissions', () => {
  let fakeNow = 300_000;
  const ownerVec = makeDeterministicVector(401, 64);
  const sofiaVec = makeDeterministicVector(502, 64);
  const noiseVec = makeDeterministicVector(603, 64);

  const tracker = new SpeakerTracker({ now: () => fakeNow });
  tracker.setOwnerProfile(makeOwnerProfile(ownerVec));

  // Sofia speaks for 1.5s as Guest 1, then introduces herself ("Hi Eevee, I'm Sofia").
  const first = tracker.observeEmbedding({ embedding: sofiaVec, voicedMs: 1500, at: fakeNow });
  assert.equal(first.observation.label, 'Guest 1');

  // Cannot hijack owner's name!
  const hijack = tracker.nameRecentGuest('Rodrigo', fakeNow + 500);
  assert.equal(hijack.ok, false);

  // Naming Sofia succeeds and persists into knownSpeakers.
  const named = tracker.nameRecentGuest('Sofia', fakeNow + 500);
  assert.equal(named.ok, true);
  if (named.ok) {
    assert.equal(named.speaker.label, 'Sofia');
    assert.equal(named.isNew, true);
  }

  // Next call: reload profile with Sofia saved -> Sofia is recognized immediately by name!
  const updatedProfile = tracker.getOwnerProfile()!;
  const nextCall = new SpeakerTracker({ now: () => fakeNow + 60_000 });
  nextCall.setOwnerProfile(updatedProfile);
  const sofiaAgain = nextCall.observeEmbedding({
    embedding: mixVectors(sofiaVec, noiseVec, 0.92),
    voicedMs: 1400,
    at: fakeNow + 60_000,
  });
  assert.equal(sofiaAgain.observation.label, 'Sofia');
  assert.equal(sofiaAgain.observation.role, 'guest');

  // Sofia STILL cannot authorize purchases!
  const sofiaBuy = nextCall.authorizeToolCall(
    'delegate_task',
    { task: 'Buy concert tickets' },
    fakeNow + 60_500,
  );
  assert.equal(sofiaBuy.allowed, false);
  assert.equal(sofiaBuy.reason, 'guest_speaker');
});

test('SpeakerTracker enforces margin checks against similar voices and adapts owner voiceprint only in clean solo sessions', () => {
  let fakeNow = 400_000;
  const ownerVec = makeDeterministicVector(701, 64);
  const otherVec = makeDeterministicVector(802, 64);
  const tracker = new SpeakerTracker({ now: () => fakeNow });
  tracker.setOwnerProfile(makeOwnerProfile(ownerVec));

  // Clean solo session with a diverse high-confidence owner utterance (sim ~0.85, 2.0s) -> emits passive adaptive embedding.
  const diverseOwner = mixVectors(ownerVec, otherVec, 0.62);
  const soloRes = tracker.observeEmbedding({
    embedding: diverseOwner,
    voicedMs: 2000,
    at: fakeNow,
  });
  assert.equal(soloRes.observation.role, 'owner');
  assert.ok(soloRes.adaptiveOwnerEmbedding !== null, 'should emit passive adaptive embedding in clean solo session');

  // Once a guest speaks in the room, passive adaptation is disabled for the rest of the session.
  fakeNow += 3_000;
  tracker.observeEmbedding({ embedding: otherVec, voicedMs: 1500, at: fakeNow });
  fakeNow += 3_000;
  const afterGuest = tracker.observeEmbedding({
    embedding: mixVectors(ownerVec, otherVec, 0.8),
    voicedMs: 2200,
    at: fakeNow,
  });
  assert.equal(afterGuest.adaptiveOwnerEmbedding, null, 'must never adapt owner voiceprint when guests are present');

  // Margin guard: an ambiguous blend between owner and a known voice is rejected (`low_margin`).
  const trackerWithSimilar = new SpeakerTracker({ now: () => fakeNow + 10_000 });
  const closeMemberVec = mixVectors(ownerVec, otherVec, 0.55);
  trackerWithSimilar.setOwnerProfile({
    ...makeOwnerProfile(ownerVec),
    knownSpeakers: [{ id: 'member_sibling', label: 'Sibling', embeddings: [closeMemberVec], updatedAt: fakeNow }],
  });
  const ambiguous = mixVectors(ownerVec, closeMemberVec, 0.62);
  trackerWithSimilar.observeEmbedding({ embedding: ambiguous, voicedMs: 1600, at: fakeNow + 10_000 });
  const auth = trackerWithSimilar.authorizeToolCall(
    'delegate_task',
    { task: 'Order groceries' },
    fakeNow + 10_200,
  );
  assert.equal(auth.allowed, false);
  assert.equal(auth.reason, 'low_margin');
});
