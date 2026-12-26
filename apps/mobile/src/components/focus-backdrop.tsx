import { Host } from '@expo/ui';
import { Rectangle } from '@expo/ui/swift-ui';
import { Animation, animation, foregroundStyle, ignoreSafeArea, opacity } from '@expo/ui/swift-ui/modifiers';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import Animated, { Easing, ReduceMotion, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';
import { useTheme } from '@/theme';

export type BackdropMode = 'menu' | 'thread';

const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const ENTER_MS = 220;
const EXIT_MS = 200;
const REDUCED_MS = 120;
/**
 * Calibrated over SwiftUI's ultraThin material so the blur reads cleanly in light and dark mode.
 * Light mode uses a lighter veil for the reply thread so the chat gradient still glows through.
 */
const TINT_OPACITY: Record<'dark' | 'light', Record<BackdropMode, number>> = {
  dark: { menu: 0.72, thread: 0.9 },
  light: { menu: 0.72, thread: 0.36 },
};

/**
 * Full-screen frosted blur behind the hold menu and reply thread.
 *
 * Uses SwiftUI's native `Material` with its own `.opacity` + `.animation` so iOS animates the
 * backdrop blur smoothly both entering and leaving (a UIVisualEffectView inside a fading RN View
 * drops its blur as soon as alpha < 1). Shared by both overlays so Menu -> Reply never flickers.
 */
export function FocusBackdrop({ active, mode }: { active: boolean; mode: BackdropMode }) {
  const { colors, scheme } = useTheme();
  const reduced = useReducedMotion();
  const [mounted, setMounted] = useState(active);
  const [blurOn, setBlurOn] = useState(false);
  const tint = useSharedValue(0);

  const durationMs = reduced ? REDUCED_MS : active ? ENTER_MS : EXIT_MS;

  useEffect(() => {
    if (active) {
      if (!mounted) {
        setMounted(true);
        return;
      }
      const target = TINT_OPACITY[scheme][mode];
      tint.set(withTiming(target, { duration: reduced ? REDUCED_MS : ENTER_MS, easing: EASE_OUT, reduceMotion: ReduceMotion.System }));
      // Wait one frame after mounting so SwiftUI commits opacity(0) before animating to 1.
      let cancelled = false;
      const frame = requestAnimationFrame(() => {
        if (!cancelled) setBlurOn(true);
      });
      return () => {
        cancelled = true;
        cancelAnimationFrame(frame);
      };
    }

    setBlurOn(false);
    tint.set(withTiming(0, { duration: reduced ? REDUCED_MS : EXIT_MS, easing: EASE_OUT, reduceMotion: ReduceMotion.System }));
    if (!mounted) return;
    const timer = setTimeout(() => setMounted(false), (reduced ? REDUCED_MS : EXIT_MS) + 30);
    return () => clearTimeout(timer);
  }, [active, mode, mounted, reduced, scheme, tint]);

  const tintStyle = useAnimatedStyle(() => ({
    opacity: tint.get(),
  }));

  if (!mounted) return null;

  return (
    <View pointerEvents="none" style={{ position: 'absolute', inset: 0 }}>
      <Host pointerEvents="none" colorScheme={scheme} ignoreSafeArea="all" style={{ position: 'absolute', inset: 0 }}>
        <Rectangle
          modifiers={[
            foregroundStyle({ type: 'material', material: 'ultraThin' }),
            ignoreSafeArea({ regions: 'all', edges: 'all' }),
            opacity(blurOn ? 1 : 0),
            animation(Animation.easeOut({ duration: durationMs / 1000 }), blurOn),
          ]}
        />
      </Host>
      <Animated.View style={[{ position: 'absolute', inset: 0, backgroundColor: colors.backdropBg }, tintStyle]} />
    </View>
  );
}
