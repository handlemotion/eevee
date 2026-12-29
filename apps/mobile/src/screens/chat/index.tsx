import { chatBackdropGradient, chatBackdropRgb, MESSAGE_MENU, menuPosition, messageCopyText, toReplyTo } from '@eevee/shared';
import * as Clipboard from 'expo-clipboard';
import { useCallback, useEffect, useRef, useState, type ComponentRef, type Ref } from 'react';
import { ActivityIndicator, type FlatList, useWindowDimensions, View, type ScrollView, type ScrollViewProps, type TextInput } from 'react-native';
import { KeyboardChatScrollView, KeyboardController } from 'react-native-keyboard-controller';
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  LinearTransition,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MessageBubble, ReplyThreadContext, TimelineRowView } from '@/components/bubbles';
import { PausedTaskCard } from '@/components/cards/paused-task-card';
import { FocusBackdrop, type BackdropMode } from '@/components/focus-backdrop';
import { HEADER, HEADER_BUTTON, HeaderButton } from '@/components/header';
import { ArrowDownIcon, MicIcon, MicOffIcon } from '@/components/icons';
import { KeyboardDock, useKeyboardDock, useSettledHeight } from '@/components/keyboard-dock';
import { Avatar, Notice, Txt } from '@/components/kit';
import { HoldMessageContext, MessageMenu, type HeldMessage } from '@/components/message-menu';
import { Orb } from '@/components/orb';
import { PressableScale } from '@/components/pressable-scale';
import { PullRefreshIndicator, usePullToRefresh } from '@/components/pull-to-refresh';
import { ReplyThreadOverlay, type ActiveReplyThread } from '@/components/reply-thread';
import { useVoiceCall } from '@/hooks/use-voice-call';
import { useAccount, useChat } from '@/providers/eevee';
import { useSettings } from '@/providers/settings';
import { useTheme } from '@/theme';
import { buildTimeline, toRows, type TimelineRow } from '@/utils/chat-timeline';
import { ROW_SLIDE, setChatAtEnd } from '@/utils/chat-slide';
import { COMPOSER_GAP, dockTargetLift, restingInset } from '@/utils/keyboard-dock';
import { taskStatus } from '@/utils/tasks';
import { TopEdgeBlur } from '../../../modules/eevee-blur';
import { CallOrbOverlay, CallStageBackdrop, EndCallButton } from './call-controls';
import { Composer } from './composer';

const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);

export function Chat({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { colors, scheme } = useTheme();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const reduced = useReducedMotion();
  const chat = useChat();
  const { user, tasks, inputs, connections } = useAccount();
  const { overview } = useSettings();
  const list = useRef<FlatList<TimelineRow>>(null);
  const { height: footerHeight, onLayout: onFooterLayout } = useSettledHeight(70 + insets.bottom);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [activeThread, setActiveThread] = useState<ActiveReplyThread | null>(null);
  const [held, setHeld] = useState<HeldMessage | null>(null);
  const [backdropActive, setBackdropActive] = useState(false);
  const [backdropMode, setBackdropMode] = useState<BackdropMode>('menu');
  const [callExpanded, setCallExpanded] = useState(false);
  const callProgress = useSharedValue(0);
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

  const collapseCall = useCallback(() => {
    setCallExpanded(false);
    callProgress.set(withSpring(0, { duration: 360, dampingRatio: 0.9, reduceMotion: ReduceMotion.System }));
  }, [callProgress]);

  useEffect(() => {
    if (!call.active) {
      setCallExpanded(false);
      callProgress.set(withTiming(0, { duration: 220, easing: EASE_OUT, reduceMotion: ReduceMotion.System }));
    }
  }, [call.active, callProgress]);

  // The list is inverted: the newest row is first, and "top" padding sits at the bottom of the screen.
  const rows = toRows(buildTimeline(chat.entries, tasks, inputs, chat.hasMore), chat.receipt).reverse();
  const askedTaskIds = new Set(inputs.filter((r) => r.status === 'pending').map((r) => r.taskId));
  // An 'action' pause is a question Eevee already asked in a message; the user answers it in the chat.
  const paused = tasks.filter(
    (t) => taskStatus(t) === 'paused' && t.pauseKind !== 'action' && !askedTaskIds.has(t.id),
  );
  const isEmpty = chat.load.status === 'ready' && rows.length === 0 && paused.length === 0;
  const bottomInset = Math.max(insets.bottom, COMPOSER_GAP);
  const rest = restingInset(bottomInset, COMPOSER_GAP);
  const dock = useKeyboardDock(rest);
  const topBoundary = insets.top + HEADER;
  const composerTopFromBottom = Math.max(56 + bottomInset, footerHeight - 14);
  const pull = usePullToRefresh({
    onRefresh: chat.refresh,
    inverted: true,
    enabled: !callExpanded && !held && !activeThread,
  });

  const chatSlideStyle = useAnimatedStyle(() => {
    const p = callProgress.get();
    if (p <= 0) return { transform: [{ translateY: 0 }], opacity: 1 };
    const clamped = Math.min(1.14, Math.max(0, p));
    const stageHeight = Math.max(120, windowHeight - topBoundary - (composerTopFromBottom + dock.dockLift.get()));
    const opacity = clamped <= 0.72 ? 1 : Math.max(0, 1 - (clamped - 0.72) / 0.28);
    return {
      transform: [{ translateY: reduced ? 0 : -clamped * stageHeight }],
      opacity: reduced ? Math.max(0, 1 - clamped) : opacity,
    };
  }, [composerTopFromBottom, dock.dockLift, reduced, topBoundary, windowHeight]);

  /** With the keyboard or photo tray open the list's end sits above it, at a negative offset. */
  const scrollToEnd = () => {
    setAtEnd(true);
    const keyboard = KeyboardController.isVisible() ? KeyboardController.state().height : 0;
    const lift = dockTargetLift(keyboard, dock.trayTargetRef.current, rest);
    list.current?.scrollToOffset({ offset: -lift, animated: true });
  };

  const closeMenu = () => {
    held?.onClosed();
    setHeld(null);
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      {/* Rides up with the keyboard, so the warm end always sits under the composer. */}
      <Animated.View pointerEvents="none" style={[{ position: 'absolute', inset: 0 }, dock.dockLiftStyle]}>
        <View style={{ position: 'absolute', inset: 0, experimental_backgroundImage: chatBackdropGradient(scheme) }} />
        <View
          style={{
            position: 'absolute',
            top: '100%',
            left: 0,
            right: 0,
            height: windowHeight,
            backgroundColor: `rgb(${chatBackdropRgb(scheme, 1)})`,
          }}
        />
      </Animated.View>
      <Animated.View style={[{ flex: 1 }, chatSlideStyle]}>
        <Animated.View style={[{ flex: 1 }, pull.contentStyle]}>
          <ReplyThreadContext value={openThread}>
            <HoldMessageContext value={holdMessage}>
              <Animated.FlatList
                ref={list}
                inverted
                alwaysBounceVertical
                data={rows}
                keyExtractor={(row) => row.item.id}
                renderItem={({ item }) => <TimelineRowView row={item} freshAfter={mountedAt} />}
                itemLayoutAnimation={ROW_SLIDE}
                onScroll={pull.scrollHandler}
                scrollEventThrottle={16}
                renderScrollComponent={(props) => (
                  <ChatScrollView
                    {...props}
                    offset={rest}
                    extraContentPadding={dock.extraContentPadding}
                    onEndVisible={(visible) => {
                      setChatAtEnd(visible);
                      setAtEnd(visible);
                    }}
                  />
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
                  paddingTop: footerHeight + (call.active ? 32 : 0),
                  paddingBottom: insets.top + HEADER + 16,
                }}
              />
            </HoldMessageContext>
          </ReplyThreadContext>
        </Animated.View>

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
      </Animated.View>

      {call.active ? (
        <CallStageBackdrop
          expanded={callExpanded}
          progress={callProgress}
          topBoundary={topBoundary}
          composerTopFromBottom={composerTopFromBottom}
          dockLift={dock.dockLift}
          onExpandedChange={setCallExpanded}
        />
      ) : null}

      <TopFade height={insets.top + HEADER + 28} />
      <PullRefreshIndicator state={pull.indicator} topOffset={insets.top + HEADER - 22} />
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
        {call.active ? (
          <HeaderButton
            label={call.muted ? 'Unmute' : 'Mute'}
            disabled={call.phase !== 'live'}
            onPress={call.toggleMute}
            {...(call.muted ? { background: colors.sendBg } : {})}
          >
            {call.muted ? <MicOffIcon size={19} color={colors.sendFg} /> : <MicIcon size={19} color={colors.text} />}
          </HeaderButton>
        ) : isEmpty ? (
          <View style={{ width: HEADER_BUTTON, height: HEADER_BUTTON }} />
        ) : (
          <Animated.View
            entering={FadeIn.duration(200).reduceMotion(ReduceMotion.System)}
            exiting={FadeOut.duration(150).reduceMotion(ReduceMotion.System)}
            pointerEvents="none"
          >
            <Orb size={HEADER_BUTTON} />
          </Animated.View>
        )}
        <PressableScale onPress={onOpenSettings} hitSlop={8} accessibilityLabel="Settings">
          <Avatar user={user} size={HEADER_BUTTON} floating />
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

      <KeyboardDock
        controller={dock}
        paddingBottom={bottomInset}
        bottomFadeLift={call.active && !callExpanded ? 76 : 0}
        onLayout={onFooterLayout}
        above={
          !atEnd && !call.active ? (
            <Animated.View
              entering={FadeIn.duration(150).reduceMotion(ReduceMotion.System)}
              exiting={FadeOut.duration(120).reduceMotion(ReduceMotion.System)}
              pointerEvents="box-none"
              style={{ alignItems: 'center', marginBottom: -4 }}
            >
              <PressableScale
                onPress={scrollToEnd}
                hitSlop={8}
                accessibilityLabel="Scroll to latest"
                style={{
                  width: 34,
                  height: 34,
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderRadius: 17,
                  backgroundColor: colors.userAvatarBg,
                }}
              >
                <ArrowDownIcon size={17} color={colors.text} />
              </PressableScale>
            </Animated.View>
          ) : null
        }
      >
        <View style={{ flexDirection: 'row', alignItems: 'flex-end' }}>
          <Animated.View
            layout={LinearTransition.duration(220).easing(EASE_OUT).reduceMotion(ReduceMotion.System)}
            style={{ flex: 1 }}
          >
            <Composer
              inputRef={input}
              onCall={call.active ? undefined : () => void call.start()}
              onSend={(text, attachments) => {
                if (callExpanded) collapseCall();
                chat.send(text, attachments);
                scrollToEnd();
              }}
            />
          </Animated.View>
          {call.active ? <EndCallButton onEnd={call.end} /> : null}
        </View>
      </KeyboardDock>

      {call.active ? (
        <CallOrbOverlay
          phase={call.phase}
          muted={call.muted}
          expanded={callExpanded}
          progress={callProgress}
          topBoundary={topBoundary}
          composerTopFromBottom={composerTopFromBottom}
          dockLift={dock.dockLift}
          onExpandedChange={setCallExpanded}
        />
      ) : null}

      <FocusBackdrop active={backdropActive} mode={backdropMode} />

      {held ? (
        <MessageMenu
          held={held}
          onReply={() => {
            const { entry, frame } = held;
            const root = entry.replyTo ?? toReplyTo({ id: entry.id, role: entry.kind, text: entry.text });
            const keyboard = KeyboardController.isVisible() ? KeyboardController.state().height : 0;
            const { y: sourceY } = menuPosition({
              y: frame.y,
              height: frame.height,
              menuHeight: MESSAGE_MENU.height,
              top: insets.top + 8,
              bottom: windowHeight - Math.max(insets.bottom, keyboard) - 8,
            });
            closeMenu();
            openThread({ root, autoFocus: true, sourceId: entry.id, sourceY });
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

function ChatScrollView({
  ref,
  ...props
}: ScrollViewProps & {
  ref?: Ref<ComponentRef<typeof ScrollView>>;
  offset: number;
  extraContentPadding?: SharedValue<number>;
  onEndVisible: (visible: boolean) => void;
}) {
  return <KeyboardChatScrollView ref={ref} inverted keyboardLiftBehavior="always" {...props} />;
}
