import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Keyboard, useWindowDimensions, View } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import Animated, { ReduceMotion, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useNotifications } from '@/hooks/use-notifications';
import { useTheme } from '@/theme';
import { Chat } from './chat';
import { SettingsIndex } from './settings/settings-index';

const SETTLE = { duration: 380, dampingRatio: 1, reduceMotion: ReduceMotion.System } as const;

// Worklets can carry a plain function to the UI thread, but not the Keyboard object itself.
const dismissKeyboard = () => Keyboard.dismiss();

/** The chat, with the settings index one page to its right. Opens from the avatar or a swipe. */
export function Home() {
  const router = useRouter();
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const [open, setOpen] = useState(false);
  /** 0 shows the chat, 1 the settings index. */
  const page = useSharedValue(0);
  const start = useSharedValue(0);

  const show = (next: boolean) => {
    if (next) dismissKeyboard();
    setOpen(next);
    page.set(withSpring(next ? 1 : 0, SETTLE));
  };

  useNotifications(() => {
    if (router.canDismiss()) router.dismissAll();
    show(false);
  });

  const pan = usePanGesture({
    activeOffsetX: open ? [-1000, 18] : [-18, 1000],
    failOffsetY: [-14, 14],
    onActivate: () => {
      start.set(page.get());
      scheduleOnRN(dismissKeyboard);
    },
    onUpdate: (e) => {
      const next = start.get() - e.translationX / width;
      page.set(Math.min(1, Math.max(0, next)));
    },
    onDeactivate: (e) => {
      const velocity = -e.velocityX / width;
      // A flick counts even when the finger barely moved.
      const target = page.get() + velocity * 0.18 > 0.5 ? 1 : 0;
      page.set(withSpring(target, { ...SETTLE, velocity }));
      scheduleOnRN(setOpen, target === 1);
    },
  });

  const chatStyle = useAnimatedStyle(() => ({ transform: [{ translateX: -page.get() * width }] }));
  const settingsStyle = useAnimatedStyle(() => ({ transform: [{ translateX: (1 - page.get()) * width }] }));
  const fill = { position: 'absolute', inset: 0 } as const;

  return (
    <GestureDetector gesture={pan}>
      <View style={{ flex: 1, overflow: 'hidden', backgroundColor: colors.bg }}>
        <Animated.View style={[fill, chatStyle]} accessibilityElementsHidden={open} pointerEvents={open ? 'none' : 'auto'}>
          <Chat onOpenSettings={() => show(true)} />
        </Animated.View>
        <Animated.View style={[fill, settingsStyle]} accessibilityElementsHidden={!open} pointerEvents={open ? 'auto' : 'none'}>
          <SettingsIndex visible={open} onClose={() => show(false)} />
        </Animated.View>
      </View>
    </GestureDetector>
  );
}
