import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect';
import type { ReactNode } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';

/** True on iOS 26+ where native Liquid Glass is available. */
export const LIQUID = isLiquidGlassAvailable();

/**
 * Wraps a floating surface in iOS 26 Liquid Glass while preserving the exact same geometry,
 * falling back to a plain View with `fallbackBg` on older OS versions.
 */
export function GlassSurface({
  children,
  style,
  fallbackBg,
  interactive,
  tintColor,
}: {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  fallbackBg?: string;
  interactive?: boolean;
  tintColor?: string;
}) {
  if (LIQUID) {
    return (
      <GlassView isInteractive={interactive} tintColor={tintColor} style={style}>
        {children}
      </GlassView>
    );
  }
  return <View style={[style, fallbackBg ? { backgroundColor: fallbackBg } : undefined]}>{children}</View>;
}
