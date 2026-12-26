import { formatSessionDivider, MESSAGE_BUBBLE, MESSAGE_MENU } from '@eevee/shared';
import { createContext, type ReactNode, useEffect, useRef } from 'react';
import { Pressable, useWindowDimensions, View } from 'react-native';
import { KeyboardController } from 'react-native-keyboard-controller';
import Animated, {
  Easing,
  Extrapolation,
  interpolate,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';
import { useTheme } from '@/theme';
import type { AssistantEntry, UserEntry } from '@/utils/chat-timeline';
import { MENU_GAP, menuPosition } from '@/utils/menu-position';
import { CopyIcon, ReplyIcon } from './icons';
import { Txt } from './kit';

export interface HeldMessage {
  entry: UserEntry | AssistantEntry;
  /** Shown as one bubble in the chat, so its copy is too. */
  whole?: boolean;
  /** Where the bubble is on screen. */
  frame: { x: number; y: number; width: number; height: number };
  /** Puts the bubble back in the chat. */
  onClosed: () => void;
}

/** Opens the menu for a held bubble. */
export const HoldMessageContext = createContext<(held: HeldMessage) => void>(() => undefined);

const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const ENTER_SPRING = { duration: 320, dampingRatio: 0.82, reduceMotion: ReduceMotion.System } as const;
const EXIT_TIMING = { duration: 180, easing: EASE_OUT, reduceMotion: ReduceMotion.System } as const;
const REDUCED_TIMING = { duration: 120, easing: EASE_OUT } as const;

/** The held bubble lifted over the blurred chat, with when it was sent and what can be done with it. */
export function MessageMenu({
  held,
  onReply,
  onCopy,
  onClosing,
  onClose,
  children,
}: {
  held: HeldMessage;
  onReply: () => void;
  onCopy: () => void;
  /** Fired the moment dismissal starts so the shared blur fades out in lockstep. */
  onClosing: () => void;
  onClose: () => void;
  /** A copy of the bubble. */
  children: ReactNode;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const reduced = useReducedMotion();
  const { frame, entry } = held;
  const mine = entry.kind === 'user';
  const keyboard = KeyboardController.isVisible() ? KeyboardController.state().height : 0;
  const { y, height, scale } = menuPosition({
    y: frame.y,
    height: frame.height,
    menuHeight: MESSAGE_MENU.height,
    top: insets.top + 8,
    bottom: window.height - Math.max(insets.bottom, keyboard) - 8,
  });
  const edge = mine ? { right: window.width - frame.x - frame.width } : { left: frame.x };
  const progress = useSharedValue(0);
  const closing = useRef(false);

  useEffect(() => {
    progress.set(reduced ? withTiming(1, REDUCED_TIMING) : withSpring(1, ENTER_SPRING));
  }, [progress, reduced]);

  const dismiss = (after?: () => void) => {
    if (closing.current) return;
    closing.current = true;
    onClosing();
    const finish = () => {
      if (after) after();
      else onClose();
    };
    progress.set(
      withTiming(0, reduced ? REDUCED_TIMING : EXIT_TIMING, (finished) => {
        if (finished) scheduleOnRN(finish);
      }),
    );
  };

  const bubbleStyle = useAnimatedStyle(() => {
    const p = progress.get();
    if (reduced) return { opacity: interpolate(p, [0, 1], [0, 1], Extrapolation.CLAMP) };
    return {
      transform: [
        { translateY: interpolate(p, [0, 1], [frame.y - y, 0]) },
        { scale: interpolate(p, [0, 1], [1, scale]) },
      ],
    };
  });

  const menuStyle = useAnimatedStyle(() => {
    const p = progress.get();
    const opacity = interpolate(p, [0, 0.35, 1], [0, 0.7, 1], Extrapolation.CLAMP);
    if (reduced) return { opacity };
    return {
      opacity,
      transform: [
        { translateY: interpolate(p, [0, 1], [-6, 0]) },
        { scale: interpolate(p, [0, 1], [0.92, 1]) },
      ],
    };
  });

  return (
    <View accessibilityViewIsModal onAccessibilityEscape={() => dismiss()} style={{ position: 'absolute', inset: 0 }}>
      <Pressable onPress={() => dismiss()} accessibilityLabel="Close menu" style={{ position: 'absolute', inset: 0 }} />
      <Animated.View
        pointerEvents="none"
        style={[
          // A point of slack, so rounding never wraps the text differently from the original.
          {
            position: 'absolute',
            top: y,
            ...edge,
            height,
            minWidth: frame.width,
            maxWidth: frame.width + 1,
            overflow: 'hidden',
            borderRadius: MESSAGE_BUBBLE.borderRadius,
            // React Native's processTransformOrigin requires horizontal keyword before vertical.
            transformOrigin: mine ? 'right center' : 'left center',
          },
          bubbleStyle,
        ]}
      >
        {children}
      </Animated.View>
      <Animated.View
        style={[
          {
            position: 'absolute',
            top: y + height + MENU_GAP,
            ...edge,
            width: MESSAGE_MENU.width,
            height: MESSAGE_MENU.height,
            padding: MESSAGE_MENU.padding,
            gap: MESSAGE_MENU.gap,
            borderRadius: MESSAGE_MENU.borderRadius,
            borderCurve: 'continuous',
            backgroundColor: colors.surfaceElevated,
            boxShadow: `0 0 0 1px ${colors.cardBorder}, ${colors.shadow}`,
            transformOrigin: mine ? 'top right' : 'top left',
          },
          menuStyle,
        ]}
      >
        <MenuItem label="Reply" icon={<ReplyIcon size={MESSAGE_MENU.row.icon} color={colors.muted} />} onPress={onReply} />
        <MenuItem
          label="Copy"
          icon={<CopyIcon size={MESSAGE_MENU.row.icon} color={colors.muted} />}
          onPress={() => dismiss(onCopy)}
        />
        <View style={{ height: MESSAGE_MENU.time.height, justifyContent: 'center', paddingHorizontal: MESSAGE_MENU.row.paddingX }}>
          <Txt size={MESSAGE_MENU.time.fontSize} color="muted" numberOfLines={1} maxFontSizeMultiplier={1.2}>
            {formatSessionDivider(entry.at)}
          </Txt>
        </View>
      </Animated.View>
    </View>
  );
}

function MenuItem({ label, icon, onPress }: { label: string; icon: ReactNode; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="menuitem"
      accessibilityLabel={label}
      style={({ pressed }) => ({
        height: MESSAGE_MENU.row.height,
        flexDirection: 'row',
        alignItems: 'center',
        gap: MESSAGE_MENU.row.gap,
        paddingHorizontal: MESSAGE_MENU.row.paddingX,
        borderRadius: MESSAGE_MENU.row.borderRadius,
        borderCurve: 'continuous',
        backgroundColor: pressed ? colors.rowPressed : 'transparent',
      })}
    >
      {icon}
      <Txt size={MESSAGE_MENU.row.fontSize} maxFontSizeMultiplier={1.2}>
        {label}
      </Txt>
    </Pressable>
  );
}
