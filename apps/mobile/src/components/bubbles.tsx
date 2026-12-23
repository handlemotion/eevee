import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { Image } from 'expo-image';
import { memo } from 'react';
import { View } from 'react-native';
import Animated, { cubicBezier, useReducedMotion } from 'react-native-reanimated';
import type { AssistantEntry, CallEntry, TimelineRow, UserEntry } from '@/utils/chat-timeline';
import { parseChatText } from '@/utils/chat-text';
import { formatDuration, formatSessionDivider } from '@/utils/format';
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
          { marginTop: row.flushTop ? 0 : row.isRun ? 8 : 20 },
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
  maxWidth: '86%',
  paddingHorizontal: 16,
  paddingVertical: 9,
  borderRadius: 20,
  borderCurve: 'continuous',
} as const;
const bubbleText = { fontFamily: fonts.regular, fontSize: 16, lineHeight: 22 } as const;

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
        <View style={[bubble, { backgroundColor: colors.userBubble }]}>
          <RichText
            blocks={parseChatText(entry.text)}
            style={{ ...bubbleText, color: colors.userBubbleText }}
            linkColor={colors.userBubbleText}
            onLongPress={() => copy(entry.text)}
          />
        </View>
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
        <View style={[bubble, { backgroundColor: colors.eeveeBubble }]}>
          <RichText
            blocks={parseChatText(entry.text)}
            style={{ ...bubbleText, color: colors.eeveeBubbleText }}
            onLongPress={() => copy(entry.text)}
          />
        </View>
      ) : null}
      {entry.images?.map((image) => (
        <ChatImage key={image.id} image={image} />
      ))}
      {entry.error ? (
        <View style={[bubble, { backgroundColor: colors.errorBubble }]}>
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
        { alignSelf: 'flex-start', height: 40, flexDirection: 'row', alignItems: 'center', gap: 5, backgroundColor: colors.eeveeBubble },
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
