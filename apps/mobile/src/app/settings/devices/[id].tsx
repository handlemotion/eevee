import { useLocalSearchParams } from 'expo-router';
import { DeviceDetail } from '@/screens/settings/device-detail';

export default function DeviceDetailRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <DeviceDetail id={id} />;
}
