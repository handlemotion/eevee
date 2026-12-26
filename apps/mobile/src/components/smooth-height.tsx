import type { ReactNode } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { followResize } from '@/utils/chat-slide';
import Animated, { ReduceMotion, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';

/** The web client's card spring (SmoothResize.tsx). */
export const RESIZE_SPRING = { stiffness: 195, damping: 27, mass: 1, reduceMotion: ReduceMotion.System } as const;

/** Glides to its content's new height, so a card that grows or shrinks moves the chat smoothly. */
export function SmoothHeight({ style, children }: { style?: StyleProp<ViewStyle>; children: ReactNode }) {
  const height = useSharedValue<number | null>(null);
  const animated = useAnimatedStyle(() => {
    const value = height.get();
    return value === null ? {} : { height: value };
  });
  return (
    <Animated.View style={[{ overflow: 'hidden' }, style, animated]}>
      <View
        style={{ flexShrink: 0 }}
        onLayout={(e) => {
          const next = e.nativeEvent.layout.height;
          if (height.get() !== null) followResize();
          height.set(height.get() === null ? next : withSpring(next, RESIZE_SPRING));
        }}
      >
        {children}
      </View>
    </Animated.View>
  );
}
