import { formatClock, RECEIPT, receiptLabel, type ReceiptPhase } from '@eevee/shared';
import { View } from 'react-native';
import Animated, { cubicBezier, useReducedMotion } from 'react-native-reanimated';
import { useTheme } from '@/theme';
import { CheckIcon, ClockIcon, DoubleCheckIcon } from './icons';
import { Txt } from './kit';

const EASE_OUT = cubicBezier(0.22, 1, 0.36, 1);
const LABELS = ['Sending', 'Sent', 'Read'] as const;

/** Sending (clock), Sent (one check), then Read (two checks) with timestamp under the newest message. */
export function MessageReceipt({ phase, at }: { phase: ReceiptPhase; at: number }) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const current = receiptLabel(phase);
  const currentIndex = LABELS.indexOf(current);
  const time = formatClock(at);
  return (
    <View
      accessible
      accessibilityLiveRegion="polite"
      accessibilityLabel={current === 'Sending' ? current : `${current}, ${time}`}
      style={{ alignSelf: 'stretch', height: RECEIPT.height, marginTop: RECEIPT.marginTop }}
    >
      {LABELS.map((label, index) => {
        const shown = label === current;
        const offset = index < currentIndex ? -RECEIPT.shift : RECEIPT.shift;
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
            {label === 'Read' ? (
              <DoubleCheckIcon size={RECEIPT.icon} color={colors.receiptRead} />
            ) : label === 'Sent' ? (
              <CheckIcon size={RECEIPT.icon} color={colors.muted} />
            ) : (
              <ClockIcon size={RECEIPT.icon - 2} color={colors.muted} />
            )}
            <Txt size={RECEIPT.fontSize} color="muted" style={{ fontVariant: ['tabular-nums'] }}>
              {label === 'Sending' ? label : `${label} · ${time}`}
            </Txt>
          </Animated.View>
        );
      })}
    </View>
  );
}
