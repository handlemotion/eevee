/**
 * Inline Secure Input Request card matching Eevee's chat card surface
 * and SettingsKit form cleanliness.
 *
 * Pending: unified card with header + optional service link, clean SettingsKit inputs,
 * and a single footer row pairing the Save to Vault toggle with pill actions.
 * Answered/dismissed/expired: smoothly collapses into a compact single-row card with a status pill.
 * Raw values are cleared immediately after submit and never enter chat history.
 */

import { useId, useState } from 'react';
import { Select } from '@base-ui/react/select';
import {
  canSaveInputToVault,
  isPaymentUnconfirmed,
  resolvePaymentStatus,
  type InputField,
  type InputRequestView,
} from '@eevee/shared';
import { api } from '../api.js';
import {
  CheckIcon,
  ChevronGrabberVerticalIcon,
  CreditCardIcon,
  ExternalLinkIcon,
  EyeOpenIcon,
  EyeSlashIcon,
  KeyIcon,
  VaultIcon,
} from '../icons.js';
import {
  Button,
  RowDivider,
  ServiceFavicon,
  TextInput,
  ToggleSwitch,
} from './SettingsKit.js';
import { CardIllustration } from './VaultSection.js';
import { CHAT_CARD_SURFACE_CLASS, CHAT_CARD_WIDTH_CLASS, SmoothHeight } from './SmoothHeight.js';
import { notify } from './Toast.js';

function hostOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' ? u.hostname.replace(/^www\./, '') : null;
  } catch {
    return null;
  }
}

const autoCompleteFor = (f: InputField): string =>
  f.kind === 'otp'
    ? 'one-time-code'
    : f.kind === 'email'
      ? 'username'
      : f.kind === 'secret'
        ? 'current-password'
        : 'off';

export interface InputRequestCardProps {
  request: InputRequestView;
  onResolved?: (result: {
    request: InputRequestView;
    status: 'provided' | 'dismissed';
    names: string[];
    resumed?: boolean;
  }) => void;
  onOpenExternal?: (url: string) => void;
}

export function InputRequestCard({ request, onResolved, onOpenExternal }: InputRequestCardProps) {
  const vaultSwitchId = useId();
  const payment = request.payment ?? null;
  const availableCards = payment?.availableCards ?? [];
  const isSavedCardPayment = Boolean(payment && availableCards.length > 0);
  const [selectedCard, setSelectedCard] = useState<string>(
    payment?.cardName || availableCards[0]?.name || '',
  );
  const [values, setValues] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const keepable = !isSavedCardPayment && canSaveInputToVault(request.fields);
  const [saveToVault, setSaveToVault] = useState(keepable);

  const isPending = request.status === 'pending';
  const paymentStatus = payment ? resolvePaymentStatus(request.status, payment) : null;
  const isUnconfirmed = request.status === 'provided' && isPaymentUnconfirmed(payment);
  const canRetryPayment = Boolean(
    payment && isSavedCardPayment && request.status === 'provided' && paymentStatus === 'failed',
  );
  const showPaymentForm = isPending || canRetryPayment;
  const anyFilled = Object.values(values).some((v) => v !== '');
  const allOptional = !request.fields.some((f) => !f.optional);
  const ready = isSavedCardPayment
    ? Boolean(selectedCard)
    : request.fields.every((f) => f.optional || (values[f.name] ?? '') !== '') &&
      (anyFilled || !allOptional);

  const linkHost = request.link ? hostOf(request.link.url) : null;
  const serviceUrl = request.link?.url ?? request.fields.find((f) => f.url)?.url ?? null;

  const openUrl = (url: string) => {
    if (onOpenExternal) onOpenExternal(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!ready || pending || (!isPending && !canRetryPayment)) return;
    setPending(true);
    try {
      const bodyPayload = isSavedCardPayment
        ? { approvePayment: true, cardName: selectedCard }
        : {
            values: Object.fromEntries(Object.entries(values).filter(([, v]) => v !== '')),
            ...(keepable && saveToVault ? { saveToVault: true } : {}),
          };
      const res = await api<{
        request: InputRequestView;
        status: 'provided' | 'dismissed';
        names: string[];
        saved?: string;
        saveError?: string;
        resumed?: boolean;
      }>(`/v1/inputs/${encodeURIComponent(request.id)}`, {
        method: 'POST',
        body: JSON.stringify(bodyPayload),
      });
      // Immediately scrub raw values from local component state.
      setValues({});
      if (res.saveError) {
        notify.error(res.saveError);
      } else if (res.saved) {
        notify.success(`Saved ${request.title} to Vault`);
      } else if (isSavedCardPayment) {
        notify.success(`Approved ${payment!.amount} at ${payment!.merchant}`);
      }
      onResolved?.(res);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : 'Could not complete request.');
    } finally {
      setPending(false);
    }
  };

  const handleDismiss = async () => {
    if (pending || !isPending) return;
    setPending(true);
    try {
      const res = await api<{
        request: InputRequestView;
        status: 'provided' | 'dismissed';
        names: string[];
        resumed?: boolean;
      }>(`/v1/inputs/${encodeURIComponent(request.id)}`, {
        method: 'POST',
        body: JSON.stringify({ dismiss: true }),
      });
      setValues({});
      onResolved?.(res);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : 'Could not dismiss request.');
    } finally {
      setPending(false);
    }
  };

  const approvedCardLabel = payment?.approvedCardTitle
    ? `${payment.approvedCardTitle}${payment.approvedCardLast4 ? ` ${payment.approvedCardLast4}` : ''}`
    : null;
  const displayAmount = payment?.finalAmount || payment?.amount || '';

  const subtitle = payment
    ? isPending
      ? payment.description?.trim() || 'Approve payment'
      : request.status === 'dismissed'
        ? `${payment.amount} · Dismissed`
        : request.status === 'expired'
          ? `${payment.amount} · Expired`
          : isUnconfirmed
            ? `${payment.amount} · Could not confirm the charge`
            : paymentStatus === 'approved'
            ? approvedCardLabel
              ? `${payment.amount} · ${approvedCardLabel}`
              : `${payment.amount} · Submitting…`
            : paymentStatus === 'awaiting_bank'
              ? `${payment.amount} · Waiting for ${payment.bankName || 'bank'} approval`
              : paymentStatus === 'failed'
                ? `${payment.amount} · ${payment.failureReason || 'Payment declined'}`
                : approvedCardLabel
                  ? `${displayAmount} · ${approvedCardLabel}${payment.receiptNumber ? ` · #${payment.receiptNumber}` : ''}`
                  : `${displayAmount}${payment.receiptNumber ? ` · #${payment.receiptNumber}` : ' · Paid'}`
    : isPending
      ? request.description?.trim() || 'Encrypted · Eevee never sees this'
      : request.status === 'provided'
        ? request.savedVaultName
          ? 'Saved to Vault · Never shown in chat'
          : 'Provided · Never shown in chat'
        : request.status === 'dismissed'
          ? 'Dismissed'
          : 'Expired';

  const statusPill = payment
    ? request.status === 'dismissed'
      ? 'Dismissed'
      : request.status === 'expired'
        ? 'Expired'
        : request.status === 'provided'
          ? isUnconfirmed
            ? 'Unconfirmed'
            : paymentStatus === 'approved'
            ? 'Paying…'
            : paymentStatus === 'awaiting_bank'
              ? payment.bankName
                ? `Approve in ${payment.bankName}`
                : 'Approve in bank app'
              : paymentStatus === 'failed'
                ? 'Failed'
                : 'Paid'
          : null
    : request.status === 'provided'
      ? request.savedVaultName
        ? 'Saved'
        : 'Provided'
      : request.status === 'dismissed'
        ? 'Dismissed'
        : request.status === 'expired'
          ? 'Expired'
          : null;

  if (payment) {
    const activeCard =
      availableCards.find((c) => c.name === selectedCard) ?? availableCards[0] ?? null;
    const lineItems = payment.items ?? [];
    const primaryItems = lineItems.filter((item) => !item.muted);
    const mutedItems = lineItems.filter((item) => item.muted);
    const ctaLabel = canRetryPayment
      ? `Retry ${payment.amount}`
      : `${payment.ctaVerb?.trim() || 'Pay'} ${payment.amount}`;
    const isConfirmedPaid = request.status === 'provided' && paymentStatus === 'paid';
    const isAwaitingBank = request.status === 'provided' && paymentStatus === 'awaiting_bank' && !isUnconfirmed;
    const isPaymentFailed = request.status === 'provided' && paymentStatus === 'failed';

    return (
      <SmoothHeight className={`${CHAT_CARD_WIDTH_CLASS} ${CHAT_CARD_SURFACE_CLASS} min-w-0`}>
        <div
          role={showPaymentForm ? 'region' : 'status'}
          aria-label={`Approve payment: ${payment.merchant}`}
          data-testid="payment-approval-card"
          data-status={request.status}
          data-payment-status={paymentStatus ?? 'pending'}
        >
          {/* Top invoice zone */}
          <div className="px-5 pt-4.5 pb-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <span
                  aria-hidden="true"
                  className="inline-flex size-9 shrink-0 items-center justify-center text-[var(--muted)] [&_svg]:size-[24px]"
                >
                  {payment.merchantUrl ? (
                    <ServiceFavicon
                      url={payment.merchantUrl}
                      size={34}
                      className="rounded-[8px]"
                      fallback={<CreditCardIcon />}
                    />
                  ) : (
                    <CreditCardIcon />
                  )}
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-[14px] font-medium leading-[1.3] text-[var(--ink)]">
                    {payment.merchant}
                  </span>
                  <span
                    title={subtitle}
                    className="truncate text-[12.5px] leading-[1.35] text-[var(--muted)]"
                  >
                    {subtitle}
                  </span>
                </div>
              </div>

              {statusPill ? (
                <span
                  className={
                    isConfirmedPaid
                      ? 'inline-flex h-[30px] shrink-0 items-center gap-1 rounded-full bg-[var(--ok)] pl-2.5 pr-3 text-[13px] font-medium leading-none text-white select-none [&_svg]:size-[14px]'
                      : isAwaitingBank
                        ? 'inline-flex h-[30px] shrink-0 items-center rounded-full bg-[#ff9f0a]/15 px-2.5 text-[12.5px] font-medium leading-none text-[#c97a00] dark:text-[#ffb340] select-none'
                        : isPaymentFailed
                          ? 'inline-flex h-[30px] shrink-0 items-center rounded-full bg-[var(--err)]/12 px-2.5 text-[13px] font-medium leading-none text-[var(--err)] select-none'
                          : 'inline-flex h-[30px] shrink-0 items-center rounded-full bg-[var(--btn-bg)] px-2.5 text-[13px] leading-none text-[var(--muted)] select-none'
                  }
                >
                  {isConfirmedPaid ? <CheckIcon /> : null}
                  <span>{statusPill}</span>
                </span>
              ) : payment.metaLabel || payment.metaSublabel ? (
                <div className="flex shrink-0 flex-col items-end gap-0.5 text-right">
                  {payment.metaLabel ? (
                    <span className="text-[13px] font-medium leading-[1.3] text-[var(--ink)]">
                      {payment.metaLabel}
                    </span>
                  ) : null}
                  {payment.metaSublabel ? (
                    <span className="text-[12px] leading-[1.3] text-[var(--muted)]">
                      {payment.metaSublabel}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>

            {isPending && (lineItems.length > 0 || payment.amount) ? (
              <div className="mt-5 flex flex-col gap-3.5">
                {(primaryItems.length > 0
                  ? primaryItems
                  : [{ label: payment.description?.trim() || 'Total', value: payment.amount }]
                ).map((item, idx) => (
                  <div
                    key={`${item.label}-${idx}`}
                    className="flex items-baseline justify-between gap-4 text-[14px] leading-[1.4]"
                  >
                    <span className="min-w-0 truncate text-[var(--text)]">{item.label}</span>
                    <span className="shrink-0 font-medium tabular-nums text-[var(--ink)]">
                      {item.value}
                    </span>
                  </div>
                ))}
                {mutedItems.length > 0 ? (
                  <div className="mt-1 flex flex-col gap-2.5 border-t border-[var(--row-divider)] pt-3">
                    {mutedItems.map((item, idx) => (
                      <div
                        key={`muted-${item.label}-${idx}`}
                        className="flex items-baseline justify-between gap-4 text-[14px] leading-[1.4]"
                      >
                        <span className="min-w-0 truncate text-[var(--muted)]">{item.label}</span>
                        <span className="shrink-0 tabular-nums text-[var(--ink)]">
                          {item.value}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {showPaymentForm ? (
            <>
              <RowDivider />
              <form
                autoComplete="off"
                onSubmit={(e) => void handleSubmit(e)}
                className="flex flex-col gap-3 rounded-b-[23px] bg-[var(--card-footer-bg)] py-3.5 pl-5 pr-3.5"
              >
                {!isSavedCardPayment ? (
                  <div className="flex flex-col gap-2.5">
                    {request.fields.map((field) => (
                      <FieldInput
                        key={field.name}
                        field={field}
                        anyOne={allOptional}
                        value={values[field.name] ?? ''}
                        disabled={pending}
                        onChange={(next) => {
                          setValues((prev) => ({ ...prev, [field.name]: next }));
                        }}
                        onOpenUrl={openUrl}
                      />
                    ))}
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2.5">
                  {isSavedCardPayment && activeCard ? (
                    availableCards.length > 1 ? (
                      <Select.Root
                        value={selectedCard}
                        disabled={pending}
                        onValueChange={(next) => {
                          if (typeof next === 'string' && next) setSelectedCard(next);
                        }}
                      >
                        <Select.Trigger
                          aria-label="Choose payment card"
                          className="-ml-2 inline-flex h-[30px] min-w-0 max-w-[220px] cursor-pointer items-center gap-2 rounded-full border-0 bg-transparent pl-2 pr-1.5 text-[13px] leading-none text-[var(--text)] transition-colors hover:bg-[var(--row-hover)] data-[popup-open]:bg-[var(--row-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <span className="inline-flex shrink-0 items-center">
                            <CardIllustration title={activeCard.title} />
                          </span>
                          <span className="truncate font-medium text-[var(--ink)]">
                            {activeCard.last4 ? `${activeCard.title} ${activeCard.last4}` : activeCard.title}
                          </span>
                          <span className="inline-flex shrink-0 items-center text-[var(--muted)]">
                            <ChevronGrabberVerticalIcon />
                          </span>
                        </Select.Trigger>
                        <Select.Portal>
                          <Select.Positioner
                            alignItemWithTrigger={false}
                            sideOffset={6}
                            align="start"
                            className="z-50"
                          >
                            <Select.Popup className="ui-popup min-w-[196px] rounded-[12px] p-1 outline-none">
                              <Select.List className="flex flex-col gap-0.5">
                                {availableCards.map((card) => (
                                  <Select.Item
                                    key={card.id || card.name}
                                    value={card.name}
                                    className="flex h-8 cursor-pointer items-center justify-between gap-3 rounded-[8px] px-2.5 text-[13px] text-[var(--text)] select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                                  >
                                    <span className="inline-flex min-w-0 items-center gap-2">
                                      <span className="inline-flex shrink-0 items-center">
                                        <CardIllustration title={card.title} />
                                      </span>
                                      <Select.ItemText className="truncate font-medium text-[var(--ink)]">
                                        {card.last4 ? `${card.title} ${card.last4}` : card.title}
                                      </Select.ItemText>
                                    </span>
                                    <Select.ItemIndicator className="inline-flex shrink-0 items-center text-[var(--ink)]">
                                      <CheckIcon />
                                    </Select.ItemIndicator>
                                  </Select.Item>
                                ))}
                              </Select.List>
                            </Select.Popup>
                          </Select.Positioner>
                        </Select.Portal>
                      </Select.Root>
                    ) : (
                      <div className="inline-flex h-[30px] min-w-0 max-w-[220px] items-center gap-2 text-[13px] leading-none">
                        <span className="inline-flex shrink-0 items-center">
                          <CardIllustration title={activeCard.title} />
                        </span>
                        <span className="truncate font-medium text-[var(--ink)]">
                          {activeCard.last4 ? `${activeCard.title} ${activeCard.last4}` : activeCard.title}
                        </span>
                      </div>
                    )
                  ) : keepable ? (
                    <div className="inline-flex min-w-0 items-center gap-2">
                      <ToggleSwitch
                        id={vaultSwitchId}
                        ariaLabel="Save to Vault for future tasks"
                        checked={saveToVault}
                        disabled={pending}
                        onChange={setSaveToVault}
                      />
                      <label
                        htmlFor={vaultSwitchId}
                        className="cursor-pointer select-none text-[12.5px] text-[var(--muted)] transition-colors hover:text-[var(--ink)]"
                      >
                        Save to Vault
                      </label>
                    </div>
                  ) : null}

                  <div className="ml-auto flex shrink-0 items-center">
                    <Button type="submit" variant="ink" disabled={pending || !ready}>
                      {pending ? 'Approving…' : ctaLabel}
                    </Button>
                  </div>
                </div>
              </form>
            </>
          ) : null}
        </div>
      </SmoothHeight>
    );
  }

  return (
    <SmoothHeight className={`${CHAT_CARD_WIDTH_CLASS} ${CHAT_CARD_SURFACE_CLASS} min-w-0`}>
      <div
        role={isPending ? 'region' : 'status'}
        aria-label={request.title}
        data-testid="input-request"
        data-status={request.status}
        className="px-4 py-3.5"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span
              aria-hidden="true"
              className="inline-flex size-9 shrink-0 items-center justify-center text-[var(--muted)] [&_svg]:size-[24px]"
            >
              {serviceUrl ? (
                <ServiceFavicon url={serviceUrl} size={34} className="rounded-[8px]" fallback={<KeyIcon />} />
              ) : (
                <KeyIcon />
              )}
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-[14px] font-medium leading-[1.3] text-[var(--ink)]">
                {request.title}
              </span>
              <span title={subtitle} className="truncate text-[12.5px] leading-[1.35] text-[var(--muted)]">
                {subtitle}
              </span>
            </div>
          </div>

          {statusPill ? (
            <span className="inline-flex h-[30px] shrink-0 items-center rounded-full bg-[var(--btn-bg)] px-2.5 text-[13px] leading-none text-[var(--muted)] select-none">
              {statusPill}
            </span>
          ) : isPending && request.link && linkHost ? (
            <button
              type="button"
              disabled={pending}
              aria-label={request.link.label}
              title={`${request.link.label} (${linkHost})`}
              onClick={() => openUrl(request.link!.url)}
              className="-mr-1 inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--ink)] disabled:opacity-45"
            >
              <ExternalLinkIcon />
            </button>
          ) : null}
        </div>

        {isPending ? (
          <form
            autoComplete="off"
            onSubmit={(e) => void handleSubmit(e)}
            className="mt-3.5 flex flex-col gap-3"
          >
            <div className="flex flex-col gap-2.5">
              {request.fields.map((field) => (
                <FieldInput
                  key={field.name}
                  field={field}
                  anyOne={allOptional}
                  value={values[field.name] ?? ''}
                  disabled={pending}
                  onChange={(next) => {
                    setValues((prev) => ({ ...prev, [field.name]: next }));
                  }}
                  onOpenUrl={openUrl}
                />
              ))}
            </div>

            <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2.5 pt-1">
              {keepable ? (
                <div className="inline-flex min-w-0 items-center gap-2">
                  <ToggleSwitch
                    id={vaultSwitchId}
                    ariaLabel="Save to Vault for future tasks"
                    checked={saveToVault}
                    disabled={pending}
                    onChange={setSaveToVault}
                  />
                  <label
                    htmlFor={vaultSwitchId}
                    className="cursor-pointer select-none text-[12.5px] text-[var(--muted)] transition-colors hover:text-[var(--ink)]"
                  >
                    Save to Vault
                  </label>
                </div>
              ) : (
                <span className="inline-flex min-w-0 items-center gap-1.5 text-[11.5px] text-[var(--muted)]">
                  <VaultIcon className="shrink-0 opacity-75" />
                  <span className="truncate">Never shown in chat</span>
                </span>
              )}

              <div className="ml-auto flex shrink-0 items-center gap-2">
                <Button type="button" disabled={pending} onClick={() => void handleDismiss()}>
                  Dismiss
                </Button>
                <Button type="submit" variant="ink" disabled={pending || !ready}>
                  {pending ? 'Saving…' : 'Continue'}
                </Button>
              </div>
            </div>
          </form>
        ) : null}
      </div>
    </SmoothHeight>
  );
}

function FieldInput({
  field,
  anyOne,
  value,
  disabled,
  onChange,
  onOpenUrl,
}: {
  field: InputField;
  anyOne: boolean;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onOpenUrl: (url: string) => void;
}) {
  const id = useId();
  const [shown, setShown] = useState(false);
  const masked = field.kind === 'secret' && !shown;
  const host = field.url ? hostOf(field.url) : null;

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2 px-0.5">
        <label htmlFor={id} className="text-[12px] text-[var(--muted)]">
          {field.label}
          {field.optional && !anyOne ? ' (optional)' : ''}
        </label>
        {host && field.url ? (
          <button
            type="button"
            onClick={() => onOpenUrl(field.url!)}
            title={field.url}
            className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-[11.5px] text-[var(--muted)] transition-colors hover:text-[var(--ink)]"
          >
            <span>{host}</span>
            <ExternalLinkIcon />
          </button>
        ) : null}
      </div>

      <div className="relative flex items-center">
        <TextInput
          id={id}
          name={field.name}
          placeholder={field.description ?? ''}
          title={field.description}
          type={field.kind === 'email' ? 'email' : masked ? 'password' : 'text'}
          inputMode={field.kind === 'otp' ? 'numeric' : undefined}
          autoComplete={autoCompleteFor(field)}
          spellCheck={false}
          autoCapitalize="off"
          required={!field.optional}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className={[
            field.kind === 'secret' ? 'pr-8' : '',
            field.kind === 'otp' ? 'font-mono text-[13.5px] tracking-[0.18em]' : '',
          ].join(' ')}
        />
        {field.kind === 'secret' ? (
          <button
            type="button"
            aria-label={shown ? `Hide ${field.label}` : `Show ${field.label}`}
            aria-pressed={shown}
            disabled={disabled}
            onClick={() => setShown((s) => !s)}
            className="absolute right-1 inline-flex size-6 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--ink)]"
          >
            {shown ? <EyeSlashIcon /> : <EyeOpenIcon />}
          </button>
        ) : null}
      </div>
    </div>
  );
}
