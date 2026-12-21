/**
 * SettingsKit — shared UI primitives for Eevee's settings interface.
 */
import { Dialog } from '@base-ui/react/dialog';
import { Menu } from '@base-ui/react/menu';
import { Select } from '@base-ui/react/select';
import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import {
  CheckIcon,
  ChevronGrabberVerticalIcon,
  MacbookIcon,
  MoonIcon,
  PlugIcon,
  SunIcon,
} from '../icons.js';

export type ButtonVariant = 'default' | 'primary' | 'danger';

export function Button({
  variant = 'default',
  className = '',
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  const variantClass =
    variant === 'primary'
      ? 'bg-[var(--btn-prominent-bg)] text-[var(--text)] hover:enabled:bg-[var(--btn-prominent-hover)] active:enabled:bg-[var(--btn-pressed)]'
      : variant === 'danger'
        ? 'bg-[var(--danger-bg)] text-[var(--danger-fg)] hover:enabled:bg-[var(--danger-hover)] active:enabled:opacity-85'
        : 'bg-[var(--btn-bg)] text-[var(--text)] hover:enabled:bg-[var(--btn-hover)] active:enabled:bg-[var(--btn-pressed)]';

  return (
    <button
      type={type}
      className={`inline-flex items-center justify-center gap-1.5 h-[28px] px-[8px] rounded-[7px] border-0 text-[13px] font-normal leading-none whitespace-nowrap cursor-pointer select-none transition-[background-color,transform,opacity] duration-150 ease-out active:enabled:scale-[0.97] disabled:opacity-45 disabled:cursor-not-allowed ${variantClass} ${className}`}
      {...props}
    />
  );
}

export function SettingsSection({
  title,
  action,
  children,
}: {
  title?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      {title ? (
        <div className="flex items-center justify-between gap-2 px-1">
          <h2 className="m-0 text-[13px] font-normal text-[var(--muted)]">{title}</h2>
          {action ?? null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function SettingsCard({ children }: { children: ReactNode }) {
  return (
    <div className="bg-[var(--card-bg)] border-[0.75px] border-[var(--card-border)] rounded-[12px] overflow-hidden">
      {children}
    </div>
  );
}

export function RowDivider() {
  return <div className="h-px w-full bg-[var(--row-divider)]" />;
}

export function IconBadge({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="w-[34px] h-[34px] rounded-[8px] bg-[var(--icon-bg)] text-[var(--muted)] inline-flex items-center justify-center shrink-0 overflow-hidden select-none pointer-events-none [&_svg]:block [&_svg]:w-[16px] [&_svg]:h-[16px]"
    >
      {children}
    </span>
  );
}

export function UserAvatar({
  src,
  name,
  email,
  size = 'sm',
  className = '',
}: {
  src?: string | null;
  name?: string | null;
  email?: string | null;
  size?: 'xs' | 'sm' | 'lg';
  className?: string;
}) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const sizeClass =
    size === 'xs'
      ? 'w-6 h-6 text-[11px]'
      : size === 'lg'
        ? 'w-[72px] h-[72px] text-[24px]'
        : 'w-[28px] h-[28px] text-[11.5px]';

  const initial = (name?.trim() || email?.trim() || 'E')[0]!.toUpperCase();
  const hasImage = Boolean(src && src.trim() && !failed);

  return (
    <span
      aria-hidden="true"
      className={`inline-flex items-center justify-center rounded-full overflow-hidden shrink-0 select-none font-medium text-[var(--ink)] bg-[var(--user-avatar-bg)] ${sizeClass} ${className}`}
    >
      {hasImage ? (
        <img
          src={src!}
          alt=""
          draggable={false}
          onError={() => setFailed(true)}
          className="w-full h-full object-cover block select-none pointer-events-none"
        />
      ) : (
        <span>{initial}</span>
      )}
    </span>
  );
}

function faviconUrlFor(rawUrl: string): string | null {
  try {
    const normalized = rawUrl.includes('://') ? rawUrl : `https://${rawUrl}`;
    const { hostname } = new URL(normalized);
    if (!hostname || hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
      return null;
    }
    return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=64`;
  } catch {
    return null;
  }
}

export function ServiceFavicon({
  url,
  fallback,
}: {
  url: string;
  fallback?: ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  const src = faviconUrlFor(url);

  useEffect(() => {
    setFailed(false);
  }, [url]);

  if (!src || failed) {
    return <>{fallback ?? <PlugIcon />}</>;
  }

  return (
    <img
      src={src}
      width={18}
      height={18}
      alt=""
      aria-hidden="true"
      draggable={false}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="w-[18px] h-[18px] rounded-[4px] object-contain block select-none pointer-events-none"
    />
  );
}

export function StatusDot({
  tone,
  title,
}: {
  tone?: 'connected' | 'online' | 'signing_in' | 'error' | 'idle';
  title?: string;
}) {
  const toneClass =
    tone === 'connected' || tone === 'online'
      ? 'bg-[var(--ok)] opacity-100'
      : tone === 'signing_in'
        ? 'bg-[var(--warn)] opacity-100'
        : tone === 'error'
          ? 'bg-[var(--err)] opacity-100'
          : 'bg-[var(--muted)] opacity-45';

  return (
    <span
      aria-hidden="true"
      title={title}
      className={`w-1.5 h-1.5 rounded-full shrink-0 ${toneClass}`}
    />
  );
}

export function TextInput({
  className = '',
  ...props
}: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={`w-full h-8 px-2.5 rounded-[7px] border border-transparent bg-[var(--input-bg)] text-[var(--text)] text-[13px] placeholder:text-[var(--muted)] outline-none transition-[border-color,background-color] duration-150 ease-out focus:border-[var(--accent-ring)] ${className}`}
      {...props}
    />
  );
}

export function SettingsDialog({
  open,
  onOpenChange,
  title,
  description,
  maxWidth = 380,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  maxWidth?: number;
  children: ReactNode;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="ui-backdrop fixed inset-0 z-40" />
        <Dialog.Popup
          style={{ width: `min(${maxWidth}px, calc(100vw - 32px))` }}
          className="ui-dialog fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-32px)] overflow-y-auto -translate-x-1/2 -translate-y-1/2 rounded-[14px] p-4 outline-none"
        >
          <div className="flex flex-col gap-1">
            <Dialog.Title className="m-0 text-[15px] font-medium leading-snug text-[var(--text)] text-balance">
              {title}
            </Dialog.Title>
            {description ? (
              <Dialog.Description className="m-0 text-[12.5px] leading-relaxed text-[var(--muted)] text-pretty">
                {description}
              </Dialog.Description>
            ) : null}
          </div>
          <div className="mt-3.5">{children}</div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (next: T) => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      className="grid gap-0.5 rounded-[9px] bg-[var(--input-bg)] p-[3px]"
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            onClick={() => onChange(opt.value)}
            className={`h-[28px] px-2 rounded-[7px] border-0 text-[12.5px] leading-none truncate cursor-pointer select-none transition-[background-color,color,transform] duration-150 ease-out active:enabled:scale-[0.98] disabled:opacity-45 disabled:cursor-not-allowed ${
              selected
                ? 'bg-[var(--card-bg)] text-[var(--text)] font-medium shadow-[0_1px_2px_rgba(0,0,0,0.12)] ring-[0.75px] ring-[var(--card-border)]'
                : 'bg-transparent text-[var(--muted)] font-normal hover:enabled:text-[var(--text)]'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export type ThemeMode = 'system' | 'dark' | 'light';

const THEME_OPTIONS: Array<{ value: ThemeMode; label: string; icon: ReactNode }> = [
  { value: 'system', label: 'System', icon: <MacbookIcon /> },
  { value: 'dark', label: 'Dark', icon: <MoonIcon /> },
  { value: 'light', label: 'Light', icon: <SunIcon /> },
];

export function ThemeSelect({
  value,
  onChange,
}: {
  value: ThemeMode;
  onChange: (next: ThemeMode) => void;
}) {
  const current = THEME_OPTIONS.find((opt) => opt.value === value) ?? THEME_OPTIONS[1];

  return (
    <Select.Root
      value={value}
      onValueChange={(next) => {
        if (next === 'system' || next === 'dark' || next === 'light') {
          onChange(next);
        }
      }}
    >
      <Select.Trigger
        aria-label="Theme"
        className="inline-flex items-center gap-[6px] h-[28px] pl-[10px] pr-[7px] rounded-[7px] border-0 bg-transparent text-[var(--text)] text-[13px] leading-none cursor-pointer select-none transition-colors duration-150 ease-out hover:bg-[var(--btn-bg)] data-[popup-open]:bg-[var(--btn-bg)]"
      >
        <span className="inline-flex items-center justify-center text-[var(--muted)] shrink-0">
          {current.icon}
        </span>
        <span className="whitespace-nowrap">{current.label}</span>
        <span className="inline-flex items-center justify-center text-[var(--muted)] shrink-0">
          <ChevronGrabberVerticalIcon />
        </span>
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner alignItemWithTrigger={false} sideOffset={6} align="end" className="z-50">
          <Select.Popup className="ui-popup min-w-[144px] rounded-[10px] p-1 outline-none">
            <Select.List className="flex flex-col gap-0.5">
              {THEME_OPTIONS.map((opt) => (
                <Select.Item
                  key={opt.value}
                  value={opt.value}
                  className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--text)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                >
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <span className="inline-flex items-center justify-center text-[var(--muted)] shrink-0">
                      {opt.icon}
                    </span>
                    <Select.ItemText>{opt.label}</Select.ItemText>
                  </span>
                  <Select.ItemIndicator className="inline-flex items-center justify-center text-[var(--text)] shrink-0">
                    <CheckIcon />
                  </Select.ItemIndicator>
                </Select.Item>
              ))}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}

export function InlineSelect<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
}: {
  value: T;
  options: Array<{ value: T; label: string; icon?: ReactNode }>;
  onChange: (next: T) => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  const current = options.find((opt) => opt.value === value) ?? options[0];

  return (
    <Select.Root
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (typeof next === 'string' && options.some((opt) => opt.value === next)) {
          onChange(next as T);
        }
      }}
    >
      <Select.Trigger
        aria-label={ariaLabel}
        className="inline-flex items-center gap-[6px] h-[28px] pl-[10px] pr-[7px] rounded-[7px] border-0 bg-transparent text-[var(--text)] text-[13px] leading-none cursor-pointer select-none transition-colors duration-150 ease-out hover:enabled:bg-[var(--btn-bg)] data-[popup-open]:bg-[var(--btn-bg)] disabled:opacity-45 disabled:cursor-not-allowed"
      >
        {current?.icon ? (
          <span className="inline-flex items-center justify-center text-[var(--muted)] shrink-0">
            {current.icon}
          </span>
        ) : null}
        <span className="whitespace-nowrap">{current?.label ?? value}</span>
        <span className="inline-flex items-center justify-center text-[var(--muted)] shrink-0">
          <ChevronGrabberVerticalIcon />
        </span>
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner alignItemWithTrigger={false} sideOffset={6} align="end" className="z-50">
          <Select.Popup className="ui-popup min-w-[144px] rounded-[10px] p-1 outline-none">
            <Select.List className="flex flex-col gap-0.5">
              {options.map((opt) => (
                <Select.Item
                  key={opt.value}
                  value={opt.value}
                  className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--text)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                >
                  <span className="inline-flex items-center gap-2 min-w-0">
                    {opt.icon ? (
                      <span className="inline-flex items-center justify-center text-[var(--muted)] shrink-0">
                        {opt.icon}
                      </span>
                    ) : null}
                    <Select.ItemText>{opt.label}</Select.ItemText>
                  </span>
                  <Select.ItemIndicator className="inline-flex items-center justify-center text-[var(--text)] shrink-0">
                    <CheckIcon />
                  </Select.ItemIndicator>
                </Select.Item>
              ))}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}

export function ToggleSwitch({
  checked,
  onChange,
  ariaLabel,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex items-center w-[34px] h-[20px] p-[2px] rounded-full border-0 cursor-pointer shrink-0 transition-colors duration-150 ease-out disabled:opacity-45 disabled:cursor-not-allowed ${
        checked ? 'bg-[var(--ok)]' : 'bg-[var(--btn-prominent-bg)]'
      }`}
    >
      <span
        aria-hidden="true"
        className={`block w-[16px] h-[16px] rounded-full bg-white shadow-sm transition-transform duration-150 ease-out ${
          checked ? 'translate-x-[14px]' : 'translate-x-0'
        }`}
      />
    </button>
  );
}

export { Menu };
