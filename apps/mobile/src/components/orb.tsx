import { useId } from 'react';
import Animated, { useReducedMotion } from 'react-native-reanimated';
import Svg, { Circle, ClipPath, Defs, Ellipse, G, LinearGradient, Path, RadialGradient, Stop } from 'react-native-svg';
import { useTheme } from '@/theme';

const breathe = {
  '0%': { transform: [{ scale: 1 }] },
  '50%': { transform: [{ scale: 1.045 }] },
  '100%': { transform: [{ scale: 1 }] },
};

/**
 * Eevee's orb. The web draws it with blurred gradient pills; here each blurred pill is a radial
 * gradient, which looks the same and costs nothing to composite.
 */
export function Orb({ size, live = false }: { size: number; live?: boolean }) {
  const { scheme } = useTheme();
  const reduced = useReducedMotion();
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const isLight = scheme === 'light';

  return (
    <Animated.View
      accessible={false}
      style={[
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          ...(live
            ? {
                boxShadow: isLight
                  ? '0 4px 14px rgba(0,0,0,0.12)'
                  : '0 6px 18px rgba(0,0,0,0.38)',
              }
            : {}),
        },
        live && !reduced
          ? {
              animationName: breathe,
              animationDuration: '3s',
              animationIterationCount: 'infinite',
              animationTimingFunction: 'ease-in-out',
            }
          : null,
      ]}
    >
      <Svg width={size} height={size} viewBox="0 0 84 84">
        <Defs>
          <ClipPath id={`${id}c`}>
            <Circle cx={42} cy={42} r={42} />
          </ClipPath>
          <RadialGradient id={`${id}b`} cx="36%" cy="30%" r="80%">
            <Stop offset="8%" stopColor={isLight ? '#fbfaf8' : '#000'} />
            <Stop offset="92%" stopColor={isLight ? '#e9e8ed' : '#000'} />
          </RadialGradient>
          <RadialGradient id={`${id}o`} cx="50%" cy="50%" r="50%">
            <Stop offset="0%" stopColor="#ff8a12" stopOpacity={0.95} />
            <Stop offset="45%" stopColor="#ff6a0c" stopOpacity={0.8} />
            <Stop offset="75%" stopColor="#ff5408" stopOpacity={0.3} />
            <Stop offset="100%" stopColor="#ff4708" stopOpacity={0} />
          </RadialGradient>
          <RadialGradient id={`${id}y`} cx="50%" cy="50%" r="50%">
            <Stop offset="0%" stopColor="#a4ecff" stopOpacity={0.98} />
            <Stop offset="50%" stopColor="#74daff" stopOpacity={0.8} />
            <Stop offset="100%" stopColor="#38c2fa" stopOpacity={0} />
          </RadialGradient>
          <RadialGradient id={`${id}i`} cx="50%" cy="38%" r="63%">
            <Stop offset="78%" stopColor="#ff730f" stopOpacity={0} />
            <Stop offset="92%" stopColor="#ff8a3c" stopOpacity={0.35} />
            <Stop offset="100%" stopColor="#66dbff" stopOpacity={0.55} />
          </RadialGradient>
          <LinearGradient id={`${id}r`} x1="0" y1="0" x2="84" y2="0" gradientUnits="userSpaceOnUse">
            <Stop offset="0%" stopColor="#ff7014" stopOpacity={0} />
            <Stop offset="18%" stopColor="#ff7014" stopOpacity={0.85} />
            <Stop offset="47%" stopColor="#8febff" stopOpacity={0.95} />
            <Stop offset="77%" stopColor="#ff7014" stopOpacity={0.9} />
            <Stop offset="100%" stopColor="#ff7014" stopOpacity={0} />
          </LinearGradient>
        </Defs>
        <Circle cx={42} cy={42} r={42} fill={`url(#${id}b)`} />
        <G clipPath={`url(#${id}c)`}>
          <Ellipse cx={42} cy={52} rx={42} ry={27} fill={`url(#${id}o)`} />
          <Ellipse cx={42} cy={63} rx={32} ry={20} fill={`url(#${id}y)`} />
          <Circle cx={42} cy={42} r={42} fill={`url(#${id}i)`} />
        </G>
        {isLight ? <Circle cx={42} cy={42} r={41.5} stroke="#000" strokeOpacity={0.08} strokeWidth={1} fill="none" /> : null}
        <Path d="M0.9 42 A41.1 41.1 0 0 0 83.1 42" stroke={`url(#${id}r)`} strokeWidth={1.8} fill="none" />
      </Svg>
    </Animated.View>
  );
}

