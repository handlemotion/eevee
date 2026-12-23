import * as Notifications from 'expo-notifications';
import { useEffect, useEffectEvent } from 'react';
import { registerPhone } from '@/utils/push';

// The chat already shows a new message while the app is open, so it only makes its sound.
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldPlaySound: true,
    shouldSetBadge: false,
    shouldShowBanner: false,
    shouldShowList: false,
  }),
});

/** Asks to notify once signed in, and calls `onOpen` when the person taps a notification. */
export function useNotifications(onOpen: () => void) {
  const open = useEffectEvent(onOpen);
  useEffect(() => {
    void registerPhone();
    const token = Notifications.addPushTokenListener(() => void registerPhone());
    const tap = Notifications.addNotificationResponseReceivedListener(() => open());
    return () => {
      token.remove();
      tap.remove();
    };
  }, []);
}
