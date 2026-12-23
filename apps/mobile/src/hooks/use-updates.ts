import * as Updates from 'expo-updates';
import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';

const MIN_CHECK_INTERVAL_MS = 60_000;

/**
 * Checks for and downloads over-the-air updates when the app returns to the foreground.
 * Does not reload mid-session; the downloaded update applies on the next launch or when
 * tapped in Settings → General → About → Update.
 */
export function useUpdates() {
  const lastCheck = useRef(0);
  const inFlight = useRef(false);

  useEffect(() => {
    if (__DEV__ || !Updates.isEnabled) return;

    const check = async () => {
      const now = Date.now();
      if (inFlight.current || now - lastCheck.current < MIN_CHECK_INTERVAL_MS) return;
      inFlight.current = true;
      lastCheck.current = now;
      try {
        const res = await Updates.checkForUpdateAsync();
        if (res.isAvailable) await Updates.fetchUpdateAsync();
      } catch {
        // Offline or transient EAS error; try again on a later foreground.
      } finally {
        inFlight.current = false;
      }
    };

    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void check();
    });
    return () => sub.remove();
  }, []);
}
