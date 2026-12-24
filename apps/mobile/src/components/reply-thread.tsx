import {
  collectThread,
  formatSessionDivider,
  receiptForLatest,
  MESSAGE_GAP,
  SESSION_GAP_MS,
  TIMELINE_GAP,
  type ChatReceipt,
  type ReplyTo,
} from '@eevee/shared';
import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { Keyboard, Pressable, ScrollView, useWindowDimensions, View, type TextInput } from 'react-native';
import { KeyboardChatScrollView, KeyboardStickyView } from 'react-native-keyboard-controller';
import Animated, {
  Easing,
  Extrapolation,
  interpolate,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';
import type { ChatAttachment } from '@/api/types';
import { useTheme } from '@/theme';
import type { AssistantEntry, ChatEntry, UserEntry } from '@/utils/chat-timeline';
import { TopEdgeBlur } from '../../modules/eevee-blur';
import { Composer } from '@/screens/chat/composer';
import { MessageBubble, TypingBubble } from './bubbles';
import { ChatLink } from './chat-link';
import { HEADER, HEADER_BUTTON, HeaderButton } from './header';
import { CrossIcon } from './icons';
import { Txt } from './kit';
import { MessageReceipt } from './message-receipt';
import { Orb } from './orb';

/** Same full-screen native blur stretch used by MessageMenu so the top even band fills the screen. */
const BLUR_STRETCH = 4.2;
const GAP = 8;
const ENTER_SPRING = { damping: 24, stiffness: 320, mass: 0.85, reduceMotion: ReduceMotion.System } as const;
const EXIT_TIMING = { duration: 180, easing: Easing.out(Easing.cubic), reduceMotion: ReduceMotion.System } as const;

export interface ActiveReplyThread {
  root: ReplyTo;
  autoFocus: boolean;
  /** Screen Y of the message when the thread opened, so it glides smoothly into its thread slot. */
  originY?: number;
}

/**
 * iMessage-style focused reply thread overlay: blurs the chat behind, shows only the root message
 * and its replies as a clean conversation, and focuses a Reply composer at the bottom.
 */
export function ReplyThreadOverlay({
  thread,
  entries,
  receipt,
  onSend,
  onClose,
}: {
  thread: ActiveReplyThread;
  entries: ChatEntry[];
  receipt: ChatReceipt | null;
  onSend: (text: string, attachments: ChatAttachment[], replyTo: ReplyTo) => void;
  onClose: () => void;
}) {
  const { colors, scheme } = useTheme();
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const reduced = useReducedMotion();
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const [footerHeight, setFooterHeight] = useState(70 + insets.bottom);
  const bottomInset = Math.max(insets.bottom, GAP);
  const threadBackdrop = scheme === 'dark' ? 'rgba(28, 28, 32, 0.88)' : 'rgba(255, 255, 255, 0.90)';
  const closeButtonBg = scheme === 'dark' ? '#2c2c30' : '#f0f0f2';
  const progress = useSharedValue(reduced ? 1 : 0);
  const startOffsetY = useSharedValue(24);
  const closing = useRef(false);
  const measured = useRef(false);

  const messages = useMemo(() => {
    const chatMessages = entries.filter(
      (e): e is UserEntry | AssistantEntry => e.kind === 'user' || e.kind === 'assistant',
    );
    const { root, replies } = collectThread(chatMessages, thread.root.id);
    const rootEntry: UserEntry | AssistantEntry =
      root ??
      (thread.root.role === 'user'
        ? { id: thread.root.id, kind: 'user', text: thread.root.text, at: replies[0]?.at ?? Date.now() }
        : { id: thread.root.id, kind: 'assistant', text: thread.root.text, at: replies[0]?.at ?? Date.now() });
    return [rootEntry, ...replies];
  }, [entries, thread.root]);
  const shownReceipt = receiptForLatest(entries, receipt);

  useEffect(() => {
    if (reduced) {
      progress.set(1);
      return;
    }
    // If no originY was provided, start the spring immediately with a gentle 24pt rise.
    if (thread.originY === undefined) {
      progress.set(withSpring(1, ENTER_SPRING));
    }
  }, [progress, reduced, thread.originY]);

  useEffect(() => {
    if (!thread.autoFocus) return;
    const timer = setTimeout(() => inputRef.current?.focus(), 80);
    return () => clearTimeout(timer);
  }, [thread.autoFocus, thread.root.id]);

  const dismiss = () => {
    if (closing.current) return;
    closing.current = true;
    Keyboard.dismiss();
    if (reduced) {
      onClose();
      return;
    }
    progress.set(
      withTiming(0, EXIT_TIMING, () => {
        scheduleOnRN(onClose);
      }),
    );
  };

  const backdropStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.get(), [0, 1], [0, 1], Extrapolation.CLAMP),
  }));

  const contentStyle = useAnimatedStyle(() => {
    const p = progress.get();
    return {
      opacity: interpolate(p, [0, 0.25, 1], [0, 0.85, 1], Extrapolation.CLAMP),
      transform: [{ translateY: interpolate(p, [0, 1], [startOffsetY.get(), 0]) }],
    };
  });

  return (
    <View accessibilityViewIsModal onAccessibilityEscape={dismiss} style={{ position: 'absolute', inset: 0 }}>
      {/* Outside the fade: iOS draws no blur inside a view that is partly transparent. */}
      <View pointerEvents="none" style={{ position: 'absolute', inset: 0, overflow: 'hidden' }}>
        <TopEdgeBlur style={{ position: 'absolute', top: 0, left: 0, right: 0, height: window.height * BLUR_STRETCH }} />
      </View>

      <Animated.View style={[{ position: 'absolute', inset: 0, backgroundColor: threadBackdrop }, backdropStyle]}>
        <KeyboardChatScrollView
          ref={scrollRef}
          keyboardLiftBehavior="whenAtEnd"
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          style={{ flex: 1 }}
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: 'flex-end',
            paddingHorizontal: 14,
            paddingTop: insets.top + HEADER + 18,
            paddingBottom: footerHeight + 16,
          }}
          onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: !reduced })}
        >
          {/* Tapping empty blurred space dismisses the thread, just like iMessage. */}
          <Pressable
            onPress={dismiss}
            accessibilityLabel="Close reply thread"
            style={{ position: 'absolute', inset: 0 }}
          />
          <Animated.View
            onLayout={(e) => {
              if (measured.current || thread.originY === undefined) return;
              measured.current = true;
              // Glide from the bubble's original screen Y into its thread position, just like hold-to-focus.
              const delta = Math.max(-260, Math.min(260, thread.originY - e.nativeEvent.layout.y));
              startOffsetY.set(delta);
              if (!reduced) progress.set(withSpring(1, ENTER_SPRING));
            }}
            style={contentStyle}
          >
            {messages.map((entry, index) => {
              const prev = messages[index - 1];
              const showDivider = prev !== undefined && entry.at - prev.at >= SESSION_GAP_MS;
              const isRun = !showDivider && prev !== undefined && prev.kind === entry.kind;
              const mine = entry.kind === 'user';
              return (
                <View key={entry.id}>
                  {showDivider ? (
                    <Txt size={12.5} color="muted" style={{ textAlign: 'center', paddingVertical: TIMELINE_GAP.outer }}>
                      {formatSessionDivider(entry.at)}
                    </Txt>
                  ) : null}
                  <View
                    style={{
                      marginTop: index === 0 || showDivider ? 0 : isRun ? MESSAGE_GAP.sameSender : MESSAGE_GAP.newSender,
                      alignItems: mine ? 'flex-end' : 'flex-start',
                    }}
                  >
                    {entry.kind === 'assistant' && entry.streaming && !entry.text ? (
                      <TypingBubble />
                    ) : entry.text ? (
                      <View style={{ maxWidth: '86%' }}>
                        <MessageBubble entry={entry} />
                      </View>
                    ) : null}
                    {shownReceipt?.messageId === entry.id ? <MessageReceipt phase={shownReceipt.phase} /> : null}
                    {entry.kind === 'assistant' && entry.links && entry.links.length > 0 ? (
                      <View style={{ width: '100%', gap: 6, marginTop: entry.text ? 6 : 0 }}>
                        {entry.links.map((link) => (
                          <ChatLink key={link.id} link={link} />
                        ))}
                      </View>
                    ) : null}
                  </View>
                </View>
              );
            })}
          </Animated.View>
        </KeyboardChatScrollView>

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
          <HeaderButton label="Close thread" background={closeButtonBg} onPress={dismiss}>
            <CrossIcon size={18} color={colors.text} />
          </HeaderButton>
        </View>

        <KeyboardStickyView
          offset={{ closed: 0, opened: bottomInset - GAP }}
          style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}
          pointerEvents="box-none"
        >
          <View
            pointerEvents="box-none"
            onLayout={(e) => setFooterHeight(e.nativeEvent.layout.height)}
            style={{
              paddingHorizontal: 10,
              paddingTop: 10,
              paddingBottom: bottomInset,
            }}
          >
            <Composer
              placeholder="Reply"
              inputRef={inputRef}
              onSend={(text, attachments) => {
                onSend(text, attachments, thread.root);
              }}
            />
          </View>
        </KeyboardStickyView>
      </Animated.View>
    </View>
  );
}
