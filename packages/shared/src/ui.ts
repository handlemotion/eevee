/**
 * The look of Eevee on every surface. Web and desktop draw with the DOM and iPhone with React
 * Native, so components cannot be shared; the values they draw with live here instead.
 *
 * The web reads colors from CSS variables, which cannot import this file. A test
 * (apps/server/test/ui-tokens.test.ts) fails when styles.css and these values differ.
 */

const dark = {
  bg: '#1c1c1f',
  cardBg: '#252529',
  cardBorder: 'rgba(255,255,255,0.08)',
  rowDivider: 'rgba(255,255,255,0.075)',
  rowPressed: 'rgba(255,255,255,0.055)',
  iconBg: 'rgba(255,255,255,0.09)',
  btnBg: 'rgba(255,255,255,0.115)',
  btnProminent: 'rgba(255,255,255,0.18)',
  inputBg: 'rgba(255,255,255,0.08)',
  surfaceElevated: '#2c2c2e',
  surfaceMuted: '#2e2e33',
  backdropBg: 'rgba(22,22,26,0.78)',
  text: 'rgba(255,255,255,0.92)',
  ink: '#ffffff',
  muted: 'rgba(255,255,255,0.55)',
  tertiary: 'rgba(255,255,255,0.3)',
  replyLine: 'rgba(255,255,255,0.18)',
  ok: '#30d158',
  warn: '#ff9f0a',
  err: '#ff453a',
  composerBg: '#5b4039',
  composerBorder: 'rgba(255,255,255,0.08)',
  userBubble: '#ededf0',
  userBubbleText: '#141416',
  eeveeBubble: 'rgba(255,255,255,0.11)',
  eeveeBubbleText: 'rgba(255,255,255,0.92)',
  errorBubble: 'rgba(255,69,58,0.14)',
  receiptRead: 'rgba(255,255,255,0.78)',
  sendBg: '#f4f4f5',
  sendFg: '#141416',
  sendDisabledFg: 'rgba(255,255,255,0.42)',
  link: '#8aabff',
  inlineLink: 'rgba(255,255,255,0.66)',
  replyCount: '#4da3ff',
  authBg: '#0a0a0a',
  authFieldBg: '#171717',
  authFieldBorder: 'rgba(255,255,255,0.1)',
};

export type UiColors = typeof dark;

const light: UiColors = {
  bg: '#f4f4f4',
  cardBg: '#ffffff',
  cardBorder: 'rgba(0,0,0,0.075)',
  rowDivider: 'rgba(0,0,0,0.07)',
  rowPressed: 'rgba(0,0,0,0.045)',
  iconBg: 'rgba(0,0,0,0.055)',
  btnBg: 'rgba(0,0,0,0.065)',
  btnProminent: 'rgba(0,0,0,0.11)',
  inputBg: 'rgba(0,0,0,0.055)',
  surfaceElevated: '#ffffff',
  surfaceMuted: '#f0f0f2',
  backdropBg: 'rgba(244,244,244,0.82)',
  text: 'rgba(0,0,0,0.88)',
  ink: '#000000',
  muted: 'rgba(0,0,0,0.52)',
  tertiary: 'rgba(0,0,0,0.28)',
  replyLine: 'rgba(20,20,24,0.12)',
  ok: '#28a745',
  warn: '#d97706',
  err: '#d70015',
  composerBg: '#ffffff',
  composerBorder: 'rgba(0,0,0,0.08)',
  userBubble: '#ffffff',
  userBubbleText: '#141416',
  eeveeBubble: 'rgba(20,20,24,0.11)',
  eeveeBubbleText: '#141416',
  errorBubble: '#fff0f0',
  receiptRead: 'rgba(0,0,0,0.72)',
  sendBg: '#171717',
  sendFg: '#ffffff',
  sendDisabledFg: 'rgba(255,255,255,0.85)',
  link: '#2f5fd6',
  inlineLink: 'rgba(20,20,24,0.72)',
  replyCount: '#0a84ff',
  authBg: '#ffffff',
  authFieldBg: '#ffffff',
  authFieldBorder: '#e8e8e8',
};

export const UI_COLORS = { dark, light } as const;

/**
 * What the chat sits on: the plain background, then the orb's light blue, then its orange, softened, toward the composer. `at` is the distance
 * down the window (0 to 1). Only the chat has it; Settings stays plain. The web's copy is `--chat-backdrop`.
 */
const CHAT_BACKDROP = {
  light: [
    { at: 0.36, color: light.bg },
    { at: 0.48, color: '#eef1f2' },
    { at: 0.56, color: '#e6eff3' },
    { at: 0.65, color: '#f2ece6' },
    { at: 0.76, color: '#f9e1d2' },
    { at: 0.88, color: '#fccbb2' },
    { at: 1, color: '#f8b59c' },
  ],
  dark: [
    { at: 0.36, color: dark.bg },
    { at: 0.48, color: '#1c1f22' },
    { at: 0.56, color: '#1c2328' },
    { at: 0.65, color: '#242223' },
    { at: 0.76, color: '#2f2321' },
    { at: 0.88, color: '#3b241f' },
    { at: 1, color: '#472820' },
  ],
} as const;

const CHAT_BACKDROP_ARCH = {
  light: 'radial-gradient(120% 55% at 50% 0%, #f4f4f4 0%, rgba(244,244,244,0.85) 55%, rgba(244,244,244,0) 100%)',
  dark: 'radial-gradient(120% 55% at 50% 0%, #1c1c1f 0%, rgba(28,28,31,0.85) 55%, rgba(28,28,31,0) 100%)',
} as const;

/** The chat's background as a CSS gradient, which React Native reads too. */
export function chatBackdropGradient(scheme: keyof typeof CHAT_BACKDROP): string {
  const linear = `linear-gradient(to bottom, ${CHAT_BACKDROP[scheme].map((s) => `${s.color} ${Math.round(s.at * 100)}%`).join(', ')})`;
  return `${CHAT_BACKDROP_ARCH[scheme]}, ${linear}`;
}

/** The backdrop's color at one height, as "r,g,b", so a fade over the chat can melt into it. */
export function chatBackdropRgb(scheme: keyof typeof CHAT_BACKDROP, at: number): string {
  const stops = CHAT_BACKDROP[scheme];
  const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const next = stops.findIndex((s) => s.at >= at);
  if (next === 0) return channels(stops[0].color).join(',');
  if (next === -1) return channels(stops[stops.length - 1]!.color).join(',');
  const from = stops[next - 1]!;
  const to = stops[next]!;
  const mix = (at - from.at) / (to.at - from.at);
  const end = channels(to.color);
  return channels(from.color)
    .map((c, i) => Math.round(c + (end[i]! - c) * mix))
    .join(',');
}

/** Message text is a step larger on the phone, which is read at arm's length and has no zoom. */
export const MESSAGE_TEXT = {
  desktop: { fontSize: 15, lineHeight: 21 },
  phone: { fontSize: 16, lineHeight: 22 },
} as const;

/** Vertical rhythm inside a message bubble: tight like a text, with subtle separation for lists. */
export const MESSAGE_TYPOGRAPHY = {
  desktop: { paragraphGap: 8, introToListGap: 4, listItemGap: 4 },
  phone: { paragraphGap: 9, introToListGap: 4, listItemGap: 5 },
} as const;

/** `minWidth` keeps a word like "hi" a pill instead of a circle; its text is centered. */
export const MESSAGE_BUBBLE = { paddingX: 14, paddingY: 10, borderRadius: 18, minWidth: 50 } as const;

/** Cards fill the chat's width on phones, up to this. Desktop caps them at 380 (`CHAT_CARD_WIDTH_CLASS`). */
export const CHAT_CARD_PHONE_MAX_WIDTH = 440;

/** Images in the chat are as wide as the cards. Taller ones are cut at the bottom; opening one shows it whole. */
export const CHAT_IMAGE_MAX_HEIGHT = 420;

/**
 * Several images in one message: small squares, each with its own rounded corners. Three sit in a row,
 * the rest in two columns, so four are as tall as one image and narrower. Past `maxTiles`, the last
 * tile counts the rest. Tiles shrink when the row does not fit.
 */
export const IMAGE_ALBUM = { gap: 6, maxTiles: 4, tile: 116, moreFontSize: 22, moreOverlay: 'rgba(0,0,0,0.5)' } as const;

/** How many of an album's images get a tile, how many hide behind the last one, and the grid they sit in. */
export function albumLayout(count: number): { tiles: number; hidden: number; columns: number; width: number } {
  const tiles = Math.min(count, IMAGE_ALBUM.maxTiles);
  const columns = tiles === 3 ? 3 : 2;
  return { tiles, hidden: count - tiles, columns, width: columns * IMAGE_ALBUM.tile + (columns - 1) * IMAGE_ALBUM.gap };
}

/**
 * What a message opens with, which is what a reply's line has to reach: a text bubble, a card or image
 * as wide as the cards, or an album of the given width. `images` counts only those above the text.
 */
export type ReplyOpening = 'bubble' | 'card' | number;

export function replyOpening(images: number, hasText: boolean): ReplyOpening {
  if (images > 1) return albumLayout(images).width;
  return images === 1 || !hasText ? 'card' : 'bubble';
}

/** Several links in one message share a card, one row each. Every row's picture takes the same slot. */
export const LINK_GROUP = { slot: 48, badge: 36, pictureRadius: 12, gap: 12, paddingX: 14, paddingY: 10 } as const;

/**
 * Inline web links inside Eevee's message bubbles: a small site favicon tied to the first letter,
 * then lighter words on the text's baseline, wrapping with the sentence, underlined only on hover
 * and focus.
 */
export const INLINE_LINK = {
  /** Text alpha relative to surrounding bubble text (`color-mix(in oklab, currentColor 72%, transparent)`). */
  textAlpha: 0.72,
  /** Icon size relative to font size (`1.05em` on web). */
  iconScale: 1.05,
  /** Space between the icon and the first letter relative to font size (`0.3em` on web). */
  iconGapEm: 0.3,
  /** Baseline alignment shift relative to font size (`-0.16em` on web). */
  iconAlignEm: -0.16,
  /** Corner radius of the favicon image. */
  iconRadius: 3,
} as const;

/** A markdown file's card: its title over an inset preview. The preview's corners follow the card's. */
export const MARKDOWN_CARD = {
  inset: 8,
  previewRadius: MESSAGE_BUBBLE.borderRadius - 8,
  previewMaxHeight: 128,
  previewPaddingX: 14,
  previewPaddingY: 12,
  fadeHeight: 56,
} as const;

/** Space above a message: tight after one from the same sender, wider when the speaker changes. */
export const MESSAGE_GAP = { sameSender: 8, newSender: 20 } as const;

/** Vertical rhythm around centered session dividers and voice call rows. */
export const TIMELINE_GAP = {
  /** Space above and below a session divider or call row. */
  outer: 24,
  /** Space above the very first session divider at the top of the chat. */
  firstDividerTop: 4,
  /** Tight gap between a session divider and a call row that starts that session. */
  dividerToCall: 6,
} as const;

/**
 * The task pill in the chat. Insets run from the pill's outer edge to the mark, so the mark has
 * the same space on its left as above and below it: (height - mark) / 2.
 */
export const TASK_PILL = {
  height: 44,
  fontSize: 15,
  lineHeight: 20,
  gap: 10,
  /** Eevee's orb, while the task runs. */
  orb: { size: 18, inset: 13 },
  /** The status mark, once it stops. */
  icon: { size: 15, inset: 15 },
  endInset: 17,
  background: '#141416',
  border: 'rgba(255,255,255,0.08)',
} as const;

/** The running task's label: 50% white-mixed amber, pearl and cyan move sparingly through the letters. */
export const TASK_SHIMMER = {
  base: 'rgba(255,255,255,0.66)',
  amber: '#ffc59e',
  pearl: '#fffaf5',
  cyan: '#bff0ff',
  sweepMs: 2800,
} as const;

/** The menu of a held message: the web's dropdown menus at touch size. Rows sit inside the padding. */
export const MESSAGE_MENU = {
  width: 208,
  padding: 6,
  borderRadius: 18,
  gap: 2,
  /** Space between the focused bubble and the menu card below it. */
  menuGap: 10,
  /** Subtle lift scale applied to the held bubble when it fits comfortably. */
  focusScale: 1.04,
  /** Maximum fraction of the usable viewport height a focused bubble may sit away from center. */
  focusDriftRatio: 0.16,
  row: { height: 44, paddingX: 12, borderRadius: 12, gap: 12, fontSize: 16, icon: 20 },
  /** Date and time, at the bottom. */
  time: { height: 36, fontSize: 14 },
  height: 6 + 44 + 2 + 44 + 2 + 36 + 6,
} as const;

/**
 * Where a held bubble goes so its menu fits below it, between `top` and `bottom`.
 * Stays put when already near the middle; glides closer to center if too close to an edge;
 * clips long messages at the bottom so the menu always shows.
 */
export function menuPosition(input: {
  y: number;
  height: number;
  menuHeight: number;
  top: number;
  bottom: number;
}): { y: number; height: number; scale: number } {
  const gap = MESSAGE_MENU.menuGap;
  const available = Math.max(0, input.bottom - input.top);
  const lowest = input.bottom - input.menuHeight - gap;
  const maxHeight = Math.max(0, lowest - input.top);
  const height = Math.min(input.height, maxHeight);
  const groupHeight = height + gap + input.menuHeight;
  const idealY = input.top + Math.max(0, available - groupHeight) / 2;
  const maxDrift = Math.round(available * MESSAGE_MENU.focusDriftRatio);
  const centeredY = Math.max(idealY - maxDrift, Math.min(input.y, idealY + maxDrift));
  const y = Math.round(Math.max(input.top, Math.min(centeredY, lowest - height)));
  const scale = input.height <= maxHeight - 16 ? MESSAGE_MENU.focusScale : 1;
  return { y, height, scale };
}

/**
 * iMessage-style replies: the quote is an outline, and one line of the same stroke and color joins it
 * (or the parent bubble) to the reply. Same side: straight down across `gap`. Other side: down, then
 * around `cornerRadius` into the reply at the height of its first line. `edgeInset` is where the line
 * leaves the parent, on the flat part of the smallest bubble. A straight line touches both messages; a curved
 * one has round tips and stops `endGap` short of both. Also holds the swipe-to-reply distances.
 */
export const REPLY_THREAD = {
  strokeWidth: 1.5,
  cornerRadius: 16,
  edgeInset: 18,
  gap: 16,
  endGap: 6,
  /** With less space than this beside a card or album, the line goes straight down onto it instead. */
  minElbowRoom: 36,
  quote: { paddingX: 12, paddingY: 8, borderRadius: 16 },
  swipeThreshold: 52,
  swipeMax: 72,
} as const;

/** Eevee's typing dots: each hops in turn, left to right, then all rest before the next wave. */
export const TYPING_DOTS = {
  size: 8,
  gap: 4,
  lift: 6,
  restOpacity: 0.45,
  durationMs: 1300,
  staggerMs: 150,
} as const;

/**
 * New messages, the iMessage way: the chat slides up by exactly the room they take, and they come in from
 * below with it. Her typing dots grow into the reply on the same clock, so its bottom edge never moves.
 * Everything that moves uses `slideMs` and `ease`: a second duration or curve would pull rows apart.
 */
export const CHAT_MOTION = {
  slideMs: 420,
  ease: [0.32, 0.72, 0, 1],
  /** The typing bubble pops in from this scale, out of its bottom left corner. */
  dotsScale: 0.6,
  /** The reply's words scale up with the bubble from its top left corner. */
  textScale: 0.85,
  /** They fade in once the bubble is mostly open, or its edge would visibly cut through them. */
  textDelayMs: 120,
  textFadeMs: 220,
} as const;

/** "Sent · 9:15 AM" and "Read · 9:15 AM" under the newest message, icon on the left. Sent rolls up and out as Read rolls in from below. */
export const RECEIPT = { fontSize: 12, height: 16, icon: 15, gap: 4, marginTop: 8, endInset: 8, swapMs: 320, shift: 8 } as const;

/** The empty composer. Eevee is someone you message, not a prompt box. */
export const COMPOSER_PLACEHOLDER = 'Message Eevee';

/**
 * Composer text input grows comfortably (~10-13 lines) before scrolling, capped as a fraction
 * of the viewport so short screens and open phone keyboards keep the conversation visible.
 */
export const COMPOSER_MAX_HEIGHT = {
  desktop: 308,
  desktopViewportFraction: 0.4,
  phone: 280,
  phoneViewportFraction: 0.3,
} as const;

/**
 * Active voice call orb & stage sizing across phone (iOS/mobile web) and desktop.
 * - `floatingSize`: compact orb floating centered over the chat right above the composer.
 * - `expandedSize`: big orb centered in the full-screen voice stage when tapped or dragged up.
 * - `floatingGap`: clearance between the floating orb's bottom edge and the composer's top edge.
 * - `endButtonSize`: circular red End Call button beside the composer (matches single-line height).
 */
export const VOICE_CALL_UI = {
  floatingSize: { phone: 68, desktop: 64 },
  expandedSize: { phone: 164, desktop: 184 },
  floatingGap: { phone: 16, desktop: 18 },
  endButtonSize: { phone: 44, desktop: 44, mobileWeb: 44 },
  composerGap: 8,
  /** Drag progress threshold (fraction of travel) to commit expand or collapse without a flick. */
  commitProgress: 0.32,
  /** Vertical flick velocity (px/s) that commits expand (negative) or collapse (positive). */
  commitVelocity: 420,
} as const;

/**
 * On-brand pull-to-refresh across iPhone, web and desktop: Eevee's speech orb centered inside a
 * whisper-thin amber-to-cyan orbital progress ring. Rubber-bands past `threshold`, holds cleanly
 * at `holdOffset` while refreshing, and exits smoothly without ever starting from `scale(0)`.
 */
export const PULL_TO_REFRESH = {
  /** Rubber-banded pull distance (px) required to arm a refresh (~135px finger travel). */
  threshold: 56,
  /** Resting height (px) held open while the refresh runs. */
  holdOffset: 52,
  /** Asymptotic maximum rubber-band travel (px). */
  maxPull: 124,
  /** Rubber-band resistance coefficient for web/touch drags. */
  rubberbandFactor: 0.75,
  /** Diameter (px) of Eevee's logo mark inside the indicator. */
  orbSize: 26,
  /** Outer diameter (px) of the luminous orbital progress ring. */
  ringSize: 38,
  /** Stroke width (px) of the orbital progress ring. */
  ringStroke: 1.75,
  /** Starting scale when emerging — never `scale(0)`. */
  startScale: 0.9,
  /** Tactile micro-pulse scale peak at the threshold arming detent. */
  armPulseScale: 1.06,
  /** Progress at which opacity starts ramping in (ignores tiny accidental scroll nudges). */
  fadeStartProgress: 0.12,
  /** Progress at which opacity reaches 1. */
  fadeEndProgress: 0.65,
  /** Maximum subtle rotation (deg) coupled to the pull before arming. */
  pullRotateDeg: 18,
  /** Fraction of the ring circumference lit as an orbiting comet arc while refreshing. */
  spinnerArcFraction: 0.36,
  /** Duration (ms) of one calm orbital revolution while refreshing. */
  spinDurationMs: 1350,
  /** Minimum visible refresh dwell (ms) so fast cached refreshes never flicker. */
  minHoldMs: 480,
  /** Smooth settle spring parameters (Apple-style duration + dampingRatio). */
  settleSpring: { durationMs: 360, dampingRatio: 0.88 },
  /** Crisp exit duration (ms) once refreshing completes. */
  exitMs: 220,
  /** Signature Eevee ring gradient colors. */
  ringAmber: '#ff7014',
  ringCyan: '#66dbff',
  trackLight: 'rgba(0,0,0,0.065)',
  trackDark: 'rgba(255,255,255,0.09)',
} as const;

export type PullRefreshPhase = 'idle' | 'pulling' | 'refreshing' | 'exiting';

/** Apple-style rubber-band resistance: tracks responsively near zero, eases smoothly toward `maxPull`. */
export function pullRubberband(rawDelta: number, maxPull: number = PULL_TO_REFRESH.maxPull): number {
  if (rawDelta <= 0 || maxPull <= 0) return 0;
  const c = PULL_TO_REFRESH.rubberbandFactor;
  return (rawDelta * maxPull * c) / (maxPull + c * rawDelta);
}

/** Normalized `0..1` arming progress for a given pull distance (px). */
export function pullProgress(distance: number, threshold: number = PULL_TO_REFRESH.threshold): number {
  if (distance <= 0 || threshold <= 0) return 0;
  return Math.min(1, distance / threshold);
}

/**
 * Computes opacity, scale, vertical translation, tilt and ring arc for the pull-to-refresh mark.
 * Shared across web/desktop and mirrored on iPhone so every surface feels identical.
 */
export function pullIndicatorTransform(
  distance: number,
  phase: PullRefreshPhase,
  reducedMotion = false,
): { opacity: number; scale: number; translateY: number; rotateDeg: number; arcFraction: number } {
  const {
    fadeStartProgress,
    fadeEndProgress,
    startScale,
    pullRotateDeg,
    holdOffset,
    spinnerArcFraction,
  } = PULL_TO_REFRESH;

  if (distance <= 0.5 && phase === 'idle') {
    return { opacity: 0, scale: reducedMotion ? 1 : startScale, translateY: 0, rotateDeg: 0, arcFraction: 0 };
  }

  const p = pullProgress(distance);
  const exitRatio = Math.max(0, Math.min(1, distance / Math.max(1, holdOffset)));

  let opacity: number;
  let scaleProgress: number;
  let arcFraction: number;
  let rotateDeg: number;

  if (phase === 'refreshing') {
    opacity = Math.min(1, Math.max(0, distance / (holdOffset * 0.45)));
    scaleProgress = opacity;
    arcFraction = spinnerArcFraction;
    rotateDeg = 0;
  } else if (phase === 'exiting') {
    opacity = exitRatio;
    scaleProgress = exitRatio;
    arcFraction = spinnerArcFraction * exitRatio;
    rotateDeg = 0;
  } else {
    opacity = Math.min(1, Math.max(0, (p - fadeStartProgress) / (fadeEndProgress - fadeStartProgress)));
    scaleProgress = p;
    arcFraction = p;
    rotateDeg = reducedMotion ? 0 : (p - 1) * pullRotateDeg;
  }

  const scale = reducedMotion ? 1 : startScale + (1 - startScale) * scaleProgress;
  const translateY = reducedMotion
    ? 0
    : Math.min(distance * 0.5, holdOffset * 0.54 + Math.max(0, distance - holdOffset) * 0.22);

  return { opacity, scale, translateY, rotateDeg, arcFraction };
}
