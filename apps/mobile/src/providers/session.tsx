import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import * as WebBrowser from 'expo-web-browser';
import { createContext, use, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, API_URL, setAuthToken, setUnauthorizedHandler } from '@/api/client';
import { clearMobileCaches } from '@/utils/bootstrap-cache';
import { clearPrefetchedBootstrap } from '@/utils/bootstrap-prefetch';
import { unregisterPhone } from '@/utils/push';

const TOKEN_KEY = 'eevee.session';
const FRESH_BROWSER_KEY = 'eevee.fresh-browser';
const REDIRECT_URI = 'eevee://auth';

export type SocialProvider = 'apple' | 'google' | 'github';

interface SessionApi {
  signedIn: boolean;
  sendCode(email: string): Promise<void>;
  verifyCode(email: string, otp: string): Promise<void>;
  /** Signs in on eevee.work. Resolves false when the person closes the page. */
  signInWith(provider: SocialProvider): Promise<boolean>;
  signOut(): Promise<void>;
}

const SessionContext = createContext<SessionApi | null>(null);

export function useSession(): SessionApi {
  const session = use(SessionContext);
  if (!session) throw new Error('useSession needs SessionProvider');
  return session;
}

export function readStoredToken(): string | null {
  try {
    return SecureStore.getItem(TOKEN_KEY);
  } catch {
    // The keychain entry can be unreadable after a restore to another phone; sign in again.
    return null;
  }
}

const base64Url = (value: string) => value.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function SessionProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState(() => {
    const stored = readStoredToken();
    setAuthToken(stored);
    return stored;
  });

  const save = useCallback((next: string | null) => {
    setAuthToken(next);
    setToken(next);
    if (next) {
      SecureStore.setItem(TOKEN_KEY, next, { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY });
      void SecureStore.deleteItemAsync(FRESH_BROWSER_KEY);
    } else {
      clearMobileCaches();
      clearPrefetchedBootstrap();
      void SecureStore.deleteItemAsync(TOKEN_KEY);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => save(null));
    return () => setUnauthorizedHandler(null);
  }, [save]);

  const value = useMemo<SessionApi>(
    () => ({
      signedIn: token !== null,
      async sendCode(email) {
        await api('/api/auth/email-otp/send-verification-otp', { method: 'POST', body: { email, type: 'sign-in' } });
      },
      async verifyCode(email, otp) {
        const res = await api<{ token?: string }>('/api/auth/sign-in/email-otp', { method: 'POST', body: { email, otp } });
        if (!res.token) throw new Error('Could not sign in. Try again.');
        save(res.token);
      },
      async signInWith(provider) {
        const verifier = base64Url(Crypto.randomUUID() + Crypto.randomUUID());
        const state = Crypto.randomUUID();
        const challenge = base64Url(
          await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, {
            encoding: Crypto.CryptoEncoding.BASE64,
          }),
        );
        const query = new URLSearchParams({ redirect_uri: REDIRECT_URI, state, code_challenge: challenge, provider });
        const result = await WebBrowser.openAuthSessionAsync(`${API_URL}/v1/auth/desktop/start?${query}`, REDIRECT_URI, {
          // After signing out here, Safari may still be signed in to eevee.work; without a private
          // session that would sign the same account straight back in.
          preferEphemeralSession: SecureStore.getItem(FRESH_BROWSER_KEY) === '1',
        });
        if (result.type !== 'success') return false;
        const params = new URL(result.url).searchParams;
        const code = params.get('code');
        if (!code || params.get('state') !== state) throw new Error('Could not finish signing in. Try again.');
        const res = await api<{ token: string }>('/v1/auth/desktop/exchange', {
          method: 'POST',
          body: { code, codeVerifier: verifier },
        });
        save(res.token);
        return true;
      },
      async signOut() {
        await unregisterPhone();
        // Signing out must work offline; the server session then expires on its own.
        await api('/api/auth/sign-out', { method: 'POST', body: {} }).catch(() => undefined);
        SecureStore.setItem(FRESH_BROWSER_KEY, '1');
        save(null);
      },
    }),
    [token, save],
  );

  return <SessionContext value={value}>{children}</SessionContext>;
}
