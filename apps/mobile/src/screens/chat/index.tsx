import { messageCopyText, toReplyTo } from '@eevee/shared';
import * as Clipboard from 'expo-clipboard';
import { useCallback, useEffect, useRef, useState, type ComponentRef, type Ref } from 'react';
import { ActivityIndicator, FlatList, View, type ScrollView, type ScrollViewProps, type TextInput } from 'react-native';
import { KeyboardChatScrollView, KeyboardController, KeyboardStickyView } from 'react-native-keyboard-controller';
import Animated, { Easing, FadeIn, FadeOut, ReduceMotion, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MessageBubble, ReplyThreadContext, TimelineRowView } from '@/components/bubbles';
import { PausedTaskCard } from '@/components/cards/paused-task-card';
import { FocusBackdrop, type BackdropMode } from '@/components/focus-backdrop';
import { GlassSurface } from '@/components/glass';
import { HEADER, HEADER_BUTTON, HeaderButton } from '@/components/header';
import { ArrowDownIcon, CallIcon } from '@/components/icons';
import { Avatar, Notice, Txt } from '@/components/kit';
import { HoldMessageContext, MessageMenu, type HeldMessage } from '@/components/message-menu';
import { Orb } from '@/components/orb';
import { PressableScale } from '@/components/pressable-scale';
import { ReplyThreadOverlay, type ActiveReplyThread } from '@/components/reply-thread';
import { useVoiceCall } from '@/hooks/use-voice-call';
import { useAccount, useChat } from '@/providers/eevee';
import { useSettings } from '@/providers/settings';
import { useTheme } from '@/theme';
import { buildTimeline, toRows, type TimelineRow } from '@/utils/chat-timeline';
import { subscribePhotoTrayHeight } from '@/utils/pick-images';
import { taskStatus } from '@/utils/tasks';
import { TopEdgeBlur } from '../../../modules/eevee-blur';
import { CallControls } from './call-controls';
import { Composer } from './composer';

/** Gap between the composer and the keyboard, or the bottom of the screen. */
const GAP = 8;

export function Chat({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const chat = useChat();
  const { user, tasks, inputs, connections } = useAccount();
  const { overview } = useSettings();
  const list = useRef<FlatList<TimelineRow>>(null);
  const [footerHeight, setFooterHeight] = useState(70 + insets.bottom);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [activeThread, setActiveThread] = useState<ActiveReplyThread | null>(null);
  const [held, setHeld] = useState<HeldMessage | null>(null);
  const [backdropActive, setBackdropActive] = useState(false);
  const [backdropMode, setBackdropMode] = useState<BackdropMode>('menu');
  const openThread = useCallback((target: ActiveReplyThread) => {
    setBackdropMode('thread');
    setBackdropActive(true);
    setActiveThread(target);
  }, []);
  const holdMessage = useCallback((message: HeldMessage) => {
    setBackdropMode('menu');
    setBackdropActive(true);
    setHeld(message);
  }, []);
  const [atEnd, setAtEnd] = useState(true);
  const [mountedAt] = useState(Date.now);

  useEffect(() => {
    if (!held && !activeThread) setBackdropActive(false);
  }, [held, activeThread]);

  const idleTimeoutMs = overview?.settings.idleTimeoutMs;
  const call = useVoiceCall({ ...(idleTimeoutMs ? { idleTimeoutMs } : {}), onRecord: chat.saveCall });

  // The list is inverted: the newest row is first, and "top" padding sits at the bottom of the screen.
  const rows = toRows(buildTimeline(chat.entries, tasks, inputs, chat.hasMore), chat.receipt).reverse();
  const askedTaskIds = new Set(inputs.filter((r) => r.status === 'pending').map((r) => r.taskId));
  // An 'action' pause is a question Eevee already asked in a message; the user answers it in the chat.
  const paused = tasks.filter(
    (t) => taskStatus(t) === 'paused' && t.pauseKind !== 'action' && !askedTaskIds.has(t.id),
  );
  const isEmpty = chat.load.status === 'ready' && rows.length === 0 && paused.length === 0;
  const bottomInset = Math.max(insets.bottom, GAP);
  const trayLift = useSharedValue(0);

  useEffect(() => {
    return subscribePhotoTrayHeight((trayHeight, duration) => {
      const lift = Math.max(0, trayHeight - (bottomInset - GAP));
      trayLift.set(withTiming(lift, { duration, easing: Easing.bezier(0.22, 1, 0.36, 1) }));
    });
  }, [bottomInset, trayLift]);

  const trayLiftStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: -trayLift.get() }],
  }));

  /** With the keyboard open the list's end sits above it, at a negative offset. */
  const scrollToEnd = () => {
    setAtEnd(true);
    const keyboard = KeyboardController.isVisible() ? KeyboardController.state().height - (bottomInset - GAP) : 0;
    list.current?.scrollToOffset({ offset: -Math.max(0, keyboard), animated: true });
  };

  const closeMenu = () => {
    held?.onClosed();
    setHeld(null);
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <ReplyThreadContext value={openThread}>
        <HoldMessageContext value={holdMessage}>
          <FlatList
          ref={list}
          inverted
          data={rows}
          keyExtractor={(row) => row.item.id}
          renderItem={({ item }) => <TimelineRowView row={item} freshAfter={mountedAt} />}
          renderScrollComponent={(props) => (
            <ChatScrollView {...props} offset={bottomInset - GAP} onEndVisible={setAtEnd} />
          )}
          ListHeaderComponent={
            paused.length > 0 ? (
              <View style={{ gap: 8, paddingTop: 8 }}>
                {paused.map((task) => (
                  <PausedTaskCard key={task.id} task={task} />
                ))}
              </View>
            ) : undefined
          }
          // At the end, an inverted list shows new rows by itself; further up, hold the reader's place.
          maintainVisibleContentPosition={atEnd ? undefined : { minIndexForVisible: 0 }}
          onEndReached={chat.loadOlder}
          onEndReachedThreshold={0.6}
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          automaticallyAdjustsScrollIndicatorInsets={false}
          scrollIndicatorInsets={{ top: footerHeight, bottom: insets.top + HEADER }}
          contentContainerStyle={{
            paddingHorizontal: 14,
            paddingTop: footerHeight + 12,
            paddingBottom: insets.top + HEADER + 16,
          }}
        />
        </HoldMessageContext>
      </ReplyThreadContext>

      {isEmpty || chat.load.status !== 'ready' ? (
        <View
          pointerEvents="box-none"
          style={{ position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center', gap: 14 }}
        >
          {chat.load.status === 'loading' ? <ActivityIndicator color={colors.muted} /> : null}
          {chat.load.status === 'error' ? (
            <Notice title="Eevee is offline" detail={chat.load.message} action={{ title: 'Try again', onPress: chat.retry }} />
          ) : null}
          {isEmpty ? (
            <>
              <Orb size={48} />
              <Txt weight="medium" color="ink" style={{ opacity: 0.75 }}>
                Ask Eevee anything
              </Txt>
            </>
          ) : null}
        </View>
      ) : null}

      <TopFade height={insets.top + HEADER + 28} />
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
        <HeaderButton
          label={call.active ? 'Hang up' : 'Call Eevee'}
          onPress={() => (call.active ? call.end() : void call.start())}
          {...(call.active ? { background: colors.dangerBg } : {})}
        >
          <CallIcon size={20} color={call.active ? '#fff' : colors.text} />
        </HeaderButton>
        {isEmpty || call.active ? null : (
          <Animated.View
            entering={FadeIn.duration(200).reduceMotion(ReduceMotion.System)}
            exiting={FadeOut.duration(150).reduceMotion(ReduceMotion.System)}
            pointerEvents="none"
          >
            <Orb size={HEADER_BUTTON} />
          </Animated.View>
        )}
        <PressableScale onPress={onOpenSettings} hitSlop={8} accessibilityLabel="Settings">
          <Avatar user={user} size={HEADER_BUTTON} />
          {connections.some((c) => c.enabled && c.state === 'auth_required') ? (
            <View
              style={{
                position: 'absolute',
                top: 0,
                right: 0,
                width: 11,
                height: 11,
                borderRadius: 6,
                borderWidth: 2,
                borderColor: colors.bg,
                backgroundColor: colors.warn,
              }}
            />
          ) : null}
        </PressableScale>
      </View>

      <KeyboardStickyView
        offset={{ closed: 0, opened: bottomInset - GAP }}
        style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}
        pointerEvents="box-none"
      >
        <Animated.View
          pointerEvents="box-none"
          onLayout={(e) => setFooterHeight(e.nativeEvent.layout.height)}
          style={[
            {
              paddingHorizontal: 10,
              paddingTop: 14,
              paddingBottom: bottomInset,
              experimental_backgroundImage: `linear-gradient(to bottom, ${colors.bgClear}, ${colors.bg} 40%)`,
            },
            trayLiftStyle,
          ]}
        >
          {!atEnd && !call.active ? (
            <Animated.View
              entering={FadeIn.duration(150).reduceMotion(ReduceMotion.System)}
              exiting={FadeOut.duration(120).reduceMotion(ReduceMotion.System)}
              pointerEvents="box-none"
              style={{ position: 'absolute', top: -30, left: 0, right: 0, alignItems: 'center' }}
            >
              <PressableScale
                onPress={scrollToEnd}
                hitSlop={8}
                accessibilityLabel="Scroll to latest"
                style={{ width: 34, height: 34, borderRadius: 17 }}
              >
                <GlassSurface
                  interactive
                  fallbackBg={colors.sendDisabledBg}
                  style={{
                    width: 34,
                    height: 34,
                    alignItems: 'center',
                    justifyContent: 'center',
                    borderRadius: 17,
                  }}
                >
                  <ArrowDownIcon size={17} color={colors.text} />
                </GlassSurface>
              </PressableScale>
            </Animated.View>
          ) : null}
          {call.active ? (
            <CallControls phase={call.phase} muted={call.muted} onToggleMute={call.toggleMute} onEnd={call.end} />
          ) : null}
          <Composer
            inputRef={input}
            onSend={(text, attachments) => {
              chat.send(text, attachments);
              scrollToEnd();
            }}
          />
        </Animated.View>
      </KeyboardStickyView>

      <FocusBackdrop active={backdropActive} mode={backdropMode} />

      {held ? (
        <MessageMenu
          held={held}
          onReply={() => {
            const { entry } = held;
            const root = entry.replyTo ?? toReplyTo({ id: entry.id, role: entry.kind, text: entry.text });
            closeMenu();
            openThread({ root, autoFocus: true });
          }}
          onCopy={() => {
            void Clipboard.setStringAsync(messageCopyText(held.entry.kind, held.entry.text));
            closeMenu();
          }}
          onClosing={() => setBackdropActive(false)}
          onClose={closeMenu}
        >
          <MessageBubble entry={held.entry} />
        </MessageMenu>
      ) : null}

      {activeThread ? (
        <ReplyThreadOverlay
          thread={activeThread}
          entries={chat.entries}
          receipt={chat.receipt}
          onSend={(text, attachments, root) => {
            chat.send(text, attachments, root);
          }}
          onClosing={() => setBackdropActive(false)}
          onClose={() => setActiveThread(null)}
        />
      ) : null}
    </View>
  );
}

/** Messages blur and sink into the background as they pass under the header. */
function TopFade({ height }: { height: number }) {
  const { colors } = useTheme();
  const tint = (opacity: number) => colors.bgClear.replace(/0\)$/, `${opacity})`);
  return (
    <View pointerEvents="none" style={{ position: 'absolute', top: 0, left: 0, right: 0, height }}>
      <TopEdgeBlur style={{ position: 'absolute', inset: 0 }} />
      <View
        style={{
          position: 'absolute',
          inset: 0,
          experimental_backgroundImage: `linear-gradient(to bottom, ${tint(0.96)} 0%, ${tint(0.9)} 32%, ${tint(0.72)} 54%, ${tint(0.38)} 74%, ${tint(0.11)} 90%, ${tint(0)} 100%)`,
        }}
      />
    </View>
  );
}

function ChatScrollView({ ref, ...props }: ScrollViewProps & { ref?: Ref<ComponentRef<typeof ScrollView>>; offset: number; onEndVisible: (visible: boolean) => void }) {
  return <KeyboardChatScrollView ref={ref} inverted keyboardLiftBehavior="always" {...props} />;
}
