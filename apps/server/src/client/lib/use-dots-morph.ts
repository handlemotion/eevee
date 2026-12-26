import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { MESSAGE_BUBBLE } from '@eevee/shared';
import { animateChat } from './chat-slide.js';

/**
 * Grows the typing bubble into the reply. The reply is laid out at its final size at once and uncovered
 * from the size of the dots, so its text never reflows and its bottom edge holds still while the chat slides.
 */
export function useDotsMorph(typing: boolean): { bubbleRef: RefObject<HTMLDivElement | null>; fromDots: boolean } {
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const dots = useRef<{ width: number; height: number } | null>(null);
  const [fromDots, setFromDots] = useState(typing);
  if (typing && !fromDots) setFromDots(true);

  useLayoutEffect(() => {
    const bubble = bubbleRef.current;
    if (!bubble) return;
    const { offsetWidth: width, offsetHeight: height } = bubble;
    if (typing) {
      dots.current = { width, height };
      return;
    }
    const from = dots.current;
    dots.current = null;
    if (!from) return;
    const round = `round ${MESSAGE_BUBBLE.borderRadius}px`;
    const animation = animateChat(bubble, [
      { clipPath: `inset(0 ${Math.max(0, width - from.width)}px ${Math.max(0, height - from.height)}px 0 ${round})` },
      { clipPath: `inset(0 0 0 0 ${round})` },
    ]);
    return () => animation?.cancel();
  }, [typing]);

  return { bubbleRef, fromDots };
}
