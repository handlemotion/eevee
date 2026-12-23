import { formatSessionDivider } from '@eevee/shared';
import { createContext, type ReactNode } from 'react';
import { Pressable, useWindowDimensions, View } from 'react-native';
import { KeyboardController } from 'react-native-keyboard-controller';
import Animated, { cubicBezier, FadeIn, FadeOut, ReduceMotion, useReducedMotion } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '@/theme';
import type { AssistantEntry, UserEntry } from '@/utils/chat-timeline';
import { MENU_GAP, menuPosition } from '@/utils/menu-position';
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

const MENU_WIDTH = 220;
const HEADER = 36;
const ROW = 46;
const MENU_HEIGHT = HEADER + ROW * 2;
const EASE_OUT = cubicBezier(0.23, 1, 0.32, 1);

/** The held bubble lifted over the dimmed chat, with when it was sent and what can be done with it. */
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
  const { y, height } = menuPosition({
    y: frame.y,
    height: frame.height,
    menuHeight: MENU_HEIGHT,
    top: insets.top + 8,
    bottom: window.height - Math.max(insets.bottom, keyboard) - 8,
  });
  const edge = mine ? { right: window.width - frame.x - frame.width } : { left: frame.x };
  const move = (from: object, to: object) =>
    reduced ? null : { animationName: { from, to }, animationDuration: 220, animationTimingFunction: EASE_OUT };

  return (
    <Animated.View
      entering={FadeIn.duration(160).reduceMotion(ReduceMotion.System)}
      exiting={FadeOut.duration(130).reduceMotion(ReduceMotion.System)}
      accessibilityViewIsModal
      onAccessibilityEscape={onClose}
      style={{ position: 'absolute', inset: 0 }}
    >
      <Pressable
        onPress={onClose}
        accessibilityLabel="Close menu"
        style={{ position: 'absolute', inset: 0, backgroundColor: 'rgba(0,0,0,0.45)' }}
      />
      <Animated.View
        pointerEvents="none"
        style={[
          // A point of slack, so rounding never wraps the text differently from the original.
          { position: 'absolute', top: y, ...edge, height, minWidth: frame.width, maxWidth: frame.width + 1, overflow: 'hidden', borderRadius: 24 },
          move({ transform: [{ translateY: frame.y - y }] }, { transform: [{ translateY: 0 }] }),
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
            width: MENU_WIDTH,
            height: MENU_HEIGHT,
            borderRadius: 16,
            borderCurve: 'continuous',
            backgroundColor: colors.surfaceElevated,
            boxShadow: colors.shadow,
            transformOrigin: mine ? 'top right' : 'top left',
          },
          move({ transform: [{ scale: 0.9 }] }, { transform: [{ scale: 1 }] }),
        ]}
      >
        <View style={{ height: HEADER, justifyContent: 'center', paddingHorizontal: 16 }}>
          <Txt size={12.5} color="muted" maxFontSizeMultiplier={1.2}>
            {formatSessionDivider(entry.at)}
          </Txt>
        </View>
        <MenuItem label="Reply" icon={<ReplyIcon size={18} color={colors.text} />} onPress={onReply} />
        <MenuItem label="Copy" icon={<CopyIcon size={18} color={colors.text} />} onPress={onCopy} last />
      </Animated.View>
    </Animated.View>
  );
}

function MenuItem({ label, icon, onPress, last }: { label: string; icon: ReactNode; onPress: () => void; last?: boolean }) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="menuitem"
      accessibilityLabel={label}
      style={({ pressed }) => ({
        height: ROW,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        borderTopWidth: 1,
        borderColor: colors.rowDivider,
        ...(last ? { borderBottomLeftRadius: 16, borderBottomRightRadius: 16 } : {}),
        backgroundColor: pressed ? colors.rowPressed : 'transparent',
      })}
    >
      <Txt size={16} maxFontSizeMultiplier={1.2}>
        {label}
      </Txt>
      {icon}
    </Pressable>
  );
}
