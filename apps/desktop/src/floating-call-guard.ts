export interface RectLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PointLike {
  x: number;
  y: number;
}

export interface FloatingCallActivationContext {
  now: number;
  orbVisible: boolean;
  lastFloatingCallActionAt: number;
  lastExplicitChatShowAt: number;
  cursor: PointLike | null;
  buttonBounds: readonly RectLike[];
  actionGraceMs?: number;
  explicitShowGraceMs?: number;
  hitPaddingPx?: number;
}

const DEFAULT_ACTION_GRACE_MS = 750;
const DEFAULT_EXPLICIT_SHOW_GRACE_MS = 500;
const DEFAULT_HIT_PADDING_PX = 14;

export function isPointInAnyRect(
  point: PointLike | null,
  rects: readonly RectLike[],
  pad = DEFAULT_HIT_PADDING_PX,
): boolean {
  if (point === null) return false;
  for (const rect of rects) {
    if (
      point.x >= rect.x - pad &&
      point.x <= rect.x + rect.width + pad &&
      point.y >= rect.y - pad &&
      point.y <= rect.y + rect.height + pad
    ) {
      return true;
    }
  }
  return false;
}

/**
 * On macOS, clicking the floating call button windows (mute / end call) can
 * activate the Electron app on mousedown before the renderer click IPC arrives,
 * either firing `app.on('activate')` when the chat window is hidden or raising
 * and focusing an already-visible background chat window.
 */
export function shouldSuppressFloatingCallActivation(
  ctx: FloatingCallActivationContext,
): boolean {
  const explicitGrace = ctx.explicitShowGraceMs ?? DEFAULT_EXPLICIT_SHOW_GRACE_MS;
  if (ctx.lastExplicitChatShowAt > 0 && ctx.now - ctx.lastExplicitChatShowAt < explicitGrace) {
    return false;
  }

  const actionGrace = ctx.actionGraceMs ?? DEFAULT_ACTION_GRACE_MS;
  if (ctx.lastFloatingCallActionAt > 0 && ctx.now - ctx.lastFloatingCallActionAt < actionGrace) {
    return true;
  }

  if (!ctx.orbVisible) {
    return false;
  }

  return isPointInAnyRect(ctx.cursor, ctx.buttonBounds, ctx.hitPaddingPx ?? DEFAULT_HIT_PADDING_PX);
}
