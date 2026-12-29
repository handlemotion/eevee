import {
  formatDuration,
  formatSessionDivider,
  MESSAGE_BUBBLE,
  MESSAGE_GAP,
  MESSAGE_TEXT,
  replyJoin,
  replyOpening,
  REPLY_THREAD,
  sentMessageText,
  TIMELINE_GAP,
  toReplyTo,
  TYPING_DOTS,
  type ReplyTo,
} from '@eevee/shared';
import * as Haptics from 'expo-haptics';
import { createContext, memo, use, useEffect, useRef, useState, type ComponentRef } from 'react';
import { Pressable, useWindowDimensions, View } from 'react-native';
import { GestureDetector, useLongPressGesture, usePanGesture } from 'react-native-gesture-handler';
import Animated, {
  interpolate,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import type { ChatImageAttachment } from '@/api/types';
import type { AssistantEntry, CallEntry, TimelineRow, UserEntry } from '@/utils/chat-timeline';
import { dotsEnter, growFromDots, replyTextEnter, rowEnter } from '@/utils/chat-slide';
import { parseChatText } from '@/utils/chat-text';
import { shouldCommitSwipeReply, swipeReplyConfig, swipeReplyDrag } from '@/utils/swipe-reply';
import { fonts, useTheme } from '@/theme';
import { InputRequestCard } from './cards/input-request-card';
import { McpConnectCard } from './cards/mcp-connect-card';
import { ChatFile } from './chat-file';
import { ChatImageAlbum } from './chat-image';
import { ChatLinks } from './chat-link';
import { CallIcon, ReplyFilledIcon } from './icons';
import { Txt } from './kit';
import { HoldMessageContext } from './message-menu';
import { MessageReceipt } from './message-receipt';
import { ReplyCountLink, ReplyElbow, ReplyLead } from './reply-connector';
import { RichText } from './rich-text';
import { TaskPill } from './task/task-pill';

/** Opens the blurred reply thread overlay for a message or existing thread root. */
export const ReplyThreadContext = createContext<
  (target: { root: ReplyTo; autoFocus: boolean; sourceId?: string; sourceY?: number }) => void
>(() => undefined);

/** Rows that already came in: scrolling away and back mounts them again. */
const entered = new Set<string>();
/** The web's `eevee-dot-hop`. */
const dotRest = { opacity: TYPING_DOTS.restOpacity, transform: [{ translateY: 0 }] };
const dotHop = {
  '0%': dotRest,
  '22%': { opacity: 0.95, transform: [{ translateY: -TYPING_DOTS.lift }] },
  '50%': dotRest,
  '100%': dotRest,
};
const SNAP_BACK = { duration: 360, dampingRatio: 0.85, reduceMotion: ReduceMotion.System } as const;

const triggerSwipeHaptic = () => {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
};

function rootForEntry(entry: UserEntry | AssistantEntry): ReplyTo {
  return entry.replyTo ?? toReplyTo({ id: entry.id, role: entry.kind, text: entry.text });
}

/** The chat list's side padding (`screens/chat/index.tsx`). */
const CHAT_PADDING = 14;

/** Whether a line from the other side can curve into the reply, or must drop onto something as wide as the chat. */
function hasElbowRoom(entry: UserEntry | AssistantEntry, chatWidth: number): boolean {
  const opening =
    entry.kind === 'user'
      ? replyOpening(entry.attachments?.length || (entry.images?.length ?? 0), true)
      : entry.text || entry.streaming
        ? 'bubble'
        : replyOpening(entry.images?.length ?? 0, false);
  if (opening === 'bubble') return true;
  return opening !== 'card' && chatWidth - opening >= REPLY_THREAD.minElbowRoom;
}

/** Every streamed token rebuilds the rows; only the ones that changed should render again. */
function sameRow(a: { row: TimelineRow }, b: { row: TimelineRow }): boolean {
  const same =
    a.row.item === b.row.item ||
    ('task' in a.row.item && 'task' in b.row.item && a.row.item.task === b.row.item.task) ||
    ('request' in a.row.item && 'request' in b.row.item && a.row.item.request === b.row.item.request);
  return (
    same &&
    a.row.dividerAt === b.row.dividerAt &&
    a.row.isRun === b.row.isRun &&
    a.row.flushTop === b.row.flushTop &&
    a.row.beforeDivider === b.row.beforeDivider &&
    a.row.isFirst === b.row.isFirst &&
    a.row.replyLink === b.row.replyLink &&
    a.row.replyParentSide === b.row.replyParentSide &&
    a.row.threadCount === b.row.threadCount &&
    a.row.receipt === b.row.receipt
  );
}

/** One row of the conversation. Rows older than `freshAfter` appear without the entrance. */
export const TimelineRowView = memo(function TimelineRowView({ row, freshAfter }: { row: TimelineRow; freshAfter: number }) {
  const [entering] = useState(() => row.item.at > freshAfter && !entered.has(row.item.id));
  useEffect(() => {
    entered.add(row.item.id);
  }, [row.item.id]);
  const openThread = use(ReplyThreadContext);
  const messageRef = useRef<ComponentRef<typeof View>>(null);
  const { width: windowWidth } = useWindowDimensions();
  const { item } = row;
  const divider =
    row.dividerAt !== null ? (
      <SessionDivider at={row.dividerAt} isFirst={row.isFirst} beforeCall={item.kind === 'call'} />
    ) : null;
  if (item.kind === 'call') {
    return (
      <View>
        {divider}
        <CallRow call={item} afterDivider={row.dividerAt !== null} beforeDivider={row.beforeDivider} />
      </View>
    );
  }
  const isChatMessage = item.kind === 'user' || item.kind === 'assistant';
  const replyTo = isChatMessage ? item.replyTo : undefined;
  const side: 'left' | 'right' = item.kind === 'user' ? 'right' : 'left';
  const openExistingThread =
    replyTo
      ? () => {
          const node = messageRef.current;
          if (!node) {
            openThread({ root: replyTo, autoFocus: false, sourceId: item.id });
            return;
          }
          node.measureInWindow((_x, y) => {
            openThread({ root: replyTo, autoFocus: false, sourceId: item.id, sourceY: y });
          });
        }
      : undefined;

  const join = replyJoin({ link: row.replyLink, parentSide: row.replyParentSide, replyTo, flushTop: row.flushTop });
  const elbow = isChatMessage && join !== null && join.from !== side && hasElbowRoom(item, windowWidth - CHAT_PADDING * 2);
  // A quote belongs to the reply under it, so it keeps its distance from the message above.
  const topGap =
    row.flushTop || (join && !join.quote)
      ? 0
      : row.isRun && !join
        ? MESSAGE_GAP.sameSender
        : MESSAGE_GAP.newSender;

  return (
    <Animated.View {...(entering ? { entering: rowEnter } : {})}>
      {divider}
      <View ref={messageRef} collapsable={false} style={{ marginTop: topGap }}>
        {join ? <ReplyLead {...join} stem={!elbow} onPress={openExistingThread} /> : null}

        {item.kind === 'user' ? (
          <UserBubble entry={item} elbow={elbow} />
        ) : item.kind === 'assistant' ? (
          <AssistantBubble entry={item} elbow={elbow} />
        ) : item.kind === 'task' ? (
          <TaskPill task={item.task} />
        ) : item.kind === 'input_request' ? (
          <InputRequestCard request={item.request} />
        ) : (
          <McpConnectCard request={item.request} />
        )}

        {row.receipt ? <MessageReceipt phase={row.receipt} at={item.at} /> : null}

        {row.threadCount > 0 && openExistingThread ? (
          <ReplyCountLink count={row.threadCount} side={side} onPress={openExistingThread} />
        ) : null}
      </View>
    </Animated.View>
  );
}, sameRow);

const bubble = {
  paddingHorizontal: MESSAGE_BUBBLE.paddingX,
  paddingVertical: MESSAGE_BUBBLE.paddingY,
  borderRadius: MESSAGE_BUBBLE.borderRadius,
  borderCurve: 'continuous',
  minWidth: MESSAGE_BUBBLE.minWidth,
} as const;
/** Texts this short can be narrower than the smallest bubble, so they sit in its middle. */
const SHORT_TEXT = 6;
const bubbleText = { fontFamily: fonts.regular, ...MESSAGE_TEXT.phone } as const;

/** A sent text message, as it looks in the chat, lifted above its menu, and inside a reply thread. */
export function MessageBubble({
  entry,
  fromDots = false,
  onLongPress,
}: {
  entry: UserEntry | AssistantEntry;
  /** It takes the place of her typing bubble and grows out of it. */
  fromDots?: boolean;
  onLongPress?: () => void;
}) {
  const { colors } = useTheme();
  const mine = entry.kind === 'user';
  const color = mine ? colors.userBubbleText : colors.eeveeBubbleText;
  const body = (
    <RichText
      blocks={parseChatText(entry.text)}
      style={{ ...bubbleText, color }}
      inlineLinks={!mine}
      {...(mine
        ? {
            linkColor: color,
            leadColor: color,
            markerColor: 'rgba(0,0,0,0.52)',
          }
        : {})}
      // Always set: without it the text becomes selectable, which fights with the hold.
      onLongPress={onLongPress ?? noop}
    />
  );
  const shown = (
    <Pressable
      accessible={false}
      onLongPress={onLongPress}
      style={[
        bubble,
        { flexShrink: 1, backgroundColor: mine ? colors.userBubble : colors.eeveeBubble },
        entry.text.length <= SHORT_TEXT ? { alignItems: 'center' } : null,
      ]}
    >
      {fromDots ? <Animated.View entering={replyTextEnter} style={{ transformOrigin: 'top left' }}>{body}</Animated.View> : body}
    </Pressable>
  );
  if (!fromDots) return shown;
  return (
    <Animated.View
      entering={growFromDots}
      style={{ flexShrink: 1, overflow: 'hidden', borderRadius: MESSAGE_BUBBLE.borderRadius, borderCurve: 'continuous' }}
    >
      {shown}
    </Animated.View>
  );
}

function noop() {}

/** Holding a message lifts it out of the chat; swiping Eevee right or your own message left opens the reply thread. */
function HoldableBubble({ entry, elbow, fromDots = false }: { entry: UserEntry | AssistantEntry; elbow: boolean; fromDots?: boolean }) {
  const mine = entry.kind === 'user';
  const { colors } = useTheme();
  const holdMessage = use(HoldMessageContext);
  const openThread = use(ReplyThreadContext);
  const ref = useRef<ComponentRef<typeof View>>(null);
  const [lifted, setLifted] = useState(false);
  const liftedRef = useRef(false);

  // A reply still being written has nothing final to copy or quote.
  const interactive = !(entry.kind === 'assistant' && entry.streaming);

  const hold = () => {
    if (liftedRef.current) return;
    ref.current?.measureInWindow((x, y, width, height) => {
      if (liftedRef.current) return;
      liftedRef.current = true;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      setLifted(true);
      holdMessage({
        entry,
        frame: { x, y, width, height },
        onClosed: () => {
          liftedRef.current = false;
          setLifted(false);
        },
      });
    });
  };

  const commitReply = () => {
    const root = rootForEntry(entry);
    const node = ref.current;
    if (!node) {
      openThread({ root, autoFocus: true, sourceId: entry.id });
      return;
    }
    node.measureInWindow((_x, y) => {
      openThread({ root, autoFocus: true, sourceId: entry.id, sourceY: y });
    });
  };

  const { dir, activeOffsetX, failOffsetX } = swipeReplyConfig(mine);
  const dragX = useSharedValue(0);
  const crossed = useSharedValue(false);

  const longPress = useLongPressGesture({
    enabled: interactive,
    minDuration: 360,
    maxDistance: 12,
    onActivate: () => {
      scheduleOnRN(hold);
    },
  });

  const pan = usePanGesture({
    enabled: interactive,
    // Eevee's messages swipe right to reply; your own messages swipe left to self-reply.
    activeOffsetX,
    failOffsetX,
    failOffsetY: [-8, 8],
    onUpdate: (e) => {
      const { raw, dragX: nextDragX } = swipeReplyDrag(e.translationX, dir, REPLY_THREAD.swipeThreshold, REPLY_THREAD.swipeMax);
      dragX.set(nextDragX);
      if (!crossed.get() && raw >= REPLY_THREAD.swipeThreshold) {
        crossed.set(true);
        scheduleOnRN(triggerSwipeHaptic);
      } else if (crossed.get() && raw < REPLY_THREAD.swipeThreshold - 8) {
        crossed.set(false);
      }
    },
    onDeactivate: (e) => {
      const wasCrossed = crossed.get();
      const shouldReply = shouldCommitSwipeReply(wasCrossed, e.translationX, e.velocityX, dir);
      crossed.set(false);
      dragX.set(withSpring(0, { ...SNAP_BACK, velocity: e.velocityX }));
      if (shouldReply) {
        if (!wasCrossed) scheduleOnRN(triggerSwipeHaptic);
        scheduleOnRN(commitReply);
      }
    },
  });

  const bubbleMoveStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: dragX.get() }],
  }));

  const iconStyle = useAnimatedStyle(() => {
    const progress = Math.min(1, Math.abs(dragX.get()) / REPLY_THREAD.swipeThreshold);
    return {
      opacity: interpolate(progress, [0, 0.25, 1], [0, 0.5, 1]),
      transform: [{ scale: interpolate(progress, [0, 1], [0.65, 1]) }],
    };
  });

  return (
    <GestureDetector gesture={pan}>
      <View style={{ width: '100%', flexDirection: 'row', justifyContent: mine ? 'flex-end' : 'flex-start', alignItems: 'center' }}>
        <Animated.View
          pointerEvents="none"
          style={[
            {
              position: 'absolute',
              ...(mine ? { right: 6 } : { left: 6 }),
              width: 28,
              height: 28,
              alignItems: 'center',
              justifyContent: 'center',
            },
            iconStyle,
          ]}
        >
          <ReplyFilledIcon size={20} color={colors.muted} />
        </Animated.View>
        {elbow && mine ? <ReplyElbow to="right" /> : null}
        <Animated.View style={[{ maxWidth: '86%' }, bubbleMoveStyle]}>
          <GestureDetector gesture={longPress}>
            <View ref={ref} collapsable={false} style={{ opacity: lifted ? 0 : 1 }}>
              <MessageBubble entry={entry} fromDots={fromDots} />
            </View>
          </GestureDetector>
        </Animated.View>
        {elbow && !mine ? <ReplyElbow to="left" /> : null}
      </View>
    </GestureDetector>
  );
}

function UserBubble({ entry, elbow }: { entry: UserEntry; elbow: boolean }) {
  const images: ChatImageAttachment[] = entry.attachments?.length
    ? entry.attachments.map((a) => ({ id: a.id, title: a.name, url: `data:${a.mimeType};base64,${a.dataBase64}` }))
    : (entry.images ?? []);
  const text = sentMessageText(entry.text, images.length > 0);
  return (
    <View style={{ alignItems: 'flex-end', gap: 4 }}>
      {images.length > 0 ? (
        <View style={{ width: '100%', flexDirection: 'row', justifyContent: 'flex-end' }}>
          {elbow ? <ReplyElbow to="right" /> : null}
          <ChatImageAlbum images={images} />
        </View>
      ) : null}
      {text ? <HoldableBubble entry={entry} elbow={elbow && images.length === 0} /> : null}
    </View>
  );
}

function AssistantBubble({ entry, elbow }: { entry: AssistantEntry; elbow: boolean }) {
  const { colors } = useTheme();
  const typing = Boolean(entry.streaming && !entry.text);
  const [fromDots, setFromDots] = useState(typing);
  if (typing && !fromDots) setFromDots(true);
  if (typing) {
    return (
      <View style={{ flexDirection: 'row' }}>
        <TypingBubble />
        {elbow ? <ReplyElbow to="left" /> : null}
      </View>
    );
  }
  if (!entry.text && !entry.error && !entry.images?.length && !entry.files?.length && !entry.links?.length) return null;
  const links = entry.links ?? [];
  return (
    <View style={{ alignItems: 'flex-start', gap: 6 }}>
      {entry.text ? <HoldableBubble entry={entry} elbow={elbow} fromDots={fromDots} /> : null}
      {entry.images?.length ? (
        <View style={{ width: '100%', flexDirection: 'row' }}>
          <ChatImageAlbum images={entry.images} />
          {elbow && !entry.text ? <ReplyElbow to="left" /> : null}
        </View>
      ) : null}
      {entry.files?.map((file) => (
        <ChatFile key={file.id} file={file} />
      ))}
      <ChatLinks links={links} />
      {entry.error ? (
        <View style={[bubble, { maxWidth: '86%', backgroundColor: colors.errorBubble }]}>
          <Txt size={16} color="err" selectable>
            {entry.error}
          </Txt>
        </View>
      ) : null}
    </View>
  );
}

export function TypingBubble() {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  return (
    <Animated.View
      entering={dotsEnter}
      accessible
      accessibilityLabel="Eevee is typing"
      style={[
        bubble,
        {
          transformOrigin: 'bottom left',
          alignSelf: 'flex-start',
          justifyContent: 'center',
          height: MESSAGE_TEXT.phone.lineHeight + MESSAGE_BUBBLE.paddingY * 2,
          flexDirection: 'row',
          alignItems: 'center',
          gap: TYPING_DOTS.gap,
          backgroundColor: colors.eeveeBubble,
        },
      ]}
    >
      {[0, 1, 2].map((i) => (
        <Animated.View
          key={i}
          style={[
            {
              width: TYPING_DOTS.size,
              height: TYPING_DOTS.size,
              borderRadius: TYPING_DOTS.size / 2,
              backgroundColor: colors.muted,
              opacity: TYPING_DOTS.restOpacity,
            },
            reduced
              ? null
              : {
                  animationName: dotHop,
                  animationDuration: TYPING_DOTS.durationMs,
                  animationDelay: i * TYPING_DOTS.staggerMs,
                  animationIterationCount: 'infinite',
                  animationTimingFunction: 'ease-in-out',
                },
          ]}
        />
      ))}
    </Animated.View>
  );
}

function CallRow({
  call,
  afterDivider,
  beforeDivider,
}: {
  call: CallEntry;
  afterDivider: boolean;
  beforeDivider: boolean;
}) {
  const { colors } = useTheme();
  const duration = formatDuration(call.durationMs);
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingTop: afterDivider ? TIMELINE_GAP.dividerToCall : TIMELINE_GAP.outer,
        paddingBottom: beforeDivider ? 0 : TIMELINE_GAP.outer,
      }}
    >
      <CallIcon size={13} color={colors.muted} />
      <Txt size={13} color="muted">
        {call.callCount > 1 ? `${call.callCount} calls` : `Called for ${duration}`}
      </Txt>
    </View>
  );
}

function SessionDivider({ at, isFirst, beforeCall }: { at: number; isFirst: boolean; beforeCall: boolean }) {
  return (
    <Txt
      size={12.5}
      color="muted"
      style={{
        textAlign: 'center',
        paddingTop: isFirst ? TIMELINE_GAP.firstDividerTop : TIMELINE_GAP.outer,
        paddingBottom: beforeCall ? 0 : TIMELINE_GAP.outer,
      }}
    >
      {formatSessionDivider(at)}
    </Txt>
  );
}
