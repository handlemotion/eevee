import { TASK_PILL, TASK_SHIMMER } from '@eevee/shared';
import { memo } from 'react';
import { Text, View, type TextStyle } from 'react-native';
import Animated, { useReducedMotion } from 'react-native-reanimated';
import { shimmerChunks } from '@/utils/shimmer';

/**
 * The web's sweep as one letter sees it: cyan leads, then pearl, then amber, and between sweeps a
 * trace of each color drifts by.
 */
const sweep = {
  '0%': { color: TASK_SHIMMER.base },
  '10%': { color: TASK_SHIMMER.cyan },
  '18%': { color: TASK_SHIMMER.pearl },
  '27%': { color: TASK_SHIMMER.amber },
  '40%': { color: '#c2a28e' },
  '62%': { color: TASK_SHIMMER.base },
  '82%': { color: '#93b7c4' },
  '100%': { color: TASK_SHIMMER.base },
};
/** How far behind the first letter the last one runs, as a share of the sweep. */
const SPREAD = 0.6;
/** The text runs into the pill's end padding and fades there, so a long title needs no ellipsis. */
const FADE = TASK_PILL.endInset - 3;

/**
 * One line of text with Eevee's colors moving through the letters. React Native cannot fill text
 * with a gradient without another native library, so each letter animates its own color, a little
 * behind the one before it.
 */
export const ShimmerText = memo(function ShimmerText({ text, style }: { text: string; style: TextStyle }) {
  const reduced = useReducedMotion();
  if (reduced) {
    return (
      <Text numberOfLines={1} style={[style, { flexShrink: 1, color: '#f4f4f5' }]}>
        {text}
      </Text>
    );
  }
  const chunks = shimmerChunks(text);
  return (
    <View style={{ flexDirection: 'row', flexShrink: 1, overflow: 'hidden', marginRight: -FADE, paddingRight: FADE }}>
      {chunks.map((chunk, i) => (
        <Animated.Text
          key={i}
          numberOfLines={1}
          style={[
            style,
            {
              // A title that cannot be split is a single chunk, and ends in an ellipsis instead.
              flexShrink: chunks.length === 1 ? 1 : 0,
              color: TASK_SHIMMER.base,
              animationName: sweep,
              animationDuration: TASK_SHIMMER.sweepMs,
              // Negative, so every letter is already moving on the first frame.
              animationDelay: Math.round((i / chunks.length) * SPREAD * TASK_SHIMMER.sweepMs) - TASK_SHIMMER.sweepMs,
              animationIterationCount: 'infinite',
              animationTimingFunction: 'linear',
            },
          ]}
        >
          {chunks.length === 1 ? chunk : chunk.replaceAll(' ', '\u00a0')}
        </Animated.Text>
      ))}
      <View
        pointerEvents="none"
        style={{
          position: 'absolute',
          top: 0,
          bottom: 0,
          right: 0,
          width: FADE,
          experimental_backgroundImage: `linear-gradient(to right, ${TASK_PILL.background}00, ${TASK_PILL.background})`,
        }}
      />
    </View>
  );
});
