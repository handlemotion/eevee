import { Menu } from '@base-ui/react/menu';
import { IconChevronRightSmall } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconChevronRightSmall';
import { IconMacbook } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconMacbook';
import { IconSettingsGear1 } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconSettingsGear1';
import { IconTelevision } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconTelevision';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, type Computer, type McpConnection } from '../api.js';
import { ServiceFavicon, StatusDot } from './SettingsKit.js';

export interface OverviewTask {
  id: string;
  title: string;
  status: string;
  createdAt: number;
}

export interface OverviewMenuProps {
  /** Enabled MCP connections (servers). */
  connections: McpConnection[];
  /** Tasks that are queued, running or paused. */
  runningTasks: OverviewTask[];
  onOpenTask: (id: string) => void;
  onOpenSection: (section: 'tasks' | 'connections' | 'general') => void;
}

const MAX_ROWS = 4;
const ONLINE_WINDOW_MS = 60_000;
const DEVICE_REFRESH_MS = 30_000;

/**
 * The overview renders either inside a Base UI menu (opened from the avatar on narrow screens)
 * or as a plain floating panel (always visible on wide screens). Rows pick the right element.
 */
const InMenuContext = createContext(false);

// Kept between mounts so the list doesn't flash empty.
let cachedDevices: Computer[] | null = null;

function useDevices(): Computer[] | null {
  const [devices, setDevices] = useState<Computer[] | null>(cachedDevices);
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      if (document.visibilityState !== 'visible') return;
      api<{ computers: Computer[] }>('/v1/computers')
        .then(({ computers }) => {
          cachedDevices = computers;
          if (!cancelled) setDevices(computers);
        })
        .catch(() => {
          // Keep whatever we showed last; the Settings page reports real errors.
        });
    };
    load();
    const timer = window.setInterval(load, DEVICE_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);
  return devices;
}

function isDeviceOnline(device: Computer): boolean {
  if (device.kind === 'tv') return Boolean(device.settings?.tvIp);
  return Date.now() - device.lastSeenAt < ONLINE_WINDOW_MS;
}

/** Server URLs are often `mcp.example.com`; the favicon lives on the brand's own domain. */
function brandUrl(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^(?:[a-z0-9-]+\.)?mcp\./i, '');
    return `https://${host}`;
  } catch {
    return url;
  }
}

function formatAgo(ts: number): string {
  const mins = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

const itemClass =
  'flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 bg-transparent px-2 text-left text-[13px] text-[var(--text)] outline-none select-none hover:bg-[var(--row-hover)] focus-visible:bg-[var(--row-hover)] data-[highlighted]:bg-[var(--row-hover)]';

function Item({ onClick, className = '', children }: { onClick: () => void; className?: string; children: ReactNode }) {
  const inMenu = useContext(InMenuContext);
  return inMenu ? (
    <Menu.Item onClick={onClick} className={`${itemClass} ${className}`}>
      {children}
    </Menu.Item>
  ) : (
    <button type="button" onClick={onClick} className={`${itemClass} ${className}`}>
      {children}
    </button>
  );
}

function Group({ label, count, children }: { label: string; count?: number; children: ReactNode }) {
  const inMenu = useContext(InMenuContext);
  const labelClass =
    'flex h-7 items-center justify-between px-2 text-[11.5px] font-medium text-[var(--muted)] select-none';
  const labelBody = (
    <>
      <span>{label}</span>
      {count ? <span className="tabular-nums">{count}</span> : null}
    </>
  );
  return inMenu ? (
    <Menu.Group className="flex flex-col py-1">
      <Menu.GroupLabel className={labelClass}>{labelBody}</Menu.GroupLabel>
      {children}
    </Menu.Group>
  ) : (
    <div role="group" aria-label={label} className="flex flex-col py-1">
      <div className={labelClass}>{labelBody}</div>
      {children}
    </div>
  );
}

function Separator() {
  const inMenu = useContext(InMenuContext);
  // -mx-1 bleeds past the container's p-1 so the rule runs edge to edge.
  const cls = '-mx-1 my-0.5 h-px bg-[var(--canvas-border)]';
  return inMenu ? <Menu.Separator className={cls} /> : <div role="separator" className={cls} />;
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="flex h-8 items-center px-2 text-[12.5px] text-[var(--muted)] select-none">{children}</div>;
}

function MoreItem({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Item onClick={onClick} className="text-[12.5px] text-[var(--muted)]">
      <span className="flex-1">{label}</span>
      <IconChevronRightSmall size={14} aria-hidden="true" className="shrink-0 opacity-70" />
    </Item>
  );
}

function OverviewBody({ connections, runningTasks, onOpenTask, onOpenSection }: OverviewMenuProps) {
  const devices = useDevices();
  const onlineDevices = devices?.filter(isDeviceOnline).length ?? 0;

  return (
    <div className="flex flex-col">
      <Group label="Devices" count={onlineDevices || undefined}>
        {devices === null ? (
          <Empty>Loading…</Empty>
        ) : devices.length === 0 ? (
          <Empty>No devices signed in</Empty>
        ) : (
          devices.slice(0, MAX_ROWS).map((d) => {
            const online = isDeviceOnline(d);
            const DeviceIcon = d.kind === 'tv' ? IconTelevision : IconMacbook;
            return (
              <Item key={d.id} onClick={() => onOpenSection('general')}>
                <DeviceIcon size={16} aria-hidden="true" className="shrink-0 text-[var(--muted)]" />
                <span className="min-w-0 flex-1 truncate">{d.name}</span>
                <StatusDot tone={online ? 'online' : 'idle'} title={online ? 'Online' : 'Offline'} />
              </Item>
            );
          })
        )}
      </Group>

      <Separator />

      <Group label="Servers" count={connections.length || undefined}>
        {connections.length === 0 ? (
          <MoreItem label="Connect a server" onClick={() => onOpenSection('connections')} />
        ) : (
          <>
            {connections.slice(0, MAX_ROWS).map((c) => {
              const tone =
                c.state === 'connected'
                  ? 'connected'
                  : c.state === 'auth_required' || c.state === 'authorizing'
                    ? 'signing_in'
                    : c.state === 'error'
                      ? 'error'
                      : 'idle';
              return (
                <Item key={c.id} onClick={() => onOpenSection('connections')}>
                  <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center overflow-hidden [&_img]:!h-4 [&_img]:!w-4">
                    <ServiceFavicon url={brandUrl(c.url)} />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                  {c.state === 'auth_required' ? (
                    <span className="text-[12px] text-[var(--muted)]">Sign in</span>
                  ) : null}
                  <StatusDot tone={tone} />
                </Item>
              );
            })}
            {connections.length > MAX_ROWS ? (
              <MoreItem label={`${connections.length - MAX_ROWS} more`} onClick={() => onOpenSection('connections')} />
            ) : null}
          </>
        )}
      </Group>

      <Separator />

      <Group label="Running tasks" count={runningTasks.length || undefined}>
        {runningTasks.length === 0 ? (
          <Empty>Nothing running</Empty>
        ) : (
          <>
            {runningTasks.slice(0, MAX_ROWS).map((t) => (
              <Item key={t.id} onClick={() => onOpenTask(t.id)}>
                <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                  <StatusDot tone={t.status === 'paused' ? 'signing_in' : 'connected'} />
                </span>
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                <span className="shrink-0 text-[12px] text-[var(--muted)] tabular-nums">{formatAgo(t.createdAt)}</span>
              </Item>
            ))}
            {runningTasks.length > MAX_ROWS ? (
              <MoreItem label={`${runningTasks.length - MAX_ROWS} more`} onClick={() => onOpenSection('tasks')} />
            ) : null}
          </>
        )}
      </Group>

      <Separator />

      <div className="py-1">
        <Item onClick={() => onOpenSection('general')}>
          <IconSettingsGear1 size={16} aria-hidden="true" className="shrink-0 text-[var(--muted)]" />
          <span className="flex-1">Settings</span>
        </Item>
      </div>
    </div>
  );
}

/** Overview rows for a Base UI menu popup (avatar dropdown on narrow screens). */
export function OverviewMenu(props: OverviewMenuProps) {
  return (
    <InMenuContext.Provider value>
      <OverviewBody {...props} />
    </InMenuContext.Provider>
  );
}

/** The same overview as a persistent floating card (wide screens). */
export function OverviewPanel(props: OverviewMenuProps) {
  return (
    <InMenuContext.Provider value={false}>
      <OverviewBody {...props} />
    </InMenuContext.Provider>
  );
}
