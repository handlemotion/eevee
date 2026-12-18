import assert from 'node:assert/strict';
import test from 'node:test';
import { detectSignOff } from '../src/session/live-session.js';
import { RollingCaptions } from '../src/session/rolling-captions.js';

test('RollingCaptions merges same-speaker deltas, ignores interim deltas, and caps at 3 rows', () => {
  const captions = new RollingCaptions();
  const t0 = 10_000;

  captions.handleEvent({ event_type: 'output.transcript.start', transcript_id: 'u1', source: 'user' }, t0);
  captions.handleEvent(
    { event_type: 'output.transcript.delta', transcript_id: 'u1', transcription_type: 'interim', text: 'Hey Gra' },
    t0 + 50,
  );
  assert.equal(captions.snapshot().length, 0, 'interim deltas are not appended as final captions');

  captions.handleEvent(
    { event_type: 'output.transcript.delta', transcript_id: 'u1', transcription_type: 'final', text: 'Hey Granola, ' },
    t0 + 100,
  );
  captions.handleEvent(
    { event_type: 'output.transcript.delta', transcript_id: 'u1', transcription_type: 'final', text: 'what time is it?' },
    t0 + 300,
  );
  const stopUser = captions.handleEvent({ event_type: 'output.transcript.stop', transcript_id: 'u1' }, t0 + 350);
  assert.deepEqual(stopUser.completedTurn, { source: 'user', text: 'Hey Granola, what time is it?' });
  assert.equal(stopUser.rows.length, 1);

  // Interleaved model reply + two more turns cap cleanly at 3 rows.
  captions.handleEvent({ event_type: 'output.transcript.start', transcript_id: 'm1', source: 'model' }, t0 + 400);
  captions.handleEvent({ event_type: 'output.transcript.delta', transcript_id: 'm1', text: 'It is 3:45 PM.' }, t0 + 450);
  captions.handleEvent({ event_type: 'output.transcript.stop', transcript_id: 'm1' }, t0 + 500);

  captions.handleEvent({ event_type: 'output.transcript.start', transcript_id: 'u2', source: 'user' }, t0 + 2000);
  captions.handleEvent({ event_type: 'output.transcript.delta', transcript_id: 'u2', text: 'Great, thanks.' }, t0 + 2050);
  captions.handleEvent({ event_type: 'output.transcript.stop', transcript_id: 'u2' }, t0 + 2100);

  captions.handleEvent({ event_type: 'output.transcript.start', transcript_id: 'm2', source: 'model' }, t0 + 2200);
  captions.handleEvent({ event_type: 'output.transcript.delta', transcript_id: 'm2', text: 'Anytime!' }, t0 + 2250);
  const final = captions.handleEvent({ event_type: 'output.transcript.stop', transcript_id: 'm2' }, t0 + 2300);

  assert.equal(final.rows.length, 3);
  assert.equal(final.rows[0]?.source, 'model');
  assert.equal(final.rows[2]?.text, 'Anytime!');
});

test('detectSignOff matches explicit sign-off phrases without false-firing on casual thanks mid-sentence', () => {
  assert.equal(detectSignOff('Thanks Granola'), true);
  assert.equal(detectSignOff('Okay, that is all'), true);
  assert.equal(detectSignOff('Stop listening please'), true);
  assert.equal(detectSignOff('Goodbye'), true);
  assert.equal(detectSignOff('Great, thanks!'), true);
  assert.equal(detectSignOff('Hang up please'), true);
  assert.equal(detectSignOff('Okay, never mind.'), true);
  assert.equal(detectSignOff('Cool, bye.'), true);
  assert.equal(detectSignOff('Can you check my calendar?'), false);
  assert.equal(detectSignOff('Thanks for checking, can you also check my calendar?'), false);
  assert.equal(detectSignOff('Never mind the first one, look at the second'), false);
});
