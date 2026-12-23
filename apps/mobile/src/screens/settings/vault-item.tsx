import { Stack, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { api, errorMessage } from '@/api/client';
import type { VaultItem, VaultKind } from '@/api/types';
import { Button, Card, Field, FormError, Notice, Page, Row } from '@/components/kit';
import { useVault } from '@/hooks/use-vault';
import { useToast } from '@/providers/toast';
import { confirmDestructive } from '@/utils/prompt';
import { VAULT_GROUPS, VAULT_TEMPLATES } from '@/utils/vault';

/** `id` is a saved item, or `new:<kind>`. */
export function VaultItemScreen({ id }: { id: string }) {
  const newGroup = VAULT_GROUPS.find((g) => id === `new:${g.kind}`);
  if (newGroup) return <VaultForm kind={newGroup.kind} />;
  return <ExistingItem id={id} />;
}

function ExistingItem({ id }: { id: string }) {
  const { items, error, load } = useVault();
  const item = items?.find((i) => i.id === id);
  if (item) return <VaultForm key={item.updatedAt} kind={item.kind} item={item} />;
  return (
    <Page>
      {error ? (
        <Notice title="Could not load this item" detail={error} action={{ title: 'Try again', onPress: () => void load() }} />
      ) : items ? (
        <Notice title="This item is no longer in your vault" />
      ) : (
        <Notice busy />
      )}
    </Page>
  );
}

function VaultForm({ kind, item }: { kind: VaultKind; item?: VaultItem }) {
  const router = useRouter();
  const toast = useToast();
  const group = VAULT_GROUPS.find((g) => g.kind === kind);
  const [title, setTitle] = useState(item?.title ?? '');
  const [url, setUrl] = useState(item?.url ?? '');
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const fields = item?.fields ?? VAULT_TEMPLATES[kind];
  // A saved item keeps whatever is left blank, so only new ones need every field.
  const ready = title.trim() !== '' && (item !== undefined || fields.every((f) => f.optional || values[f.key]));

  const run = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setError('');
    try {
      await action();
      setValues({});
      toast.success(done);
      router.back();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const save = () => {
    const filled = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ''));
    const link = kind === 'login' ? { url: url.trim() || null } : {};
    void run(
      () =>
        item
          ? api(`/v1/vault/${encodeURIComponent(item.id)}`, {
              method: 'PATCH',
              body: { title: title.trim(), ...link, ...(Object.keys(filled).length ? { values: filled } : {}) },
            })
          : api('/v1/vault', { method: 'POST', body: { kind, title: title.trim(), url: null, ...link, values: filled } }),
      'Saved to Vault',
    );
  };

  return (
    <>
      <Stack.Screen options={{ title: item?.title ?? group?.add ?? 'Add item' }} />
      <Page>
        <Card>
          <View style={{ gap: 14, padding: 14 }}>
            <Field label="Title" value={title} onChangeText={setTitle} placeholder={group?.example} autoFocus={!item} />
            {kind === 'login' ? (
              <Field
                label="Website (optional)"
                value={url}
                onChangeText={setUrl}
                placeholder="https://example.com/login"
                keyboardType="url"
                autoCapitalize="none"
                autoCorrect={false}
              />
            ) : null}
            {fields.map((field) => (
              <Field
                key={field.key}
                label={field.optional ? `${field.label} (optional)` : field.label}
                value={values[field.key] ?? ''}
                onChangeText={(text) => setValues((prev) => ({ ...prev, [field.key]: text }))}
                placeholder={item ? 'Unchanged' : ''}
                autoCapitalize="none"
                autoCorrect={false}
                {...(kind === 'note' ? { multiline: true, style: { minHeight: 120 } } : { secret: field.kind === 'secret' })}
              />
            ))}
          </View>
        </Card>
        <FormError message={error} />
        <Button size="lg" variant="primary" title="Save" busy={busy} disabled={!ready} onPress={save} />
        {item ? (
          <Card>
            <Row
              title="Delete from Vault"
              danger
              chevron={false}
              onPress={() =>
                confirmDestructive(`Delete ${item.title}?`, 'This cannot be undone.', 'Delete', () =>
                  void run(() => api(`/v1/vault/${encodeURIComponent(item.id)}`, { method: 'DELETE' }), 'Removed from Vault'),
                )
              }
            />
          </Card>
        ) : null}
      </Page>
    </>
  );
}
