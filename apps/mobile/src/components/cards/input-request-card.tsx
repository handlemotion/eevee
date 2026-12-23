import { useState } from 'react';
import { View, type TextInputProps } from 'react-native';
import { api, errorMessage } from '@/api/client';
import type { InputRequestView } from '@/api/types';
import { ExternalLinkIcon, KeyIcon } from '@/components/icons';
import { Button, Favicon, Field, FormError, IconBadge, Toggle, Txt } from '@/components/kit';
import { PressableScale } from '@/components/pressable-scale';
import { openLink } from '@/components/rich-text';
import { useAccount } from '@/providers/eevee';
import { useToast } from '@/providers/toast';
import { useTheme } from '@/theme';
import { hostOf } from '@/utils/format';
import { ChatCard, StatusPill } from './chat-card';

interface InputResult {
  request: InputRequestView;
  status: 'provided' | 'dismissed';
  names: string[];
  saved?: string;
  saveError?: string;
  resumed?: boolean;
}

const KEYBOARD: Record<InputRequestView['fields'][number]['kind'], TextInputProps> = {
  text: {},
  email: { keyboardType: 'email-address', textContentType: 'username', autoComplete: 'email' },
  secret: { textContentType: 'password', autoComplete: 'current-password' },
  otp: { keyboardType: 'number-pad', textContentType: 'oneTimeCode', autoComplete: 'one-time-code' },
};

function statusText(request: InputRequestView): { subtitle: string; pill?: string } {
  switch (request.status) {
    case 'provided':
      return request.savedVaultName
        ? { subtitle: 'Saved to Vault · Never shown in chat', pill: 'Saved' }
        : { subtitle: 'Provided · Never shown in chat', pill: 'Provided' };
    case 'dismissed':
      return { subtitle: 'Not provided', pill: 'Dismissed' };
    case 'expired':
      return { subtitle: 'Ask Eevee again to retry', pill: 'Expired' };
    default:
      return { subtitle: request.description?.trim() || 'Encrypted · Eevee never sees this' };
  }
}

/** Asks for something private. Values go straight to the server and are never part of the chat. */
export function InputRequestCard({ request }: { request: InputRequestView }) {
  const { colors } = useTheme();
  const toast = useToast();
  const { inputResolved } = useAccount();
  const keepable = request.fields.some((f) => f.kind !== 'otp');
  const [values, setValues] = useState<Record<string, string>>({});
  const [save, setSave] = useState(keepable);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const allOptional = request.fields.every((f) => f.optional);
  const ready =
    request.fields.every((f) => f.optional || values[f.name]) && (!allOptional || Object.values(values).some(Boolean));
  const link = request.link?.url.startsWith('https://') ? request.link : null;
  const serviceUrl = request.link?.url ?? request.fields.find((f) => f.url)?.url;
  const { subtitle, pill } = statusText(request);

  const submit = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError('');
    try {
      const res = await api<InputResult>(`/v1/inputs/${encodeURIComponent(request.id)}`, { method: 'POST', body });
      setValues({});
      if (res.saveError) toast.error('Could not save to Vault', res.saveError);
      else if (res.saved) toast.success(`Saved ${request.title} to Vault`);
      inputResolved(res);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const provide = () => {
    if (!ready || busy) return;
    const filled = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ''));
    void submit({ values: filled, ...(keepable && save ? { saveToVault: true } : {}) });
  };

  return (
    <ChatCard
      badge={
        <IconBadge>
          {serviceUrl ? <Favicon url={serviceUrl} name={request.title} /> : <KeyIcon size={17} color={colors.muted} />}
        </IconBadge>
      }
      title={request.title}
      subtitle={subtitle}
      trailing={
        pill ? (
          <StatusPill label={pill} />
        ) : link ? (
          <PressableScale onPress={() => openLink(link.url)} hitSlop={10} accessibilityLabel={link.label || hostOf(link.url)}>
            <ExternalLinkIcon size={20} color={colors.muted} />
          </PressableScale>
        ) : null
      }
    >
      {request.status === 'pending' ? (
        <>
          {request.fields.map((field) => (
            <Field
              key={field.name}
              label={field.optional && !allOptional ? `${field.label} (optional)` : field.label}
              placeholder={field.description ?? ''}
              value={values[field.name] ?? ''}
              onChangeText={(text) => {
                setValues((prev) => ({ ...prev, [field.name]: text }));
                setError('');
              }}
              editable={!busy}
              secret={field.kind === 'secret'}
              mono={field.kind === 'otp'}
              autoCapitalize="none"
              autoCorrect={false}
              onSubmitEditing={provide}
              {...KEYBOARD[field.kind]}
            />
          ))}
          {keepable ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
              <Txt size={14}>Save to Vault</Txt>
              <Toggle label="Save to Vault for future tasks" value={save} onChange={setSave} disabled={busy} />
            </View>
          ) : null}
          <FormError message={error} />
          <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
            <Button title="Dismiss" disabled={busy} onPress={() => void submit({ dismiss: true })} />
            <Button title={busy ? 'Saving…' : 'Continue'} variant="primary" disabled={busy || !ready} onPress={provide} />
          </View>
        </>
      ) : null}
    </ChatCard>
  );
}
