import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  isPointInAnyRect,
  shouldSuppressFloatingCallActivation,
  type RectLike,
} from '../src/floating-call-guard.js';

const here = dirname(fileURLToPath(import.meta.url));
const muteBtn: RectLike = { x: 612, y: 920, width: 44, height: 44 };
const endBtn: RectLike = { x: 784, y: 920, width: 44, height: 44 };
const buttons = [muteBtn, endBtn] as const;

test('suppresses macOS activation when cursor is over floating mute or end button', () => {
  assert.equal(
    shouldSuppressFloatingCallActivation({
      now: 10_000,
      orbVisible: true,
      lastFloatingCallActionAt: 0,
      lastExplicitChatShowAt: 0,
      cursor: { x: 634, y: 942 },
      buttonBounds: buttons,
    }),
    true,
  );

  assert.equal(
    shouldSuppressFloatingCallActivation({
      now: 10_000,
      orbVisible: true,
      lastFloatingCallActionAt: 0,
      lastExplicitChatShowAt: 0,
      cursor: { x: 806, y: 942 },
      buttonBounds: buttons,
    }),
    true,
  );
});

test('allows activation when cursor is elsewhere (Dock, menu bar, or orb center)', () => {
  // Center of the click-through orb between the two buttons
  assert.equal(
    shouldSuppressFloatingCallActivation({
      now: 10_000,
      orbVisible: true,
      lastFloatingCallActionAt: 0,
      lastExplicitChatShowAt: 0,
      cursor: { x: 720, y: 942 },
      buttonBounds: buttons,
    }),
    false,
  );

  // Dock / elsewhere on screen
  assert.equal(
    shouldSuppressFloatingCallActivation({
      now: 10_000,
      orbVisible: true,
      lastFloatingCallActionAt: 0,
      lastExplicitChatShowAt: 0,
      cursor: { x: 200, y: 1050 },
      buttonBounds: buttons,
    }),
    false,
  );
});

test('suppresses activation during recent floating call action grace window even after orb hides', () => {
  assert.equal(
    shouldSuppressFloatingCallActivation({
      now: 10_500,
      orbVisible: false,
      lastFloatingCallActionAt: 10_000,
      lastExplicitChatShowAt: 0,
      cursor: { x: 200, y: 200 },
      buttonBounds: [],
    }),
    true,
  );

  assert.equal(
    shouldSuppressFloatingCallActivation({
      now: 11_000,
      orbVisible: false,
      lastFloatingCallActionAt: 10_000,
      lastExplicitChatShowAt: 0,
      cursor: { x: 200, y: 200 },
      buttonBounds: [],
    }),
    false,
  );
});

test('never suppresses an explicit chat window summon even if cursor rests on mute button', () => {
  assert.equal(
    shouldSuppressFloatingCallActivation({
      now: 10_100,
      orbVisible: true,
      lastFloatingCallActionAt: 0,
      lastExplicitChatShowAt: 10_050,
      cursor: { x: 634, y: 942 },
      buttonBounds: buttons,
    }),
    false,
  );
});

test('isPointInAnyRect handles null cursor and padding boundaries', () => {
  assert.equal(isPointInAnyRect(null, buttons), false);
  assert.equal(isPointInAnyRect({ x: muteBtn.x - 14, y: muteBtn.y }, buttons, 14), true);
  assert.equal(isPointInAnyRect({ x: muteBtn.x - 15, y: muteBtn.y }, buttons, 14), false);
});

test('createCallButtonWindow enables acceptFirstMouse so first click mutes while app is inactive', () => {
  const mainSource = readFileSync(join(here, '..', 'src', 'main.ts'), 'utf8');
  const start = mainSource.indexOf('async function createCallButtonWindow');
  assert.notEqual(start, -1);
  const block = mainSource.slice(start, start + 1200);
  assert.match(block, /acceptFirstMouse:\s*true/);
});
