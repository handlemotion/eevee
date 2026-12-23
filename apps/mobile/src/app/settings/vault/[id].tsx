import { useLocalSearchParams } from 'expo-router';
import { VaultItemScreen } from '@/screens/settings/vault-item';

export default function VaultItemScreenRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <VaultItemScreen id={id} />;
}
