/**
 * Inline Secure Input Request card (adapted 1:1 from handlemotion/dorks InputRequest.tsx
 * for Eevee's tactile macOS-inspired design tokens).
 *
 * While pending: compact form with masked secret toggle, OTP numeric tracking, optional
 * per-field https links, "Save to Vault" checkbox (skipped for OTPs), and privacy notice.
 * Once answered/dismissed/expired: collapses to a quiet single-line trace.
 * Raw values are cleared immediately after submit and never enter chat history.
 */

import { useId, useState } from 'react';
import type { InputField, InputRequestView } from '@eevee/shared';
import { api } from '../api.js';
import { CheckIcon, ExternalLinkIcon, KeyIcon, VaultIcon } from '../icons.js';
import { Button } from './SettingsKit.js';
import { notify } from './Toast.js';

function EyeIcon({ off }: { off?: boolean }) {
  if (off) {
    return (
      <svg aria-hidden="true" className="size-3.5" viewBox="0 0 16 16" fill="none">
        <path
          d="M2.5 2.5L13.5 13.5M6.5 6.6A2.2 2.2 0 0 0 9.4 9.5M4.5 4.7C2.9 5.7 1.8 7.1 1.5 8c.9 2.3 3.4 4.2 6.5 4.2 1.2 0 2.3-.3 3.3-.8M7 3.9c.3-.1.7-.1 1-.1 3.1 0 5.6 1.9 6.5 4.2-.4 1-1.1 1.9-2 2.6"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" className="size-3.5" viewBox="0 0 16 16" fill="none">
      <path
        d="M1.5 8C2.4 5.7 4.9 3.8 8 3.8S13.6 5.7 14.5 8c-.9 2.3-3.4 4.2-6.5 4.2S2.4 10.3 1.5 8Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="2.1" stroke="currentColor" strokeWidth="1.35" />
    </svg>
  );
}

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
  if (request.status !== 'pending') {
    const label =
      request.status === 'provided'
        ? `You provided ${request.title}`
        : request.status === 'dismissed'
          ? `You dismissed ${request.title}`
          : `${request.title} was not answered in time`;

    return (
      <div
        role="status"
        data-testid="input-request"
        data-status={request.status}
        title={request.status === 'provided' ? 'Eevee can use these values but never sees them' : undefined}
        className="my-1.5 flex items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-[12.5px] text-[var(--muted)]"
      >
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-[var(--muted)]">
          {request.status === 'provided' ? (
            <KeyIcon />
          ) : request.status === 'dismissed' ? (
            <svg aria-hidden="true" className="size-3.5" viewBox="0 0 16 16" fill="none">
              <path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          ) : (
            <svg aria-hidden="true" className="size-3.5" viewBox="0 0 16 16" fill="none">
              <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.35" />
              <path d="M8 4.8V8.2L10.3 9.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
            </svg>
          )}
        </span>
        <span className="min-w-0 truncate">{label}</span>
        {request.status === 'provided' && request.savedVaultName ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] text-[var(--ok)]">
            <CheckIcon />
            <span>Saved to Vault</span>
          </span>
        ) : null}
      </div>
    );
  }

  return <InputRequestForm request={request} onResolved={onResolved} onOpenExternal={onOpenExternal} />;
}

function InputRequestForm({ request, onResolved, onOpenExternal }: InputRequestCardProps) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keepable = request.fields.some((f) => f.kind !== 'otp');
  const [saveToVault, setSaveToVault] = useState(keepable);

  const anyFilled = Object.values(values).some((v) => v !== '');
  const allOptional = !request.fields.some((f) => !f.optional);
  const ready =
    request.fields.every((f) => f.optional || (values[f.name] ?? '') !== '') &&
    (anyFilled || !allOptional);

  const linkHost = request.link ? hostOf(request.link.url) : null;

  const openUrl = (url: string) => {
    if (onOpenExternal) onOpenExternal(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!ready || pending) return;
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
    if (pending) return;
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

  return (
    <form
      role="alert"
      data-testid="input-request"
      data-status="pending"
      autoComplete="off"
      onSubmit={(e) => void handleSubmit(e)}
      className="animate-rise-in my-2 flex min-w-0 flex-col gap-3 rounded-[14px] border border-[var(--card-border)] bg-[var(--card-bg)] p-3.5"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex items-center gap-2">
          <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-[6px] bg-[var(--icon-bg)] text-[var(--muted)]">
            <KeyIcon />
          </span>
          <p className="m-0 min-w-0 truncate text-[14px] font-medium text-[var(--ink)]">{request.title}</p>
        </div>
        {request.description ? (
          <p className="m-0 pt-0.5 text-[12.5px] leading-relaxed text-[var(--muted)]">{request.description}</p>
        ) : null}
      </div>

      <div className="flex flex-col gap-2.5">
        {request.fields.map((field) => (
          <FieldInput
            key={field.name}
            field={field}
            labelled={request.fields.length > 1}
            anyOne={allOptional}
            value={values[field.name] ?? ''}
            disabled={pending}
            onChange={(next) => setValues((prev) => ({ ...prev, [field.name]: next }))}
            onOpenUrl={openUrl}
          />
        ))}
      </div>

      {keepable ? (
        <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-[12.5px] text-[var(--muted)] select-none hover:text-[var(--text)]">
          <input
            type="checkbox"
            checked={saveToVault}
            disabled={pending}
            onChange={(e) => setSaveToVault(e.target.checked)}
            className="size-3.5 cursor-pointer accent-[var(--ink)]"
          />
          <span>Save to Vault for future tasks</span>
        </label>
      ) : null}

      {error ? (
        <div className="rounded-[8px] bg-[var(--error-bubble-bg)] px-2.5 py-1.5 text-[12.5px] text-[var(--err)]">
          {error}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <Button type="submit" variant="primary" disabled={pending || !ready}>
          {pending ? 'Saving…' : 'Continue'}
        </Button>
        {request.link && linkHost ? (
          <Button
            type="button"
            disabled={pending}
            title={linkHost}
            onClick={() => openUrl(request.link!.url)}
          >
            <span>{request.link.label}</span>
            <ExternalLinkIcon />
          </Button>
        ) : null}
        <Button type="button" disabled={pending} onClick={() => void handleDismiss()}>
          Dismiss
        </Button>
        <p className="m-0 ml-auto flex min-w-0 items-center gap-1.5 text-[11.5px] text-[var(--muted)]">
          <VaultIcon className="shrink-0 opacity-80" />
          <span className="truncate">Eevee can use these but never sees them</span>
        </p>
      </div>
    </form>
  );
}

function FieldInput({
  field,
  labelled,
  anyOne,
  value,
  disabled,
  onChange,
  onOpenUrl,
}: {
  field: InputField;
  labelled: boolean;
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
    <div className="flex min-w-0 flex-col gap-1">
      {labelled ? (
        <label htmlFor={id} className="text-[12.5px] font-medium text-[var(--text)]">
          {field.label}
          {field.optional && !anyOne ? <span className="font-normal text-[var(--muted)]"> (optional)</span> : null}
        </label>
      ) : null}
      <div className="relative flex items-center">
        <input
          id={id}
          name={field.name}
          aria-label={labelled ? undefined : field.label}
          placeholder={field.description ?? (labelled ? '' : field.label)}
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
            'h-8 w-full rounded-[8px] border border-transparent bg-[var(--input-bg)] px-2.5 text-[var(--text)] placeholder:text-[var(--muted)] outline-none transition-[border-color,background-color] duration-150 focus:border-[var(--accent-ring)]',
            field.kind === 'secret' ? 'pr-8' : '',
            field.kind === 'otp' ? 'font-mono text-[13.5px] tracking-[0.18em]' : 'text-[13px]',
          ].join(' ')}
        />
        {field.kind === 'secret' ? (
          <button
            type="button"
            aria-label={shown ? `Hide ${field.label}` : `Show ${field.label}`}
            aria-pressed={shown}
            disabled={disabled}
            onClick={() => setShown((s) => !s)}
            className="absolute right-1 inline-flex size-6 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--ink)]"
          >
            <EyeIcon off={shown} />
          </button>
        ) : null}
      </div>
      {host && field.url ? (
        <button
          type="button"
          onClick={() => onOpenUrl(field.url!)}
          title={field.url}
          className="mt-0.5 inline-flex w-fit cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-[11.5px] text-[var(--muted)] hover:text-[var(--ink)] hover:underline"
        >
          <span>{host}</span>
          <ExternalLinkIcon />
        </button>
      ) : null}
    </div>
  );
}
