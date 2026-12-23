import Constants from 'expo-constants';
import * as Updates from 'expo-updates';
import { useState } from 'react';
import { api, errorMessage } from '@/api/client';
import type { SessionUser } from '@/api/types';
import { Avatar, Page, Row, Section, SelectRow } from '@/components/kit';
import { useAppearance, type AppearanceChoice } from '@/providers/appearance';
import { useAccount } from '@/providers/eevee';
import { useToast } from '@/providers/toast';
import { pickProfileImage } from '@/utils/pick-images';
import { promptForValue } from '@/utils/prompt';

const THEMES: { value: AppearanceChoice; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

export function General() {
  const toast = useToast();
  const { user, setUser } = useAccount();
  const { choice, setChoice } = useAppearance();
  const updates = Updates.useUpdates();
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  const checkForUpdate = async () => {
    if (checkingUpdate || !Updates.isEnabled) return;
    if (updates.isUpdatePending) {
      await Updates.reloadAsync();
      return;
    }
    setCheckingUpdate(true);
    try {
      const check = await Updates.checkForUpdateAsync();
      if (!check.isAvailable) {
        toast.success('Up to date');
        return;
      }
      await Updates.fetchUpdateAsync();
      await Updates.reloadAsync();
    } catch (err) {
      toast.error('Could not check for updates', errorMessage(err));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const updateValue = updates.isUpdatePending
    ? 'Restart to update'
    : checkingUpdate || updates.isChecking
      ? 'Checking…'
      : updates.isDownloading
        ? 'Downloading…'
        : updates.currentlyRunning.updateId
          ? updates.currentlyRunning.updateId.slice(0, 8)
          : 'Embedded';

  const save = async (patch: Partial<Pick<SessionUser, 'name' | 'email' | 'image'>>) => {
    const res = await api<{ user: SessionUser }>('/v1/auth/profile', { method: 'PATCH', body: patch });
    setUser(res.user);
  };

  const changePhoto = async () => {
    try {
      const image = await pickProfileImage();
      if (image) await save({ image });
    } catch (err) {
      toast.error('Could not change your photo', errorMessage(err));
    }
  };

  const edit = (field: 'name' | 'email') =>
    promptForValue({
      title: field === 'name' ? 'Your name' : 'Your email',
      initial: user?.[field] ?? '',
      ...(field === 'email' ? { keyboardType: 'email-address' as const } : {}),
      onSubmit: (value) => save({ [field]: value }),
    });

  return (
    <Page>
      <Section title="Account">
        <Row title="Photo" trailing={<Avatar user={user} size={32} />} onPress={() => void changePhoto()} />
        <Row title="Name" value={user?.name ?? ''} onPress={() => edit('name')} />
        <Row title="Email" value={user?.email ?? ''} onPress={() => edit('email')} />
      </Section>
      <Section title="Appearance">
        <SelectRow title="Theme" value={choice} options={THEMES} onChange={setChoice} />
      </Section>
      <Section title="About">
        <Row title="Version" value={Constants.expoConfig?.version ?? ''} />
        {Updates.isEnabled ? (
          <Row title="Update" value={updateValue} onPress={() => void checkForUpdate()} />
        ) : null}
      </Section>
    </Page>
  );
}
