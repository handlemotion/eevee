import { createContext, use, useCallback, useMemo, useState, type ReactNode } from 'react';
import { api, errorMessage } from '@/api/client';
import type { AccountSettings, SettingsOverview } from '@/api/types';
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
  const [overview, setOverview] = useState<SettingsOverview | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setOverview(await api<SettingsOverview>('/v1/settings/overview'));
      setError(null);
    } catch (err) {
      setError(errorMessage(err, 'Could not load settings.'));
    }
  }, []);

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
