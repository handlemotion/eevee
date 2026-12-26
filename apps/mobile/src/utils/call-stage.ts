import { VOICE_CALL_UI } from '@eevee/shared';

export interface MobileCallStageMetrics {
  stageHeight: number;
  floatingCenterY: number;
  expandedCenterY: number;
  travelY: number;
  floatingScale: number;
  expandedScale: number;
}

const COMMIT_PROGRESS = VOICE_CALL_UI.commitProgress;
const COMMIT_VELOCITY = VOICE_CALL_UI.commitVelocity;

/**
 * UI-thread worklet geometry for the mobile call orb stage. Mirrors `computeCallStageMetrics` in
 * `@eevee/shared` with `'worklet'` annotations so Reanimated executes every frame off the JS thread.
 */
export function computeMobileCallStageMetrics(
  viewportHeight: number,
  topBoundary: number,
  composerTopFromBottom: number,
  floatingSize: number,
  expandedSize: number,
  floatingGap: number,
): MobileCallStageMetrics {
  'worklet';
  const stageHeight = Math.max(120, viewportHeight - topBoundary - composerTopFromBottom);
  const floatingCenterY = composerTopFromBottom + floatingGap + floatingSize / 2;
  const maxExpandedDiameter = Math.min(expandedSize, Math.max(floatingSize, stageHeight - 28));
  const expandedCenterY = Math.max(floatingCenterY + 1, composerTopFromBottom + stageHeight / 2);
  const travelY = Math.max(1, expandedCenterY - floatingCenterY);
  return {
    stageHeight,
    floatingCenterY,
    expandedCenterY,
    travelY,
    floatingScale: floatingSize / expandedSize,
    expandedScale: maxExpandedDiameter / expandedSize,
  };
}

/** Soft iOS-style rubber-band resistance past `[0, 1]` during an interactive drag. */
export function rubberbandMobileCallProgress(raw: number, limit = 0.14): number {
  'worklet';
  if (raw >= 0 && raw <= 1) return raw;
  const overshoot = raw > 1 ? raw - 1 : -raw;
  const damped = (overshoot * limit) / (limit + overshoot);
  return raw > 1 ? 1 + damped : -damped;
}

/** Decides whether releasing a drag settles in expanded full-screen orb (`true`) or floating (`false`). */
export function shouldExpandMobileCallStage(
  rawProgress: number,
  velocityY: number,
  wasExpanded: boolean,
): boolean {
  'worklet';
  if (velocityY <= -COMMIT_VELOCITY) return true;
  if (velocityY >= COMMIT_VELOCITY) return false;
  return wasExpanded ? rawProgress > 1 - COMMIT_PROGRESS : rawProgress >= COMMIT_PROGRESS;
}
