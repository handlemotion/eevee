import { IconBrain } from '@central-icons-react/round-filled-radius-2-stroke-2/IconBrain';
import { IconChecklist } from '@central-icons-react/round-filled-radius-2-stroke-2/IconChecklist';
import { IconKeyhole2 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconKeyhole2';
import { IconPuzzle } from '@central-icons-react/round-filled-radius-2-stroke-2/IconPuzzle';
import type { ReactNode } from 'react';
import type { SessionUser } from '../api.js';
import { MiniOrb } from './MiniOrb.js';
import { StatusDot, UserAvatar } from './SettingsKit.js';

export type WebNavSection = 'chat' | 'tasks' | 'connections' | 'vault' | 'memory' | 'general';

export interface WebNavProps {
  /**
   * `rail`: floating pills down the left edge (wide web).
   * `bar`: compact row under the content island (mobile web).
   */
  variant: 'rail' | 'bar';
  /** The section to highlight. Pass `tasks` while a task detail is open. */
  current: string;
  activeTaskCount: number;
  /** Tooltip text when a connection needs sign-in; null when none do. */
  connectionsAttention: string | null;
  user: SessionUser | null;
  orbLive: boolean;
  onSelect: (section: WebNavSection) => void;
}

interface PillProps {
  variant: WebNavProps['variant'];
  label: string;
  title?: string;
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  /** Badge rendered over the icon corner (and inline after the label on wide rails). */
  badge?: ReactNode;
}

function Pill({ variant, label, title, active, onClick, children, badge }: PillProps) {
  const base =
    'relative inline-flex cursor-pointer items-center justify-center gap-2 rounded-full whitespace-nowrap text-[13px] font-normal leading-none transition-[background-color,color,transform] active:scale-[0.96]';
  const look =
    variant === 'rail'
      ? `h-10 w-10 border border-[var(--canvas-border)] shadow-[0_1px_2px_rgba(0,0,0,0.06),0_4px_14px_rgba(0,0,0,0.06)] xl:w-auto xl:px-3.5 ${
          active
            ? 'bg-[var(--sidebar-item-active)] text-[var(--ink)]'
            : 'bg-[var(--canvas-bg)] text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
        }`
      : `h-9 min-w-9 border-0 px-2.5 sm:h-8 ${
          active
            ? 'bg-[var(--sidebar-item-active)] text-[var(--ink)]'
            : 'bg-transparent text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
        }`;
  const labelClass = variant === 'rail' ? 'hidden xl:inline' : 'hidden sm:inline';
  return (
    <button
      type="button"
      onClick={onClick}
      title={title ?? label}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      className={`${base} ${look}`}
    >
      {children}
      <span className={labelClass}>{label}</span>
      {badge}
    </button>
  );
}

function icon(Icon: typeof IconBrain, active: boolean, variant: WebNavProps['variant']) {
  return (
    <Icon
      size={16}
      aria-hidden="true"
      className={`shrink-0 transition-colors ${variant === 'bar' ? 'sm:h-3.5 sm:w-3.5' : ''} ${
        active ? 'text-[var(--sidebar-nav-icon-active)]' : 'text-[var(--sidebar-nav-icon)]'
      }`}
    />
  );
}

/** Web-only navigation (the desktop app keeps its own sidebar/top rail). */
export function WebNav({
  variant,
  current,
  activeTaskCount,
  connectionsAttention,
  user,
  orbLive,
  onSelect,
}: WebNavProps) {
  const isRail = variant === 'rail';
  const dotCorner = isRail ? 'absolute top-1.5 right-1.5 xl:hidden' : 'absolute top-1.5 right-1.5 sm:hidden';
  const dotInline = isRail ? 'hidden xl:inline-flex' : 'hidden sm:inline-flex';

  const avatar = (
    <button
      type="button"
      onClick={() => onSelect('general')}
      title={user ? `${user.name || user.email} · Settings` : 'Settings'}
      aria-label={user ? `${user.name || user.email} settings` : 'Account and settings'}
      aria-current={current === 'general' ? 'page' : undefined}
      className={`inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full p-0 transition-[transform,box-shadow] active:scale-[0.96] ${
        isRail
          ? 'h-10 w-10 border border-[var(--canvas-border)] bg-[var(--canvas-bg)] shadow-[0_1px_2px_rgba(0,0,0,0.06),0_4px_14px_rgba(0,0,0,0.06)]'
          : 'h-9 w-9 border-0 bg-transparent'
      }`}
    >
      <span
        className={`inline-flex h-6 w-6 items-center justify-center overflow-hidden rounded-full transition-shadow ${
          current === 'general' ? 'ring-1 ring-[var(--composer-border-focus)]' : 'hover:opacity-90'
        }`}
      >
        <UserAvatar src={user?.image} name={user?.name} email={user?.email} size="xs" />
      </span>
    </button>
  );

  const items = (
    <>
      <Pill variant={variant} label="Eevee" active={current === 'chat'} onClick={() => onSelect('chat')}>
        <span className="inline-flex h-5 w-5 items-center justify-center">
          <MiniOrb size="2xs" live={orbLive} />
        </span>
      </Pill>
      <Pill
        variant={variant}
        label="Tasks"
        active={current === 'tasks'}
        onClick={() => onSelect('tasks')}
        badge={
          activeTaskCount > 0 ? (
            <>
              <span className={`${dotCorner} h-1.5 w-1.5 rounded-full bg-[var(--ok)]`} aria-hidden="true" />
              <span className={dotInline}>
                <StatusDot tone="connected" />
              </span>
            </>
          ) : null
        }
      >
        {icon(IconChecklist, current === 'tasks', variant)}
      </Pill>
      <Pill
        variant={variant}
        label="Connections"
        title={connectionsAttention ?? 'Connections'}
        active={current === 'connections'}
        onClick={() => onSelect('connections')}
        badge={
          connectionsAttention ? (
            <span className={`${dotCorner} h-1.5 w-1.5 rounded-full bg-[var(--warn)]`} />
          ) : null
        }
      >
        {icon(IconPuzzle, current === 'connections', variant)}
      </Pill>
      <Pill variant={variant} label="Vault" active={current === 'vault'} onClick={() => onSelect('vault')}>
        {icon(IconKeyhole2, current === 'vault', variant)}
      </Pill>
      <Pill variant={variant} label="Memory" active={current === 'memory'} onClick={() => onSelect('memory')}>
        {icon(IconBrain, current === 'memory', variant)}
      </Pill>
    </>
  );

  if (isRail) {
    return (
      <nav
        aria-label="Primary"
        className="pointer-events-none fixed top-1/2 left-3 z-20 hidden -translate-y-1/2 flex-col items-start gap-2 pl-[env(safe-area-inset-left)] select-none md:flex xl:left-5"
      >
        <div className="pointer-events-auto flex flex-col items-start gap-2">
          {items}
          <div className="mt-2">{avatar}</div>
        </div>
      </nav>
    );
  }

  return (
    <nav
      aria-label="Primary"
      className="flex min-h-12 shrink-0 items-center justify-between gap-2 px-2.5 pb-[max(0.25rem,env(safe-area-inset-bottom))] select-none"
    >
      <div className="flex min-w-0 items-center gap-1">{items}</div>
      {avatar}
    </nav>
  );
}
