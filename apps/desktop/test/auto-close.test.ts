import assert from 'node:assert/strict';
import test from 'node:test';
import type { LiveSessionState } from '@granola/shared';
import type { LiveInteractionGrant } from '../src/live/interactions.js';
import { IdleWatchdog } from '../src/session/idle-watchdog.js';
import { LiveSession, type LiveConnectionLike } from '../src/session/live-session.js';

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
