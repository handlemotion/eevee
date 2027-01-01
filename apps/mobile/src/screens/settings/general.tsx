import Constants from 'expo-constants';
import * as Updates from 'expo-updates';
import * as WebBrowser from 'expo-web-browser';
import { useState } from 'react';
import { EEVEE_EMAIL_DOMAIN, formatUsdPrice, validateEmailHandle } from '@eevee/shared';
import { api, errorMessage } from '@/api/client';
import type { AccountSettings, SessionUser, UserEmailHandleView } from '@/api/types';
import { Avatar, Button, Page, Row, Section, SelectRow } from '@/components/kit';
import { useAppearance, type AppearanceChoice } from '@/providers/appearance';
import { useAccount } from '@/providers/eevee';
import { useSettings } from '@/providers/settings';
import { useToast } from '@/providers/toast';
import { pickProfileImage } from '@/utils/pick-images';
import { promptForValue } from '@/utils/prompt';
import type { Tone } from '@/utils/tasks';

const THEMES: { value: AppearanceChoice; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

const THINKING: { value: AccountSettings['thinkingLevel']; label: string }[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

export function General() {
  const toast = useToast();
  const { user, setUser } = useAccount();
  const { overview, refresh, update, setPart } = useSettings();
  const { choice, setChoice } = useAppearance();
  const updates = Updates.useUpdates();
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [billingBusy, setBillingBusy] = useState(false);

  const billing = overview?.billing ?? null;
  const isLegacyGrace = Boolean(billing?.legacyGrace);
  const graceDaysLeft = billing?.graceEndsAt
    ? Math.max(1, Math.ceil((billing.graceEndsAt - Date.now()) / (24 * 60 * 60 * 1000)))
    : 14;
  const priceLabel = billing ? `${formatUsdPrice(billing.priceUsdCents)}/mo` : '$29/mo';
  const periodEndLabel = billing?.currentPeriodEnd
    ? new Date(billing.currentPeriodEnd).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : '';
  const planTone: Tone = isLegacyGrace
    ? 'warn'
    : billing?.active
      ? billing.cancelAtPeriodEnd || billing.usagePercent >= 80
        ? 'warn'
        : 'ok'
      : billing?.status === 'past_due'
        ? 'warn'
        : 'idle';
  const planSubtitle = !billing
    ? `${priceLabel} · Hosted chat, voice, and cloud machine`
    : isLegacyGrace
      ? `Migrating from API keys · ${graceDaysLeft}d left`
      : billing.status === 'past_due'
        ? `${priceLabel} · Payment past due`
        : billing.active
          ? billing.cancelAtPeriodEnd
            ? `${priceLabel} · Ends ${periodEndLabel || 'at period end'}`
            : `${priceLabel} · Renews ${periodEndLabel || 'monthly'}`
          : `${priceLabel} · Subscription required`;

  const openBillingFlow = async () => {
    if (billingBusy) return;
    setBillingBusy(true);
    try {
      const manage = !isLegacyGrace && Boolean(billing?.active || billing?.hasCustomer);
      const endpoint = manage ? '/v1/billing/portal' : '/v1/billing/checkout';
      const res = await api<{ url: string }>(endpoint, { method: 'POST', body: {} });
      if (res.url) {
        await WebBrowser.openBrowserAsync(res.url);
        await refresh();
      }
    } catch (err) {
      toast.error('Billing unavailable', errorMessage(err));
    } finally {
      setBillingBusy(false);
    }
  };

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

  const editHandle = () =>
    promptForValue({
      title: 'Eevee email',
      message: `Choose your handle before @${EEVEE_EMAIL_DOMAIN}. Forward or CC this address to send emails straight to Eevee.`,
      initial: overview?.emailHandle?.handle ?? '',
      onSubmit: async (value) => {
        const checked = validateEmailHandle(value);
        if (!checked.ok) {
          throw new Error(checked.message);
        }
        const res = await api<{ emailHandle: UserEmailHandleView }>('/v1/email/handle', {
          method: 'PATCH',
          body: { handle: checked.handle },
        });
        setPart({ emailHandle: res.emailHandle });
        toast.success('Eevee email updated', res.emailHandle.address);
      },
    });

  const canManage = !isLegacyGrace && Boolean(billing?.active || billing?.hasCustomer);

  return (
    <Page>
      <Section
        title="Plan"
        {...(isLegacyGrace
          ? { footer: 'Your saved API keys stay active during migration and are removed automatically once you subscribe.' }
          : {})}
      >
        <Row
          title="Eevee"
          subtitle={planSubtitle}
          tone={planTone}
          toneLabel={
            isLegacyGrace
              ? 'Migrating'
              : billing?.active
                ? 'Active'
                : billing?.status === 'past_due'
                  ? 'Past due'
                  : 'Inactive'
          }
          trailing={
            <Button
              title={canManage ? 'Manage' : isLegacyGrace ? 'Switch' : 'Subscribe'}
              {...(canManage ? {} : { variant: 'primary' as const })}
              busy={billingBusy}
              onPress={() => void openBillingFlow()}
            />
          }
        />
        {billing?.active ? (
          <Row
            title={isLegacyGrace ? 'Migration allowance' : 'Monthly allowance'}
            subtitle={
              periodEndLabel
                ? `${isLegacyGrace ? 'Ends' : 'Resets'} ${periodEndLabel}`
                : isLegacyGrace
                  ? 'Migration period'
                  : 'Resets monthly'
            }
            value={`${billing.usagePercent}% used`}
          />
        ) : null}
        {billing?.active && !billing.machine?.provisioned ? (
          <Row
            title="Eevee's Machine"
            subtitle="Dedicated cloud machine · Included"
            tone="idle"
            toneLabel="Included"
          />
        ) : null}
      </Section>
      <Section title="Account">
        <Row title="Photo" trailing={<Avatar user={user} size={32} />} onPress={() => void changePhoto()} />
        <Row title="Name" value={user?.name ?? ''} onPress={() => edit('name')} />
        <Row title="Email" value={user?.email ?? ''} onPress={() => edit('email')} />
        <Row
          title="Eevee email"
          value={overview?.emailHandle?.address ?? ''}
          onPress={editHandle}
        />
      </Section>
      <Section title="Preferences">
        <SelectRow title="Theme" value={choice} options={THEMES} onChange={setChoice} />
        <SelectRow
          title="Thinking depth"
          value={overview?.settings.thinkingLevel ?? 'low'}
          options={THINKING}
          onChange={(thinkingLevel) => void update({ thinkingLevel })}
        />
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
