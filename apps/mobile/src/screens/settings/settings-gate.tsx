import { useFocusEffect } from 'expo-router';
import { useCallback, type ReactNode } from 'react';
import type { SettingsOverview } from '@/api/types';
import { Notice, Page } from '@/components/kit';
import { useSettings } from '@/providers/settings';

/** Loads the account's settings before a page that needs them, and refreshes them each time it opens. */
export function SettingsGate({ children }: { children: (overview: SettingsOverview) => ReactNode }) {
  const { overview, error, refresh } = useSettings();
  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );
  return (
    <Page onRefresh={refresh}>
      {overview ? (
        children(overview)
      ) : error ? (
        <Notice title="Could not load settings" detail={error} action={{ title: 'Try again', onPress: () => void refresh() }} />
      ) : (
        <Notice busy />
      )}
    </Page>
  );
}
