/**
 * SettingsKit — shared UI primitives for Eevee's settings interface.
 */
import { Dialog } from '@base-ui/react/dialog';
import { Menu } from '@base-ui/react/menu';
import { Select } from '@base-ui/react/select';
import { useEffect, useState, type ReactNode } from 'react';
import {
  CheckIcon,
  ChevronGrabberVerticalIcon,
  MacbookIcon,
  MoonIcon,
  PlugIcon,
  SunIcon,
} from '../icons.js';
export {
  Button,
  IconBadge,
  RowDivider,
  SettingsCard,
  SettingsSection,
  StatusDot,
  TextInput,
  UserAvatar,
  type ButtonSize,
  type ButtonVariant,
} from './Primitives.js';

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
  size = 18,
  className = '',
  fallback,
}: {
  url: string;
  size?: number;
  className?: string;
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
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      style={{ width: size, height: size }}
      className={`rounded-[5px] object-contain block select-none pointer-events-none shrink-0 ${className}`}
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
      className="grid gap-0.5 rounded-full bg-[var(--input-bg)] p-[3px]"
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
            className={`h-[28px] px-2.5 rounded-full border-0 text-[12.5px] leading-none truncate cursor-pointer select-none transition-[background-color,color,transform] duration-150 ease-out active:enabled:scale-[0.98] disabled:opacity-45 disabled:cursor-not-allowed ${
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
        className="inline-flex items-center gap-[6px] h-[28px] pl-3 pr-2 rounded-full border-0 bg-transparent text-[var(--text)] text-[13px] leading-none cursor-pointer select-none transition-colors duration-150 ease-out hover:bg-[var(--btn-bg)] data-[popup-open]:bg-[var(--btn-bg)]"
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
        className="inline-flex items-center gap-[6px] h-[28px] pl-3 pr-2 rounded-full border-0 bg-transparent text-[var(--text)] text-[13px] leading-none cursor-pointer select-none transition-colors duration-150 ease-out hover:enabled:bg-[var(--btn-bg)] data-[popup-open]:bg-[var(--btn-bg)] disabled:opacity-45 disabled:cursor-not-allowed"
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
  id,
  checked,
  onChange,
  ariaLabel,
  disabled = false,
}: {
  id?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  return (
    <button
      id={id}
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
