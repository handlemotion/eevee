import { formatSessionDivider, MESSAGE_MENU } from '@eevee/shared';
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
import { TopEdgeBlur } from '../../modules/eevee-blur';
import { CopyIcon, ReplyIcon } from './icons';
import { Txt } from './kit';

export interface HeldMessage {
  entry: UserEntry | AssistantEntry;
  /** Where the bubble is on screen. */
  frame: { x: number; y: number; width: number; height: number };
  /** Puts the bubble back in the chat. */
  onClosed: () => void;
}

/** Opens the menu for a held bubble. */
export const HoldMessageContext = createContext<(held: HeldMessage) => void>(() => undefined);

/**
 * The header's native blur fades out towards its bottom, but its top quarter is even. Drawn this
 * many times taller than the screen and cropped, only that part shows.
 */
const BLUR_STRETCH = 4.2;
const ENTER_SPRING = { damping: 24, stiffness: 320, mass: 0.85, reduceMotion: ReduceMotion.System } as const;
const EXIT_TIMING = { duration: 180, easing: Easing.out(Easing.cubic), reduceMotion: ReduceMotion.System } as const;

/** The held bubble lifted over the blurred chat, with when it was sent and what can be done with it. */
export function MessageMenu({
  held,
  onReply,
  onCopy,
  onClose,
  children,
}: {
  held: HeldMessage;
  onReply: () => void;
  onCopy: () => void;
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
  const progress = useSharedValue(reduced ? 1 : 0);
  const closing = useRef(false);

  useEffect(() => {
    if (reduced) {
      progress.set(1);
      return;
    }
    progress.set(withSpring(1, ENTER_SPRING));
  }, [progress, reduced]);

  const dismiss = (after?: () => void) => {
    if (closing.current) return;
    closing.current = true;
    const finish = () => {
      if (after) after();
      else onClose();
    };
    if (reduced) {
      finish();
      return;
    }
    progress.set(
      withTiming(0, EXIT_TIMING, () => {
        scheduleOnRN(finish);
      }),
    );
  };

  const backdropStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.get(), [0, 1], [0, 1], Extrapolation.CLAMP),
  }));

  const bubbleStyle = useAnimatedStyle(() => {
    const p = progress.get();
    return {
      transform: [
        { translateY: interpolate(p, [0, 1], [frame.y - y, 0]) },
        { scale: interpolate(p, [0, 1], [1, scale]) },
      ],
    };
  });

  const menuStyle = useAnimatedStyle(() => {
    const p = progress.get();
    return {
      opacity: interpolate(p, [0, 0.35, 1], [0, 0.65, 1], Extrapolation.CLAMP),
      transform: [
        { translateY: interpolate(p, [0, 1], [-6, 0]) },
        { scale: interpolate(p, [0, 1], [0.9, 1]) },
      ],
    };
  });

  return (
    <View accessibilityViewIsModal onAccessibilityEscape={() => dismiss()} style={{ position: 'absolute', inset: 0 }}>
      {/* Outside the fade: iOS draws no blur inside a view that is partly transparent. */}
      <View pointerEvents="none" style={{ position: 'absolute', inset: 0, overflow: 'hidden' }}>
        <TopEdgeBlur style={{ position: 'absolute', top: 0, left: 0, right: 0, height: window.height * BLUR_STRETCH }} />
      </View>
      <Animated.View style={[{ position: 'absolute', inset: 0 }, backdropStyle]}>
        <Pressable
          onPress={() => dismiss()}
          accessibilityLabel="Close menu"
          style={{ position: 'absolute', inset: 0, backgroundColor: colors.backdropBg }}
        />
      </Animated.View>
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
            borderRadius: 24,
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
