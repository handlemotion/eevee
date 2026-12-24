import { RECEIPT, receiptLabel, type ReceiptPhase } from '@eevee/shared';
import { View } from 'react-native';
import Animated, { FadeIn, FadeOut, ReduceMotion } from 'react-native-reanimated';
import { useTheme } from '@/theme';
import { CheckIcon, DoubleCheckIcon } from './icons';
import { Txt } from './kit';

/** Sent, then Read, under the newest message. Takes its space while sending, so nothing jumps. */
export function MessageReceipt({ phase }: { phase: ReceiptPhase }) {
  const { colors } = useTheme();
  const label = receiptLabel(phase);
  return (
    <View
      accessibilityLiveRegion="polite"
      style={{ alignSelf: 'stretch', height: RECEIPT.height, marginTop: RECEIPT.marginTop }}
    >
      {label ? (
        <Animated.View
          key={label}
          entering={FadeIn.duration(RECEIPT.fadeMs)
            .delay(label === 'Read' ? RECEIPT.fadeMs : 0)
            .reduceMotion(ReduceMotion.System)}
          exiting={FadeOut.duration(RECEIPT.fadeMs).reduceMotion(ReduceMotion.System)}
          style={{
            position: 'absolute',
            right: RECEIPT.endInset,
            height: RECEIPT.height,
            flexDirection: 'row',
            alignItems: 'center',
            gap: RECEIPT.gap,
          }}
        >
          <Txt size={RECEIPT.fontSize} color="muted">
            {label}
          </Txt>
          {label === 'Read' ? (
            <DoubleCheckIcon size={RECEIPT.icon} color={colors.userBubble} />
          ) : (
            <CheckIcon size={RECEIPT.icon} color={colors.muted} />
          )}
        </Animated.View>
      ) : null}
    </View>
  );
}
