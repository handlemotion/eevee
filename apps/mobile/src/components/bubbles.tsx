import {
  formatClock,
  formatDuration,
  formatMonthDay,
  formatSessionDivider,
  MESSAGE_BUBBLE,
  MESSAGE_GAP,
  MESSAGE_TEXT,
  MESSAGE_TIME,
} from '@eevee/shared';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { Image } from 'expo-image';
import { memo, useEffect, useState, type ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import Animated, { cubicBezier, FadeIn, FadeOut, ReduceMotion, useReducedMotion } from 'react-native-reanimated';
import type { AssistantEntry, CallEntry, TimelineRow, UserEntry } from '@/utils/chat-timeline';
import { parseChatText } from '@/utils/chat-text';
import { fonts, useTheme } from '@/theme';
import { InputRequestCard } from './cards/input-request-card';
import { McpConnectCard } from './cards/mcp-connect-card';
import { ChatImage } from './chat-image';
import { CallIcon } from './icons';
import { Txt } from './kit';
import { RichText } from './rich-text';
import { TaskPill } from './task/task-pill';

const riseIn = { from: { opacity: 0, transform: [{ translateY: 6 }] }, to: { opacity: 1, transform: [{ translateY: 0 }] } };
const wave = {
  '0%': { opacity: 0.3, transform: [{ translateY: 0 }] },
  '30%': { opacity: 1, transform: [{ translateY: -3 }] },
  '60%': { opacity: 0.3, transform: [{ translateY: 0 }] },
  '100%': { opacity: 0.3, transform: [{ translateY: 0 }] },
};
const EASE_OUT = cubicBezier(0.23, 1, 0.32, 1);

function copy(text: string) {
  void Clipboard.setStringAsync(text);
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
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
    a.row.isFirst === b.row.isFirst
  );
}

/** One row of the conversation. Rows older than `freshAfter` appear without the entrance. */
export const TimelineRowView = memo(function TimelineRowView({ row, freshAfter }: { row: TimelineRow; freshAfter: number }) {
  const reduced = useReducedMotion();
  const { item } = row;
  const divider = row.dividerAt !== null ? <SessionDivider at={row.dividerAt} isFirst={row.isFirst} /> : null;
  if (item.kind === 'call') {
    return (
      <View>
        {divider}
        <CallRow call={item} flushTop={row.dividerAt !== null} />
      </View>
    );
  }
  const animate = item.at > freshAfter && !reduced;
  return (
    <View>
      {divider}
      <Animated.View
        style={[
          { marginTop: row.flushTop ? 0 : row.isRun ? MESSAGE_GAP.sameSender : MESSAGE_GAP.newSender },
          animate
            ? { animationName: riseIn, animationDuration: 220, animationTimingFunction: EASE_OUT, animationFillMode: 'backwards' }
            : null,
        ]}
      >
        {item.kind === 'user' ? (
          <UserBubble entry={item} />
        ) : item.kind === 'assistant' ? (
          <AssistantBubble entry={item} />
        ) : item.kind === 'task' ? (
          <TaskPill task={item.task} />
        ) : item.kind === 'input_request' ? (
          <InputRequestCard request={item.request} />
        ) : (
          <McpConnectCard request={item.request} />
        )}
      </Animated.View>
    </View>
  );
}, sameRow);

const bubble = {
  paddingHorizontal: MESSAGE_BUBBLE.paddingX,
  paddingVertical: MESSAGE_BUBBLE.paddingY,
  borderRadius: MESSAGE_BUBBLE.borderRadius,
  borderCurve: 'continuous',
} as const;
const bubbleText = { fontFamily: fonts.regular, ...MESSAGE_TEXT.phone } as const;

/** How long the time stays up after a tap. */
const TIME_VISIBLE_MS = 3000;

/**
 * A text bubble. A tap shows when it was sent in the free space beside it, the phone's version of
 * hovering on the web; a long press copies it.
 */
function Bubble({
  side,
  at,
  color,
  onCopy,
  children,
}: {
  side: 'left' | 'right';
  at: number;
  color: string;
  onCopy: () => void;
  children: (press: { onPress: () => void; onLongPress: () => void }) => ReactNode;
}) {
  const { colors } = useTheme();
  const [timeShown, setTimeShown] = useState(false);
  useEffect(() => {
    if (!timeShown) return;
    const timer = setTimeout(() => setTimeShown(false), TIME_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [timeShown]);

  const press = { onPress: () => setTimeShown(true), onLongPress: onCopy };
  const time = {
    fontFamily: fonts.regular,
    fontSize: MESSAGE_TIME.fontSize,
    lineHeight: MESSAGE_TIME.lineHeight,
    color: colors.muted,
    textAlign: side === 'left' ? 'left' : 'right',
  } as const;
  return (
    <View style={{ maxWidth: '86%' }}>
      <Pressable accessible={false} {...press} style={[bubble, { backgroundColor: color }]}>
        {children(press)}
      </Pressable>
      {timeShown ? (
        <Animated.View
          entering={FadeIn.duration(150).reduceMotion(ReduceMotion.System)}
          exiting={FadeOut.duration(150).reduceMotion(ReduceMotion.System)}
          pointerEvents="none"
          style={[
            { position: 'absolute', bottom: MESSAGE_TIME.bottom.phone, width: 60 },
            side === 'left' ? { left: '100%', marginLeft: 8 } : { right: '100%', marginRight: 8 },
          ]}
        >
          <Text numberOfLines={1} maxFontSizeMultiplier={1} style={[time, { opacity: 0.7 }]}>
            {formatMonthDay(at)}
          </Text>
          <Text numberOfLines={1} maxFontSizeMultiplier={1} style={time}>
            {formatClock(at)}
          </Text>
        </Animated.View>
      ) : null}
    </View>
  );
}

function UserBubble({ entry }: { entry: UserEntry }) {
  const { colors } = useTheme();
  return (
    <View style={{ alignItems: 'flex-end', gap: 4 }}>
      {entry.attachments?.map((a) => (
        <Image
          key={a.id}
          source={`data:${a.mimeType};base64,${a.dataBase64}`}
          accessibilityLabel={a.name}
          contentFit="cover"
          style={{ width: 240, height: 180, borderRadius: 16 }}
        />
      ))}
      {entry.text ? (
        <Bubble side="right" at={entry.at} color={colors.userBubble} onCopy={() => copy(entry.text)}>
          {(press) => (
            <RichText
              blocks={parseChatText(entry.text)}
              style={{ ...bubbleText, color: colors.userBubbleText }}
              linkColor={colors.userBubbleText}
              {...press}
            />
          )}
        </Bubble>
      ) : null}
    </View>
  );
}

function AssistantBubble({ entry }: { entry: AssistantEntry }) {
  const { colors } = useTheme();
  if (entry.streaming && !entry.text) return <TypingBubble />;
  if (!entry.text && !entry.error && !entry.images) return null;
  return (
    <View style={{ alignItems: 'flex-start', gap: 4 }}>
      {entry.text ? (
        <Bubble side="left" at={entry.at} color={colors.eeveeBubble} onCopy={() => copy(entry.text)}>
          {(press) => (
            <RichText
              blocks={parseChatText(entry.text)}
              style={{ ...bubbleText, color: colors.eeveeBubbleText }}
              {...press}
            />
          )}
        </Bubble>
      ) : null}
      {entry.images?.map((image) => (
        <ChatImage key={image.id} image={image} />
      ))}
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

function TypingBubble() {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  return (
    <View
      accessible
      accessibilityLabel="Eevee is typing"
      style={[
        bubble,
        { alignSelf: 'flex-start', height: MESSAGE_TEXT.phone.lineHeight + MESSAGE_BUBBLE.paddingY * 2, flexDirection: 'row', alignItems: 'center', gap: 5, backgroundColor: colors.eeveeBubble },
      ]}
    >
      {[0, 180, 360].map((delay) => (
        <Animated.View
          key={delay}
          style={[
            { width: 7, height: 7, borderRadius: 4, backgroundColor: colors.muted },
            reduced
              ? null
              : {
                  animationName: wave,
                  animationDuration: 1260,
                  animationDelay: delay,
                  animationIterationCount: 'infinite',
                  animationTimingFunction: 'ease-in-out',
                },
          ]}
        />
      ))}
    </View>
  );
}

function CallRow({ call, flushTop }: { call: CallEntry; flushTop: boolean }) {
  const { colors } = useTheme();
  const duration = formatDuration(call.durationMs);
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingTop: flushTop ? 0 : 24,
        paddingBottom: 24,
      }}
    >
      <CallIcon size={13} color={colors.muted} />
      <Txt size={13} color="muted">
        {call.callCount > 1 ? `${call.callCount} calls` : `Called for ${duration}`}
      </Txt>
    </View>
  );
}

function SessionDivider({ at, isFirst }: { at: number; isFirst: boolean }) {
  return (
    <Txt size={12.5} color="muted" style={{ textAlign: 'center', paddingTop: isFirst ? 4 : 32, paddingBottom: 12 }}>
      {formatSessionDivider(at)}
    </Txt>
  );
}
