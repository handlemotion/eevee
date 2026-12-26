import { formatSessionDivider, receiptForLatest, TIMELINE_GAP, type ChatReceipt, type ReplyTo } from '@eevee/shared';
import { useEffect, useMemo, useRef, useState, type ComponentRef, type Ref } from 'react';
import {
  FlatList,
  Keyboard,
  Pressable,
  View,
  type ScrollView,
  type ScrollViewProps,
  type TextInput,
} from 'react-native';
import {
  KeyboardChatScrollView,
  KeyboardController,
  useKeyboardHandler,
  type KeyboardChatScrollViewProps,
} from 'react-native-keyboard-controller';
import Animated, {
  Easing,
  Extrapolation,
  interpolate,
  ReduceMotion,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';
import type { ChatAttachment } from '@/api/types';
import { Composer } from '@/screens/chat/composer';
import { useTheme } from '@/theme';
import type { ChatEntry } from '@/utils/chat-timeline';
import { COMPOSER_GAP, dockTargetLift, restingInset } from '@/utils/keyboard-dock';
import { buildReplyThreadRows, type ReplyThreadRow } from '@/utils/reply-thread';
import { TopEdgeBlur } from '../../modules/eevee-blur';
import { MessageBubble, TypingBubble } from './bubbles';
import { ChatLinks } from './chat-link';
import { HEADER, HEADER_BUTTON, HeaderButton } from './header';
import { CrossIcon } from './icons';
import { KeyboardDock, useKeyboardDock } from './keyboard-dock';
import { Txt } from './kit';
import { MessageReceipt } from './message-receipt';
import { Orb } from './orb';

/** Exact single-line Composer height (44 minHeight) + 10 top padding. */
const COMPOSER_BASE_HEIGHT = 54;
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const SOURCE_TIMING = { duration: 340, easing: EASE_OUT, reduceMotion: ReduceMotion.System } as const;
const SIBLING_TIMING = { duration: 300, easing: EASE_OUT, reduceMotion: ReduceMotion.System } as const;
const COMPOSER_TIMING = { duration: 260, easing: EASE_OUT, reduceMotion: ReduceMotion.System } as const;
const EXIT_TIMING = { duration: 180, easing: EASE_OUT, reduceMotion: ReduceMotion.System } as const;
const REDUCED_TIMING = { duration: 120, easing: EASE_OUT } as const;

export interface ActiveReplyThread {
  root: ReplyTo;
  autoFocus: boolean;
  /** The message id + screen Y it started at, for web-matching Y-only FLIP entry. */
  sourceId?: string;
  sourceY?: number;
}

/**
 * iMessage-style focused reply thread overlay: shows only the root message and its replies as an
 * inverted list anchored at the bottom above the Reply composer, FLIP-gliding the tapped/swiped
 * message strictly along Y from its main-chat position while neighboring messages settle around it.
 */
export function ReplyThreadOverlay({
  thread,
  entries,
  receipt,
  onSend,
  onClosing,
  onClose,
}: {
  thread: ActiveReplyThread;
  entries: ChatEntry[];
  receipt: ChatReceipt | null;
  onSend: (text: string, attachments: ChatAttachment[], replyTo: ReplyTo) => void;
  /** Fired the moment dismissal starts so the shared blur fades out in lockstep. */
  onClosing: () => void;
  onClose: () => void;
}) {
  const { colors, scheme } = useTheme();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const listRef = useRef<FlatList<ReplyThreadRow>>(null);
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const bottomInset = Math.max(insets.bottom, COMPOSER_GAP);
  const keyboardOffset = restingInset(bottomInset, COMPOSER_GAP);
  const dock = useKeyboardDock(keyboardOffset);
  const baseFooterHeight = COMPOSER_BASE_HEIGHT + bottomInset;
  const closeButtonBg = scheme === 'dark' ? '#2c2c30' : '#ffffff';

  // If the keyboard was already open when entering with autoFocus, apply its lift after mount so
  // `useExtraContentPadding` observes a 0 -> height transition and commits `contentInset.top` +
  // `contentOffsetY` atomically on iOS Fabric.
  const [initialKeyboard] = useState(() =>
    thread.autoFocus && KeyboardController.isVisible()
      ? Math.max(0, KeyboardController.state().height - keyboardOffset)
      : 0,
  );
  const alreadyOpenKeyboard = useSharedValue(0);
  const composerGrowth = useSharedValue(0);
  const extraContentPadding = useDerivedValue(
    () => alreadyOpenKeyboard.get() + composerGrowth.get() + dock.extraContentPadding.get(),
  );
  const freezeScroll = useSharedValue(false);
  const initialLiftApplied = useRef(false);

  const chromeProgress = useSharedValue(0);
  const listExit = useSharedValue(1);
  const closing = useRef(false);
  const animatedIdsRef = useRef<Set<string>>(new Set());

  const rows = useMemo(() => buildReplyThreadRows(entries, thread.root), [entries, thread.root]);
  const shownReceipt = receiptForLatest(entries, receipt);
  const sourceId = thread.sourceId ?? thread.root.id;
  const sourceIdx = rows.findIndex((r) => r.entry.id === sourceId);

  // Snapshot initial message ids so only the thread's opening messages run the FLIP entry.
  const [initialIds] = useState(() => new Set(rows.map((r) => r.entry.id)));

  useKeyboardHandler(
    {
      onStart: () => {
        'worklet';
        if (alreadyOpenKeyboard.get() !== 0) {
          alreadyOpenKeyboard.set(0);
        }
      },
    },
    [],
  );

  useEffect(() => {
    if (!thread.autoFocus) {
      // Dismiss any main-chat keyboard behind the overlay so hidden inputs never capture typing.
      Keyboard.dismiss();
    }
    chromeProgress.set(withTiming(1, reduced ? REDUCED_TIMING : COMPOSER_TIMING));
  }, [chromeProgress, reduced, thread.autoFocus]);

  const applyInitialKeyboardLift = () => {
    if (initialLiftApplied.current || initialKeyboard <= 0) return;
    initialLiftApplied.current = true;
    alreadyOpenKeyboard.set(initialKeyboard);
  };

  const scrollToBottom = () => {
    const keyboard = KeyboardController.isVisible() ? KeyboardController.state().height : 0;
    const lift = dockTargetLift(keyboard, dock.trayTargetRef.current, keyboardOffset);
    listRef.current?.scrollToOffset({ offset: -lift, animated: !reduced });
  };

  const dismiss = () => {
    if (closing.current) return;
    closing.current = true;
    // Freeze keyboard-driven scroll shifts so Keyboard.dismiss() never slams messages mid-fade.
    freezeScroll.set(true);
    onClosing();
    Keyboard.dismiss();
    const timing = reduced ? REDUCED_TIMING : EXIT_TIMING;
    chromeProgress.set(withTiming(0, timing));
    listExit.set(
      withTiming(0, timing, (finished) => {
        if (finished) scheduleOnRN(onClose);
      }),
    );
  };

  const listStyle = useAnimatedStyle(() => ({
    opacity: listExit.get(),
  }));

  const composerStyle = useAnimatedStyle(() => {
    const p = chromeProgress.get();
    const opacity = interpolate(p, [0, 1], [0, 1], Extrapolation.CLAMP);
    if (reduced) return { opacity };
    return {
      opacity,
      transform: [{ translateY: interpolate(p, [0, 1], [16, 0], Extrapolation.CLAMP) }],
    };
  });

  const closeBtnStyle = useAnimatedStyle(() => {
    const p = chromeProgress.get();
    const opacity = interpolate(p, [0, 1], [0, 1], Extrapolation.CLAMP);
    if (reduced) return { opacity };
    return {
      opacity,
      transform: [{ scale: interpolate(p, [0, 1], [0.82, 1], Extrapolation.CLAMP) }],
    };
  });

  return (
    <View accessibilityViewIsModal onAccessibilityEscape={dismiss} style={{ position: 'absolute', inset: 0 }}>
      <Animated.View style={[{ flex: 1 }, listStyle]}>
        <FlatList
          ref={listRef}
          inverted
          data={rows}
          keyExtractor={(row) => row.entry.id}
          onLayout={applyInitialKeyboardLift}
          renderItem={({ item, index }) => {
            const isInitial = initialIds.has(item.entry.id) && !animatedIdsRef.current.has(item.entry.id);
            const isSource = item.entry.id === sourceId;
            // In inverted order higher index sits visually above the source message.
            const direction = sourceIdx !== -1 && index > sourceIdx ? -1 : 1;
            return (
              <ThreadRowView
                row={item}
                shownReceipt={shownReceipt}
                animate={isInitial}
                isSource={isSource}
                sourceY={isSource ? thread.sourceY : undefined}
                direction={direction}
                initialKeyboard={initialKeyboard}
                animatedIds={animatedIdsRef.current}
                onDismiss={dismiss}
              />
            );
          }}
          renderScrollComponent={(props) => (
            <ThreadScrollView
              {...props}
              offset={keyboardOffset}
              freeze={freezeScroll}
              extraContentPadding={extraContentPadding}
            />
          )}
          // Tapping empty blurred space above a short thread dismisses it, just like iMessage.
          ListFooterComponent={
            <Pressable
              onPress={dismiss}
              accessibilityLabel="Close reply thread"
              style={{ flex: 1, minHeight: 32 }}
            />
          }
          ListFooterComponentStyle={{ flexGrow: 1 }}
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          automaticallyAdjustsScrollIndicatorInsets={false}
          scrollIndicatorInsets={{ top: baseFooterHeight, bottom: insets.top + HEADER }}
          contentContainerStyle={{
            flexGrow: 1,
            paddingHorizontal: 14,
            // Inverted list: paddingTop sits visually at the bottom above the composer (matches main chat's 14pt gap).
            paddingTop: baseFooterHeight + 4,
            paddingBottom: insets.top + HEADER + 18,
          }}
        />
      </Animated.View>

      {/* Top fade so scrolled-under messages melt away cleanly behind the Orb and close button. */}
      <ThreadTopFade height={insets.top + HEADER + 28} style={closeBtnStyle} />

      {/* Top header: centered Orb + top-right close button, matching iMessage's thread overlay. */}
      <View
        pointerEvents="box-none"
        style={{
          position: 'absolute',
          top: insets.top,
          left: 0,
          right: 0,
          height: HEADER,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingHorizontal: 14,
        }}
      >
        <View style={{ width: HEADER_BUTTON }} />
        <View pointerEvents="none">
          <Orb size={HEADER_BUTTON} />
        </View>
        <Animated.View style={closeBtnStyle}>
          <HeaderButton label="Close thread" background={closeButtonBg} onPress={dismiss}>
            <CrossIcon size={18} color={colors.text} />
          </HeaderButton>
        </Animated.View>
      </View>

      <KeyboardDock
        controller={dock}
        paddingTop={10}
        paddingBottom={bottomInset}
        bottomFade={false}
        contentStyle={composerStyle}
        onLayout={(e) => {
          composerGrowth.set(Math.max(0, e.nativeEvent.layout.height - baseFooterHeight));
        }}
      >
        <Composer
          placeholder="Reply"
          autoFocus={thread.autoFocus}
          inputRef={inputRef}
          onSend={(text, attachments) => {
            onSend(text, attachments, thread.root);
            scrollToBottom();
          }}
        />
      </KeyboardDock>
    </View>
  );
}

function ThreadTopFade({ height, style }: { height: number; style: ReturnType<typeof useAnimatedStyle> }) {
  const { colors } = useTheme();
  const base = colors.bgClear.replace(/0\)$/, '');
  return (
    <Animated.View pointerEvents="none" style={[{ position: 'absolute', top: 0, left: 0, right: 0, height }, style]}>
      <TopEdgeBlur style={{ position: 'absolute', inset: 0 }} />
      <View
        style={{
          position: 'absolute',
          inset: 0,
          experimental_backgroundImage: `linear-gradient(to bottom, ${base}0.92) 0%, ${base}0.78) 38%, ${base}0.42) 68%, ${base}0) 100%)`,
        }}
      />
    </Animated.View>
  );
}

function ThreadRowView({
  row,
  shownReceipt,
  animate,
  isSource,
  sourceY,
  direction,
  initialKeyboard,
  animatedIds,
  onDismiss,
}: {
  row: ReplyThreadRow;
  shownReceipt: ChatReceipt | null;
  animate: boolean;
  isSource: boolean;
  sourceY: number | undefined;
  direction: 1 | -1;
  initialKeyboard: number;
  animatedIds: Set<string>;
  onDismiss: () => void;
}) {
  const { entry, showDivider, marginTop } = row;
  const mine = entry.kind === 'user';
  const reduced = useReducedMotion();
  const bubbleRef = useRef<ComponentRef<typeof View>>(null);
  const startedRef = useRef(false);
  const useFlip = animate && isSource && sourceY !== undefined && !reduced;
  const useSibling = animate && !(isSource && sourceY !== undefined);

  const opacity = useSharedValue(useFlip ? 0 : useSibling ? 0 : 1);
  const translateY = useSharedValue(useSibling && !reduced ? direction * 14 : 0);
  const scale = useSharedValue(useSibling && !reduced ? 0.98 : 1);

  useEffect(() => {
    if (!useSibling || startedRef.current) return;
    startedRef.current = true;
    animatedIds.add(entry.id);
    if (reduced) {
      opacity.set(withTiming(1, REDUCED_TIMING));
      return;
    }
    opacity.set(withTiming(1, SIBLING_TIMING));
    translateY.set(withTiming(0, SIBLING_TIMING));
    scale.set(withTiming(1, SIBLING_TIMING));
  }, [animatedIds, entry.id, opacity, reduced, scale, translateY, useSibling]);

  const startSourceFlip = () => {
    if (!useFlip || startedRef.current || sourceY === undefined) return;
    startedRef.current = true;
    animatedIds.add(entry.id);
    const measure = () => {
      const node = bubbleRef.current;
      if (!node) {
        opacity.set(1);
        return;
      }
      node.measureInWindow((_x, targetY) => {
        translateY.set(sourceY - targetY);
        opacity.set(1);
        translateY.set(withTiming(0, SOURCE_TIMING));
      });
    };
    if (initialKeyboard > 0) {
      // Wait for the initial keyboard lift scroll offset to commit before measuring targetY.
      requestAnimationFrame(() => requestAnimationFrame(measure));
    } else {
      measure();
    }
  };

  const animStyle = useAnimatedStyle(() => ({
    opacity: opacity.get(),
    transform: [{ translateY: translateY.get() }, { scale: scale.get() }],
  }));

  return (
    <Pressable onPress={onDismiss} accessible={false}>
      {showDivider ? (
        <Txt size={12.5} color="muted" style={{ textAlign: 'center', paddingVertical: TIMELINE_GAP.outer }}>
          {formatSessionDivider(entry.at)}
        </Txt>
      ) : null}
      <Animated.View
        ref={bubbleRef}
        collapsable={false}
        onLayout={startSourceFlip}
        style={[
          {
            marginTop,
            alignItems: mine ? 'flex-end' : 'flex-start',
          },
          animStyle,
        ]}
      >
        {entry.kind === 'assistant' && entry.streaming && !entry.text ? (
          <TypingBubble />
        ) : entry.text ? (
          <Pressable onPress={noop} accessible={false} style={{ maxWidth: '86%' }}>
            <MessageBubble entry={entry} />
          </Pressable>
        ) : null}
        {shownReceipt?.messageId === entry.id ? <MessageReceipt phase={shownReceipt.phase} at={entry.at} /> : null}
        {entry.kind === 'assistant' && entry.links && entry.links.length > 0 ? (
          <View style={{ width: '100%', gap: 6, marginTop: entry.text ? 6 : 0 }}>
            <ChatLinks links={entry.links} />
          </View>
        ) : null}
      </Animated.View>
    </Pressable>
  );
}

function noop() {}

function ThreadScrollView({
  ref,
  ...props
}: ScrollViewProps &
  Pick<KeyboardChatScrollViewProps, 'offset' | 'freeze' | 'extraContentPadding'> & {
    ref?: Ref<ComponentRef<typeof ScrollView>>;
  }) {
  return <KeyboardChatScrollView ref={ref} inverted keyboardLiftBehavior="always" {...props} />;
}
