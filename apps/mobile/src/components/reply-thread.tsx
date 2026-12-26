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
  KeyboardStickyView,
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
import { buildReplyThreadRows, type ReplyThreadRow } from '@/utils/reply-thread';
import { MessageBubble, TypingBubble } from './bubbles';
import { ChatLinks } from './chat-link';
import { HEADER, HEADER_BUTTON, HeaderButton } from './header';
import { CrossIcon } from './icons';
import { Txt } from './kit';
import { MessageReceipt } from './message-receipt';
import { Orb } from './orb';

const GAP = 8;
/** Exact single-line Composer height (40 minHeight + 14 padding + 2 border) + 10 top padding. */
const COMPOSER_BASE_HEIGHT = 66;
const EASE_SHEET = Easing.bezier(0.32, 0.72, 0, 1);
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const ENTER_TIMING = { duration: 280, easing: EASE_SHEET, reduceMotion: ReduceMotion.System } as const;
const EXIT_TIMING = { duration: 200, easing: EASE_OUT, reduceMotion: ReduceMotion.System } as const;
const REDUCED_TIMING = { duration: 120, easing: EASE_OUT } as const;

export interface ActiveReplyThread {
  root: ReplyTo;
  autoFocus: boolean;
}

/**
 * iMessage-style focused reply thread overlay: shows only the root message and its replies as an
 * inverted list anchored at the bottom above the Reply composer, sliding cleanly into place in sync
 * with the keyboard (never fighting it with a spring).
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
  const bottomInset = Math.max(insets.bottom, GAP);
  const keyboardOffset = bottomInset - GAP;
  const baseFooterHeight = COMPOSER_BASE_HEIGHT + bottomInset;
  const closeButtonBg = scheme === 'dark' ? '#2c2c30' : '#f0f0f2';

  // If the keyboard was already open when entering with autoFocus, start padded above it until
  // the first keyboard event hands control to KeyboardChatScrollView's own padding.
  const [initialKeyboard] = useState(() =>
    thread.autoFocus && KeyboardController.isVisible()
      ? Math.max(0, KeyboardController.state().height - keyboardOffset)
      : 0,
  );
  const alreadyOpenKeyboard = useSharedValue(initialKeyboard);
  const composerGrowth = useSharedValue(0);
  const extraContentPadding = useDerivedValue(() => alreadyOpenKeyboard.get() + composerGrowth.get());
  const freezeScroll = useSharedValue(false);

  const progress = useSharedValue(0);
  const closing = useRef(false);

  const rows = useMemo(() => buildReplyThreadRows(entries, thread.root), [entries, thread.root]);
  const shownReceipt = receiptForLatest(entries, receipt);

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
    progress.set(withTiming(1, reduced ? REDUCED_TIMING : ENTER_TIMING));
  }, [progress, reduced, thread.autoFocus]);

  const scrollToBottom = () => {
    const keyboard = KeyboardController.isVisible()
      ? Math.max(0, KeyboardController.state().height - keyboardOffset)
      : 0;
    listRef.current?.scrollToOffset({ offset: -keyboard, animated: !reduced });
  };

  const dismiss = () => {
    if (closing.current) return;
    closing.current = true;
    // Freeze keyboard-driven scroll shifts so Keyboard.dismiss() never slams messages mid-fade.
    freezeScroll.set(true);
    onClosing();
    Keyboard.dismiss();
    progress.set(
      withTiming(0, reduced ? REDUCED_TIMING : EXIT_TIMING, (finished) => {
        if (finished) scheduleOnRN(onClose);
      }),
    );
  };

  const listStyle = useAnimatedStyle(() => {
    const p = progress.get();
    const opacity = interpolate(p, [0, 0.45, 1], [0, 1, 1], Extrapolation.CLAMP);
    if (reduced) return { opacity };
    return {
      opacity,
      transform: [{ translateY: interpolate(p, [0, 1], [36, 0]) }],
    };
  });

  const composerStyle = useAnimatedStyle(() => {
    const p = progress.get();
    const opacity = interpolate(p, [0, 0.5, 1], [0, 1, 1], Extrapolation.CLAMP);
    if (reduced) return { opacity };
    return {
      opacity,
      transform: [{ translateY: interpolate(p, [0, 1], [20, 0]) }],
    };
  });

  const closeBtnStyle = useAnimatedStyle(() => {
    const p = progress.get();
    const opacity = interpolate(p, [0, 0.5, 1], [0, 1, 1], Extrapolation.CLAMP);
    if (reduced) return { opacity };
    return {
      opacity,
      transform: [{ scale: interpolate(p, [0, 1], [0.92, 1]) }],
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
          renderItem={({ item }) => (
            <ThreadRowView row={item} shownReceipt={shownReceipt} onDismiss={dismiss} />
          )}
          renderScrollComponent={(props) => (
            <ThreadScrollView
              {...props}
              offset={keyboardOffset}
              freeze={freezeScroll}
              extraContentPadding={extraContentPadding}
              {...(initialKeyboard > 0 ? { contentOffset: { x: 0, y: -initialKeyboard } } : {})}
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
            // Inverted list: paddingTop sits visually at the bottom above the composer.
            paddingTop: baseFooterHeight + 16,
            paddingBottom: insets.top + HEADER + 18,
          }}
        />
      </Animated.View>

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

      <KeyboardStickyView
        offset={{ closed: 0, opened: keyboardOffset }}
        style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}
        pointerEvents="box-none"
      >
        <Animated.View
          pointerEvents="box-none"
          onLayout={(e) => {
            composerGrowth.set(Math.max(0, e.nativeEvent.layout.height - baseFooterHeight));
          }}
          style={[
            {
              paddingHorizontal: 10,
              paddingTop: 10,
              paddingBottom: bottomInset,
            },
            composerStyle,
          ]}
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
        </Animated.View>
      </KeyboardStickyView>
    </View>
  );
}

function ThreadRowView({
  row,
  shownReceipt,
  onDismiss,
}: {
  row: ReplyThreadRow;
  shownReceipt: ChatReceipt | null;
  onDismiss: () => void;
}) {
  const { entry, showDivider, marginTop } = row;
  const mine = entry.kind === 'user';

  return (
    <Pressable onPress={onDismiss} accessible={false}>
      {showDivider ? (
        <Txt size={12.5} color="muted" style={{ textAlign: 'center', paddingVertical: TIMELINE_GAP.outer }}>
          {formatSessionDivider(entry.at)}
        </Txt>
      ) : null}
      <View
        style={{
          marginTop,
          alignItems: mine ? 'flex-end' : 'flex-start',
        }}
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
      </View>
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
