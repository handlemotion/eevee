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
import type { InputField, InputRequestView } from '@eevee/shared';
import { api } from '../api.js';
import { ExternalLinkIcon, EyeOpenIcon, EyeSlashIcon, KeyIcon, VaultIcon } from '../icons.js';
import {
  Button,
  ServiceFavicon,
  TextInput,
  ToggleSwitch,
} from './SettingsKit.js';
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
  const [values, setValues] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keepable = request.fields.some((f) => f.kind !== 'otp');
  const [saveToVault, setSaveToVault] = useState(keepable);

  const isPending = request.status === 'pending';
  const anyFilled = Object.values(values).some((v) => v !== '');
  const allOptional = !request.fields.some((f) => !f.optional);
  const ready =
    request.fields.every((f) => f.optional || (values[f.name] ?? '') !== '') &&
    (anyFilled || !allOptional);

  const linkHost = request.link ? hostOf(request.link.url) : null;
  const serviceUrl = request.link?.url ?? request.fields.find((f) => f.url)?.url ?? null;

  const openUrl = (url: string) => {
    if (onOpenExternal) onOpenExternal(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!ready || pending || !isPending) return;
    setPending(true);
    setError(null);
    try {
      const filled = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ''));
      const res = await api<{
        request: InputRequestView;
        status: 'provided' | 'dismissed';
        names: string[];
        saved?: string;
        saveError?: string;
        resumed?: boolean;
      }>(`/v1/inputs/${encodeURIComponent(request.id)}`, {
        method: 'POST',
        body: JSON.stringify({
          values: filled,
          ...(keepable && saveToVault ? { saveToVault: true } : {}),
        }),
      });
      // Immediately scrub raw values from local component state.
      setValues({});
      if (res.saveError) {
        notify.error(res.saveError);
      } else if (res.saved) {
        notify.success(`Saved ${request.title} to Vault`);
      }
      onResolved?.(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not submit secure input.');
    } finally {
      setPending(false);
    }
  };

  const handleDismiss = async () => {
    if (pending || !isPending) return;
    setPending(true);
    setError(null);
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
      setError(err instanceof Error ? err.message : 'Could not dismiss request.');
    } finally {
      setPending(false);
    }
  };

  const subtitle = isPending
    ? request.description?.trim() || 'Encrypted · Eevee never sees this'
    : request.status === 'provided'
      ? request.savedVaultName
        ? 'Saved to Vault · Never shown in chat'
        : 'Provided · Never shown in chat'
      : request.status === 'dismissed'
        ? 'Dismissed'
        : 'Expired';

  const statusPill =
    request.status === 'provided'
      ? request.savedVaultName
        ? 'Saved'
        : 'Provided'
      : request.status === 'dismissed'
        ? 'Dismissed'
        : request.status === 'expired'
          ? 'Expired'
          : null;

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
              className="inline-flex size-7 shrink-0 items-center justify-center text-[var(--muted)] [&_svg]:size-[20px]"
            >
              {serviceUrl ? (
                <ServiceFavicon url={serviceUrl} size={26} className="rounded-[6px]" fallback={<KeyIcon />} />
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
                    if (error) setError(null);
                  }}
                  onOpenUrl={openUrl}
                />
              ))}
            </div>

            {error ? (
              <div role="alert" className="text-[12.5px] leading-snug text-[var(--err)]">
                {error}
              </div>
            ) : null}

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
