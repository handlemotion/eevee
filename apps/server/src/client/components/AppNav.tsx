import { IconArrowLeft } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowLeft';
import { IconChecklist } from '@central-icons-react/round-filled-radius-2-stroke-2/IconChecklist';
import { IconKeyhole2 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconKeyhole2';
import { IconPuzzle } from '@central-icons-react/round-filled-radius-2-stroke-2/IconPuzzle';
import { IconSettingsGear1 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconSettingsGear1';
import type { ReactNode } from 'react';
import type { SessionUser } from '../api.js';
import { StatusDot, UserAvatar } from './Primitives.js';

export type AppNavSection = 'chat' | 'tasks' | 'connections' | 'vault' | 'general';

/**
 * The shell has no nav rail: the main page is just the chat. The avatar (top right) opens the
 * settings pages, which then show as horizontal tabs along the top (`SectionTabs`).
 */
export interface AppNavProps {
  /** The section to highlight. Pass `tasks` while a task detail is open. */
  current: string;
  user: SessionUser | null;
  /** Tooltip text when a connection needs sign-in; null when none do. */
  connectionsAttention: string | null;
  onSelect: (section: AppNavSection) => void;
  /** Optional hook to prefetch the settings chunk on pointer-enter/focus. */
  onPrefetchSettings?: () => void;
  /** Desktop app: keep the avatar clickable inside the draggable title strip. */
  windowChrome?: boolean;
  /** Windows desktop: anchor controls on the far left (inverted) so native caption buttons sit top-right. */
  align?: 'right' | 'left';
  /** Extra controls shown beside the avatar (voice call, desktop update). */
  accessory?: ReactNode;
}

/** Avatar in the top corner (right on web/macOS, left on Windows). Opens Settings or returns to chat. */
export function AppNav({
  current,
  user,
  connectionsAttention,
  onSelect,
  onPrefetchSettings,
  windowChrome = false,
  align = 'right',
  accessory,
}: AppNavProps) {
  const inChat = current === 'chat';
  const name = user ? user.name || user.email : '';
  const isLeft = align === 'left';
  return (
    <div
      className={`fixed z-20 flex items-center gap-2 ${isLeft ? 'flex-row-reverse' : ''} ${
        windowChrome
          ? isLeft
            ? 'app-no-drag top-4 left-4'
            : 'app-no-drag top-4 right-4'
          : 'top-[max(1rem,env(safe-area-inset-top))] right-[max(1rem,env(safe-area-inset-right))]'
      }`}
    >
      {accessory}
      <button
        type="button"
        onClick={() => onSelect(inChat ? 'general' : 'chat')}
        onPointerEnter={inChat ? onPrefetchSettings : undefined}
        onFocus={inChat ? onPrefetchSettings : undefined}
        title={inChat ? (name ? `${name} · Settings (⌘,)` : 'Settings (⌘,)') : 'Back to chat'}
        aria-label={inChat ? 'Open settings' : 'Back to chat'}
        aria-expanded={!inChat}
        className="relative inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 transition-transform active:scale-[0.96]"
      >
        <span
          className={`inline-flex h-8 w-8 items-center justify-center overflow-hidden rounded-full transition-shadow ${
            inChat ? 'hover:opacity-90' : 'ring-2 ring-[var(--composer-border-focus)]'
          }`}
        >
          <UserAvatar src={user?.image} name={user?.name} email={user?.email} size="xs" className="!h-8 !w-8 !text-[13px]" />
        </span>
        {connectionsAttention && inChat ? (
          <span
            title={connectionsAttention}
            className="absolute top-0 right-0 h-2.5 w-2.5 rounded-full bg-[var(--warn)] ring-2 ring-[var(--canvas-bg)]"
          />
        ) : null}
      </button>
    </div>
  );
}

interface TabProps {
  label: string;
  title?: string;
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  badge?: ReactNode;
}

function Tab({ label, title, active, onClick, children, badge }: TabProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title ?? label}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      className={`relative inline-flex h-8 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-full border-0 px-3 text-[14px] leading-none whitespace-nowrap transition-[background-color,color,transform] active:scale-[0.96] ${
        active
          ? // Selected reads as the hover grey; hovering it again deepens to the old selected grey.
            'bg-[var(--sidebar-item-hover)] text-[var(--ink)] hover:bg-[var(--sidebar-item-active)]'
          : 'bg-transparent text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
      }`}
    >
      {children}
      {/* Phones show only the active tab's label so the row fits beside the avatar. */}
      <span className={active ? '' : 'hidden sm:inline'}>{label}</span>
      {badge}
    </button>
  );
}

function tabIcon(Icon: typeof IconChecklist, active: boolean) {
  return (
    <Icon
      size={16}
      aria-hidden="true"
      className={`shrink-0 transition-colors ${
        active ? 'text-[var(--sidebar-nav-icon-active)]' : 'text-[var(--sidebar-nav-icon)]'
      }`}
    />
  );
}

/** Settings pages as horizontal tabs along the top, with a way back to the chat. */
export function SectionTabs({
  current,
  activeTaskCount,
  connectionsAttention,
  onSelect,
  windowChrome = false,
  windowsChrome = false,
}: {
  current: string;
  activeTaskCount: number;
  connectionsAttention: string | null;
  onSelect: (section: AppNavSection) => void;
  windowChrome?: boolean;
  windowsChrome?: boolean;
}) {
  return (
    <header
      className={`pointer-events-none absolute inset-x-0 top-0 z-20 flex h-[68px] items-center select-none ${
        windowsChrome ? 'pl-14 pr-36 sm:px-36' : 'pr-16 pl-3 sm:px-16'
      }`}
    >
      {/* z-20 keeps the tabs above the desktop drag strip (z-10) so their top half stays clickable.
          Phones keep the row left of the avatar; wider screens center it. */}
      <nav
        aria-label="Settings sections"
        className={`pointer-events-auto flex max-w-full items-center gap-1 overflow-x-auto [scrollbar-width:none] sm:mx-auto ${
          windowChrome ? 'app-no-drag' : ''
        }`}
      >
        <button
          type="button"
          onClick={() => onSelect('chat')}
          title="Back to chat"
          aria-label="Back to chat"
          className="mr-1 inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--muted)] transition-[background-color,color,transform] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)] active:scale-[0.96]"
        >
          <IconArrowLeft size={16} aria-hidden="true" />
        </button>
        <Tab label="General" active={current === 'general'} onClick={() => onSelect('general')}>
          {tabIcon(IconSettingsGear1, current === 'general')}
        </Tab>
        <Tab
          label="Tasks"
          active={current === 'tasks'}
          onClick={() => onSelect('tasks')}
          badge={activeTaskCount > 0 ? <StatusDot tone="connected" /> : null}
        >
          {tabIcon(IconChecklist, current === 'tasks')}
        </Tab>
        <Tab
          label="Connections"
          title={connectionsAttention ?? 'Connections'}
          active={current === 'connections'}
          onClick={() => onSelect('connections')}
          badge={connectionsAttention ? <StatusDot tone="signing_in" /> : null}
        >
          {tabIcon(IconPuzzle, current === 'connections')}
        </Tab>
        <Tab label="Vault" active={current === 'vault'} onClick={() => onSelect('vault')}>
          {tabIcon(IconKeyhole2, current === 'vault')}
        </Tab>
      </nav>
    </header>
  );
}
