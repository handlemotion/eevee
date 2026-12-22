import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';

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
