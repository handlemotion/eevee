import { VOICE_CALL_UI } from '@eevee/shared';
import * as Haptics from 'expo-haptics';
import { useCallback, useMemo } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  cubicBezier,
  FadeOut,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { GlassSurface } from '@/components/glass';
import { CallIcon } from '@/components/icons';
import { Orb } from '@/components/orb';
import { PressableScale } from '@/components/pressable-scale';
import { useTheme } from '@/theme';
import {
  computeMobileCallStageMetrics,
  rubberbandMobileCallProgress,
  shouldExpandMobileCallStage,
} from '@/utils/call-stage';
import type { CallPhase } from '@/utils/voice-call';

const EASE_OUT_CSS = cubicBezier(0.23, 1, 0.32, 1);

const orbEnter = {
  from: { opacity: 0, transform: [{ translateY: 12 }, { scale: 0.9 }] },
  to: { opacity: 1, transform: [{ translateY: 0 }, { scale: 1 }] },
};

const buttonEnter = {
  from: { opacity: 0, transform: [{ scale: 0.88 }] },
  to: { opacity: 1, transform: [{ scale: 1 }] },
};

const EXPAND_SPRING = {
  duration: 400,
  dampingRatio: 0.86,
  reduceMotion: ReduceMotion.System,
} as const;

const FLOATING_SIZE = VOICE_CALL_UI.floatingSize.phone;
const EXPANDED_SIZE = VOICE_CALL_UI.expandedSize.phone;
const FLOATING_GAP = VOICE_CALL_UI.floatingGap.phone;
const END_BUTTON_SIZE = VOICE_CALL_UI.endButtonSize.phone;

/** Red circular End Call button sitting beside the composer during an active voice call. */
export function EndCallButton({ onEnd }: { onEnd: () => void }) {
  const { colors } = useTheme();
  const circle = {
    width: END_BUTTON_SIZE,
    height: END_BUTTON_SIZE,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    borderRadius: END_BUTTON_SIZE / 2,
  };

  return (
    <Animated.View
      exiting={FadeOut.duration(150).reduceMotion(ReduceMotion.System)}
      style={{
        marginLeft: VOICE_CALL_UI.composerGap,
        animationName: buttonEnter,
        animationDuration: 200,
        animationTimingFunction: EASE_OUT_CSS,
      }}
    >
      <PressableScale
        onPress={() => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          onEnd();
        }}
        hitSlop={4}
        accessibilityLabel="End call"
        style={circle}
      >
        <GlassSurface interactive tintColor={colors.dangerBg} fallbackBg={colors.dangerBg} style={circle}>
          <View style={{ transform: [{ rotate: '135deg' }] }}>
            <CallIcon size={22} color="#fff" />
          </View>
        </GlassSurface>
      </PressableScale>
    </Animated.View>
  );
}

/**
 * Full-screen swipe-down ("scroll back up") gesture backdrop active only while the voice orb has
 * taken over the screen. Sits below the Header and KeyboardDock so header controls and the composer
 * stay directly interactive.
 */
export function CallStageBackdrop({
  expanded,
  progress,
  topBoundary,
  composerTopFromBottom,
  dockLift,
  onExpandedChange,
}: {
  expanded: boolean;
  progress: SharedValue<number>;
  topBoundary: number;
  composerTopFromBottom: number;
  dockLift: SharedValue<number>;
  onExpandedChange: (next: boolean) => void;
}) {
  const { height: viewportHeight } = useWindowDimensions();
  const dragStart = useSharedValue(1);

  const commitExpanded = useCallback(
    (next: boolean) => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      onExpandedChange(next);
    },
    [onExpandedChange],
  );

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(expanded)
        .activeOffsetY([-8, 8])
        .onStart(() => {
          'worklet';
          dragStart.set(progress.get());
        })
        .onUpdate((e) => {
          'worklet';
          const metrics = computeMobileCallStageMetrics(
            viewportHeight,
            topBoundary,
            composerTopFromBottom + dockLift.get(),
            FLOATING_SIZE,
            EXPANDED_SIZE,
            FLOATING_GAP,
          );
          const raw = dragStart.get() - e.translationY / metrics.travelY;
          progress.set(rubberbandMobileCallProgress(raw));
        })
        .onEnd((e) => {
          'worklet';
          const metrics = computeMobileCallStageMetrics(
            viewportHeight,
            topBoundary,
            composerTopFromBottom + dockLift.get(),
            FLOATING_SIZE,
            EXPANDED_SIZE,
            FLOATING_GAP,
          );
          const raw = dragStart.get() - e.translationY / metrics.travelY;
          const next = shouldExpandMobileCallStage(raw, e.velocityY, true);
          const velocity = -e.velocityY / metrics.travelY;
          progress.set(withSpring(next ? 1 : 0, { ...EXPAND_SPRING, velocity }));
          if (!next) scheduleOnRN(commitExpanded, false);
        }),
    [commitExpanded, composerTopFromBottom, dockLift, dragStart, expanded, progress, topBoundary, viewportHeight],
  );

  return (
    <GestureDetector gesture={pan}>
      <View
        pointerEvents={expanded ? 'auto' : 'none'}
        style={{ position: 'absolute', top: topBoundary, left: 0, right: 0, bottom: 0 }}
      />
    </GestureDetector>
  );
}

/**
 * Floating live voice orb above the composer. Tap or drag upward to expand into the full-screen
 * voice stage; drag downward (or scroll back up on the stage) to bring the chat back into view.
 */
export function CallOrbOverlay({
  phase,
  muted,
  expanded,
  progress,
  topBoundary,
  composerTopFromBottom,
  dockLift,
  onExpandedChange,
}: {
  phase: CallPhase;
  muted: boolean;
  expanded: boolean;
  progress: SharedValue<number>;
  topBoundary: number;
  composerTopFromBottom: number;
  dockLift: SharedValue<number>;
  onExpandedChange: (next: boolean) => void;
}) {
  const { height: viewportHeight } = useWindowDimensions();
  const dragStart = useSharedValue(0);
  const live = phase === 'live';

  const commitExpanded = useCallback(
    (next: boolean) => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      onExpandedChange(next);
    },
    [onExpandedChange],
  );

  const gesture = useMemo(() => {
    const pan = Gesture.Pan()
      .activeOffsetY([-6, 6])
      .onStart(() => {
        'worklet';
        dragStart.set(progress.get());
      })
      .onUpdate((e) => {
        'worklet';
        const metrics = computeMobileCallStageMetrics(
          viewportHeight,
          topBoundary,
          composerTopFromBottom + dockLift.get(),
          FLOATING_SIZE,
          EXPANDED_SIZE,
          FLOATING_GAP,
        );
        const raw = dragStart.get() - e.translationY / metrics.travelY;
        progress.set(rubberbandMobileCallProgress(raw));
      })
      .onEnd((e) => {
        'worklet';
        const metrics = computeMobileCallStageMetrics(
          viewportHeight,
          topBoundary,
          composerTopFromBottom + dockLift.get(),
          FLOATING_SIZE,
          EXPANDED_SIZE,
          FLOATING_GAP,
        );
        const raw = dragStart.get() - e.translationY / metrics.travelY;
        const wasExpanded = dragStart.get() >= 0.5;
        const next = shouldExpandMobileCallStage(raw, e.velocityY, wasExpanded);
        const velocity = -e.velocityY / metrics.travelY;
        progress.set(withSpring(next ? 1 : 0, { ...EXPAND_SPRING, velocity }));
        if (next !== wasExpanded) scheduleOnRN(commitExpanded, next);
      });

    const tap = Gesture.Tap()
      .enabled(!expanded)
      .onEnd((_e, success) => {
        'worklet';
        if (!success) return;
        progress.set(withSpring(1, EXPAND_SPRING));
        scheduleOnRN(commitExpanded, true);
      });

    return Gesture.Exclusive(pan, tap);
  }, [commitExpanded, composerTopFromBottom, dockLift, dragStart, expanded, progress, topBoundary, viewportHeight]);

  const orbTransformStyle = useAnimatedStyle(() => {
    const metrics = computeMobileCallStageMetrics(
      viewportHeight,
      topBoundary,
      composerTopFromBottom + dockLift.get(),
      FLOATING_SIZE,
      EXPANDED_SIZE,
      FLOATING_GAP,
    );
    const p = progress.get();
    const centerY = metrics.floatingCenterY + p * (metrics.expandedCenterY - metrics.floatingCenterY);
    const scale = Math.max(0.2, metrics.floatingScale + p * (metrics.expandedScale - metrics.floatingScale));
    return {
      transform: [{ translateY: -centerY }, { scale }],
    };
  }, [composerTopFromBottom, topBoundary, viewportHeight]);

  const label = live
    ? muted
      ? expanded
        ? 'On a call, muted. Swipe down to return to chat'
        : 'On a call, muted. Tap or drag up for full screen'
      : expanded
        ? 'On a call. Swipe down to return to chat'
        : 'On a call. Tap or drag up for full screen'
    : 'Connecting';

  return (
    <Animated.View
      exiting={FadeOut.duration(160).reduceMotion(ReduceMotion.System)}
      pointerEvents="box-none"
      style={StyleSheet.absoluteFill}
    >
      <GestureDetector gesture={gesture}>
        <Animated.View
          accessible
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityLiveRegion="polite"
          style={[
            {
              position: 'absolute',
              bottom: -EXPANDED_SIZE / 2,
              alignSelf: 'center',
              width: EXPANDED_SIZE,
              height: EXPANDED_SIZE,
              alignItems: 'center',
              justifyContent: 'center',
            },
            orbTransformStyle,
          ]}
        >
          <Animated.View
            style={{
              opacity: live && !muted ? 1 : 0.6,
              animationName: orbEnter,
              animationDuration: 240,
              animationTimingFunction: EASE_OUT_CSS,
            }}
          >
            <Orb size={EXPANDED_SIZE} live={live && !muted} />
          </Animated.View>
        </Animated.View>
      </GestureDetector>
    </Animated.View>
  );
}
