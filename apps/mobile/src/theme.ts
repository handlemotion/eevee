import { UI_COLORS } from '@eevee/shared';
import { use, createContext } from 'react';

/**
 * The shared colors, plus the ones only the phone needs. Those for buttons over the chat are mixed
 * with the background, so messages do not show through them.
 */
const dark = {
  ...UI_COLORS.dark,
  bgClear: 'rgba(28,28,31,0)',
  dangerBg: '#ed4238',
  userAvatarBg: '#36363c',
  sendDisabledBg: '#3a3a40',
  shadow: '0 6px 24px rgba(0,0,0,0.45)',
};

export type Colors = typeof dark;

const light: Colors = {
  ...UI_COLORS.light,
  bgClear: 'rgba(244,244,244,0)',
  dangerBg: '#ff4b41',
  userAvatarBg: '#ffffff',
  sendDisabledBg: '#ffffff',
  sendDisabledFg: 'rgba(0,0,0,0.28)',
  shadow: '0 6px 24px rgba(0,0,0,0.12)',
};

export type Scheme = 'light' | 'dark';
export const palettes: Record<Scheme, Colors> = { light, dark };

export const fonts = {
  regular: 'Geist_400Regular',
  medium: 'Geist_500Medium',
  semibold: 'Geist_600SemiBold',
  mono: 'GeistMono_400Regular',
} as const;

export const ThemeContext = createContext<{ scheme: Scheme; colors: Colors }>({
  scheme: 'dark',
  colors: dark,
});

export function useTheme() {
  return use(ThemeContext);
}
