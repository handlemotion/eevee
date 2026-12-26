import { VOICE_CALL_UI } from './ui.js';

export interface CallStageMetrics {
  /** Height of the open canvas between the top header and the composer top. */
  stageHeight: number;
  /** Floating orb center distance above the bottom of the screen. */
  floatingCenterY: number;
  /** Expanded orb center distance above the bottom of the screen. */
  expandedCenterY: number;
  /** Vertical travel in pixels from floating center to expanded center. */
  travelY: number;
  /** Scale applied to the base expanded orb when floating (progress = 0). */
  floatingScale: number;
  /** Scale applied to the base expanded orb when expanded (progress = 1), shrunk on very short viewports. */
  expandedScale: number;
}

/**
 * Geometry for transitioning the voice call orb from floating above the composer (`progress = 0`)
 * to centered as a large orb filling the open canvas above the composer (`progress = 1`).
 */
export function computeCallStageMetrics(input: {
  viewportHeight: number;
  topBoundary: number;
  composerTopFromBottom: number;
  floatingSize: number;
  expandedSize: number;
  floatingGap: number;
}): CallStageMetrics {
  const stageHeight = Math.max(120, input.viewportHeight - input.topBoundary - input.composerTopFromBottom);
  const floatingCenterY = input.composerTopFromBottom + input.floatingGap + input.floatingSize / 2;
  const maxExpandedDiameter = Math.min(input.expandedSize, Math.max(input.floatingSize, stageHeight - 28));
  const expandedCenterY = Math.max(floatingCenterY + 1, input.composerTopFromBottom + stageHeight / 2);
  const travelY = Math.max(1, expandedCenterY - floatingCenterY);
  return {
    stageHeight,
    floatingCenterY,
    expandedCenterY,
    travelY,
    floatingScale: input.floatingSize / input.expandedSize,
    expandedScale: maxExpandedDiameter / input.expandedSize,
  };
}

/** Soft iOS-style rubber-band resistance past `[0, 1]` during an interactive drag. */
export function rubberbandCallProgress(raw: number, limit = 0.14): number {
  if (raw >= 0 && raw <= 1) return raw;
  const overshoot = raw > 1 ? raw - 1 : -raw;
  const damped = (overshoot * limit) / (limit + overshoot);
  return raw > 1 ? 1 + damped : -damped;
}

/**
 * Decides whether releasing a drag settles in the expanded full-screen orb (`true`) or back over
 * the chat (`false`). Dragging UP has negative `velocityY`; dragging DOWN ("scroll back up") has
 * positive `velocityY`.
 */
export function shouldExpandCallStage(
  rawProgress: number,
  velocityY: number,
  wasExpanded: boolean,
  commitProgress: number = VOICE_CALL_UI.commitProgress,
  commitVelocity: number = VOICE_CALL_UI.commitVelocity,
): boolean {
  if (velocityY <= -commitVelocity) return true;
  if (velocityY >= commitVelocity) return false;
  return wasExpanded ? rawProgress > 1 - commitProgress : rawProgress >= commitProgress;
}

/** Chat thread opacity as the orb takes over the screen: stays crisp mid-pull, fades cleanly near top. */
export function callChatOpacity(progress: number): number {
  const p = Math.min(1, Math.max(0, progress));
  if (p <= 0.72) return 1;
  return Math.max(0, 1 - (p - 0.72) / 0.28);
}
