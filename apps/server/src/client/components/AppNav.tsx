import { IconBrain } from '@central-icons-react/round-filled-radius-2-stroke-2/IconBrain';
import { IconChecklist } from '@central-icons-react/round-filled-radius-2-stroke-2/IconChecklist';
import { IconKeyhole2 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconKeyhole2';
import { IconPuzzle } from '@central-icons-react/round-filled-radius-2-stroke-2/IconPuzzle';
import { Menu } from '@base-ui/react/menu';
import type { ReactNode } from 'react';
import type { SessionUser } from '../api.js';
import { MiniOrb } from './MiniOrb.js';
import { StatusDot, UserAvatar } from './SettingsKit.js';

export type AppNavSection = 'chat' | 'tasks' | 'connections' | 'vault' | 'memory' | 'general';

export interface AppNavProps {
  /**
   * `rail`: floating tabs down the left edge (wide screens: web and desktop).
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
  onSelect: (section: AppNavSection) => void;
  /** Desktop app: keep the top-right cluster inside the draggable title strip and clickable. */
  windowChrome?: boolean;
  /** Extra controls shown left of the avatar (voice status, desktop update). */
  accessory?: ReactNode;
  /**
   * Overview of devices, servers and running tasks. Wide screens show `overviewPanel` as a
   * persistent card under the avatar; narrower screens open `overview` (menu rows) from the avatar.
   */
  overview?: ReactNode;
  overviewPanel?: ReactNode;
}

interface PillProps {
  variant: AppNavProps['variant'];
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
      ? `h-7 border-0 px-2.5 ${
          active
            ? 'bg-[var(--sidebar-item-active)] text-[var(--ink)]'
            : 'bg-transparent text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
        }`
      : `h-9 min-w-9 border-0 px-2.5 sm:h-8 ${
          active
            ? 'bg-[var(--sidebar-item-active)] text-[var(--ink)]'
            : 'bg-transparent text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
        }`;
  const labelClass = variant === 'rail' ? '' : 'hidden sm:inline';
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

function icon(Icon: typeof IconBrain, active: boolean, variant: AppNavProps['variant']) {
  return (
    <Icon
      size={variant === 'rail' ? 14 : 16}
      aria-hidden="true"
      className={`shrink-0 transition-colors ${variant === 'bar' ? 'sm:h-3.5 sm:w-3.5' : ''} ${
        active ? 'text-[var(--sidebar-nav-icon-active)]' : 'text-[var(--sidebar-nav-icon)]'
      }`}
    />
  );
}

/** Primary navigation, shared by web and desktop so the two never drift. */
export function AppNav({
  variant,
  current,
  activeTaskCount,
  connectionsAttention,
  user,
  orbLive,
  onSelect,
  windowChrome = false,
  accessory,
  overview,
  overviewPanel,
}: AppNavProps) {
  const isRail = variant === 'rail';
  const dotCorner = isRail ? 'hidden' : 'absolute top-1.5 right-1.5 sm:hidden';
  const dotInline = isRail ? 'inline-flex' : 'hidden sm:inline-flex';

  const avatarClass = `group shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 transition-transform active:scale-[0.96] ${
    isRail ? 'h-7 w-7' : 'h-9 w-9'
  }`;
  const avatarFace = (
    <span
      className={`inline-flex h-6 w-6 items-center justify-center overflow-hidden rounded-full transition-[box-shadow,opacity] group-data-[popup-open]:ring-2 group-data-[popup-open]:ring-[var(--composer-border-focus)] ${
        current === 'general' ? 'ring-1 ring-[var(--composer-border-focus)]' : 'hover:opacity-90'
      }`}
    >
      <UserAvatar src={user?.image} name={user?.name} email={user?.email} size="xs" />
    </span>
  );
  const settingsAvatar = (className = '') => (
    <button
      type="button"
      onClick={() => onSelect('general')}
      title={user ? `${user.name || user.email} · Settings` : 'Settings'}
      aria-label={user ? `${user.name || user.email} settings` : 'Account and settings'}
      aria-current={current === 'general' ? 'page' : undefined}
      className={`${avatarClass} ${className}`}
    >
      {avatarFace}
    </button>
  );
  const menuAvatar = (className = '') => (
    <Menu.Root modal={false}>
      <Menu.Trigger
        title={user ? `${user.name || user.email} · Overview` : 'Overview'}
        aria-label="Overview"
        className={`${avatarClass} ${className}`}
      >
        {avatarFace}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner
          side={isRail ? 'bottom' : 'top'}
          align="end"
          sideOffset={8}
          collisionPadding={12}
          className={`z-50 ${windowChrome ? 'app-no-drag' : ''}`}
        >
          <Menu.Popup className="ui-popup w-[264px] max-w-[calc(100vw-24px)] overflow-hidden rounded-[14px] p-1 outline-none">
            {overview}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
  // Rail: wide screens keep the overview open as a card, so the avatar goes straight to Settings there.
  const avatar = !overview ? (
    settingsAvatar('inline-flex')
  ) : isRail && overviewPanel ? (
    <>
      {menuAvatar('inline-flex xl:hidden')}
      {settingsAvatar('hidden xl:inline-flex')}
    </>
  ) : (
    menuAvatar('inline-flex')
  );

  const items = (
    <>
      <Pill variant={variant} label="Chat" active={current === 'chat'} onClick={() => onSelect('chat')}>
        {/* Fit the 18px orb into the same 14px slot as the other tab icons so padding and labels line up. */}
        <span className={`inline-flex shrink-0 items-center justify-center ${isRail ? 'h-3.5 w-3.5' : 'h-4 w-4'}`}>
          <span className={`inline-flex ${isRail ? 'scale-[0.78]' : 'scale-[0.89]'}`}>
            <MiniOrb size="2xs" live={orbLive} />
          </span>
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
          connectionsAttention ? <span className={`${dotCorner} h-1.5 w-1.5 rounded-full bg-[var(--warn)]`} /> : null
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
      <>
        <nav
          aria-label="Primary"
          className="pointer-events-none fixed top-1/2 left-3 z-20 hidden -translate-y-1/2 flex-col items-start gap-1 pl-[env(safe-area-inset-left)] select-none md:flex"
        >
          <div className="pointer-events-auto flex flex-col items-start gap-1">{items}</div>
        </nav>
        <div
          className={`fixed z-20 hidden items-center gap-2 md:flex ${
            windowChrome
              ? 'app-no-drag top-4 right-4'
              : 'top-[max(1rem,env(safe-area-inset-top))] right-[max(1rem,env(safe-area-inset-right))]'
          }`}
        >
          {accessory}
          {avatar}
        </div>
        {overviewPanel ? (
          <aside
            aria-label="Overview"
            className={`fixed right-4 z-20 hidden w-[248px] overflow-hidden rounded-[14px] p-1 ui-panel xl:block ${
              windowChrome ? 'app-no-drag top-[60px]' : 'top-[max(3.75rem,calc(env(safe-area-inset-top)+2.75rem))]'
            }`}
          >
            {overviewPanel}
          </aside>
        ) : null}
      </>
    );
  }

  return (
    <nav
      aria-label="Primary"
      className="flex min-h-12 shrink-0 items-center justify-between gap-2 px-2.5 pb-[max(0.25rem,env(safe-area-inset-bottom))] select-none"
    >
      <div className="flex min-w-0 items-center gap-1">{items}</div>
      <div className="flex shrink-0 items-center gap-2">
        {accessory}
        {avatar}
      </div>
    </nav>
  );
}
