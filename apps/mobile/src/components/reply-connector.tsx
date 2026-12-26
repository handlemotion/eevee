import { MESSAGE_BUBBLE, MESSAGE_TEXT, REPLY_THREAD, replySummaryLabel, type ReplyTo } from '@eevee/shared';
import { Pressable, View } from 'react-native';
import { useTheme } from '@/theme';
import { Txt } from './kit';

type Side = 'left' | 'right';

const { strokeWidth: STROKE, cornerRadius, edgeInset, gap: GAP, endGap: END_GAP, quote: QUOTE } = REPLY_THREAD;
/** The curved line starts `endGap` below the parent and ends at the middle of the reply's first line. */
const ELBOW_TOP = END_GAP + STROKE / 2 - GAP;
const ELBOW_HEIGHT = MESSAGE_BUBBLE.paddingY + MESSAGE_TEXT.phone.lineHeight / 2 + STROKE / 2 - ELBOW_TOP;

/**
 * What sits above a reply: the quote, when its parent is not right there, and the space its line
 * crosses. Tapping either opens the reply thread.
 */
export function ReplyLead({
  quote,
  from,
  stem,
  onPress,
}: {
  quote: ReplyTo | null;
  from: Side;
  /** The line goes straight down: same side, or a card or image that fills the width. Otherwise `ReplyElbow` draws it. */
  stem: boolean;
  onPress?: () => void;
}) {
  const { colors } = useTheme();
  const alignSelf = from === 'right' ? 'flex-end' : 'flex-start';
  return (
    <>
      {quote ? (
        <Pressable
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={`Open reply thread for ${quote.text}`}
          style={({ pressed }) => ({
            alignSelf,
            alignItems: 'center',
            minWidth: MESSAGE_BUBBLE.minWidth,
            maxWidth: '72%',
            paddingHorizontal: QUOTE.paddingX,
            paddingVertical: QUOTE.paddingY,
            borderRadius: QUOTE.borderRadius,
            borderCurve: 'continuous',
            borderWidth: STROKE,
            borderColor: colors.replyLine,
            opacity: pressed ? 0.6 : 1,
          })}
        >
          <Txt size={14} color="muted" numberOfLines={2}>
            {quote.text}
          </Txt>
        </Pressable>
      ) : null}
      <Pressable
        onPress={onPress}
        disabled={!onPress}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel="Open reply thread"
        style={{ alignSelf, width: edgeInset * 2, height: GAP }}
      >
        {stem ? (
          <View
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              [from]: edgeInset,
              width: STROKE,
              backgroundColor: colors.replyLine,
            }}
          />
        ) : null}
      </Pressable>
    </>
  );
}

/**
 * The line from a parent on the other side, curving into the reply at its first line. It sits beside
 * the bubble in a row and fills what is left, so it always stops just short of the bubble,
 * and it starts just as short of the parent.
 */
export function ReplyElbow({ to }: { to: Side }) {
  const from = to === 'right' ? 'left' : 'right';
  const { colors } = useTheme();
  const match = /^rgba\(([^)]+),\s*([\d.]+)\)$/.exec(colors.replyLine);
  const lineInk = match ? `rgb(${match[1]})` : colors.replyLine;
  const lineAlpha = match ? Number(match[2]) : 1;
  return (
    <View pointerEvents="none" style={{ flex: 1, alignSelf: 'stretch' }}>
      <View
        style={{
          position: 'absolute',
          top: ELBOW_TOP,
          height: ELBOW_HEIGHT,
          opacity: lineAlpha,
          borderColor: lineInk,
          borderBottomWidth: STROKE,
          ...(to === 'right'
            ? { left: edgeInset, right: END_GAP + STROKE / 2, borderLeftWidth: STROKE, borderBottomLeftRadius: cornerRadius }
            : { left: END_GAP + STROKE / 2, right: edgeInset, borderRightWidth: STROKE, borderBottomRightRadius: cornerRadius }),
        }}
      >
        {/* Borders end square; these round both tips. */}
        <View
          style={{
            position: 'absolute',
            top: -STROKE / 2,
            [from]: -STROKE,
            width: STROKE,
            height: STROKE,
            borderRadius: STROKE / 2,
            backgroundColor: lineInk,
          }}
        />
        <View
          style={{
            position: 'absolute',
            bottom: -STROKE,
            [to]: -STROKE / 2,
            width: STROKE,
            height: STROKE,
            borderRadius: STROKE / 2,
            backgroundColor: lineInk,
          }}
        />
      </View>
    </View>
  );
}

/** Tappable "2 Replies" link shown under the latest reply of a thread. */
export function ReplyCountLink({
  count,
  side,
  onPress,
}: {
  count: number;
  side: 'left' | 'right';
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={`View ${replySummaryLabel(count)}`}
      style={({ pressed }) => ({
        alignSelf: side === 'right' ? 'flex-end' : 'flex-start',
        paddingTop: 7,
        paddingHorizontal: 4,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <Txt size={13} weight="medium" color="replyCount">
        {replySummaryLabel(count)}
      </Txt>
    </Pressable>
  );
}
