import { use, createContext } from 'react';

/**
 * Same colors as the web client's CSS variables (apps/server/src/client/styles.css). The ones for
 * buttons over the chat are mixed with the background, so messages do not show through them.
 */
const dark = {
  bg: '#232327',
  bgClear: 'rgba(35,35,39,0)',
  cardBg: '#252526',
  cardBorder: 'rgba(255,255,255,0.08)',
  rowDivider: 'rgba(255,255,255,0.075)',
  rowPressed: 'rgba(255,255,255,0.055)',
  iconBg: 'rgba(255,255,255,0.09)',
  btnBg: 'rgba(255,255,255,0.115)',
  btnProminent: 'rgba(255,255,255,0.18)',
  inputBg: 'rgba(255,255,255,0.08)',
  surfaceElevated: '#2c2c2e',
  text: 'rgba(255,255,255,0.92)',
  ink: '#ffffff',
  muted: 'rgba(255,255,255,0.55)',
  tertiary: 'rgba(255,255,255,0.3)',
  ok: '#30d158',
  warn: '#ff9f0a',
  err: '#ff453a',
  dangerBg: '#ed4238',
  composerBorder: 'rgba(255,255,255,0.09)',
  userAvatarBg: '#3b3b3f',
  userBubble: '#1881e4',
  userBubbleText: '#ffffff',
  eeveeBubble: '#2d2d32',
  eeveeBubbleText: 'rgba(255,255,255,0.92)',
  errorBubble: 'rgba(255,69,58,0.14)',
  sendBg: '#f4f4f5',
  sendFg: '#141416',
  sendDisabledBg: '#424245',
  sendDisabledFg: 'rgba(255,255,255,0.42)',
  link: '#8aabff',
  authBg: '#0a0a0a',
  authFieldBg: '#171717',
  authFieldBorder: 'rgba(255,255,255,0.1)',
  shadow: '0 6px 24px rgba(0,0,0,0.45)',
};

export type Colors = typeof dark;

const light: Colors = {
  bg: '#ffffff',
  bgClear: 'rgba(255,255,255,0)',
  cardBg: '#ffffff',
  cardBorder: 'rgba(0,0,0,0.075)',
  rowDivider: 'rgba(0,0,0,0.07)',
  rowPressed: 'rgba(0,0,0,0.045)',
  iconBg: 'rgba(0,0,0,0.055)',
  btnBg: 'rgba(0,0,0,0.065)',
  btnProminent: 'rgba(0,0,0,0.11)',
  inputBg: 'rgba(0,0,0,0.055)',
  surfaceElevated: '#ffffff',
  text: 'rgba(0,0,0,0.88)',
  ink: '#000000',
  muted: 'rgba(0,0,0,0.52)',
  tertiary: 'rgba(0,0,0,0.28)',
  ok: '#28a745',
  warn: '#d97706',
  err: '#d70015',
  dangerBg: '#ff4b41',
  composerBorder: 'rgba(0,0,0,0.09)',
  userAvatarBg: '#e3e3e3',
  userBubble: '#1881e4',
  userBubbleText: '#ffffff',
  eeveeBubble: '#f2f2f4',
  eeveeBubbleText: '#141416',
  errorBubble: '#fff0f0',
  sendBg: '#1c1c1e',
  sendFg: '#ffffff',
  sendDisabledBg: '#e5e5e7',
  sendDisabledFg: '#717177',
  link: '#2f5fd6',
  authBg: '#ffffff',
  authFieldBg: '#ffffff',
  authFieldBorder: '#e8e8e8',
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
