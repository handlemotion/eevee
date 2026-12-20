import assert from 'node:assert/strict';
import test from 'node:test';
import type { LiveSessionState } from '@granola/shared';
import type { LiveInteractionGrant } from '../src/live/interactions.js';
import { IdleWatchdog } from '../src/session/idle-watchdog.js';
import {
  LiveSession,
  detectExplicitHangUp,
  detectModelSignOff,
  detectSignOff,
  type LiveConnectionLike,
} from '../src/session/live-session.js';

function createFakeConnection() {
  const listeners: Array<(event: unknown) => void> = [];
  const queued: unknown[] = [];
  let ended = false;
  const sent: unknown[] = [];
  let completedCalls = 0;
  let detached = false;

  const pushEvent = (event: unknown): void => {
    const waiter = listeners.shift();
    if (waiter !== undefined) {
      waiter(event);
    } else {
      queued.push(event);
    }
  };

  const endStream = (): void => {
    ended = true;
    while (listeners.length > 0) {
      listeners.shift()?.(undefined);
    }
  };

  const connection: LiveConnectionLike = {
    transport: {
      setAudioEnabled: (enabled: boolean) => enabled,
    },
    async *receive() {
      while (!ended) {
        if (queued.length > 0) {
          yield queued.shift();
          continue;
        }
        const next = await new Promise<unknown>((resolve) => {
          listeners.push(resolve);
        });
        if (next === undefined && ended) break;
        if (next !== undefined) yield next;
      }
    },
    async send(event: never) {
      sent.push(event);
    },
    async complete() {
      completedCalls += 1;
      endStream();
    },
    detach() {
      detached = true;
      endStream();
    },
  };

  return {
    connection,
    pushEvent,
    endStream,
    sent,
    get completedCalls() {
      return completedCalls;
    },
    get detached() {
      return detached;
    },
  };
}

const FAKE_GRANT: LiveInteractionGrant = {
  interactionId: 'int_test_1',
  authToken: 'auth_tokens/test',
  expiresAt: new Date(Date.now() + 900_000).toISOString(),
  model: 'gemini-live-duplex-1',
  voice: 'Fola',
  thinkingLevel: 'medium',
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('IdleWatchdog ignores ambient noise below threshold and fires onSilence after timeout', async () => {
  let fakeNow = 10_000;
  let silenceCount = 0;

  const watchdog = new IdleWatchdog({
    timeoutMs: 1_000,
    pollIntervalMs: 50,
    now: () => fakeNow,
    onSilence: () => {
      silenceCount += 1;
    },
  });

  watchdog.start();
  // Ambient room noise (0.03) is below the default 0.045 threshold -> does not reset timer.
  fakeNow += 600;
  watchdog.noteLevel(0.03);
  assert.equal(watchdog.idleMs, 600);

  // Real speech (0.12) resets the timer.
  watchdog.noteLevel(0.12);
  assert.equal(watchdog.idleMs, 0);

  // Advance past timeout and let one poll tick run.
  fakeNow += 1_100;
  await sleep(80);
  watchdog.stop();

  assert.equal(silenceCount, 1);
});

test('LiveSession handles end_call tool locally, responds with function_result, and closes cleanly after goodbye', async () => {
  const fake = createFakeConnection();
  const states: Array<{ state: LiveSessionState; detail?: string }> = [];
  let connectedCount = 0;

  const session = new LiveSession({
    createGrant: async () => FAKE_GRANT,
    audioElement: { srcObject: null },
    autoCloseGraceMs: 40,
    autoCloseMaxWaitMs: 400,
    connectInteraction: async () => ({ connection: fake.connection }),
    callbacks: {
      onConnected: () => {
        connectedCount += 1;
      },
      onState: (state, detail) => {
        states.push({ state, ...(detail !== undefined ? { detail } : {}) });
      },
    },
  });

  await session.start({} as MediaStream);
  assert.equal(connectedCount, 1);

  // Model starts speaking goodbye, calls end_call, then finishes goodbye transcript.
  fake.pushEvent({ event_type: 'output.transcript.start', transcript_id: 'm1', source: 'model' });
  fake.pushEvent({ event_type: 'output.transcript.delta', transcript_id: 'm1', text: 'Talk soon, bye!' });
  fake.pushEvent({
    event_type: 'function_call',
    call_id: 'call_end_1',
    name: 'end_call',
    arguments: { reason: 'user_goodbye' },
  });
  await sleep(25);

  // Should have sent function_result back immediately and NOT closed yet while model turn is open.
  assert.equal(fake.sent.length, 1);
  assert.deepEqual(fake.sent[0], {
    event_type: 'function_result',
    call_id: 'call_end_1',
    name: 'end_call',
    is_error: false,
    result: { ended: true, reason: 'user_goodbye' },
  });
  assert.equal(fake.completedCalls, 0);

  // Model finishes speaking -> closes cleanly after grace period.
  fake.pushEvent({ event_type: 'output.transcript.stop', transcript_id: 'm1' });
  await sleep(90);

  assert.equal(fake.completedCalls, 1);
  assert.equal(session.state, 'closed');
  assert.equal(states.at(-1)?.detail, 'sign_off');
});

test('LiveSession cancels pending sign-off auto-close when user speaks again (barge-in)', async () => {
  const fake = createFakeConnection();

  const session = new LiveSession({
    createGrant: async () => FAKE_GRANT,
    audioElement: { srcObject: null },
    autoCloseGraceMs: 40,
    autoCloseMaxWaitMs: 120,
    connectInteraction: async () => ({ connection: fake.connection }),
    callbacks: {
      onState: () => undefined,
    },
  });

  await session.start({} as MediaStream);

  // User says a sign-off phrase.
  fake.pushEvent({ event_type: 'output.transcript.start', transcript_id: 'u1', source: 'user' });
  fake.pushEvent({ event_type: 'output.transcript.delta', transcript_id: 'u1', text: 'Great, thanks!' });
  fake.pushEvent({ event_type: 'output.transcript.stop', transcript_id: 'u1' });
  await sleep(25);

  // Before auto-close fires, user interrupts with another question!
  fake.pushEvent({ event_type: 'output.transcript.start', transcript_id: 'u2', source: 'user' });
  fake.pushEvent({ event_type: 'output.transcript.delta', transcript_id: 'u2', text: 'Actually, one more thing.' });
  fake.pushEvent({ event_type: 'output.transcript.stop', transcript_id: 'u2' });

  await sleep(160);
  assert.equal(fake.completedCalls, 0, 'session stays live after user barge-in cancels auto-close');
  assert.equal(session.state, 'live');

  await session.complete('user_request');
  assert.equal(session.state, 'closed');
});

test('detectModelSignOff matches standalone farewells and rejects mid-sentence phrases', () => {
  assert.equal(detectModelSignOff('Talk later.'), true);
  assert.equal(detectModelSignOff('Sounds good, talk later!'), true);
  assert.equal(detectModelSignOff('Alright, bye, Rodrigo!'), true);
  assert.equal(detectModelSignOff('Take care, bye!'), true);
  assert.equal(detectModelSignOff('Talk soon.'), true);
  assert.equal(detectModelSignOff('Have a good one!'), true);
  assert.equal(detectModelSignOff('Got it. Bye for now.'), true);

  assert.equal(detectModelSignOff('We can talk later about your calendar.'), false);
  assert.equal(detectModelSignOff('Talk later about your roadmap if you want.'), false);
  assert.equal(detectModelSignOff('Take care when restarting the server.'), false);
  assert.equal(detectModelSignOff('Good night mode is enabled.'), false);
  assert.equal(detectModelSignOff('Later today it will rain.'), false);
  assert.equal(detectModelSignOff('See you at the meeting.'), false);
  assert.equal(detectModelSignOff('Sure, no problem.'), false);
});

test('LiveSession auto-closes when Granola says "Talk later." even without end_call tool', async () => {
  const fake = createFakeConnection();
  const logs: string[] = [];

  const session = new LiveSession({
    createGrant: async () => FAKE_GRANT,
    audioElement: { srcObject: null },
    autoCloseGraceMs: 40,
    autoCloseMaxWaitMs: 400,
    connectInteraction: async () => ({ connection: fake.connection }),
    callbacks: {
      onState: () => undefined,
      onLog: (msg) => logs.push(msg),
    },
  });

  await session.start({} as MediaStream);

  // User wraps up with a phrase that does not match detectSignOff directly.
  fake.pushEvent({ event_type: 'output.transcript.start', transcript_id: 'u1', source: 'user' });
  fake.pushEvent({ event_type: 'output.transcript.delta', transcript_id: 'u1', text: 'Okay cool, I am all set.' });
  fake.pushEvent({ event_type: 'output.transcript.stop', transcript_id: 'u1' });

  // Model says "Talk later." without emitting end_call.
  fake.pushEvent({ event_type: 'output.transcript.start', transcript_id: 'm1', source: 'model' });
  fake.pushEvent({ event_type: 'output.transcript.delta', transcript_id: 'm1', text: 'Talk later.' });
  fake.pushEvent({ event_type: 'output.transcript.stop', transcript_id: 'm1' });

  await sleep(90);

  assert.equal(fake.completedCalls, 1);
  assert.equal(session.state, 'closed');
  assert.ok(logs.some((line) => line.includes('Eevee signed off')));
});

test('detectExplicitHangUp, detectSignOff, and detectModelSignOff support Spanish hang-up and Eevee farewells', () => {
  assert.equal(detectExplicitHangUp('colgar'), true);
  assert.equal(detectExplicitHangUp('ya puedes colgar'), true);
  assert.equal(detectExplicitHangUp('cuelga la llamada porfa'), true);
  assert.equal(detectExplicitHangUp('cuélgale'), true);
  assert.equal(detectExplicitHangUp('hang up please'), true);
  assert.equal(detectExplicitHangUp('how do I hang up a picture?'), true);
  assert.equal(detectExplicitHangUp('what is the weather in Perisur?'), false);

  assert.equal(detectSignOff('thanks'), true);
  assert.equal(detectSignOff('Thanks so much!'), true);
  assert.equal(detectSignOff('thank you'), true);
  assert.equal(detectSignOff('gracias'), true);
  assert.equal(detectSignOff('Muchas gracias!'), true);
  assert.equal(detectSignOff('va, gracias eevee'), true);
  assert.equal(detectSignOff('órale, mil gracias'), true);
  assert.equal(detectSignOff('gracias eevee'), true);
  assert.equal(detectSignOff('ya es todo'), true);
  assert.equal(detectSignOff('adiós'), true);
  assert.equal(detectSignOff('listo, gracias'), true);
  assert.equal(detectSignOff('nos vemos'), true);
  assert.equal(detectSignOff('thanks, can you also check the weather?'), false);
  assert.equal(detectSignOff('gracias, oye una pregunta más'), false);

  assert.equal(detectModelSignOff('¡Adiós!'), true);
  assert.equal(detectModelSignOff('Listo, nos vemos!'), true);
  assert.equal(detectModelSignOff('Hasta luego, Rodrigo.'), true);
  assert.equal(detectModelSignOff('Nos vemos en Perisur a las 5.'), false);
});

test('LiveSession closes briskly when user says "colgar" even if model refuses to call end_call', async () => {
  const fake = createFakeConnection();
  const logs: string[] = [];

  const session = new LiveSession({
    createGrant: async () => FAKE_GRANT,
    audioElement: { srcObject: null },
    autoCloseGraceMs: 30,
    autoCloseMaxWaitMs: 120,
    connectInteraction: async () => ({ connection: fake.connection }),
    callbacks: {
      onState: () => undefined,
      onLog: (msg) => logs.push(msg),
    },
  });

  await session.start({} as MediaStream);

  fake.pushEvent({ event_type: 'output.transcript.start', transcript_id: 'u1', source: 'user' });
  fake.pushEvent({ event_type: 'output.transcript.delta', transcript_id: 'u1', text: 'Colgar' });
  fake.pushEvent({ event_type: 'output.transcript.stop', transcript_id: 'u1' });

  // Model ignores end_call and replies instead of hanging up.
  fake.pushEvent({ event_type: 'output.transcript.start', transcript_id: 'm1', source: 'model' });
  fake.pushEvent({ event_type: 'output.transcript.delta', transcript_id: 'm1', text: 'I only help.' });
  fake.pushEvent({ event_type: 'output.transcript.stop', transcript_id: 'm1' });

  await sleep(90);
  assert.equal(fake.completedCalls, 1);
  assert.equal(session.state, 'closed');
  assert.ok(logs.some((line) => line.includes('Hang-up requested')));
});

test('LiveSession cancels model sign-off auto-close when user speaks again', async () => {
  const fake = createFakeConnection();

  const session = new LiveSession({
    createGrant: async () => FAKE_GRANT,
    audioElement: { srcObject: null },
    autoCloseGraceMs: 50,
    autoCloseMaxWaitMs: 200,
    connectInteraction: async () => ({ connection: fake.connection }),
    callbacks: {
      onState: () => undefined,
    },
  });

  await session.start({} as MediaStream);

  fake.pushEvent({ event_type: 'output.transcript.start', transcript_id: 'm1', source: 'model' });
  fake.pushEvent({ event_type: 'output.transcript.delta', transcript_id: 'm1', text: 'Talk later.' });
  fake.pushEvent({ event_type: 'output.transcript.stop', transcript_id: 'm1' });
  await sleep(15);

  fake.pushEvent({ event_type: 'output.transcript.start', transcript_id: 'u2', source: 'user' });
  fake.pushEvent({ event_type: 'output.transcript.delta', transcript_id: 'u2', text: 'Wait, one more thing.' });
  fake.pushEvent({ event_type: 'output.transcript.stop', transcript_id: 'u2' });

  await sleep(120);
  assert.equal(fake.completedCalls, 0);
  assert.equal(session.state, 'live');

  await session.complete('user_request');
  assert.equal(session.state, 'closed');
});

test('LiveSession handles end_call delivered via step.start and missing call_id', async () => {
  const fake = createFakeConnection();

  const session = new LiveSession({
    createGrant: async () => FAKE_GRANT,
    audioElement: { srcObject: null },
    autoCloseGraceMs: 30,
    autoCloseMaxWaitMs: 300,
    connectInteraction: async () => ({ connection: fake.connection }),
    callbacks: {
      onState: () => undefined,
    },
  });

  await session.start({} as MediaStream);

  fake.pushEvent({
    event_type: 'step.start',
    index: 0,
    step: {
      type: 'function_call',
      id: 'step_call_1',
      name: 'end_call',
      arguments: { reason: 'user_goodbye' },
    },
  });

  await sleep(80);
  assert.equal(fake.sent.length, 1);
  assert.deepEqual(fake.sent[0], {
    event_type: 'function_result',
    call_id: 'step_call_1',
    name: 'end_call',
    is_error: false,
    result: { ended: true, reason: 'user_goodbye' },
  });
  assert.equal(fake.completedCalls, 1);
  assert.equal(session.state, 'closed');

  // Missing call_id should still close without crashing or dropping end_call.
  const fake2 = createFakeConnection();
  const session2 = new LiveSession({
    createGrant: async () => FAKE_GRANT,
    audioElement: { srcObject: null },
    autoCloseGraceMs: 30,
    autoCloseMaxWaitMs: 300,
    connectInteraction: async () => ({ connection: fake2.connection }),
    callbacks: {
      onState: () => undefined,
    },
  });

  await session2.start({} as MediaStream);
  fake2.pushEvent({
    event_type: 'function_call',
    name: 'end_call',
    arguments: { reason: 'task_complete' },
  });

  await sleep(80);
  assert.equal(fake2.sent.length, 0);
  assert.equal(fake2.completedCalls, 1);
  assert.equal(session2.state, 'closed');
});
