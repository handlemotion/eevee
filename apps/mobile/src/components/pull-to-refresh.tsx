import { PULL_TO_REFRESH } from '@eevee/shared';
import * as Haptics from 'expo-haptics';
import { useCallback, useEffect, useId, useRef } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedProps,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import Svg, { Circle, Defs, LinearGradient, Stop } from 'react-native-svg';
import { scheduleOnRN } from 'react-native-worklets';
import { Orb } from '@/components/orb';
import { useTheme } from '@/theme';

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);

const THRESHOLD = PULL_TO_REFRESH.threshold;
const HOLD_OFFSET = PULL_TO_REFRESH.holdOffset;
const ORB_SIZE = PULL_TO_REFRESH.orbSize;
const RING_SIZE = PULL_TO_REFRESH.ringSize;
const RING_STROKE = PULL_TO_REFRESH.ringStroke;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const START_SCALE = PULL_TO_REFRESH.startScale;
const ARM_PULSE_SCALE = PULL_TO_REFRESH.armPulseScale;
const FADE_START = PULL_TO_REFRESH.fadeStartProgress;
const FADE_END = PULL_TO_REFRESH.fadeEndProgress;
const PULL_ROTATE_DEG = PULL_TO_REFRESH.pullRotateDeg;
const SPINNER_ARC = PULL_TO_REFRESH.spinnerArcFraction;
const SPIN_MS = PULL_TO_REFRESH.spinDurationMs;
const MIN_HOLD_MS = PULL_TO_REFRESH.minHoldMs;
const SETTLE_SPRING = {
  duration: PULL_TO_REFRESH.settleSpring.durationMs,
  dampingRatio: PULL_TO_REFRESH.settleSpring.dampingRatio,
  reduceMotion: ReduceMotion.System,
} as const;
const EXIT_SPRING = {
  duration: 280,
  dampingRatio: 1,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
} as const;

/** Numeric phase shared on the UI thread: 0 idle, 1 pulling, 2 refreshing, 3 exiting. */
export type MobilePullPhase = 0 | 1 | 2 | 3;

export interface PullToRefreshState {
  overscroll: SharedValue<number>;
  holdY: SharedValue<number>;
  phase: SharedValue<MobilePullPhase>;
  armPulse: SharedValue<number>;
  breathe: SharedValue<number>;
  ringArc: SharedValue<number>;
  spinDeg: SharedValue<number>;
}

/**
 * UI-thread, fully interruptible pull-to-refresh controller for normal and inverted scroll views.
 * Tracks native iOS overscroll with zero JS-thread frame work, holds open with a spring while
 * refreshing, and yields immediately if the user scrolls away or re-pulls mid-exit.
 */
export function usePullToRefresh({
  onRefresh,
  inverted = false,
  enabled = true,
}: {
  onRefresh?: () => Promise<void> | void;
  inverted?: boolean;
  enabled?: boolean;
}) {
  const reduced = useReducedMotion();
  const overscroll = useSharedValue(0);
  const holdY = useSharedValue(0);
  const phase = useSharedValue<MobilePullPhase>(0);
  const isDragging = useSharedValue(false);
  const armed = useSharedValue(false);
  const refreshPending = useSharedValue(false);
  const armPulse = useSharedValue(1);
  const breathe = useSharedValue(1);
  const ringArc = useSharedValue(0);
  const spinDeg = useSharedValue(0);

  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const refreshGenRef = useRef(0);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (holdTimerRef.current) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
    };
  }, []);

  const fireArmHaptic = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, []);

  const finishRefreshOnUi = useCallback(
    (expectedGen: number) => {
      if (expectedGen !== refreshGenRef.current) return;
      refreshPending.set(false);
      // If the user is actively touching/pulling right now, wait for release to tuck away cleanly.
      if (isDragging.get()) return;
      if (phase.get() !== 2) return;
      phase.set(3);
      cancelAnimation(breathe);
      breathe.set(withTiming(1, { duration: 160, easing: EASE_OUT, reduceMotion: ReduceMotion.System }));
      holdY.set(
        withSpring(0, EXIT_SPRING, (finished) => {
          'worklet';
          if (finished && !isDragging.get() && phase.get() === 3) {
            phase.set(0);
            ringArc.set(0);
            cancelAnimation(spinDeg);
            spinDeg.set(0);
          }
        }),
      );
    },
    [breathe, holdY, isDragging, phase, refreshPending, ringArc, spinDeg],
  );

  const startRefresh = useCallback(() => {
    const fn = onRefreshRef.current;
    const gen = ++refreshGenRef.current;
    const startedAt = Date.now();
    const done = () => {
      const elapsed = Date.now() - startedAt;
      const wait = Math.max(0, MIN_HOLD_MS - elapsed);
      if (wait > 0) {
        if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
        holdTimerRef.current = setTimeout(() => {
          holdTimerRef.current = null;
          finishRefreshOnUi(gen);
        }, wait);
      } else {
        finishRefreshOnUi(gen);
      }
    };
    if (!fn) {
      done();
      return;
    }
    Promise.resolve()
      .then(() => fn())
      .catch(() => undefined)
      .finally(done);
  }, [finishRefreshOnUi]);

  const scrollHandler = useAnimatedScrollHandler(
    {
      onBeginDrag: () => {
        'worklet';
        if (!enabled) return;
        isDragging.set(true);
        const current = phase.get();
        if (current === 3) {
          // Interrupt an in-flight exit from its exact on-screen position.
          cancelAnimation(holdY);
          cancelAnimation(spinDeg);
          spinDeg.set(0);
          phase.set(1);
        } else if (current === 0) {
          phase.set(1);
        }
      },
      onScroll: (e) => {
        'worklet';
        if (!enabled) return;

        let topOverscroll = 0;
        let scrollIntoContent = 0;
        if (!inverted) {
          const minY = -(e.contentInset?.top ?? 0);
          topOverscroll = Math.max(0, minY - e.contentOffset.y);
          scrollIntoContent = Math.max(0, e.contentOffset.y - minY);
        } else if (e.layoutMeasurement.height > 0) {
          const minY = -(e.contentInset?.top ?? 0);
          const maxY = Math.max(
            minY,
            e.contentSize.height + (e.contentInset?.bottom ?? 0) - e.layoutMeasurement.height,
          );
          topOverscroll = Math.max(0, e.contentOffset.y - maxY);
          scrollIntoContent = Math.max(0, maxY - e.contentOffset.y);
        }

        overscroll.set(topOverscroll);

        // Scrolling away from the top immediately yields the refresh space so the user is never trapped.
        if (isDragging.get() && scrollIntoContent > 8 && holdY.get() > 0.5) {
          phase.set(3);
          armed.set(false);
          cancelAnimation(breathe);
          breathe.set(withTiming(1, { duration: 140, easing: EASE_OUT, reduceMotion: ReduceMotion.System }));
          holdY.set(
            withSpring(0, EXIT_SPRING, (finished) => {
              'worklet';
              if (finished && !isDragging.get() && phase.get() === 3) {
                phase.set(0);
                ringArc.set(0);
                cancelAnimation(spinDeg);
                spinDeg.set(0);
              }
            }),
          );
          return;
        }

        const current = phase.get();
        if (current === 1) {
          const total = holdY.get() + topOverscroll;
          const progress = Math.min(1, total / THRESHOLD);
          ringArc.set(progress);

          if (isDragging.get()) {
            const nowArmed = total >= THRESHOLD;
            if (nowArmed !== armed.get()) {
              armed.set(nowArmed);
              if (nowArmed) {
                scheduleOnRN(fireArmHaptic);
                if (!reduced) {
                  armPulse.set(
                    withSequence(
                      withTiming(ARM_PULSE_SCALE, { duration: 110, easing: EASE_OUT }),
                      withSpring(1, { duration: 240, dampingRatio: 0.72, reduceMotion: ReduceMotion.System }),
                    ),
                  );
                }
              }
            }
          } else if (topOverscroll <= 0.5 && holdY.get() <= 0.5) {
            phase.set(0);
            armed.set(false);
            ringArc.set(0);
          }
        }
      },
      onEndDrag: () => {
        'worklet';
        if (!enabled) return;
        isDragging.set(false);
        const current = phase.get();

        if (current === 1) {
          const total = holdY.get() + overscroll.get();
          if (armed.get() || total >= THRESHOLD) {
            // Commit refresh: UIScrollView bounces overscroll -> 0 while holdY springs -> HOLD_OFFSET,
            // yielding a monotonic glide from the release position straight to the resting hold.
            phase.set(2);
            armed.set(false);
            refreshPending.set(true);
            holdY.set(withSpring(HOLD_OFFSET, SETTLE_SPRING));
            ringArc.set(withTiming(SPINNER_ARC, { duration: 220, easing: EASE_OUT, reduceMotion: ReduceMotion.System }));
            if (!reduced) {
              spinDeg.set(0);
              spinDeg.set(
                withRepeat(
                  withTiming(360, { duration: SPIN_MS, easing: Easing.linear, reduceMotion: ReduceMotion.Never }),
                  -1,
                  false,
                ),
              );
              breathe.set(1);
              breathe.set(
                withRepeat(
                  withSequence(
                    withTiming(1.045, { duration: 950, easing: Easing.inOut(Easing.sin) }),
                    withTiming(1, { duration: 950, easing: Easing.inOut(Easing.sin) }),
                  ),
                  -1,
                  false,
                ),
              );
            }
            scheduleOnRN(startRefresh);
          } else {
            armed.set(false);
            if (holdY.get() > 0.5) {
              phase.set(3);
              holdY.set(
                withSpring(0, EXIT_SPRING, (finished) => {
                  'worklet';
                  if (finished && !isDragging.get() && phase.get() === 3) {
                    phase.set(0);
                    ringArc.set(0);
                  }
                }),
              );
            }
          }
        } else if (current === 2 && !refreshPending.get()) {
          // Refresh already finished while the user was still holding; tuck away cleanly now.
          phase.set(3);
          cancelAnimation(breathe);
          breathe.set(withTiming(1, { duration: 160, easing: EASE_OUT, reduceMotion: ReduceMotion.System }));
          holdY.set(
            withSpring(0, EXIT_SPRING, (finished) => {
              'worklet';
              if (finished && !isDragging.get() && phase.get() === 3) {
                phase.set(0);
                ringArc.set(0);
                cancelAnimation(spinDeg);
                spinDeg.set(0);
              }
            }),
          );
        }
      },
    },
    [enabled, fireArmHaptic, inverted, reduced, startRefresh],
  );

  const contentStyle = useAnimatedStyle(() => {
    const y = reduced ? 0 : holdY.get();
    return { transform: [{ translateY: y }] };
  }, [reduced]);

  const indicator: PullToRefreshState = { overscroll, holdY, phase, armPulse, breathe, ringArc, spinDeg };

  return { scrollHandler, contentStyle, indicator };
}

/**
 * Eevee's on-brand pull-to-refresh mark: the speech orb centered inside a whisper-thin
 * amber-to-cyan orbital progress ring that fills as you pull, orbits calmly while syncing,
 * and glides cleanly away.
 */
export function PullRefreshIndicator({
  state,
  topOffset = 0,
  style,
}: {
  state: PullToRefreshState;
  topOffset?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const { scheme } = useTheme();
  const reduced = useReducedMotion();
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const trackColor = scheme === 'light' ? PULL_TO_REFRESH.trackLight : PULL_TO_REFRESH.trackDark;

  const containerStyle = useAnimatedStyle(() => {
    const p = state.phase.get();
    const distance = state.holdY.get() + state.overscroll.get();

    if (p === 0 && distance <= 0.5) {
      return {
        opacity: 0,
        transform: [{ translateY: 0 }, { scale: reduced ? 1 : START_SCALE }],
      };
    }

    const pullRatio = Math.min(1, Math.max(0, distance / THRESHOLD));
    const exitRatio = Math.min(1, Math.max(0, distance / Math.max(1, HOLD_OFFSET)));

    let opacity = 0;
    let scaleRatio = 0;
    if (p === 2) {
      opacity = Math.min(1, Math.max(0, distance / (HOLD_OFFSET * 0.45)));
      scaleRatio = opacity;
    } else if (p === 3) {
      opacity = exitRatio;
      scaleRatio = exitRatio;
    } else {
      opacity = Math.min(1, Math.max(0, (pullRatio - FADE_START) / (FADE_END - FADE_START)));
      scaleRatio = pullRatio;
    }

    const scale = reduced ? 1 : (START_SCALE + (1 - START_SCALE) * scaleRatio) * state.armPulse.get();
    const translateY = reduced
      ? 0
      : Math.min(distance * 0.5, HOLD_OFFSET * 0.54 + Math.max(0, distance - HOLD_OFFSET) * 0.22);

    return {
      opacity,
      transform: [{ translateY }, { scale }],
    };
  }, [reduced]);

  const orbRotateStyle = useAnimatedStyle(() => {
    if (reduced) return { transform: [{ rotate: '0deg' }, { scale: 1 }] };
    const p = state.phase.get();
    const s = state.breathe.get();
    if (p !== 1) return { transform: [{ rotate: '0deg' }, { scale: s }] };
    const distance = state.holdY.get() + state.overscroll.get();
    const pullRatio = Math.min(1, Math.max(0, distance / THRESHOLD));
    const deg = (pullRatio - 1) * PULL_ROTATE_DEG;
    return { transform: [{ rotate: `${deg}deg` }, { scale: s }] };
  }, [reduced]);

  const ringRotateStyle = useAnimatedStyle(() => {
    const deg = reduced ? -90 : state.spinDeg.get() - 90;
    return { transform: [{ rotate: `${deg}deg` }] };
  }, [reduced]);

  const auraStyle = useAnimatedStyle(() => {
    const p = state.phase.get();
    if (p === 2) return { opacity: 0.34 };
    if (p === 1) {
      const distance = state.holdY.get() + state.overscroll.get();
      const pullRatio = Math.min(1, Math.max(0, distance / THRESHOLD));
      return { opacity: pullRatio >= 1 ? 0.38 : pullRatio * 0.14 };
    }
    return { opacity: 0 };
  });

  const arcProps = useAnimatedProps(() => {
    const p = state.phase.get();
    const distance = state.holdY.get() + state.overscroll.get();
    let fraction = state.ringArc.get();
    if (p === 3) {
      const exitRatio = Math.min(1, Math.max(0, distance / Math.max(1, HOLD_OFFSET)));
      fraction = SPINNER_ARC * exitRatio;
    }
    const clamped = Math.min(1, Math.max(0, fraction));
    return {
      strokeDashoffset: RING_CIRCUMFERENCE * (1 - clamped),
    };
  });

  return (
    <View
      pointerEvents="none"
      accessible={false}
      style={[
        {
          position: 'absolute',
          top: topOffset,
          left: 0,
          right: 0,
          alignItems: 'center',
          zIndex: 4,
        },
        style,
      ]}
    >
      <Animated.View
        style={[
          {
            width: RING_SIZE,
            height: RING_SIZE,
            alignItems: 'center',
            justifyContent: 'center',
          },
          containerStyle,
        ]}
      >
        <Animated.View
          style={[
            {
              position: 'absolute',
              width: RING_SIZE + 8,
              height: RING_SIZE + 8,
              borderRadius: (RING_SIZE + 8) / 2,
              backgroundColor: scheme === 'light' ? 'rgba(255,138,18,0.16)' : 'rgba(102,219,255,0.18)',
            },
            auraStyle,
          ]}
        />
        <Animated.View style={[{ position: 'absolute', width: RING_SIZE, height: RING_SIZE }, ringRotateStyle]}>
          <Svg width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}>
            <Defs>
              <LinearGradient id={`${id}g`} x1="0%" y1="0%" x2="100%" y2="100%">
                <Stop offset="0%" stopColor={PULL_TO_REFRESH.ringAmber} />
                <Stop offset="55%" stopColor={PULL_TO_REFRESH.ringCyan} />
                <Stop offset="100%" stopColor={PULL_TO_REFRESH.ringAmber} />
              </LinearGradient>
            </Defs>
            <Circle
              cx={RING_SIZE / 2}
              cy={RING_SIZE / 2}
              r={RING_RADIUS}
              stroke={trackColor}
              strokeWidth={RING_STROKE}
              fill="none"
            />
            <AnimatedCircle
              cx={RING_SIZE / 2}
              cy={RING_SIZE / 2}
              r={RING_RADIUS}
              stroke={`url(#${id}g)`}
              strokeWidth={RING_STROKE}
              strokeLinecap="round"
              strokeDasharray={`${RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`}
              fill="none"
              animatedProps={arcProps}
            />
          </Svg>
        </Animated.View>
        <Animated.View style={orbRotateStyle}>
          <Orb size={ORB_SIZE} />
        </Animated.View>
      </Animated.View>
    </View>
  );
}
