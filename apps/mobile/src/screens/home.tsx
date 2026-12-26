import { useRouter } from 'expo-router';
import { Keyboard } from 'react-native';
import { KeyboardController } from 'react-native-keyboard-controller';
import { useNotifications } from '@/hooks/use-notifications';
import { closePhotoTray } from '@/utils/pick-images';
import { Chat } from './chat';

/** The chat; tapping the avatar opens Settings in a native sheet drawer (no side-swipe page switching). */
export function Home() {
  const router = useRouter();

  useNotifications(() => {
    if (router.canDismiss()) router.dismissAll();
  });

  const openSettings = () => {
    Keyboard.dismiss();
    void KeyboardController.dismiss();
    closePhotoTray();
    router.navigate('/settings');
  };

  return <Chat onOpenSettings={openSettings} />;
}
