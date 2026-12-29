import { Geist_400Regular } from '@expo-google-fonts/geist/400Regular';
import { Geist_500Medium } from '@expo-google-fonts/geist/500Medium';
import { Geist_600SemiBold } from '@expo-google-fonts/geist/600SemiBold';
import { GeistMono_400Regular } from '@expo-google-fonts/geist-mono/400Regular';
import { useFonts } from 'expo-font';
import { Stack } from 'expo-router';
import { DarkTheme, DefaultTheme, ThemeProvider } from 'expo-router/react-navigation';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect, type ReactNode } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { PageHeader } from '@/components/header';
import { sheetOptions } from '@/components/sheet-chrome';
import { useUpdates } from '@/hooks/use-updates';
import { AppearanceProvider } from '@/providers/appearance';
import { EeveeProvider } from '@/providers/eevee';
import { readStoredToken, SessionProvider, useSession } from '@/providers/session';
import { SettingsProvider } from '@/providers/settings';
import { ToastProvider } from '@/providers/toast';
import { useTheme } from '@/theme';
import { prefetchMobileBootstrap } from '@/utils/bootstrap-prefetch';

export const unstable_settings = { anchor: 'index' };

void SplashScreen.preventAutoHideAsync();
// Start `/v1/bootstrap` immediately in parallel with `useFonts()` so the network fetch is
// already in flight before React finishes mounting the navigator tree.
prefetchMobileBootstrap(readStoredToken());

if (__DEV__) {
  // Metro's "Refreshing..." pill covers the header on every save.
  require('react-native/unstable-internals-do-not-use').DevLoadingView.showMessage = () => {};
}

export default function RootLayout() {
  useUpdates();
  const [loaded, error] = useFonts({ Geist_400Regular, Geist_500Medium, Geist_600SemiBold, GeistMono_400Regular });
  const ready = loaded || error !== null;

  useEffect(() => {
    if (ready) SplashScreen.hide();
  }, [ready]);

  if (!ready) return null;
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        <AppearanceProvider>
          <ToastProvider>
            <SessionProvider>
              <Navigator />
            </SessionProvider>
          </ToastProvider>
        </AppearanceProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}

/** Mounted only while signed in, so signing out drops every bit of the account's data. */
function AccountProviders({ children }: { children: ReactNode }) {
  const { signedIn } = useSession();
  if (!signedIn) return children;
  return (
    <EeveeProvider>
      <SettingsProvider>{children}</SettingsProvider>
    </EeveeProvider>
  );
}

function Navigator() {
  const { signedIn } = useSession();
  const { scheme, colors } = useTheme();
  const base = scheme === 'dark' ? DarkTheme : DefaultTheme;
  return (
    <ThemeProvider
      value={{
        ...base,
        colors: { ...base.colors, background: colors.bg, card: colors.bg, text: colors.ink, primary: colors.ink, border: colors.rowDivider },
      }}
    >
      <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
      <AccountProviders>
        <Stack
          screenOptions={{
            header: ({ options, navigation }) => <PageHeader title={options.title ?? ''} onBack={navigation.goBack} />,
            contentStyle: { backgroundColor: colors.bg },
          }}
        >
          <Stack.Protected guard={signedIn}>
            <Stack.Screen name="index" options={{ headerShown: false, title: 'Eevee' }} />
            <Stack.Screen name="settings/index" options={{ headerShown: false, ...sheetOptions(colors.bg, [0.76, 1]) }} />
            <Stack.Screen name="settings/general" options={{ title: 'General' }} />
            <Stack.Screen name="settings/voice" options={{ title: 'Voice' }} />
            <Stack.Screen name="settings/models" options={{ title: 'Models' }} />
            <Stack.Screen name="settings/connections/index" options={{ title: 'Connections' }} />
            <Stack.Screen name="settings/connections/[id]" options={{ title: 'Connection' }} />
            <Stack.Screen name="settings/vault/index" options={{ title: 'Vault' }} />
            <Stack.Screen name="settings/vault/[id]" options={{ title: 'Vault item' }} />
            <Stack.Screen name="settings/devices/index" options={{ title: 'Devices' }} />
            <Stack.Screen name="settings/devices/[id]" options={{ title: 'Device' }} />
          </Stack.Protected>
          <Stack.Protected guard={!signedIn}>
            <Stack.Screen name="sign-in" options={{ headerShown: false, animation: 'fade' }} />
          </Stack.Protected>
        </Stack>
      </AccountProviders>
    </ThemeProvider>
  );
}
