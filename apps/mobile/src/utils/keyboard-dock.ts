/**
 * Pure math for the keyboard-linked composer dock and photo tray handoff.
 * Kept React-Native-free so it can be unit-tested directly with Node.
 */

export const INDICATOR_SLACK = 16;
export const COMPOSER_GAP = 8;

/** Bottom safe-area slack the composer gives back as the keyboard or photo tray rises. */
export function restingInset(safeAreaBottom: number, gap = COMPOSER_GAP): number {
  return Math.max(safeAreaBottom - gap, 0);
}

/** Normalized 0..1 progress for a dock height relative to its full target height. */
export function clampProgress(height: number, fullHeight: number): number {
  if (height <= 0) return 0;
  if (fullHeight <= 0) return 1;
  return Math.min(1, Math.max(0, height / fullHeight));
}

/** Linearly clamps `progress` into `[0, 1]` and interpolates out `rest` slack as the dock rises. */
export function dockOffset(progress: number, rest: number): number {
  const p = Math.min(1, Math.max(0, progress));
  return p * rest;
}

/**
 * Computes the single unified UI-thread `translateY` for the floating composer dock.
 * Collapses the resting bottom safe-area slack (`rest`) as progress moves `0 -> 1`,
 * so the composer hugs the keyboard or photo tray with zero extra gap and never double-lifts.
 */
export function dockTranslateY(kbHeight: number, trayHeight: number, progress: number, rest: number): number {
  const h = Math.max(Math.max(0, kbHeight), Math.max(0, trayHeight));
  const offset = dockOffset(progress, rest);
  const shift = h - offset;
  return shift === 0 ? 0 : -shift;
}

/** Effective lift above the closed resting position for a keyboard or photo tray height. */
export function dockTargetLift(kbHeight: number, trayHeight: number, rest: number): number {
  const effectiveHeight = Math.max(Math.max(0, kbHeight), Math.max(0, trayHeight));
  return Math.max(0, effectiveHeight - rest);
}

/**
 * Extra bottom padding needed by `KeyboardChatScrollView` for the photo tray beyond what
 * the native keyboard lift already applies. Keeps keyboard <-> photo tray handoffs from double-lifting.
 */
export function trayExtraPadding(kbHeight: number, trayHeight: number, rest: number): number {
  const kbLift = Math.max(0, Math.max(0, kbHeight) - rest);
  const trayLift = Math.max(0, Math.max(0, trayHeight) - rest);
  return Math.max(0, trayLift - kbLift);
}
