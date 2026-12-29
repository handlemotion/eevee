import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  CHAT_MOTION,
  INLINE_LINK,
  PULL_TO_REFRESH,
  TASK_PILL,
  TASK_SHIMMER,
  UI_COLORS,
  VOICE_CALL_UI,
  chatBackdropGradient,
  inlineLinkLabel,
  pullIndicatorTransform,
  pullProgress,
  pullRubberband,
  type UiColors,
} from '@eevee/shared';
import { invertPullRubberband } from '../src/client/components/PullToRefresh.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const web = read('../src/client/styles.css');
const desktop = read('../../desktop/src/renderer/ui/theme.css');

/** Shared names that differ from their CSS variable. */
const CSS_NAMES: Partial<Record<keyof UiColors, string>> = {
  bg: 'canvas-bg',
  rowPressed: 'row-hover',
  btnProminent: 'btn-prominent-bg',
  userBubbleText: 'user-bubble-fg',
  eeveeBubble: 'dork-bubble',
  eeveeBubbleText: 'dork-bubble-fg',
  errorBubble: 'error-bubble-bg',
};
const cssName = (key: keyof UiColors) => CSS_NAMES[key] ?? key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const squash = (value: string) => value.replace(/\s+/g, '');

/** The variables set by every rule whose selector is exactly `selector`. */
function variables(css: string, selector: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const [, name, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (name!.replace(/\/\*[\s\S]*?\*\//g, '').trim() !== selector) continue;
    for (const [, key, value] of body!.matchAll(/--([\w-]+):\s*([^;]+);/g)) vars.set(key!, squash(value!));
  }
  return vars;
}

const RULES = [
  [':root', UI_COLORS.dark],
  [':root[data-theme="light"]', UI_COLORS.light],
  [':root:not([data-theme="dark"])', UI_COLORS.light],
] as const;

test('web colors match the shared ones the iPhone app uses', () => {
  for (const [selector, colors] of RULES) {
    const vars = variables(web, selector);
    for (const key of Object.keys(colors) as (keyof UiColors)[]) {
      assert.equal(vars.get(cssName(key)), squash(colors[key]), `--${cssName(key)} in ${selector}`);
    }
  }
});

test('the chat backdrop matches the shared one', () => {
  for (const [selector, colors] of RULES) {
    const scheme = colors === UI_COLORS.dark ? 'dark' : 'light';
    assert.equal(variables(web, selector).get('chat-backdrop'), squash(chatBackdropGradient(scheme)), selector);
  }
});

test('desktop does not override a shared color with another value', () => {
  for (const [selector, colors] of RULES) {
    const vars = variables(desktop, selector);
    for (const key of Object.keys(colors) as (keyof UiColors)[]) {
      const value = vars.get(cssName(key));
      if (value !== undefined) assert.equal(value, squash(colors[key]), `--${cssName(key)} in ${selector}`);
    }
  }
});

test('the task pill and its shimmer match the shared colors', () => {
  const rule = (selector: string) => {
    const start = web.indexOf(`\n${selector} {`);
    assert.notEqual(start, -1, selector);
    return squash(web.slice(start, web.indexOf('\n}', start)));
  };
  assert.ok(rule('.eevee-task-pill').includes(`background:${TASK_PILL.background};`));
  const shimmer = rule('.eevee-task-shimmer');
  assert.ok(shimmer.includes(`background-color:${squash(TASK_SHIMMER.base)};`));
  for (const color of [TASK_SHIMMER.amber, TASK_SHIMMER.pearl, TASK_SHIMMER.cyan]) assert.ok(shimmer.includes(color), color);
  assert.ok(shimmer.includes(`eevee-shimmer-sweep${TASK_SHIMMER.sweepMs / 1000}s`));
});

test('the typing bubble moves with the chat slide', () => {
  const css = squash(web);
  const { slideMs, ease, dotsScale, textScale, textFadeMs, textDelayMs } = CHAT_MOTION;
  assert.ok(css.includes(squash(`animation: eevee-typing-in ${slideMs}ms cubic-bezier(${ease.join(',')}) backwards;`)));
  assert.ok(css.includes(`@keyframeseevee-typing-in{from{opacity:0;transform:scale(${dotsScale});}}`));
  assert.ok(css.includes(`@keyframeseevee-reply-scale{from{transform:scale(${textScale});}}`));
  assert.ok(css.includes(squash(`eevee-reply-scale ${slideMs}ms cubic-bezier(${ease.join(',')}) backwards, text-in ${textFadeMs}ms ${textDelayMs}ms ease-out backwards;`)));
});

test('the pill mark has even space around it', () => {
  for (const mark of [TASK_PILL.orb, TASK_PILL.icon]) {
    assert.ok(Math.abs((TASK_PILL.height - mark.size) / 2 - mark.inset) <= 0.5);
  }
});

test('voice call UI tokens define valid orb and end-button proportions', () => {
  assert.ok(VOICE_CALL_UI.floatingSize.phone > 0 && VOICE_CALL_UI.expandedSize.phone > VOICE_CALL_UI.floatingSize.phone);
  assert.ok(VOICE_CALL_UI.endButtonSize.phone >= 44 && VOICE_CALL_UI.endButtonSize.desktop >= 44);
});

test('inline link CSS matches shared tokens and label formatting', () => {
  const css = squash(web);
  assert.ok(css.includes(`width:${INLINE_LINK.iconScale}em;`));
  assert.ok(css.includes(`margin-right:${INLINE_LINK.iconGapEm}em;`));
  assert.ok(css.includes(`vertical-align:${INLINE_LINK.iconAlignEm}em;`));
  assert.ok(css.includes(`border-radius:${INLINE_LINK.iconRadius}px;`));
  assert.equal(inlineLinkLabel('save the keys', 'https://dotenvx.com/pricing'), 'save the keys');
  assert.equal(inlineLinkLabel('https://www.dotenvx.com/pricing/', 'https://www.dotenvx.com/pricing/'), 'dotenvx.com/pricing');
  assert.equal(inlineLinkLabel('', 'https://github.com/'), 'github.com');
});

test('pull-to-refresh tokens match web CSS and physics stay bounded and interruptible', () => {
  const css = squash(web);
  assert.ok(css.includes(`.orb-ptr{width:${PULL_TO_REFRESH.orbSize}px;height:${PULL_TO_REFRESH.orbSize}px;`));
  assert.ok(css.includes(`--ptr-track:${squash(PULL_TO_REFRESH.trackDark)};`));
  assert.ok(css.includes(`--ptr-track:${squash(PULL_TO_REFRESH.trackLight)};`));
  assert.ok(css.includes(`eevee-ptr-spin${PULL_TO_REFRESH.spinDurationMs}mslinearinfinite`));

  // Never scales from zero; rubber-band increases monotonically and stays below maxPull.
  assert.ok(PULL_TO_REFRESH.startScale >= 0.9);
  assert.equal(pullRubberband(0), 0);
  const mid = pullRubberband(100);
  const far = pullRubberband(1000);
  assert.ok(mid > 0 && far > mid && far < PULL_TO_REFRESH.maxPull);

  // Round-trip rubber-band inversion preserves exact position when interrupting a spring mid-flight.
  const inverted = invertPullRubberband(mid);
  assert.ok(Math.abs(pullRubberband(inverted) - mid) < 0.01);

  // Progress clamps cleanly to [0, 1].
  assert.equal(pullProgress(0), 0);
  assert.equal(pullProgress(PULL_TO_REFRESH.threshold), 1);
  assert.equal(pullProgress(PULL_TO_REFRESH.threshold * 3), 1);

  // Pull -> refreshing -> exiting transitions stay continuous (no sudden arc jump on exit).
  const idle = pullIndicatorTransform(0, 'idle');
  assert.equal(idle.opacity, 0);
  assert.equal(idle.scale, PULL_TO_REFRESH.startScale);

  const armed = pullIndicatorTransform(PULL_TO_REFRESH.threshold, 'pulling');
  assert.equal(armed.opacity, 1);
  assert.equal(armed.scale, 1);
  assert.equal(armed.arcFraction, 1);

  const refreshing = pullIndicatorTransform(PULL_TO_REFRESH.holdOffset, 'refreshing');
  assert.equal(refreshing.opacity, 1);
  assert.equal(refreshing.arcFraction, PULL_TO_REFRESH.spinnerArcFraction);

  const exitingStart = pullIndicatorTransform(PULL_TO_REFRESH.holdOffset, 'exiting');
  assert.equal(exitingStart.opacity, 1);
  assert.equal(exitingStart.arcFraction, PULL_TO_REFRESH.spinnerArcFraction);

  const exitingMid = pullIndicatorTransform(PULL_TO_REFRESH.holdOffset / 2, 'exiting');
  assert.ok(exitingMid.opacity > 0.45 && exitingMid.opacity < 0.55);
  assert.ok(exitingMid.arcFraction < refreshing.arcFraction);

  // Reduced motion drops translation and tilt while keeping opacity feedback.
  const reduced = pullIndicatorTransform(PULL_TO_REFRESH.threshold, 'pulling', true);
  assert.equal(reduced.opacity, 1);
  assert.equal(reduced.scale, 1);
  assert.equal(reduced.translateY, 0);
  assert.equal(reduced.rotateDeg, 0);
});
