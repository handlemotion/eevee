/**
 * Full-screen iPhone image viewer ported from handlemotion/dorks (`ImageViewer.tsx`),
 * without a bottom caption toolbar: grows out of the tapped thumbnail, swipe sideways
 * between multiple images, pinch or double-tap to zoom, pan with momentum, pull to
 * dismiss, tap to toggle top Close / Share controls.
 */

import { MESSAGE_BUBBLE } from '@eevee/shared';
import { Directory, File, Paths } from 'expo-file-system';
import { Image, type ImageSource } from 'expo-image';
import { SymbolView, type SFSymbol } from 'expo-symbols';
import { useEffect, useState } from 'react';
import { Modal, Pressable, Share, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import {
  GestureDetector,
  GestureHandlerRootView,
  useExclusiveGestures,
  usePanGesture,
  usePinchGesture,
  useSimultaneousGestures,
  useTapGesture,
} from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withDecay,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';
import { useTheme } from '@/theme';

export type ViewerImage = {
  source: ImageSource & { uri: string };
  placeholder?: ImageSource;
  alt: string;
  width?: number;
  height?: number;
};

export type Rect = { x: number; y: number; width: number; height: number };

const GAP = 20;
const MAX_SCALE = 5;
const DOUBLE_TAP_SCALE = 2.5;
const DISMISS_DISTANCE = 100;
const DISMISS_VELOCITY = 900;
const SPRING = { damping: 30, stiffness: 320, mass: 1 };
const PAGE_SPRING = { damping: 38, stiffness: 360, mass: 1, overshootClamping: true };
const MORPH = { duration: 340, easing: Easing.bezier(0.22, 1, 0.36, 1) };
const FADE = { duration: 220, easing: Easing.out(Easing.quad) };
const THUMB_RADIUS = MESSAGE_BUBBLE.borderRadius;

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function ImageViewer({
  images,
  index: start,
  origin,
  preview,
  onShown,
  onClosed,
}: {
  images: ViewerImage[];
  index: number;
  origin?: Rect;
  preview?: ImageSource;
  onShown: () => void;
  onClosed: () => void;
}) {
  const { width: W, height: H } = useWindowDimensions();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const count = images.length;
  const step = W + GAP;
  const [index, setIndex] = useState(start);
  const [chrome, setChrome] = useState(true);
  const [sizes, setSizes] = useState<Record<number, { width: number; height: number; type?: string }>>(() =>
    Object.fromEntries(
      images.flatMap((image, i) => (image.width && image.height ? [[i, { width: image.width, height: image.height }]] : [])),
    ),
  );
  const fitOf = (i: number) => fit(sizes[i], W, H);
  const morphs = !!origin && !!sizes[start];

  const current = useSharedValue(start);
  const pager = useSharedValue(-start * step);
  const scale = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const dragX = useSharedValue(0);
  const dragY = useSharedValue(0);
  const shown = useSharedValue(0);
  const lift = useSharedValue(morphs ? 0 : 1);
  const controls = useSharedValue(1);
  const closing = useSharedValue(false);
  const pinching = useSharedValue(false);
  const mode = useSharedValue(0);
  const fitW = useSharedValue(fitOf(start).width);
  const fitH = useSharedValue(fitOf(start).height);
  const from = useSharedValue({ x: 0, y: 0, pager: 0, scale: 1, fx: 0, fy: 0 });

  const fitted = fitOf(index);
  useEffect(() => {
    fitW.value = fitted.width;
    fitH.value = fitted.height;
  }, [fitted.width, fitted.height, fitW, fitH]);

  useEffect(() => {
    pager.value = -current.value * step;
  }, [step, pager, current]);

  useEffect(() => {
    shown.value = withTiming(1, morphs ? MORPH : FADE);
    if (morphs) lift.value = withTiming(1, MORPH);
    const frame = requestAnimationFrame(onShown);
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    controls.value = withTiming(chrome ? 1 : 0, FADE);
  }, [chrome, controls]);

  const toggleChrome = () => setChrome((on) => !on);
  const settle = (i: number) => setIndex(i);

  const close = () => {
    'worklet';
    if (closing.value) return;
    closing.value = true;
    cancelAnimation(tx);
    cancelAnimation(ty);
    cancelAnimation(scale);
    const done = (finished?: boolean) => {
      'worklet';
      if (finished) scheduleOnRN(onClosed);
    };
    if (morphs && current.value === start) {
      for (const v of [tx, ty, dragX, dragY]) v.value = withTiming(0, MORPH);
      scale.value = withTiming(1, MORPH);
      lift.value = withTiming(0, MORPH);
      shown.value = withTiming(0, MORPH, done);
    } else {
      dragY.value = withTiming(dragY.value + (dragY.value < 0 ? -1 : 1) * H * 0.15, FADE);
      shown.value = withTiming(0, FADE, done);
    }
  };

  const bounds = (s: number) => {
    'worklet';
    return { x: Math.max(0, (fitW.value * s - W) / 2), y: Math.max(0, (fitH.value * s - H) / 2) };
  };

  const pan = usePanGesture({
    maxPointers: 1,
    onActivate: (e) => {
      'worklet';
      if (closing.value || pinching.value) return;
      cancelAnimation(tx);
      cancelAnimation(ty);
      from.value = { ...from.value, x: tx.value, y: ty.value, pager: pager.value };
      if (scale.value > 1.01) mode.value = 1;
      else if (Math.abs(e.translationX) > Math.abs(e.translationY)) {
        cancelAnimation(pager);
        from.value = { ...from.value, pager: pager.value };
        mode.value = count > 1 ? 2 : 3;
      } else mode.value = 3;
    },
    onUpdate: (e) => {
      'worklet';
      if (closing.value || pinching.value) return;
      if (mode.value === 1) {
        const b = bounds(scale.value);
        tx.value = rubber(from.value.x + e.translationX, b.x);
        ty.value = rubber(from.value.y + e.translationY, b.y);
      } else if (mode.value === 2) {
        const x = from.value.pager + e.translationX;
        const min = -(count - 1) * step;
        pager.value = x > 0 ? x * 0.3 : x < min ? min + (x - min) * 0.3 : x;
      } else if (mode.value === 3) {
        dragX.value = e.translationX;
        dragY.value = e.translationY;
      }
    },
    onDeactivate: (e) => {
      'worklet';
      const was = mode.value;
      mode.value = 0;
      if (closing.value) return;
      if (was === 1) {
        const b = bounds(scale.value);
        tx.value = withDecay({ velocity: e.velocityX, clamp: [-b.x, b.x], rubberBandEffect: true });
        ty.value = withDecay({ velocity: e.velocityY, clamp: [-b.y, b.y], rubberBandEffect: true });
      } else if (was === 2) {
        const at = current.value;
        const moved = -pager.value / step - at;
        let to = at;
        if (moved > 0.25 || (e.velocityX < -400 && moved > 0)) to = at + 1;
        else if (moved < -0.25 || (e.velocityX > 400 && moved < 0)) to = at - 1;
        to = Math.max(0, Math.min(count - 1, to));
        pager.value = withSpring(-to * step, { ...PAGE_SPRING, velocity: e.velocityX });
        if (to !== at) {
          current.value = to;
          scheduleOnRN(settle, to);
        }
      } else if (was === 3) {
        if (Math.abs(e.translationY) > DISMISS_DISTANCE || Math.abs(e.velocityY) > DISMISS_VELOCITY) close();
        else {
          dragX.value = withSpring(0, SPRING);
          dragY.value = withSpring(0, SPRING);
        }
      }
    },
  });

  const pinch = usePinchGesture({
    onActivate: (e) => {
      'worklet';
      if (closing.value) return;
      pinching.value = true;
      if (mode.value === 2) pager.value = withSpring(-current.value * step, PAGE_SPRING);
      if (mode.value === 3) {
        dragX.value = withSpring(0, SPRING);
        dragY.value = withSpring(0, SPRING);
      }
      mode.value = 0;
      cancelAnimation(tx);
      cancelAnimation(ty);
      cancelAnimation(scale);
      from.value = { ...from.value, x: tx.value, y: ty.value, scale: scale.value, fx: e.focalX, fy: e.focalY };
    },
    onUpdate: (e) => {
      'worklet';
      if (!pinching.value) return;
      const f = from.value;
      const s = Math.max(0.5, Math.min(MAX_SCALE * 1.5, f.scale * e.scale));
      const px = (f.fx - W / 2 - f.x) / f.scale;
      const py = (f.fy - H / 2 - f.y) / f.scale;
      scale.value = s;
      tx.value = e.focalX - W / 2 - px * s;
      ty.value = e.focalY - H / 2 - py * s;
    },
    onFinalize: () => {
      'worklet';
      if (!pinching.value) return;
      pinching.value = false;
      if (closing.value) return;
      const s = Math.max(1, Math.min(MAX_SCALE, scale.value));
      const k = s / scale.value;
      const b = bounds(s);
      scale.value = withSpring(s, SPRING);
      tx.value = withSpring(clamp(tx.value * k, b.x), SPRING);
      ty.value = withSpring(clamp(ty.value * k, b.y), SPRING);
    },
  });

  const doubleTap = useTapGesture({
    numberOfTaps: 2,
    onActivate: (e) => {
      'worklet';
      if (closing.value) return;
      if (scale.value > 1.01) {
        scale.value = withSpring(1, SPRING);
        tx.value = withSpring(0, SPRING);
        ty.value = withSpring(0, SPRING);
        return;
      }
      const s = DOUBLE_TAP_SCALE;
      const b = bounds(s);
      scale.value = withSpring(s, SPRING);
      tx.value = withSpring(clamp((W / 2 - e.x) * (s - 1), b.x), SPRING);
      ty.value = withSpring(clamp((H / 2 - e.y) * (s - 1), b.y), SPRING);
    },
  });

  const singleTap = useTapGesture({
    onActivate: () => {
      'worklet';
      if (!closing.value) scheduleOnRN(toggleChrome);
    },
  });

  const taps = useExclusiveGestures(doubleTap, singleTap);
  const gesture = useSimultaneousGestures(pinch, pan, taps);

  const pull = () => {
    'worklet';
    return Math.min(Math.hypot(dragX.value, dragY.value) / (H * 0.4), 1);
  };
  const backdrop = useAnimatedStyle(() => ({ opacity: shown.value * (1 - pull() * 0.85) }));
  const strip = useAnimatedStyle(() => ({ transform: [{ translateX: pager.value }] }));
  const bar = useAnimatedStyle(() => ({ opacity: controls.value * shown.value * (1 - Math.min(pull() * 4, 1)) }));

  const first = Math.max(0, index - 2);
  const pages = images.slice(first, index + 3).map((_, k) => first + k);

  return (
    <Modal
      visible
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      supportedOrientations={['portrait', 'landscape']}
      onRequestClose={() => close()}
    >
      <GestureHandlerRootView style={StyleSheet.absoluteFill}>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: colors.bg }, backdrop]} />
        <GestureDetector gesture={gesture}>
          <View style={StyleSheet.absoluteFill} accessibilityViewIsModal>
            <Animated.View style={[StyleSheet.absoluteFill, strip]}>
              {pages.map((i) => (
                <View key={i} style={[s.page, { left: i * step, width: W, height: H }]}>
                  <Page
                    image={images[i]!}
                    fitted={fitOf(i)}
                    known={!!sizes[i]}
                    active={i === index}
                    origin={morphs && i === start ? origin : undefined}
                    preview={i === start ? preview : undefined}
                    values={{ scale, tx, ty, dragX, dragY, shown, lift, H }}
                    onSize={(width, height, type) =>
                      setSizes((all) =>
                        all[i]?.width === width && all[i]?.height === height ? all : { ...all, [i]: { width, height, type } },
                      )
                    }
                  />
                </View>
              ))}
            </Animated.View>
          </View>
        </GestureDetector>
        <Animated.View
          pointerEvents={chrome ? 'box-none' : 'none'}
          style={[s.top, { paddingTop: insets.top + 8, paddingLeft: insets.left + 14, paddingRight: insets.right + 14 }, bar]}
        >
          <BarButton icon="xmark" label="Close" onPress={() => close()} />
          {count > 1 ? (
            <Text style={[s.counter, { color: colors.text }]} accessibilityLiveRegion="polite">
              {index + 1} of {count}
            </Text>
          ) : (
            <View style={s.flex} />
          )}
          <BarButton icon="square.and.arrow.up" label="Share" onPress={() => void share(images[index]!, sizes[index]?.type)} />
        </Animated.View>
      </GestureHandlerRootView>
    </Modal>
  );
}

type Values = {
  scale: SharedValue<number>;
  tx: SharedValue<number>;
  ty: SharedValue<number>;
  dragX: SharedValue<number>;
  dragY: SharedValue<number>;
  shown: SharedValue<number>;
  lift: SharedValue<number>;
  H: number;
};

function Page({
  image,
  fitted,
  known,
  active,
  origin,
  preview,
  values,
  onSize,
}: {
  image: ViewerImage;
  fitted: Rect;
  known: boolean;
  active: boolean;
  origin?: Rect;
  preview?: ImageSource;
  values: Values;
  onSize: (width: number, height: number, type?: string) => void;
}) {
  const { scale, tx, ty, dragX, dragY, shown, lift, H } = values;
  const frame = useAnimatedStyle(() => {
    const p = origin ? lift.value : 1;
    const o = origin ?? fitted;
    const pull = Math.min(Math.hypot(dragX.value, dragY.value) / H, 1);
    const zoom = active ? scale.value * (1 - pull * 0.35) : 1;
    return {
      left: interpolate(p, [0, 1], [o.x, fitted.x]),
      top: interpolate(p, [0, 1], [o.y, fitted.y]),
      width: interpolate(p, [0, 1], [o.width, fitted.width]),
      height: interpolate(p, [0, 1], [o.height, fitted.height]),
      borderRadius: origin ? interpolate(p, [0, 1], [THUMB_RADIUS, 0]) : 0,
      opacity: origin ? 1 : shown.value,
      transform: active
        ? [{ translateX: tx.value + dragX.value }, { translateY: ty.value + dragY.value }, { scale: zoom }]
        : [{ translateX: 0 }, { translateY: 0 }, { scale: 1 }],
    };
  });
  const fitMode = known ? 'cover' : 'contain';
  return (
    <Animated.View style={[s.frame, frame]}>
      <Image
        source={image.source}
        placeholder={preview ?? image.placeholder}
        placeholderContentFit={fitMode}
        contentFit={fitMode}
        transition={0}
        priority={active ? 'high' : 'normal'}
        recyclingKey={image.source.uri}
        allowDownscaling={false}
        accessibilityLabel={image.alt}
        style={StyleSheet.absoluteFill}
        onLoad={(e) => onSize(e.source.width, e.source.height, e.source.mediaType ?? undefined)}
      />
    </Animated.View>
  );
}

function BarButton({ icon, label, onPress }: { icon: SFSymbol; label: string; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => [
        s.button,
        { backgroundColor: colors.btnBg, opacity: pressed ? 0.6 : 1 },
      ]}
    >
      <SymbolView name={icon} size={17} weight="medium" tintColor={colors.text} />
    </Pressable>
  );
}

function fit(size: { width: number; height: number } | undefined, W: number, H: number): Rect {
  if (!size) return { x: 0, y: 0, width: W, height: H };
  const k = Math.min(W / size.width, H / size.height);
  const width = size.width * k;
  const height = size.height * k;
  return { x: (W - width) / 2, y: (H - height) / 2, width, height };
}

function clamp(v: number, max: number) {
  'worklet';
  return Math.max(-max, Math.min(max, v));
}

function rubber(v: number, max: number) {
  'worklet';
  if (v > max) return max + (v - max) / 3;
  if (v < -max) return -max + (v + max) / 3;
  return v;
}

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
};

async function share(image: ViewerImage, type?: string) {
  try {
    const dir = new Directory(Paths.cache, 'shared-images');
    dir.create({ idempotent: true, intermediates: true });
    const { uri, headers } = image.source;
    const inline = /^data:([^;,]+);base64,/.exec(uri);
    const ext = EXTENSIONS[(inline?.[1] ?? type ?? '').toLowerCase()] ?? 'png';
    const name = (
      image.alt
        .replace(/[^\w.-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'image'
    ).replace(/\.\w+$/, '');
    const file = new File(dir, `${name}.${ext}`);
    if (file.exists) file.delete();
    if (inline) {
      file.create();
      file.write(decodeBase64(uri.slice(inline[0].length)));
    } else {
      await File.downloadFileAsync(uri, file, { headers });
    }
    await Share.share({ url: file.uri });
  } catch {
    // Dismissing the sheet leaves the viewer as it was.
  }
}

const s = StyleSheet.create({
  page: { position: 'absolute', top: 0 },
  frame: { position: 'absolute', overflow: 'hidden' },
  top: { position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'row', alignItems: 'center', gap: 12 },
  button: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  counter: { flex: 1, textAlign: 'center', fontSize: 13, fontVariant: ['tabular-nums'] },
  flex: { flex: 1 },
});
