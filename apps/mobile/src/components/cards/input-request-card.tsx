import { useState } from 'react';
import { View, type TextInputProps } from 'react-native';
import { canSaveInputToVault, isPaymentUnconfirmed, MESSAGE_BUBBLE, resolvePaymentStatus } from '@eevee/shared';
import { api, errorMessage } from '@/api/client';
import type { InputRequestView } from '@/api/types';
import { CardIcon, CheckIcon, ChevronRightIcon, ExternalLinkIcon, KeyIcon } from '@/components/icons';
import { Button, Favicon, Field, IconBadge, Toggle, Txt } from '@/components/kit';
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

function statusText(request: InputRequestView): {
  subtitle: string;
  pill?: string;
  tone?: 'neutral' | 'ok' | 'warn' | 'err';
} {
  const payment = request.payment;
  if (payment) {
    const paymentStatus = resolvePaymentStatus(request.status, payment);
    const approvedLabel = payment.approvedCardTitle
      ? `${payment.approvedCardTitle}${payment.approvedCardLast4 ? ` ${payment.approvedCardLast4}` : ''}`
      : null;
    const displayAmount = payment.finalAmount || payment.amount;
    if (request.status === 'dismissed') {
      return { subtitle: `${payment.amount} · Dismissed`, pill: 'Dismissed', tone: 'neutral' };
    }
    if (request.status === 'expired') {
      return { subtitle: `${payment.amount} · Expired`, pill: 'Expired', tone: 'neutral' };
    }
    if (request.status === 'provided') {
      if (isPaymentUnconfirmed(payment)) {
        return { subtitle: `${payment.amount} · Could not confirm the charge`, pill: 'Unconfirmed', tone: 'neutral' };
      }
      if (paymentStatus === 'approved') {
        return {
          subtitle: approvedLabel ? `${payment.amount} · ${approvedLabel}` : `${payment.amount} · Submitting…`,
          pill: 'Paying…',
          tone: 'neutral',
        };
      }
      if (paymentStatus === 'awaiting_bank') {
        return {
          subtitle: `${payment.amount} · Waiting for ${payment.bankName || 'bank'} approval`,
          pill: payment.bankName ? `Approve in ${payment.bankName}` : 'Approve in bank app',
          tone: 'warn',
        };
      }
      if (paymentStatus === 'failed') {
        return {
          subtitle: `${payment.amount} · ${payment.failureReason || 'Payment declined'}`,
          pill: 'Failed',
          tone: 'err',
        };
      }
      return {
        subtitle: approvedLabel
          ? `${displayAmount} · ${approvedLabel}${payment.receiptNumber ? ` · #${payment.receiptNumber}` : ''}`
          : `${displayAmount}${payment.receiptNumber ? ` · #${payment.receiptNumber}` : ' · Paid'}`,
        pill: 'Paid',
        tone: 'ok',
      };
    }
    return { subtitle: payment.description?.trim() || 'Approve payment' };
  }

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

/** Asks for something private or payment approval. Values stay sealed and never enter chat. */
export function InputRequestCard({ request }: { request: InputRequestView }) {
  const { colors, scheme } = useTheme();
  const toast = useToast();
  const { inputResolved } = useAccount();
  const payment = request.payment ?? null;
  const availableCards = payment?.availableCards ?? [];
  const isSavedCardPayment = Boolean(payment && availableCards.length > 0);
  const [selectedCard, setSelectedCard] = useState(payment?.cardName || availableCards[0]?.name || '');
  const [pickerOpen, setPickerOpen] = useState(false);
  const keepable = !isSavedCardPayment && canSaveInputToVault(request.fields);
  const [values, setValues] = useState<Record<string, string>>({});
  const [save, setSave] = useState(keepable);
  const [busy, setBusy] = useState(false);

  const allOptional = request.fields.every((f) => f.optional);
  const ready = isSavedCardPayment
    ? Boolean(selectedCard)
    : request.fields.every((f) => f.optional || values[f.name]) && (!allOptional || Object.values(values).some(Boolean));
  const link = request.link?.url.startsWith('https://') ? request.link : null;
  const serviceUrl = request.link?.url ?? request.fields.find((f) => f.url)?.url;
  const { subtitle, pill, tone } = statusText(request);
  const paymentStatus = payment ? resolvePaymentStatus(request.status, payment) : null;
  const canRetryPayment = Boolean(
    payment && isSavedCardPayment && request.status === 'provided' && paymentStatus === 'failed',
  );
  const showPaymentForm = request.status === 'pending' || canRetryPayment;

  const submit = async (body: Record<string, unknown>) => {
    setBusy(true);
    try {
      const res = await api<InputResult>(`/v1/inputs/${encodeURIComponent(request.id)}`, { method: 'POST', body });
      setValues({});
      if (res.saveError) toast.error('Could not save to Vault', res.saveError);
      else if (res.saved) toast.success(`Saved ${request.title} to Vault`);
      else if (isSavedCardPayment && body.approvePayment) toast.success(`Approved ${payment!.amount} at ${payment!.merchant}`);
      inputResolved(res);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const provide = () => {
    if (!ready || busy) return;
    if (isSavedCardPayment) {
      void submit({ approvePayment: true, cardName: selectedCard });
      return;
    }
    const filled = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ''));
    void submit({ values: filled, ...(keepable && save ? { saveToVault: true } : {}) });
  };

  if (payment) {
    const activeCard = availableCards.find((c) => c.name === selectedCard) ?? availableCards[0] ?? null;
    const lineItems = payment.items ?? [];
    const primaryItems = lineItems.filter((item) => !item.muted);
    const mutedItems = lineItems.filter((item) => item.muted);
    const ctaLabel = canRetryPayment
      ? `Retry ${payment.amount}`
      : `${payment.ctaVerb?.trim() || 'Pay'} ${payment.amount}`;

    return (
      <ChatCard
        badge={
          payment.merchantUrl ? (
            <Favicon url={payment.merchantUrl} name={payment.merchant} size={34} />
          ) : (
            <IconBadge>
              <CardIcon size={20} color={colors.muted} />
            </IconBadge>
          )
        }
        title={payment.merchant}
        subtitle={subtitle}
        trailing={
          pill ? (
            <StatusPill label={pill} tone={tone ?? 'neutral'} />
          ) : payment.metaLabel || payment.metaSublabel ? (
            <View style={{ alignItems: 'flex-end' }}>
              {payment.metaLabel ? (
                <Txt size={13} weight="medium">
                  {payment.metaLabel}
                </Txt>
              ) : null}
              {payment.metaSublabel ? (
                <Txt size={12} color="muted">
                  {payment.metaSublabel}
                </Txt>
              ) : null}
            </View>
          ) : null
        }
      >
        {showPaymentForm ? (
          <>
            {request.status === 'pending' && (lineItems.length > 0 || payment.amount) ? (
              <View style={{ gap: 10, paddingTop: 4, paddingBottom: 6 }}>
                {(primaryItems.length > 0
                  ? primaryItems
                  : [{ label: payment.description?.trim() || 'Total', value: payment.amount }]
                ).map((item, idx) => (
                  <View
                    key={`${item.label}-${idx}`}
                    style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}
                  >
                    <Txt size={15} style={{ flex: 1 }} numberOfLines={1}>
                      {item.label}
                    </Txt>
                    <Txt size={15} weight="medium">
                      {item.value}
                    </Txt>
                  </View>
                ))}
                {mutedItems.length > 0 ? (
                  <View
                    style={{
                      borderTopWidth: 1,
                      borderTopColor: colors.rowDivider,
                      paddingTop: 10,
                      marginTop: 2,
                      gap: 8,
                    }}
                  >
                    {mutedItems.map((item, idx) => (
                      <View
                        key={`muted-${item.label}-${idx}`}
                        style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}
                      >
                        <Txt size={15} color="muted" style={{ flex: 1 }} numberOfLines={1}>
                          {item.label}
                        </Txt>
                        <Txt size={15} weight="medium">
                          {item.value}
                        </Txt>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}

            {!isSavedCardPayment ? (
              <>
                {request.fields.map((field) => (
                  <Field
                    key={field.name}
                    label={field.optional && !allOptional ? `${field.label} (optional)` : field.label}
                    placeholder={field.description ?? ''}
                    value={values[field.name] ?? ''}
                    onChangeText={(text) => {
                      setValues((prev) => ({ ...prev, [field.name]: text }));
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
              </>
            ) : null}

            {isSavedCardPayment && pickerOpen && availableCards.length > 1 ? (
              <View
                style={{
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: colors.cardBorder,
                  padding: 4,
                  gap: 2,
                }}
              >
                {availableCards.map((card) => {
                  const active = selectedCard === card.name;
                  return (
                    <PressableScale
                      key={card.id || card.name}
                      disabled={busy}
                      onPress={() => {
                        setSelectedCard(card.name);
                        setPickerOpen(false);
                      }}
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        paddingHorizontal: 10,
                        paddingVertical: 8,
                        borderRadius: 8,
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
                        <CardIcon size={15} color={colors.muted} />
                        <Txt size={13.5} weight="medium" numberOfLines={1}>
                          {card.last4 ? `${card.title} ${card.last4}` : card.title}
                        </Txt>
                      </View>
                      {active ? <CheckIcon size={15} color={colors.ink} /> : null}
                    </PressableScale>
                  );
                })}
              </View>
            ) : null}

            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                borderTopWidth: 1,
                borderTopColor: colors.rowDivider,
                backgroundColor: scheme === 'light' ? '#fafafa' : 'rgba(255,255,255,0.025)',
                marginHorizontal: -16,
                marginBottom: -14,
                paddingLeft: 16,
                paddingRight: 12,
                paddingVertical: 12,
                borderBottomLeftRadius: MESSAGE_BUBBLE.borderRadius - 1,
                borderBottomRightRadius: MESSAGE_BUBBLE.borderRadius - 1,
              }}
            >
              {isSavedCardPayment && activeCard ? (
                <PressableScale
                  disabled={busy || availableCards.length <= 1}
                  onPress={() => setPickerOpen((open) => !open)}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}
                >
                  <CardIcon size={16} color={colors.ink} />
                  <Txt size={13.5} weight="medium" numberOfLines={1} style={{ flexShrink: 1 }}>
                    {activeCard.title}
                  </Txt>
                  {activeCard.last4 ? (
                    <Txt size={13} color="muted">
                      {activeCard.last4}
                    </Txt>
                  ) : null}
                  {availableCards.length > 1 ? <ChevronRightIcon size={14} color={colors.muted} /> : null}
                </PressableScale>
              ) : (
                <View style={{ flex: 1 }} />
              )}

              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <Button
                  title={busy ? 'Approving…' : ctaLabel}
                  variant="primary"
                  disabled={busy || !ready}
                  onPress={provide}
                />
              </View>
            </View>
          </>
        ) : null}
      </ChatCard>
    );
  }

  return (
    <ChatCard
      badge={
        serviceUrl ? (
          <Favicon url={serviceUrl} name={request.title} size={34} />
        ) : (
          <IconBadge>
            <KeyIcon size={20} color={colors.muted} />
          </IconBadge>
        )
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
          <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
            <Button title="Dismiss" disabled={busy} onPress={() => void submit({ dismiss: true })} />
            <Button title={busy ? 'Saving…' : 'Continue'} variant="primary" disabled={busy || !ready} onPress={provide} />
          </View>
        </>
      ) : null}
    </ChatCard>
  );
}
