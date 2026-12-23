import {
  collectThread,
  formatSessionDivider,
  MESSAGE_GAP,
  SESSION_GAP_MS,
  type ReplyTo,
} from '@eevee/shared';
import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { Keyboard, Pressable, ScrollView, useWindowDimensions, View, type TextInput } from 'react-native';
import { KeyboardChatScrollView, KeyboardStickyView } from 'react-native-keyboard-controller';
import Animated, { cubicBezier, FadeIn, FadeOut, ReduceMotion, useReducedMotion } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { ChatAttachment } from '@/api/types';
import { useTheme } from '@/theme';
import type { AssistantEntry, ChatEntry, UserEntry } from '@/utils/chat-timeline';
import { TopEdgeBlur } from '../../modules/eevee-blur';
import { Composer } from '@/screens/chat/composer';
import { MessageBubble, TypingBubble } from './bubbles';
import { HEADER, HEADER_BUTTON, HeaderButton } from './header';
import { CrossIcon } from './icons';
import { Txt } from './kit';
import { Orb } from './orb';

/** Same full-screen native blur stretch used by MessageMenu so the top even band fills the screen. */
const BLUR_STRETCH = 4.2;
const GAP = 8;
const EASE_OUT = cubicBezier(0.23, 1, 0.32, 1);

export interface ActiveReplyThread {
  root: ReplyTo;
  autoFocus: boolean;
}

/**
 * iMessage-style focused reply thread overlay: blurs the chat behind, shows only the root message
 * and its replies as a clean conversation, and focuses a Reply composer at the bottom.
 */
export function ReplyThreadOverlay({
  thread,
  entries,
  streaming,
  onSend,
  onStop,
  onClose,
}: {
  thread: ActiveReplyThread;
  entries: ChatEntry[];
  streaming: boolean;
  onSend: (text: string, attachments: ChatAttachment[], replyTo: ReplyTo) => void;
  onStop: () => void;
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

  useEffect(() => {
    if (!thread.autoFocus) return;
    const timer = setTimeout(() => inputRef.current?.focus(), 80);
    return () => clearTimeout(timer);
  }, [thread.autoFocus, thread.root.id]);

  const dismiss = () => {
    Keyboard.dismiss();
    onClose();
  };

  return (
    <View accessibilityViewIsModal onAccessibilityEscape={dismiss} style={{ position: 'absolute', inset: 0 }}>
      {/* Outside the fade: iOS draws no blur inside a view that is partly transparent. */}
      <View pointerEvents="none" style={{ position: 'absolute', inset: 0, overflow: 'hidden' }}>
        <TopEdgeBlur style={{ position: 'absolute', top: 0, left: 0, right: 0, height: window.height * BLUR_STRETCH }} />
      </View>

      <Animated.View
        entering={FadeIn.duration(220).reduceMotion(ReduceMotion.System)}
        exiting={FadeOut.duration(160).reduceMotion(ReduceMotion.System)}
        style={{ position: 'absolute', inset: 0, backgroundColor: threadBackdrop }}
      >
        <KeyboardChatScrollView
          ref={scrollRef}
          keyboardLiftBehavior="whenAtEnd"
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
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
            style={
              reduced
                ? null
                : {
                    animationName: {
                      from: { opacity: 0, transform: [{ translateY: 12 }] },
                      to: { opacity: 1, transform: [{ translateY: 0 }] },
                    },
                    animationDuration: 220,
                    animationTimingFunction: EASE_OUT,
                  }
            }
          >
            {messages.map((entry, index) => {
              const prev = messages[index - 1];
              const showDivider = prev !== undefined && entry.at - prev.at >= SESSION_GAP_MS;
              const isRun = !showDivider && prev !== undefined && prev.kind === entry.kind;
              const mine = entry.kind === 'user';
              return (
                <View key={entry.id}>
                  {showDivider ? (
                    <Txt size={12.5} color="muted" style={{ textAlign: 'center', paddingTop: 24, paddingBottom: 10 }}>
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
              streaming={streaming}
              placeholder="Reply"
              inputRef={inputRef}
              onSend={(text, attachments) => {
                onSend(text, attachments, thread.root);
              }}
              onStop={onStop}
            />
          </View>
        </KeyboardStickyView>
      </Animated.View>
    </View>
  );
}
