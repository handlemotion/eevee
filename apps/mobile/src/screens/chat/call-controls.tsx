import type { ReactNode } from 'react';
import { View } from 'react-native';
import Animated, { cubicBezier, FadeOut, ReduceMotion } from 'react-native-reanimated';
import { GlassSurface } from '@/components/glass';
import { CallIcon, MicIcon, MicOffIcon } from '@/components/icons';
import { Orb } from '@/components/orb';
import { PressableScale } from '@/components/pressable-scale';
import { useTheme } from '@/theme';
import type { CallPhase } from '@/utils/voice-call';

const enter = { from: { opacity: 0, transform: [{ translateY: 12 }, { scale: 0.9 }] }, to: { opacity: 1, transform: [{ translateY: 0 }, { scale: 1 }] } };

/** The call in progress: mute, Eevee's live orb, hang up. */
export function CallControls({ phase, muted, onToggleMute, onEnd }: { phase: CallPhase; muted: boolean; onToggleMute: () => void; onEnd: () => void }) {
  const { colors } = useTheme();
  const live = phase === 'live';
  return (
    <Animated.View
      exiting={FadeOut.duration(160).reduceMotion(ReduceMotion.System)}
      accessibilityLiveRegion="polite"
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 20,
        paddingBottom: 22,
        animationName: enter,
        animationDuration: 250,
        animationTimingFunction: cubicBezier(0.23, 1, 0.32, 1),
      }}
    >
      <RoundButton
        label={muted ? 'Unmute' : 'Mute'}
        background={muted ? colors.sendBg : colors.sendDisabledBg}
        tintColor={muted ? colors.sendBg : undefined}
        disabled={!live}
        onPress={onToggleMute}
      >
        {muted ? <MicOffIcon size={18} color={colors.sendFg} /> : <MicIcon size={18} color={colors.text} />}
      </RoundButton>
      <View accessible accessibilityLabel={live ? (muted ? 'On a call, muted' : 'On a call') : 'Connecting'} style={{ opacity: live && !muted ? 1 : 0.6 }}>
        <Orb size={64} live={live && !muted} />
      </View>
      <RoundButton label="Hang up" background={colors.dangerBg} tintColor={colors.dangerBg} onPress={onEnd}>
        <View style={{ transform: [{ rotate: '135deg' }] }}>
          <CallIcon size={18} color="#fff" />
        </View>
      </RoundButton>
    </Animated.View>
  );
}

function RoundButton({
  label,
  background,
  tintColor,
  disabled,
  onPress,
  children,
}: {
  label: string;
  background: string;
  tintColor?: string;
  disabled?: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  const circle = {
    width: 44,
    height: 44,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    borderRadius: 22,
  };
  return (
    <PressableScale onPress={onPress} disabled={disabled} accessibilityLabel={label} style={[circle, { opacity: disabled ? 0.5 : 1 }]}>
      <GlassSurface interactive tintColor={tintColor} fallbackBg={background} style={circle}>
        {children}
      </GlassSurface>
    </PressableScale>
  );
}
