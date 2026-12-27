import { chatBackdropRgb } from '@eevee/shared';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { Keyboard, StyleSheet, useWindowDimensions, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { KeyboardController, useKeyboardHandler, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Animated, {
  Easing,
  Extrapolation,
  interpolate,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
  type AnimatedStyle,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useTheme } from '@/theme';
import { closePhotoTray, subscribePhotoTrayHeight } from '@/utils/pick-images';
import { TopEdgeBlur } from '../../modules/eevee-blur';

/** Matches UIKit's native iOS keyboard animation curve (`UIView.AnimationOptions.curveKeyboard`). */
export const IOS_KEYBOARD_EASING = Easing.bezier(0.38, 0.7, 0.125, 1);

/** How far above the composer dock the bottom blur and fade lift during an active call. */
const BOTTOM_FADE_CALL_ABOVE = 24;

const KeyboardOpenContext = createContext(false);
const DockProgressContext = createContext<SharedValue<number> | null>(null);

/** Whether the software keyboard or native photo tray is currently open. */
export function useKeyboardOpen(): boolean {
  return useContext(KeyboardOpenContext);
}

/** UI-thread 0..1 progress of the active bottom dock (keyboard or photo tray). */
export function useDockProgress(): SharedValue<number> | null {
  return useContext(DockProgressContext);
}

/**
 * Tracks a settled height for the floating composer without triggering per-frame list
 * layout thrashing as multiline text expands or collapses.
 */
export function useSettledHeight(initial: number) {
  const [height, setHeight] = useState(initial);
  const settledRef = useRef(initial);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onLayout = useCallback((e: LayoutChangeEvent) => {
    const next = Math.round(e.nativeEvent.layout.height);
    if (next <= 0 || next === settledRef.current) return;
    if (settledRef.current === initial && timerRef.current === null) {
      settledRef.current = next;
      setHeight(next);
      return;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (next !== settledRef.current) {
        settledRef.current = next;
        setHeight(next);
      }
    }, 160);
  }, [initial]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  return { height, onLayout };
}

export interface KeyboardDockController {
  /** Animated style applied to the floating composer dock wrapper. */
  dockLiftStyle: ReturnType<typeof useAnimatedStyle>;
  /** UI-thread vertical lift in pixels above the closed resting position. */
  dockLift: SharedValue<number>;
  /** UI-thread 0..1 progress of whichever dock (keyboard or photo tray) is active. */
  dockProgress: SharedValue<number>;
  /** Extra scroll-view bottom padding for the photo tray beyond any native keyboard lift. */
  extraContentPadding: SharedValue<number>;
  /** Listeners notified when keyboard/tray open state flips (keeps thread from re-rendering). */
  dockOpenListeners: RefObject<Set<(open: boolean) => void>>;
  /** Latest target height of the photo tray for `scrollToEnd` calculations. */
  trayTargetRef: RefObject<number>;
  /** Dismisses both the software keyboard and the native photo tray. */
  dismiss: () => void;
}

/**
 * Unified UI-thread dock controller for the iOS keyboard and native photo tray.
 * Ported from `handlemotion/dorks` (`ChatPage.tsx`):
 * - Uses `useReanimatedKeyboardAnimation` + `useKeyboardHandler` so the composer hugs the
 *   keyboard with zero gap as bottom safe-area slack (`rest`) interpolates out `0 -> 1`.
 * - Coordinates keyboard <-> photo tray handoffs via `handoffHold` so there is never a
 *   dip, gap, or double-lift.
 * - Exposes `extraContentPadding` so `KeyboardChatScrollView` lifts cleanly for the photo
 *   tray without fighting the native keyboard lift.
 */
export function useKeyboardDock(rest: number, options?: { listenPhotoTray?: boolean }): KeyboardDockController {
  const listenPhotoTray = options?.listenPhotoTray ?? true;
  const { height: kbNegHeight, progress: kbProgress } = useReanimatedKeyboardAnimation();
  const trayHeight = useSharedValue(0);
  const trayProgress = useSharedValue(0);
  const handoffHold = useSharedValue(0);

  const dockProgress = useDerivedValue(() => Math.max(kbProgress.get(), trayProgress.get(), handoffHold.get()));

  const dockLift = useDerivedValue(() => {
    const kbH = Math.max(0, -kbNegHeight.get());
    const tH = Math.max(0, trayHeight.get());
    const p = dockProgress.get();
    const offset = interpolate(p, [0, 1], [0, rest], Extrapolation.CLAMP);
    const h = Math.max(kbH, tH);
    return Math.max(0, h - offset);
  }, [rest]);

  const dockLiftStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: -dockLift.get() }],
  }));

  const extraContentPadding = useDerivedValue(() => {
    const kbH = Math.max(0, -kbNegHeight.get());
    const tH = Math.max(0, trayHeight.get());
    const kbLift = Math.max(0, kbH - rest);
    const trayLift = Math.max(0, tH - rest);
    return Math.max(0, trayLift - kbLift);
  }, [rest]);

  // Independent JS refs so one dock closing never clobbers the other.
  const kbOpenRef = useRef(Keyboard.isVisible());
  const kbTargetHeightRef = useRef(0);
  const trayOpenRef = useRef(false);
  const trayTargetRef = useRef(0);
  const handoffToKeyboardRef = useRef(false);
  const dockOpenListeners = useRef(new Set<(open: boolean) => void>());

  const emitOpenState = useCallback(() => {
    const open = kbOpenRef.current || trayOpenRef.current;
    for (const notify of dockOpenListeners.current) notify(open);
  }, []);

  const onKeyboardStart = useCallback(
    (nextHeight: number) => {
      const opening = nextHeight > 0;
      kbOpenRef.current = opening;
      kbTargetHeightRef.current = nextHeight;
      if (opening && trayOpenRef.current) {
        handoffToKeyboardRef.current = true;
        closePhotoTray();
      }
      emitOpenState();
    },
    [emitOpenState],
  );

  const onKeyboardEnd = useCallback(
    (finalHeight: number) => {
      kbOpenRef.current = finalHeight > 0;
      kbTargetHeightRef.current = finalHeight;
      if (handoffToKeyboardRef.current) {
        handoffToKeyboardRef.current = false;
        trayOpenRef.current = false;
        trayTargetRef.current = 0;
      }
      emitOpenState();
    },
    [emitOpenState],
  );

  useKeyboardHandler(
    {
      onStart: (e) => {
        'worklet';
        const ms = e.duration || 250;
        if (e.height > 0 && trayProgress.get() > 0) {
          // Photo tray -> keyboard handoff: pin progress at 1 and glide trayHeight to keyboard height.
          handoffHold.set(1);
          trayHeight.set(withTiming(e.height, { duration: ms, easing: IOS_KEYBOARD_EASING }));
        }
        scheduleOnRN(onKeyboardStart, e.height);
      },
      onEnd: (e) => {
        'worklet';
        handoffHold.set(0);
        if (e.height > 0 && trayProgress.get() > 0) {
          trayHeight.set(0);
          trayProgress.set(0);
        }
        scheduleOnRN(onKeyboardEnd, e.height);
      },
    },
    [onKeyboardStart, onKeyboardEnd, trayHeight, trayProgress, handoffHold],
  );

  useEffect(() => {
    if (!listenPhotoTray) return;
    return subscribePhotoTrayHeight((nextH, duration) => {
      if (nextH === 0 && handoffToKeyboardRef.current) {
        trayOpenRef.current = false;
        trayTargetRef.current = 0;
        return;
      }

      const wasOpen = trayOpenRef.current;
      trayOpenRef.current = nextH > 0;
      trayTargetRef.current = nextH;
      const nextProgress = nextH > 0 ? 1 : 0;

      if (nextH > 0 && kbOpenRef.current && !wasOpen) {
        // Keyboard -> photo tray handoff: seed from current keyboard height and keep progress pinned at 1.
        const startH = Math.max(trayHeight.get(), kbTargetHeightRef.current);
        trayHeight.set(startH);
        trayProgress.set(1);
        trayHeight.set(duration > 0 ? withTiming(nextH, { duration, easing: IOS_KEYBOARD_EASING }) : nextH);
      } else if (duration > 0) {
        trayHeight.set(withTiming(nextH, { duration, easing: IOS_KEYBOARD_EASING }));
        trayProgress.set(withTiming(nextProgress, { duration, easing: IOS_KEYBOARD_EASING }));
      } else {
        // Dragged by hand: follow the tray's height frame by frame.
        trayHeight.set(nextH);
        trayProgress.set(nextH > 0 ? Math.min(1, nextH / Math.max(1, rest)) : 0);
      }

      emitOpenState();
    });
  }, [listenPhotoTray, trayHeight, trayProgress, emitOpenState, rest]);

  const dismiss = useCallback(() => {
    Keyboard.dismiss();
    void KeyboardController.dismiss();
    if (trayOpenRef.current) closePhotoTray();
  }, []);

  return {
    dockLiftStyle,
    dockLift,
    dockProgress,
    extraContentPadding,
    dockOpenListeners,
    trayTargetRef,
    dismiss,
  };
}

/**
 * Floating bottom dock anchored to the screen bottom and lifted on the UI thread with the
 * keyboard or photo tray. Wraps the composer in `KeyboardOpenScope` so toggling the keyboard
 * never re-renders the chat message list, and adds a downward swipe gesture to dismiss.
 */
export function KeyboardDock({
  controller,
  paddingBottom,
  paddingTop = 14,
  paddingHorizontal = 10,
  bottomFade = true,
  bottomFadeLift = 0,
  above,
  contentStyle,
  onLayout,
  children,
}: {
  controller: KeyboardDockController;
  paddingBottom: number;
  paddingTop?: number;
  paddingHorizontal?: number;
  bottomFade?: boolean;
  /** Extra height (px) to lift the bottom blur and fade upward, e.g. behind a floating call orb. */
  bottomFadeLift?: number;
  /** Optional floating overlays (jump button, call controls) riding immediately above the composer. */
  above?: ReactNode;
  /** Optional animated style applied to the composer slot inside the dock. */
  contentStyle?: StyleProp<AnimatedStyle<StyleProp<ViewStyle>>>;
  onLayout?: (e: LayoutChangeEvent) => void;
  children: ReactNode;
}) {
  return (
    <Animated.View style={[StyleSheet.absoluteFill, controller.dockLiftStyle]} pointerEvents="box-none">
      <View style={s.dockColumn} pointerEvents="box-none">
        {above ? (
          <View pointerEvents="box-none" style={s.dockAbove}>
            {above}
          </View>
        ) : null}
        <KeyboardOpenScope
          listeners={controller.dockOpenListeners}
          onDismiss={controller.dismiss}
          dockProgress={controller.dockProgress}
        >
          <Animated.View
            pointerEvents="box-none"
            onLayout={onLayout}
            style={[{ paddingHorizontal, paddingTop, paddingBottom }, contentStyle]}
          >
            {bottomFade ? <BottomFade top={paddingTop} lift={bottomFadeLift} /> : null}
            {children}
          </Animated.View>
        </KeyboardOpenScope>
      </View>
    </Animated.View>
  );
}

/**
 * Isolates keyboard/tray open React state so toggling it only re-renders the composer,
 * never the message list behind it. Also lets a downward pan on the composer dismiss the dock.
 */
function KeyboardOpenScope({
  listeners,
  onDismiss,
  dockProgress,
  children,
}: {
  listeners: RefObject<Set<(open: boolean) => void>>;
  onDismiss: () => void;
  dockProgress: SharedValue<number>;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(() => Keyboard.isVisible());
  useEffect(() => {
    const set = listeners.current;
    set.add(setOpen);
    return () => {
      set.delete(setOpen);
    };
  }, [listeners]);

  const dragDown = useMemo(
    () =>
      Gesture.Pan()
        .enabled(open)
        .activeOffsetY(14)
        .failOffsetY(-10)
        .failOffsetX([-18, 18])
        .onStart(() => {
          'worklet';
          scheduleOnRN(onDismiss);
        }),
    [open, onDismiss],
  );

  return (
    <KeyboardOpenContext value={open}>
      <DockProgressContext value={dockProgress}>
        <GestureDetector gesture={dragDown}>{children}</GestureDetector>
      </DockProgressContext>
    </KeyboardOpenContext>
  );
}

/**
 * Progressive blur and fade anchored behind the composer inside the dock container (never above
 * the composer at rest, so messages stay crisp until they slide behind it). Uses the rotated
 * native TopEdgeBlur and samples the chat backdrop at each stop so it melts into the background.
 */
export function BottomFade({ top = 0, lift = 0 }: { top?: number; lift?: number }) {
  const { scheme } = useTheme();
  const { height: windowHeight } = useWindowDimensions();
  const [height, setHeight] = useState(84);
  // Mirror of TopFade's curve, sampling the backdrop's own color at each height.
  const tint = (opacity: number, up: number) =>
    `rgba(${chatBackdropRgb(scheme, 1 - (up * height) / windowHeight)},${opacity}) ${(1 - up) * 100}%`;
  return (
    <View
      pointerEvents="none"
      onLayout={(e) => setHeight(e.nativeEvent.layout.height)}
      style={[s.fadeRoot, { top: lift > 0 ? -(BOTTOM_FADE_CALL_ABOVE + lift) : top }]}
    >
      <View style={{ position: 'absolute', inset: 0, transform: [{ rotate: '180deg' }] }}>
        <TopEdgeBlur style={{ position: 'absolute', inset: 0 }} />
      </View>
      <View
        style={{
          position: 'absolute',
          inset: 0,
          experimental_backgroundImage: `linear-gradient(to bottom, ${tint(0, 1)}, ${tint(0.11, 0.9)}, ${tint(0.38, 0.74)}, ${tint(0.72, 0.54)}, ${tint(0.9, 0.32)}, ${tint(0.96, 0)})`,
        }}
      />
    </View>
  );
}

const s = StyleSheet.create({
  dockColumn: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  dockAbove: { zIndex: 1 },
  fadeRoot: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
});
