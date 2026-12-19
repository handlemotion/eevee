import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { LISTENING_CHIME_FILES, pickRandomChime } from '../src/audio/chimes.js';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = dirname(here);

test('all 3 listening chime WAV assets exist on disk and are non-empty', () => {
  assert.equal(LISTENING_CHIME_FILES.length, 3);
  for (const rel of LISTENING_CHIME_FILES) {
    const filename = rel.replace(/^\.\/chimes\//, '');
    const fullPath = join(desktopDir, 'assets', 'chimes', filename);
    assert.ok(existsSync(fullPath), `Missing chime asset: ${fullPath}`);
    assert.ok(statSync(fullPath).size > 1000, `Chime asset unexpectedly small: ${fullPath}`);
  }
});

test('pickRandomChime selects across all 3 chimes and avoids immediate repeats', () => {
  const seen = new Set<string>();
  let previous: string | undefined;
  let seed = 0.13;
  const rng = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };

  for (let i = 0; i < 40; i++) {
    const picked = pickRandomChime(LISTENING_CHIME_FILES, { lastPicked: previous, rng });
    assert.ok(LISTENING_CHIME_FILES.includes(picked as (typeof LISTENING_CHIME_FILES)[number]));
    if (previous !== undefined) {
      assert.notEqual(picked, previous, 'Should not repeat the exact same chime back-to-back');
    }
    seen.add(picked);
    previous = picked;
  }

  assert.equal(seen.size, 3, 'All 3 listening chimes should be reachable');
});

test('pickRandomChime handles single-item lists and clamps out-of-range rng values', () => {
  assert.equal(pickRandomChime(['./chimes/only.wav'], { lastPicked: './chimes/only.wav' }), './chimes/only.wav');
  assert.equal(pickRandomChime(LISTENING_CHIME_FILES, { rng: () => 1.5 }), './chimes/chime-3.wav');
  assert.equal(pickRandomChime(LISTENING_CHIME_FILES, { rng: () => -0.5 }), './chimes/chime-1.wav');
  assert.throws(() => pickRandomChime([]));
});
