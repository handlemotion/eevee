import assert from 'node:assert/strict';
import test from 'node:test';
import { getDaytimeOrbPalette, normalizeHour, presetToHour } from '../src/renderer/daytime-palette.js';

test('getDaytimeOrbPalette shifts smoothly between warm morning and blue-first midday/night', () => {
  const morning = getDaytimeOrbPalette(8);
  const midday = getDaytimeOrbPalette(14);
  const evening = getDaytimeOrbPalette(19);
  const night = getDaytimeOrbPalette(1);

  assert.equal(morning.period, 'morning');
  assert.equal(midday.period, 'midday');
  assert.equal(evening.period, 'evening');
  assert.equal(night.period, 'night');

  // Morning is warmer (lower blueBalance) than midday and night (higher blueBalance)
  assert.ok(morning.blueBalance < 0.4, `expected warm morning blueBalance, got ${morning.blueBalance}`);
  assert.ok(midday.blueBalance > 0.6, `expected blue-first midday blueBalance, got ${midday.blueBalance}`);
  assert.ok(night.blueBalance > 0.7, `expected bluer night blueBalance, got ${night.blueBalance}`);

  // All periods retain both orange and blue channels
  for (const p of [morning, midday, evening, night]) {
    assert.ok(p.orangeDeep[0] > 0.85, 'orange tone stays rich');
    assert.ok(p.blueDeep[2] > 0.85, 'blue tone stays rich');
  }
});

test('getDaytimeOrbPalette wraps cleanly across midnight without discontinuity', () => {
  const beforeMidnight = getDaytimeOrbPalette(23.95);
  const afterMidnight = getDaytimeOrbPalette(0.05);

  assert.ok(Math.abs(beforeMidnight.blueBalance - afterMidnight.blueBalance) < 0.05);
  assert.equal(normalizeHour(-1), 23);
  assert.equal(normalizeHour(25), 1);
  assert.equal(presetToHour('morning'), 8);
  assert.equal(presetToHour('midday'), 14);
  assert.equal(presetToHour('evening'), 19);
  assert.equal(presetToHour('night'), 1);
});
