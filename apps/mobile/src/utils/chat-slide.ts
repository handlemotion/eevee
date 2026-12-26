import { CHAT_MOTION, MESSAGE_BUBBLE, MESSAGE_TEXT, TYPING_DOTS } from '@eevee/shared';
import {
  Easing,
  makeMutable,
  ReduceMotion,
  withDelay,
  withTiming,
  type EntryAnimationsValues,
  type LayoutAnimationsValues,
} from 'react-native-reanimated';

/**
 * New messages push the chat up the iMessage way. Rows glide from where they were, new ones come in from
 * below and the typing dots grow into the reply, all with this one timing, on the UI thread.
 */
const TIMING = {
  duration: CHAT_MOTION.slideMs,
  easing: Easing.bezier(...CHAT_MOTION.ease),
  reduceMotion: ReduceMotion.System,
} as const;

const TEXT_FADE = {
  duration: CHAT_MOTION.textFadeMs,
  easing: Easing.out(Easing.ease),
  reduceMotion: ReduceMotion.System,
} as const;

/** Further up, the list holds the reader's place by itself, so its rows must not glide too. */
const atEnd = makeMutable(true);
/** Until then a card is resizing on its own spring, frame by frame. Rows follow it exactly. */
const resizingUntil = makeMutable(0);

/** The resize spring (`RESIZE_SPRING`) is at rest after this long. */
const RESIZE_SETTLE_MS = 800;

export function setChatAtEnd(value: boolean): void {
  atEnd.set(value);
}

/** Call right before a card inside a row starts to resize itself. */
export function followResize(): void {
  resizingUntil.set(Date.now() + RESIZE_SETTLE_MS);
}

const rowSlide = (values: LayoutAnimationsValues) => {
  'worklet';
  if (!atEnd.get() || Date.now() < resizingUntil.get()) {
    return {
      initialValues: {
        originX: values.targetOriginX,
        originY: values.targetOriginY,
        width: values.targetWidth,
        height: values.targetHeight,
      },
      animations: {},
    };
  }
  return {
    initialValues: {
      originX: values.targetOriginX,
      originY: values.currentOriginY,
      width: values.targetWidth,
      height: values.currentHeight,
    },
    animations: {
      originY: withTiming(values.targetOriginY, TIMING),
      height: withTiming(values.targetHeight, TIMING),
    },
  };
};

/** For the list's `itemLayoutAnimation`, which takes a builder. */
export const ROW_SLIDE = { build: () => rowSlide };

/** A new row starts right below the chat, which moves up by the same distance. */
export const rowEnter = (values: EntryAnimationsValues) => {
  'worklet';
  return {
    initialValues: { transform: [{ translateY: values.targetHeight }] },
    animations: { transform: [{ translateY: withTiming(0, TIMING) }] },
  };
};

/** The typing bubble pops out of its bottom left corner. */
export const dotsEnter = () => {
  'worklet';
  return {
    initialValues: { opacity: 0, transform: [{ scale: CHAT_MOTION.dotsScale }] },
    animations: { opacity: withTiming(1, TIMING), transform: [{ scale: withTiming(1, TIMING) }] },
  };
};

export const DOTS_SIZE = {
  width: Math.max(MESSAGE_BUBBLE.minWidth, TYPING_DOTS.size * 3 + TYPING_DOTS.gap * 2 + MESSAGE_BUBBLE.paddingX * 2),
  height: MESSAGE_TEXT.phone.lineHeight + MESSAGE_BUBBLE.paddingY * 2,
} as const;

/** The reply is laid out at its final size at once and uncovered from the size of the dots. */
export const growFromDots = (values: EntryAnimationsValues) => {
  'worklet';
  return {
    initialValues: { width: DOTS_SIZE.width, height: DOTS_SIZE.height },
    animations: {
      width: withTiming(values.targetWidth, TIMING),
      height: withTiming(values.targetHeight, TIMING),
    },
  };
};

/** Its words scale up with it, and fade in once it is mostly open. Needs `transformOrigin: 'top left'`. */
export const replyTextEnter = () => {
  'worklet';
  return {
    initialValues: { opacity: 0, transform: [{ scale: CHAT_MOTION.textScale }] },
    animations: {
      opacity: withDelay(CHAT_MOTION.textDelayMs, withTiming(1, TEXT_FADE), ReduceMotion.System),
      transform: [{ scale: withTiming(1, TIMING) }],
    },
  };
};
