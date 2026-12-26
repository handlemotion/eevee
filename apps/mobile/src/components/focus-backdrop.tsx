import { chatBackdropGradient } from '@eevee/shared';
import { Host } from '@expo/ui';
import { Rectangle } from '@expo/ui/swift-ui';
import { Animation, animation, foregroundStyle, ignoreSafeArea, opacity } from '@expo/ui/swift-ui/modifiers';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import Animated, { Easing, ReduceMotion, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';
import { useTheme } from '@/theme';

export type BackdropMode = 'menu' | 'thread';

const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const MENU_ENTER_MS = 220;
const THREAD_ENTER_MS = 360;
const EXIT_MS = 220;
const REDUCED_MS = 120;
/** Hold-menu tint over SwiftUI's ultraThin material. */
const MENU_TINT_OPACITY = 0.72;

/**
 * Full-screen backdrop behind the hold menu and reply thread.
 *
 * Uses SwiftUI's native `Material` with its own `.opacity` + `.animation` so iOS animates the
 * backdrop blur smoothly both entering and leaving (a UIVisualEffectView inside a fading RN View
 * drops its blur as soon as alpha < 1). In `thread` mode, the exact chat gradient fades smoothly
 * over the blur so other messages disappear cleanly without muddy smears or lost contrast.
 */
export function FocusBackdrop({ active, mode }: { active: boolean; mode: BackdropMode }) {
  const { colors, scheme } = useTheme();
  const reduced = useReducedMotion();
  const [mounted, setMounted] = useState(active);
  const [blurOn, setBlurOn] = useState(false);
  const menuTint = useSharedValue(0);
  const threadVeil = useSharedValue(0);

  const enterMs = mode === 'thread' ? THREAD_ENTER_MS : MENU_ENTER_MS;
  const durationMs = reduced ? REDUCED_MS : active ? enterMs : EXIT_MS;

  useEffect(() => {
    if (active) {
      if (!mounted) {
        setMounted(true);
        return;
      }
      const timing = { duration: reduced ? REDUCED_MS : enterMs, easing: EASE_OUT, reduceMotion: ReduceMotion.System };
      menuTint.set(withTiming(mode === 'menu' ? MENU_TINT_OPACITY : 0, timing));
      threadVeil.set(withTiming(mode === 'thread' ? 1 : 0, timing));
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
    const timing = { duration: reduced ? REDUCED_MS : EXIT_MS, easing: EASE_OUT, reduceMotion: ReduceMotion.System };
    menuTint.set(withTiming(0, timing));
    threadVeil.set(withTiming(0, timing));
    if (!mounted) return;
    const timer = setTimeout(() => setMounted(false), (reduced ? REDUCED_MS : EXIT_MS) + 30);
    return () => clearTimeout(timer);
  }, [active, enterMs, menuTint, mode, mounted, reduced, threadVeil]);

  const menuTintStyle = useAnimatedStyle(() => ({
    opacity: menuTint.get(),
  }));

  const threadVeilStyle = useAnimatedStyle(() => ({
    opacity: threadVeil.get(),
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
      <Animated.View style={[{ position: 'absolute', inset: 0, backgroundColor: colors.backdropBg }, menuTintStyle]} />
      <Animated.View
        style={[
          { position: 'absolute', inset: 0, experimental_backgroundImage: chatBackdropGradient(scheme) },
          threadVeilStyle,
        ]}
      />
    </View>
  );
}
