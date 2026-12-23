import * as SecureStore from 'expo-secure-store';
import * as SystemUI from 'expo-system-ui';
import { createContext, use, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Appearance, useColorScheme } from 'react-native';
import { palettes, ThemeContext } from '@/theme';

export type AppearanceChoice = 'system' | 'light' | 'dark';
const KEY = 'eevee.appearance';

const AppearanceContext = createContext<{ choice: AppearanceChoice; setChoice(next: AppearanceChoice): void } | null>(null);

export function useAppearance() {
  const value = use(AppearanceContext);
  if (!value) throw new Error('useAppearance needs AppearanceProvider');
  return value;
}

const apply = (choice: AppearanceChoice) =>
  Appearance.setColorScheme(choice === 'system' ? 'unspecified' : choice);

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [choice, setChoiceState] = useState<AppearanceChoice>(() => {
    let stored: string | null = null;
    try {
      stored = SecureStore.getItem(KEY);
    } catch {
      // Unreadable keychain entry: follow the system.
    }
    const initial = stored === 'light' || stored === 'dark' ? stored : 'system';
    if (initial !== 'system') apply(initial);
    return initial;
  });
  const scheme = useColorScheme() === 'light' ? 'light' : 'dark';
  const theme = useMemo(() => ({ scheme, colors: palettes[scheme] }) as const, [scheme]);

  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(theme.colors.bg);
  }, [theme]);

  const value = useMemo(
    () => ({
      choice,
      setChoice(next: AppearanceChoice) {
        setChoiceState(next);
        apply(next);
        SecureStore.setItem(KEY, next);
      },
    }),
    [choice],
  );

  return (
    <AppearanceContext value={value}>
      <ThemeContext value={theme}>{children}</ThemeContext>
    </AppearanceContext>
  );
}
