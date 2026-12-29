import { createContext, use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { api, errorMessage, getAuthToken } from '@/api/client';
import type { AccountSettings, SettingsOverview } from '@/api/types';
import { loadSettingsCache, saveSettingsCache } from '@/utils/bootstrap-cache';
import { useToast } from './toast';

interface SettingsApi {
  overview: SettingsOverview | null;
  error: string | null;
  refresh(): Promise<void>;
  /** Saves right away; puts the old value back if the server refuses. */
  update(patch: Partial<AccountSettings>): Promise<void>;
  /** Replaces part of the overview after a page changed it on the server. */
  setPart(patch: Partial<SettingsOverview>): void;
}

const SettingsContext = createContext<SettingsApi | null>(null);

export function useSettings(): SettingsApi {
  const value = use(SettingsContext);
  if (!value) throw new Error('useSettings needs SettingsProvider');
  return value;
}

export function SettingsProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const [overview, setOverview] = useState<SettingsOverview | null>(() => loadSettingsCache(getAuthToken()));
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);

  const refresh = useCallback(async () => {
    if (inFlightRef.current) return inFlightRef.current;
    const run = (async () => {
      try {
        const token = getAuthToken();
        const next = await api<SettingsOverview>('/v1/settings/overview');
        setOverview(next);
        setError(null);
        setTimeout(() => saveSettingsCache(token, next), 0);
      } catch (err) {
        setError(errorMessage(err, 'Could not load settings.'));
      } finally {
        inFlightRef.current = null;
      }
    })();
    inFlightRef.current = run;
    return run;
  }, []);

  // Quietly warm settings after chat settles so opening Settings is instant with no spinner.
  useEffect(() => {
    const timer = setTimeout(() => {
      if (AppState.currentState === 'active') void refresh();
    }, 650);
    return () => clearTimeout(timer);
  }, [refresh]);

  const setPart = useCallback((patch: Partial<SettingsOverview>) => {
    setOverview((prev) => (prev ? { ...prev, ...patch } : prev));
  }, []);

  const update = useCallback(
    async (patch: Partial<AccountSettings>) => {
      const before = overview?.settings;
      if (!before) return;
      setPart({ settings: { ...before, ...patch } });
      try {
        await api('/v1/settings', { method: 'PATCH', body: patch });
      } catch (err) {
        const undo = Object.fromEntries(Object.keys(patch).map((k) => [k, before[k as keyof AccountSettings]]));
        setOverview((prev) => (prev ? { ...prev, settings: { ...prev.settings, ...undo } } : prev));
        toast.error('Could not save that setting', errorMessage(err));
      }
    },
    [overview?.settings, setPart, toast],
  );

  const value = useMemo(
    () => ({ overview, error, refresh, update, setPart }),
    [overview, error, refresh, update, setPart],
  );
  return <SettingsContext value={value}>{children}</SettingsContext>;
}
