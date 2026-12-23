import { MESSAGE_BUBBLE, REPLY_THREAD, replySummaryLabel, type ReplyTo } from '@eevee/shared';
import { Pressable, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useTheme } from '@/theme';
import { Txt } from './kit';

const W = 72;
const H = REPLY_THREAD.height;
const R = REPLY_THREAD.cornerRadius;
const EDGE = REPLY_THREAD.edgeInset;
const STROKE = REPLY_THREAD.strokeWidth;

/**
 * Curved iMessage-style thread line dropping from the parent bubble toward the reply bubble.
 * Tapping it opens the focused reply thread.
 */
export function ReplyConnector({
  fromSide,
  toSide,
  onPress,
}: {
  fromSide: 'left' | 'right';
  toSide: 'left' | 'right';
  onPress?: () => void;
}) {
  const { colors } = useTheme();
  const h = H;
  const yEnd = h - STROKE;
  let d: string;
  let align: 'flex-start' | 'flex-end';

  if (fromSide === 'left' && toSide === 'right') {
    align = 'flex-start';
    d = `M ${EDGE} 0 L ${EDGE} ${yEnd - R} Q ${EDGE} ${yEnd} ${EDGE + R} ${yEnd} L ${W - 8} ${yEnd}`;
  } else if (fromSide === 'right' && toSide === 'left') {
    align = 'flex-end';
    const x = W - EDGE;
    d = `M ${x} 0 L ${x} ${yEnd - R} Q ${x} ${yEnd} ${x - R} ${yEnd} L 8 ${yEnd}`;
  } else if (fromSide === 'left') {
    align = 'flex-start';
    d = `M ${EDGE} 0 L ${EDGE} ${yEnd - R} Q ${EDGE} ${yEnd} ${EDGE + R} ${yEnd} L ${EDGE + R + 10} ${yEnd}`;
  } else {
    align = 'flex-end';
    const x = W - EDGE;
    d = `M ${x} 0 L ${x} ${yEnd - R} Q ${x} ${yEnd} ${x - R} ${yEnd} L ${x - R - 10} ${yEnd}`;
  }

  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      hitSlop={8}
      accessibilityRole={onPress ? 'button' : undefined}
      accessibilityLabel={onPress ? 'Open reply thread' : undefined}
      style={({ pressed }) => ({
        alignSelf: align,
        height: h,
        width: W,
        marginTop: REPLY_THREAD.topGap,
        marginBottom: REPLY_THREAD.bottomGap,
        opacity: pressed ? REPLY_THREAD.lineOpacity * 0.7 : REPLY_THREAD.lineOpacity,
      })}
    >
      <Svg width={W} height={h} viewBox={`0 0 ${W} ${h}`}>
        <Path d={d} stroke={colors.tertiary} strokeWidth={STROKE} strokeLinecap="round" fill="none" />
      </Svg>
    </Pressable>
  );
}

/**
 * Dimmed preview of the earlier message being replied to when it is not immediately above in chat,
 * followed by the curved connector line into the reply bubble.
 */
export function QuotedParentBubble({
  replyTo,
  toSide,
  onPress,
}: {
  replyTo: ReplyTo;
  toSide: 'left' | 'right';
  onPress: () => void;
}) {
  const { colors } = useTheme();
  const fromSide: 'left' | 'right' = replyTo.role === 'user' ? 'right' : 'left';
  return (
    <View style={{ width: '100%' }}>
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={`Open reply thread for ${replyTo.text}`}
        style={({ pressed }) => ({
          alignSelf: fromSide === 'right' ? 'flex-end' : 'flex-start',
          maxWidth: '72%',
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderRadius: MESSAGE_BUBBLE.borderRadius - 4,
          borderCurve: 'continuous',
          borderWidth: 1,
          borderColor: colors.cardBorder,
          backgroundColor: fromSide === 'right' ? colors.inputBg : colors.eeveeBubble,
          opacity: pressed ? REPLY_THREAD.quotedOpacity * 0.7 : REPLY_THREAD.quotedOpacity,
        })}
      >
        <Txt size={14} color="muted" numberOfLines={2}>
          {replyTo.text}
        </Txt>
      </Pressable>
      <ReplyConnector fromSide={fromSide} toSide={toSide} onPress={onPress} />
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
        paddingTop: 5,
        paddingHorizontal: 4,
        opacity: pressed ? 0.48 : 0.78,
      })}
    >
      <Txt size={13} weight="medium" color="link">
        {replySummaryLabel(count)}
      </Txt>
    </Pressable>
  );
}
