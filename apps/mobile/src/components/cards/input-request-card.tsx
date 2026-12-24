import { useState } from 'react';
import { View, type TextInputProps } from 'react-native';
import { canSaveInputToVault, describePaymentCard, MESSAGE_BUBBLE, resolvePaymentStatus } from '@eevee/shared';
import { api, errorMessage } from '@/api/client';
import type { InputRequestView } from '@/api/types';
import { CardIcon, CheckIcon, ChevronGrabberIcon, ExternalLinkIcon, KeyIcon } from '@/components/icons';
import { Button, Favicon, Field, IconBadge, Toggle, Txt } from '@/components/kit';
import { PressableScale } from '@/components/pressable-scale';
import { openLink } from '@/components/rich-text';
import { useAccount } from '@/providers/eevee';
import { useToast } from '@/providers/toast';
import { useTheme } from '@/theme';
import { hostOf } from '@/utils/format';
import { CHAT_CARD_PADDING, ChatCard, StatusPill } from './chat-card';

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
  const { subtitle, pill } = statusText(request);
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
    const view = describePaymentCard(request.status, payment);
    // The invoice's footer holds the outcome where the Pay button was, so the card keeps its size.
    const statusInFooter = view.showInvoice && !showPaymentForm;
    const statusPill = view.status ? <StatusPill {...view.status} /> : null;
    const ctaLabel = canRetryPayment
      ? `Retry ${payment.amount}`
      : `${payment.ctaVerb?.trim() || 'Pay'} ${payment.amount}`;

    return (
      <ChatCard
        badge={
          payment.merchantUrl ? (
            <Favicon
              url={payment.merchantUrl}
              name={payment.merchant}
              size={36}
              fallback={
                <IconBadge>
                  <CardIcon size={20} color={colors.muted} />
                </IconBadge>
              }
            />
          ) : (
            <IconBadge>
              <CardIcon size={20} color={colors.muted} />
            </IconBadge>
          )
        }
        title={payment.merchant}
        subtitle={view.subtitle}
        trailing={
          statusPill && !statusInFooter ? (
            statusPill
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
        {view.showInvoice ? (
          <>
            <View style={{ gap: 14, paddingTop: 4 }}>
              {view.rows.map((item, idx) => (
                <View
                  key={`${item.label}-${idx}`}
                  style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}
                >
                  <Txt size={15} style={{ flexShrink: 0, maxWidth: '55%' }} numberOfLines={1}>
                    {item.label}
                  </Txt>
                  <Txt size={15} weight="medium" numberOfLines={1} style={{ flex: 1, textAlign: 'right' }}>
                    {item.value}
                  </Txt>
                </View>
              ))}
              {view.mutedRows.length > 0 ? (
                <View
                  style={{
                    borderTopWidth: 1,
                    borderTopColor: colors.rowDivider,
                    paddingTop: 10,
                    marginTop: 2,
                    gap: 8,
                  }}
                >
                  {view.mutedRows.map((item, idx) => (
                    <View
                      key={`muted-${item.label}-${idx}`}
                      style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}
                    >
                      <Txt size={15} color="muted" style={{ flexShrink: 0, maxWidth: '55%' }} numberOfLines={1}>
                        {item.label}
                      </Txt>
                      <Txt size={15} weight="medium" numberOfLines={1} style={{ flex: 1, textAlign: 'right' }}>
                        {item.value}
                      </Txt>
                    </View>
                  ))}
                </View>
              ) : null}
            </View>

            {showPaymentForm && !isSavedCardPayment ? (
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

            {showPaymentForm && isSavedCardPayment && pickerOpen && availableCards.length > 1 ? (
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
                marginHorizontal: -CHAT_CARD_PADDING,
                marginBottom: -CHAT_CARD_PADDING,
                paddingLeft: CHAT_CARD_PADDING,
                paddingRight: 12,
                paddingVertical: 12,
                borderBottomLeftRadius: MESSAGE_BUBBLE.borderRadius - 1,
                borderBottomRightRadius: MESSAGE_BUBBLE.borderRadius - 1,
              }}
            >
              {statusInFooter ? (
                <View style={{ flex: 1, minWidth: 0, height: 34, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  {view.chargedCard ? (
                    <>
                      <CardIcon size={16} color={colors.ink} />
                      <Txt size={13.5} weight="medium" numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1 }}>
                        {view.chargedCard}
                      </Txt>
                    </>
                  ) : null}
                </View>
              ) : isSavedCardPayment && activeCard ? (
                <PressableScale
                  disabled={busy || availableCards.length <= 1}
                  onPress={() => setPickerOpen((open) => !open)}
                  containerStyle={{ flex: 1, minWidth: 0 }}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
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
                  {availableCards.length > 1 ? <ChevronGrabberIcon size={14} color={colors.muted} /> : null}
                </PressableScale>
              ) : (
                <View style={{ flex: 1 }} />
              )}

              {statusInFooter ? (
                statusPill
              ) : (
                <Button
                  title={busy ? 'Approving…' : ctaLabel}
                  variant="primary"
                  disabled={busy || !ready}
                  onPress={provide}
                />
              )}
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
          <Favicon
            url={serviceUrl}
            name={request.title}
            size={36}
            fallback={
              <IconBadge>
                <KeyIcon size={20} color={colors.muted} />
              </IconBadge>
            }
          />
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
