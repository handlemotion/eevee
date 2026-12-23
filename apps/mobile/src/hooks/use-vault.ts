import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { api, errorMessage } from '@/api/client';
import type { VaultItem } from '@/api/types';

/** The saved items, without their values: the server never sends those back. */
export function useVault() {
  const [items, setItems] = useState<VaultItem[] | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api<{ items: VaultItem[] }>('/v1/vault');
      setItems(res.items);
      setError('');
    } catch (err) {
      setError(errorMessage(err, 'Could not load your vault.'));
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  return { items, error, load };
}
