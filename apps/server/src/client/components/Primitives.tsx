import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';

export type ButtonVariant = 'default' | 'primary' | 'danger' | 'outline' | 'ink';
export type ButtonSize = 'default' | 'sm' | 'lg';

export function Button({
  variant = 'default',
  size = 'default',
  className = '',
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
}) {
  const variantClass =
    variant === 'primary'
      ? 'border-transparent bg-[var(--btn-prominent-bg)] text-[var(--text)] hover:enabled:bg-[var(--btn-prominent-hover)] active:enabled:bg-[var(--btn-pressed)]'
      : variant === 'danger'
        ? 'border-transparent bg-[var(--danger-bg)] text-[var(--danger-fg)] hover:enabled:bg-[var(--danger-hover)] active:enabled:opacity-85'
        : variant === 'outline'
          ? 'border-[var(--auth-field-border)] bg-[var(--auth-field-bg)] text-[var(--ink)] hover:enabled:bg-[var(--auth-field-hover)] active:enabled:bg-[var(--auth-field-active)]'
          : variant === 'ink'
            ? 'border-transparent bg-[var(--send-bg)] text-[var(--send-fg)] hover:enabled:bg-[var(--send-hover)] active:enabled:opacity-90 disabled:bg-[var(--send-disabled-bg)] disabled:text-[var(--send-disabled-fg)]'
            : 'border-transparent bg-[var(--btn-bg)] text-[var(--text)] hover:enabled:bg-[var(--btn-hover)] active:enabled:bg-[var(--btn-pressed)]';

  const disabledOpacityClass = variant === 'ink' ? '' : 'disabled:opacity-45';

  const sizeClass =
    size === 'lg'
      ? 'relative h-11 w-full gap-2.5 px-8 text-[14px]'
      : size === 'sm'
        ? 'h-8 gap-1.5 px-3 text-[13px]'
        : 'h-[30px] gap-1.5 px-2.5 text-[13px]';

  return (
    <button
      type={type}
      className={`inline-flex shrink-0 items-center justify-center rounded-full border font-normal leading-none whitespace-nowrap cursor-pointer select-none transition-[background-color,border-color,color,transform,opacity] duration-150 ease-out active:enabled:scale-[0.98] ${disabledOpacityClass} disabled:cursor-not-allowed ${sizeClass} ${variantClass} ${className}`}
      {...props}
    />
  );
}

export function SettingsSection({
  title,
  action,
  footer,
  children,
}: {
  title?: string;
  action?: ReactNode;
  footer?: ReactNode;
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
      {footer ? (
        <p className="m-0 px-1 text-[12px] leading-relaxed text-[var(--muted)]">{footer}</p>
      ) : null}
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
