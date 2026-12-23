import { replyAuthor, type ReplyTo } from '@eevee/shared';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { Txt } from './kit';

/** The quoted message: who wrote it and up to two lines of what it said. */
export function ReplyQuote({ replyTo, color, style }: { replyTo: ReplyTo; color: string; style?: StyleProp<ViewStyle> }) {
  return (
    <View style={style}>
      <Txt size={13} weight="medium" style={{ color }}>
        {replyAuthor(replyTo)}
      </Txt>
      <Txt size={13} numberOfLines={2} style={{ color, opacity: 0.75 }}>
        {replyTo.text}
      </Txt>
    </View>
  );
}
