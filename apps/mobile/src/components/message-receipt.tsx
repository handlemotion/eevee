import { RECEIPT, receiptLabel, type ReceiptPhase } from '@eevee/shared';
import { View } from 'react-native';
import Animated, { cubicBezier, useReducedMotion } from 'react-native-reanimated';
import { useTheme } from '@/theme';
import { CheckIcon, DoubleCheckIcon } from './icons';
import { Txt } from './kit';

const EASE_OUT = cubicBezier(0.22, 1, 0.36, 1);

/** Sent, then Read, under the last message. Takes its space while sending, so nothing jumps. */
export function MessageReceipt({ phase }: { phase: ReceiptPhase }) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const current = receiptLabel(phase);
  return (
    <View
      accessible={current !== null}
      accessibilityLiveRegion="polite"
      {...(current ? { accessibilityLabel: current } : {})}
      style={{ alignSelf: 'stretch', height: RECEIPT.height, marginTop: RECEIPT.marginTop }}
    >
      {(['Sent', 'Read'] as const).map((label) => {
        const shown = label === current;
        // Read waits below; Sent leaves upward.
        const offset = label === 'Read' || !current ? RECEIPT.shift : -RECEIPT.shift;
        return (
          <Animated.View
            key={label}
            style={{
              position: 'absolute',
              right: RECEIPT.endInset,
              height: RECEIPT.height,
              flexDirection: 'row',
              alignItems: 'center',
              gap: RECEIPT.gap,
              opacity: shown ? 1 : 0,
              transform: [{ translateY: shown ? 0 : offset }],
              transitionProperty: ['opacity', 'transform'],
              transitionDuration: reduced ? 0 : RECEIPT.swapMs,
              transitionTimingFunction: EASE_OUT,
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
        );
      })}
    </View>
  );
}
