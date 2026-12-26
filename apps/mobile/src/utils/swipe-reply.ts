/** Direction (+1 right for Eevee, -1 left for user) and pan offsets for swipe-to-reply. */
export function swipeReplyConfig(mine: boolean): {
  dir: 1 | -1;
  activeOffsetX: number;
  failOffsetX: number;
} {
  return mine
    ? { dir: -1, activeOffsetX: -20, failOffsetX: 10 }
    : { dir: 1, activeOffsetX: 20, failOffsetX: -10 };
}

/** Signed horizontal drag distance along a bubble's swipe-to-reply direction, damped past `threshold`. */
export function swipeReplyDrag(
  translationX: number,
  dir: 1 | -1,
  threshold: number,
  max: number,
): { raw: number; dragX: number } {
  'worklet';
  const raw = Math.max(0, translationX * dir);
  const damped = raw <= threshold ? raw : threshold + (raw - threshold) * 0.25;
  return { raw, dragX: raw === 0 ? 0 : Math.min(max, damped) * dir };
}

/** Whether releasing a swipe should open the reply thread (crossed threshold or fast flick in direction). */
export function shouldCommitSwipeReply(
  crossed: boolean,
  translationX: number,
  velocityX: number,
  dir: 1 | -1,
): boolean {
  'worklet';
  return crossed || (velocityX * dir > 650 && translationX * dir > 24);
}
