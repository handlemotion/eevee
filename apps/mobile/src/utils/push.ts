import * as Notifications from 'expo-notifications';
import { api } from '@/api/client';

let registered: string | null = null;

/** Quiet on failure: without permission or a connection the app works the same, just silently. */
export async function registerPhone(): Promise<void> {
  try {
    const { granted } = await Notifications.requestPermissionsAsync();
    if (!granted) return;
    const token = String((await Notifications.getDevicePushTokenAsync()).data);
    if (token === registered) return;
    await api('/v1/push/devices', { method: 'POST', body: { token, environment: __DEV__ ? 'sandbox' : 'production' } });
    registered = token;
  } catch {
    // Tried again the next time the app opens.
  }
}

/** Call while still signed in, so the next person on this phone does not get these messages. */
export async function unregisterPhone(): Promise<void> {
  if (!registered) return;
  await api(`/v1/push/devices/${registered}`, { method: 'DELETE' }).catch(() => undefined);
  registered = null;
}
