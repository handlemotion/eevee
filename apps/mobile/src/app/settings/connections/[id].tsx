import { useLocalSearchParams } from 'expo-router';
import { ConnectionDetail } from '@/screens/settings/connection-detail';

export default function ConnectionDetailRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <ConnectionDetail id={id} />;
}
