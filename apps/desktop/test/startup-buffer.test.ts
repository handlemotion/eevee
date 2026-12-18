import assert from 'node:assert/strict';
import test from 'node:test';
import { PreConnectSpeechQueue } from '../src/audio/startup-buffer.js';

function constantFrame(length: number, amplitude: number): Float32Array {
  const out = new Float32Array(length);
  out.fill(amplitude);
  return out;
}

test('PreConnectSpeechQueue switches straight to passthrough when no speech occurred while connecting', () => {
  const queue = new PreConnectSpeechQueue({ sampleRate: 16_000, speechRmsThreshold: 0.015 });

  // 800ms of room noise below threshold.
  for (let i = 0; i < 10; i++) {
    assert.equal(queue.push(constantFrame(1280, 0.005)), false);
  }
  assert.equal(queue.hasSpeech, false);
  assert.equal(queue.mode, 'buffering');

  const result = queue.startDrain();
  assert.deepEqual(result, { hadSpeech: false, bufferedMs: 0 });
  assert.equal(queue.mode, 'passthrough');
});

test('PreConnectSpeechQueue preserves pre-roll before speech onset and trims excessive trailing silence on drain', () => {
  const queue = new PreConnectSpeechQueue({
    sampleRate: 16_000,
    speechRmsThreshold: 0.015,
    preRollMs: 240,
    trailingSilenceMs: 160,
  });

  // 5 x 80ms = 400ms silence -> pre-roll keeps 240ms (3 frames = 3840 samples).
  for (let i = 0; i < 5; i++) {
    assert.equal(queue.push(constantFrame(1280, 0.001)), false);
  }

  // First speech frame triggers speech detection and flushes pre-roll.
  assert.equal(queue.push(constantFrame(1280, 0.12)), true);
  // Two more speech frames (total speech = 240ms).
  assert.equal(queue.push(constantFrame(1280, 0.15)), false);
  assert.equal(queue.push(constantFrame(1280, 0.10)), false);

  // 6 x 80ms = 480ms trailing silence before connection completes.
  for (let i = 0; i < 6; i++) {
    assert.equal(queue.push(constantFrame(1280, 0.002)), false);
  }

  // Drain should keep 240ms pre-roll + 240ms speech + 160ms trailing silence = 640ms.
  const drain = queue.startDrain();
  assert.equal(drain.hadSpeech, true);
  assert.equal(drain.bufferedMs, 640);
  assert.equal(queue.mode, 'draining');

  // Pop all 8 frames (640ms) and verify it snaps to passthrough on the final frame.
  const out = new Float32Array(1280);
  for (let i = 0; i < 7; i++) {
    const step = queue.pop(out);
    assert.equal(step.drained, false);
  }
  const last = queue.pop(out);
  assert.equal(last.drained, true);
  assert.equal(queue.mode, 'passthrough');
  assert.equal(queue.bufferedSamples, 0);
});

test('PreConnectSpeechQueue appends mid-sentence speech during drain and catches up on silence', () => {
  const queue = new PreConnectSpeechQueue({
    sampleRate: 16_000,
    speechRmsThreshold: 0.015,
    preRollMs: 80,
    hangoverMs: 160,
  });

  // User starts speaking before connect: 1 pre-roll + 2 speech frames (amplitude 0.10, 0.20).
  queue.push(constantFrame(1280, 0.001));
  queue.push(constantFrame(1280, 0.10));
  queue.push(constantFrame(1280, 0.20));

  const drain = queue.startDrain();
  assert.equal(drain.hadSpeech, true);
  assert.equal(drain.bufferedMs, 240);

  // While draining, user continues speaking two more frames (amplitude 0.30, 0.40).
  queue.push(constantFrame(1280, 0.30));
  queue.push(constantFrame(1280, 0.40));

  // Then user stops speaking: 2 hangover frames (160ms) are kept, extra silence is skipped.
  queue.push(constantFrame(1280, 0.001));
  queue.push(constantFrame(1280, 0.001));
  queue.push(constantFrame(1280, 0.001)); // beyond hangover -> skipped for catch-up
  queue.push(constantFrame(1280, 0.001)); // skipped

  // Verify exact FIFO playback order: pre-roll, 0.10, 0.20, 0.30, 0.40, 2 hangover frames.
  const poppedAmplitudes: number[] = [];
  const block = new Float32Array(1280);
  let drained = false;
  while (!drained) {
    const res = queue.pop(block);
    poppedAmplitudes.push(Math.round((block[0] ?? 0) * 1000) / 1000);
    drained = res.drained;
  }

  assert.deepEqual(poppedAmplitudes, [0.001, 0.1, 0.2, 0.3, 0.4, 0.001, 0.001]);
  assert.equal(queue.mode, 'passthrough');
});

test('PreConnectSpeechQueue enforces maxBufferMs cap and supports clear()', () => {
  const queue = new PreConnectSpeechQueue({
    sampleRate: 16_000,
    speechRmsThreshold: 0.015,
    maxBufferMs: 400, // 5 frames of 80ms
  });

  // Push 10 speech frames (800ms) -> capped at 400ms.
  for (let i = 0; i < 10; i++) {
    queue.push(constantFrame(1280, 0.2));
  }
  assert.ok(queue.bufferedMs <= 400, `expected <= 400ms, got ${queue.bufferedMs}ms`);

  queue.clear();
  assert.equal(queue.mode, 'passthrough');
  assert.equal(queue.bufferedSamples, 0);
});
