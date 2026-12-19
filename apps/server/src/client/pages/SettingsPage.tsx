import { useCallback, useEffect, useState } from 'react';
import {
  api,
  type AntigravityStatus,
  type BoatStatus,
  type Computer,
  type SecretItem,
  type SessionUser,
} from '../api.js';
import { DormantOrb, EeveeOrb } from '../components/Orb.js';
import { notify } from '../components/Toast.js';
import {
  Button,
  IconBadge,
  Menu,
  RowDivider,
  SettingsCard,
  SettingsDialog,
  SettingsSection,
  StatusDot,
  TextInput,
  ThemeSelect,
  type ThemeMode,
} from '../components/UiPrimitives.js';
import {
  AppleIcon,
  BoatAppIcon,
  CheckIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  GeminiIcon,
  GoogleIcon,
  MacbookIcon,
  WindowsIcon,
} from '../icons.js';

function getInitialTheme(): ThemeMode {
  const saved = localStorage.getItem('eevee.theme');
  if (saved === 'light' || saved === 'dark') return saved;
  return 'system';
}

function applyThemeToDocument(mode: ThemeMode) {
  const root = document.documentElement;
  root.classList.add('theme-switching');
  if (mode === 'light' || mode === 'dark') {
    root.setAttribute('data-theme', mode);
    localStorage.setItem('eevee.theme', mode);
  } else {
    root.removeAttribute('data-theme');
    localStorage.removeItem('eevee.theme');
  }
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      root.classList.remove('theme-switching');
    });
  });
}

function deviceProvider(platform?: string) {
  const p = String(platform || '').toLowerCase();
  if (p.includes('darwin') || p.includes('mac')) {
    const arch = p.includes('arm64') ? 'Apple Silicon' : p.includes('x64') ? 'Intel' : '';
    return { icon: <AppleIcon />, label: arch ? `macOS · ${arch}` : 'macOS' };
  }
  if (p.includes('win')) {
    return { icon: <WindowsIcon />, label: 'Windows' };
  }
  if (p.includes('linux')) {
    return { icon: <MacbookIcon />, label: 'Linux' };
  }
  return { icon: <MacbookIcon />, label: platform || 'Desktop' };
}

function formatLastSeen(ts?: number) {
  if (!ts) return 'Offline';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Active now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function SettingsPage({
  user,
  onSignedOut,
}: {
  user: SessionUser;
  onSignedOut: () => void;
}) {
  const displayName = user.name?.trim()
    ? `${user.name.trim().split(/\s+/)[0]}’s Eevee`
    : 'Eevee';

  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);

  // Google Antigravity state
  const [agy, setAgy] = useState<AntigravityStatus | null>(null);
  const [agyStarting, setAgyStarting] = useState(false);
  const [agyDisconnecting, setAgyDisconnecting] = useState(false);
  const [agyDialogOpen, setAgyDialogOpen] = useState(false);
  const [agyCallback, setAgyCallback] = useState('');
  const [agyFinishing, setAgyFinishing] = useState(false);
  const [agyError, setAgyError] = useState('');

  // Boat.dev state
  const [boat, setBoat] = useState<BoatStatus | null>(null);
  const [boatBusy, setBoatBusy] = useState(false);
  const [boatError, setBoatError] = useState(
    () => new URLSearchParams(window.location.search).get('boat_error') ?? '',
  );

  // Gemini API Key state
  const [hasGeminiKey, setHasGeminiKey] = useState(false);
  const [geminiDialogOpen, setGeminiDialogOpen] = useState(false);
  const [geminiKeyVal, setGeminiKeyVal] = useState('');
  const [geminiBusy, setGeminiBusy] = useState(false);
  const [geminiError, setGeminiError] = useState('');

  // Signed-in devices
  const [computers, setComputers] = useState<Computer[] | null>(null);
  const [computersError, setComputersError] = useState('');
  const [copiedDeviceId, setCopiedDeviceId] = useState<string | null>(null);

  useEffect(() => {
    document.title = 'Eevee';
  }, []);

  const loadAgy = useCallback(async () => {
    try {
      const st = await api<AntigravityStatus>('/v1/antigravity/status');
      setAgy(st);
      if (st.error) {
        setAgyError(st.error);
        notify.error('Google Antigravity error', { description: st.error, id: 'agy-error' });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to load status';
      setAgyError(msg);
      notify.error('Google Antigravity error', { description: msg, id: 'agy-error' });
    }
  }, []);

  const loadBoat = useCallback(async () => {
    try {
      const st = await api<BoatStatus>('/v1/boat/status');
      setBoat(st);
      if (st.lastFailure?.reason) {
        const msg = `Last refresh warning: ${st.lastFailure.reason}`;
        setBoatError(msg);
        notify.error('Boat.dev refresh failed', { description: st.lastFailure.reason, id: 'boat-error' });
      } else if (!st.connected && st.revoked?.reason) {
        setBoatError(st.revoked.reason);
        notify.error('Boat.dev disconnected', { description: st.revoked.reason, id: 'boat-error' });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to load Boat.dev status';
      setBoatError(msg);
      notify.error('Boat.dev error', { description: msg, id: 'boat-error' });
    }
  }, []);

  useEffect(() => {
    const boatErrParam = new URLSearchParams(window.location.search).get('boat_error');
    if (boatErrParam) {
      notify.error('Boat.dev sign-in failed', { description: boatErrParam, id: 'boat-oauth-err' });
    }
  }, []);

  const loadGeminiKey = useCallback(async () => {
    try {
      const { secrets } = await api<{ secrets: SecretItem[] }>('/v1/secrets');
      setHasGeminiKey(secrets.some((s) => s.name === 'GEMINI_API_KEY'));
    } catch {
      // Ignore transient errors
    }
  }, []);

  const loadComputers = useCallback(async () => {
    try {
      const { computers: list } = await api<{ computers: Computer[] }>('/v1/computers');
      setComputers(list);
      setComputersError('');
    } catch (e) {
      setComputers([]);
      setComputersError(e instanceof Error ? e.message : 'Failed to load devices');
    }
  }, []);

  useEffect(() => {
    void loadAgy();
    void loadBoat();
    void loadGeminiKey();
    void loadComputers();
  }, [loadAgy, loadBoat, loadGeminiKey, loadComputers]);

  function handleThemeChange(next: ThemeMode) {
    setTheme(next);
    applyThemeToDocument(next);
  }

  async function handleAgyStart() {
    setAgyStarting(true);
    setAgyError('');
    try {
      await api('/v1/antigravity/sign-in', { method: 'POST', body: '{}' });
      await loadAgy();
      setAgyCallback('');
      setAgyDialogOpen(true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not start sign-in';
      setAgyError(msg);
      notify.error('Could not start sign-in', { description: msg });
    } finally {
      setAgyStarting(false);
    }
  }

  async function handleAgyFinish(e: React.FormEvent) {
    e.preventDefault();
    setAgyFinishing(true);
    setAgyError('');
    try {
      await api('/v1/antigravity/sign-in/finish', {
        method: 'POST',
        body: JSON.stringify({ url: agyCallback.trim() }),
      });
      setAgyCallback('');
      setAgyDialogOpen(false);
      await loadAgy();
      notify.success('Google Antigravity connected', {
        description: 'Your Google AI subscription is ready to use.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not complete sign-in';
      setAgyError(msg);
      notify.error('Sign-in failed', { description: msg });
    } finally {
      setAgyFinishing(false);
    }
  }

  async function handleAgyDisconnect() {
    setAgyDisconnecting(true);
    setAgyError('');
    try {
      await api('/v1/antigravity', { method: 'DELETE' });
      await loadAgy();
      notify.success('Google Antigravity disconnected');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not disconnect';
      setAgyError(msg);
      notify.error('Could not disconnect', { description: msg });
    } finally {
      setAgyDisconnecting(false);
    }
  }

  async function handleBoatConnect() {
    setBoatBusy(true);
    setBoatError('');
    try {
      const { url } = await api<{ url: string }>('/v1/boat/connect', {
        method: 'POST',
        body: JSON.stringify({ returnTo: '/' }),
      });
      window.location.href = url;
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not connect Boat.dev';
      setBoatError(msg);
      notify.error('Boat.dev connection failed', { description: msg });
      setBoatBusy(false);
    }
  }

  async function handleBoatDisconnect() {
    setBoatBusy(true);
    setBoatError('');
    try {
      await api('/v1/boat', { method: 'DELETE' });
      await loadBoat();
      notify.success('Boat.dev disconnected');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not disconnect Boat.dev';
      setBoatError(msg);
      notify.error('Could not disconnect Boat.dev', { description: msg });
    } finally {
      setBoatBusy(false);
    }
  }

  async function handleGeminiSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = geminiKeyVal.trim();
    if (!trimmed) return;
    setGeminiBusy(true);
    setGeminiError('');
    try {
      await api('/v1/secrets', {
        method: 'PUT',
        body: JSON.stringify({ name: 'GEMINI_API_KEY', value: trimmed }),
      });
      setGeminiKeyVal('');
      setGeminiDialogOpen(false);
      await loadGeminiKey();
      notify.success('Gemini API key saved', {
        description: 'Encrypted and ready for voice and fallback tasks.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not save API key';
      setGeminiError(msg);
      notify.error('Could not save API key', { description: msg });
    } finally {
      setGeminiBusy(false);
    }
  }

  async function handleGeminiRemove() {
    setGeminiBusy(true);
    setGeminiError('');
    try {
      await api('/v1/secrets/GEMINI_API_KEY', { method: 'DELETE' });
      setGeminiKeyVal('');
      setGeminiDialogOpen(false);
      await loadGeminiKey();
      notify.success('Gemini API key removed');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not remove API key';
      setGeminiError(msg);
      notify.error('Could not remove API key', { description: msg });
    } finally {
      setGeminiBusy(false);
    }
  }

  async function handleSignOut() {
    await fetch('/api/auth/sign-out', { method: 'POST', credentials: 'include' });
    onSignedOut();
  }

  function handleCopyDeviceId(id: string) {
    if (navigator.clipboard && id) {
      navigator.clipboard.writeText(id).catch(() => {});
    }
    setCopiedDeviceId(id);
    notify.success('Device ID copied', { description: id, id: 'copy-device-id', duration: 2500 });
    window.setTimeout(() => {
      setCopiedDeviceId((cur) => (cur === id ? null : cur));
    }, 1500);
  }

  const agyConnected = Boolean(agy?.connected);
  const agySigningIn = !agyConnected && agy?.state === 'signing_in' && Boolean(agy?.url);
  const agyTone = agyConnected ? 'connected' : agySigningIn ? 'signing_in' : 'idle';
  const agySubtitle = agyConnected
    ? `${agy?.models?.length ?? 0} models available`
    : agySigningIn
      ? 'Complete Google sign-in'
      : 'Use your Google AI subscription';

  return (
    <div className="min-h-dvh px-4 pt-12 pb-[72px] flex justify-center">
      <main className="w-full max-w-[450px] flex flex-col gap-5">
        {/* Hero */}
        <header className="flex flex-col items-center gap-4 pt-3 pb-4 text-center">
          <EeveeOrb />
          <div className="flex flex-col items-center gap-1">
            <h1 className="m-0 text-[17px] font-normal leading-[1.2] text-[var(--text)] text-balance">
              {displayName}
            </h1>
            <p className="m-0 text-[12.5px] font-normal leading-[1.25] text-[var(--muted)]">
              {user.email}
            </p>
          </div>
        </header>

        {/* Primary Connections & API Key */}
        <SettingsSection>
          <SettingsCard>
            {/* Google Antigravity */}
            <div className="flex items-center justify-between gap-3 h-[56px] px-3">
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <IconBadge>
                  <GoogleIcon />
                </IconBadge>
                <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <div className="flex items-center gap-[7px] min-w-0">
                    <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                      Google Antigravity
                    </span>
                    <StatusDot
                      tone={agyTone}
                      title={agyConnected ? 'Connected' : agySigningIn ? 'Signing in' : 'Signed out'}
                    />
                  </div>
                  <span className="text-[12px] text-[var(--muted)] truncate">{agySubtitle}</span>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {agyConnected ? (
                  <Button
                    variant="danger"
                    disabled={agyDisconnecting}
                    onClick={() => void handleAgyDisconnect()}
                  >
                    {agyDisconnecting ? 'Disconnecting…' : 'Disconnect'}
                  </Button>
                ) : agySigningIn ? (
                  <Button variant="primary" onClick={() => setAgyDialogOpen(true)}>
                    Continue
                  </Button>
                ) : (
                  <Button disabled={agyStarting} onClick={() => void handleAgyStart()}>
                    {agyStarting ? 'Starting…' : 'Sign in'}
                  </Button>
                )}
              </div>
            </div>

            <RowDivider />

            {/* Boat.dev */}
            <div className="flex items-center justify-between gap-3 h-[56px] px-3">
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <BoatAppIcon />
                <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <div className="flex items-center gap-[7px] min-w-0">
                    <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                      Boat.dev
                    </span>
                    <StatusDot
                      tone={boat?.connected ? 'connected' : 'idle'}
                      title={
                        boat?.connected
                          ? 'Connected'
                          : boat?.oauthConfigured === false
                            ? 'Setup required'
                            : 'Not connected'
                      }
                    />
                  </div>
                  <span
                    title={boatError || undefined}
                    className={`text-[12px] truncate ${
                      boatError ? 'text-[var(--err)]' : 'text-[var(--muted)]'
                    }`}
                  >
                    {boatError || 'Isolated cloud sandboxes'}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {boat?.connected ? (
                  <Button
                    variant="danger"
                    disabled={boatBusy}
                    onClick={() => void handleBoatDisconnect()}
                  >
                    Disconnect
                  </Button>
                ) : (
                  <Button
                    disabled={boatBusy || boat?.oauthConfigured === false}
                    onClick={() => void handleBoatConnect()}
                  >
                    Connect
                  </Button>
                )}
              </div>
            </div>

            <RowDivider />

            {/* Gemini API Key */}
            <div className="flex items-center justify-between gap-3 h-[52px] px-3">
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <IconBadge>
                  <GeminiIcon />
                </IconBadge>
                <div className="flex items-center gap-[7px] min-w-0">
                  <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                    Gemini API Key
                  </span>
                  <StatusDot
                    tone={hasGeminiKey ? 'connected' : 'idle'}
                    title={hasGeminiKey ? 'Saved' : 'Not set'}
                  />
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Button
                  onClick={() => {
                    setGeminiError('');
                    setGeminiKeyVal('');
                    setGeminiDialogOpen(true);
                  }}
                >
                  Manage
                </Button>
              </div>
            </div>
          </SettingsCard>
        </SettingsSection>

        {/* Signed-in Devices */}
        <SettingsSection title="Signed in">
          <SettingsCard>
            {computers === null ? (
              <div className="min-h-[52px] flex items-center px-3 py-3 text-[12.5px] text-[var(--muted)]">
                Loading…
              </div>
            ) : computersError ? (
              <div className="min-h-[52px] flex items-center px-3 py-3 text-[12.5px] text-[var(--err)]">
                {computersError}
              </div>
            ) : computers.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-3 py-[38px] px-5 text-center">
                <DormantOrb />
                <p className="m-0 text-[13px] font-normal text-[var(--muted)]">
                  No devices signed in
                </p>
              </div>
            ) : (
              computers.map((c, idx) => {
                const online = Date.now() - c.lastSeenAt < 60_000;
                const provider = deviceProvider(c.platform);
                const sub = [provider.label, formatLastSeen(c.lastSeenAt)]
                  .filter(Boolean)
                  .join(' · ');
                const copied = copiedDeviceId === c.id;

                return (
                  <div key={c.id}>
                    {idx > 0 ? <RowDivider /> : null}
                    <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <IconBadge>{provider.icon}</IconBadge>
                        <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                          <div className="flex items-center gap-[7px] min-w-0">
                            <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                              {c.name}
                            </span>
                            <StatusDot
                              tone={online ? 'online' : 'idle'}
                              title={online ? 'Online' : 'Offline'}
                            />
                          </div>
                          <span className="text-[12px] text-[var(--muted)] truncate">{sub}</span>
                        </div>
                      </div>

                      <Menu.Root>
                        <Menu.Trigger
                          aria-label={`Options for ${c.name}`}
                          className="inline-flex items-center justify-center w-7 h-7 p-0 border-0 rounded-[7px] bg-transparent text-[var(--muted)] cursor-pointer shrink-0 transition-[background-color,color] duration-150 ease-out hover:bg-[var(--btn-bg)] hover:text-[var(--text)] data-[popup-open]:bg-[var(--btn-bg)] data-[popup-open]:text-[var(--text)]"
                        >
                          <EllipsisIcon />
                        </Menu.Trigger>
                        <Menu.Portal>
                          <Menu.Positioner sideOffset={6} align="end" className="z-50">
                            <Menu.Popup className="ui-popup min-w-[176px] rounded-[10px] p-1 outline-none">
                              <Menu.Item
                                onClick={() => handleCopyDeviceId(c.id)}
                                className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--text)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                              >
                                <span className="inline-flex items-center gap-2">
                                  <span className="text-[var(--muted)]">
                                    {copied ? <CheckIcon /> : <CopyIcon />}
                                  </span>
                                  <span>{copied ? 'Copied ID' : 'Copy device ID'}</span>
                                </span>
                              </Menu.Item>
                            </Menu.Popup>
                          </Menu.Positioner>
                        </Menu.Portal>
                      </Menu.Root>
                    </div>
                  </div>
                );
              })
            )}
          </SettingsCard>
        </SettingsSection>

        {/* General */}
        <SettingsSection title="General">
          <SettingsCard>
            <div className="flex items-center justify-between gap-3 h-[52px] px-3">
              <span className="text-[13.5px] font-normal text-[var(--text)]">Theme</span>
              <ThemeSelect value={theme} onChange={handleThemeChange} />
            </div>
            <RowDivider />
            <div className="flex items-center justify-between gap-3 h-[52px] px-3">
              <span className="text-[13.5px] font-normal text-[var(--text)]">Account</span>
              <Button variant="danger" onClick={() => void handleSignOut()}>
                Sign out
              </Button>
            </div>
          </SettingsCard>
        </SettingsSection>
      </main>

      {/* Google Antigravity Sign-in Dialog */}
      <SettingsDialog
        open={agyDialogOpen}
        onOpenChange={setAgyDialogOpen}
        title="Sign in to Google Antigravity"
        description={
          agy?.url
            ? 'Open Google to authorize, then paste the authorization code or callback URL below.'
            : 'Unable to start Google Antigravity sign-in.'
        }
      >
        {agy?.url ? (
          <form onSubmit={handleAgyFinish} className="flex flex-col gap-3">
            <a
              href={agy.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-[7px] bg-[var(--btn-prominent-bg)] text-[var(--text)] text-[13px] no-underline select-none transition-[background-color,transform] duration-150 ease-out hover:bg-[var(--btn-prominent-hover)] active:scale-[0.98]"
            >
              <span>Open Google</span>
              <ExternalLinkIcon className="text-[var(--muted)]" />
            </a>

            <TextInput
              value={agyCallback}
              onChange={(e) => {
                setAgyCallback(e.target.value);
                setAgyError('');
              }}
              placeholder="Paste authorization code or callback URL…"
              autoFocus
              disabled={agyFinishing}
              required
            />

            {agyError ? (
              <div role="alert" className="text-[12.5px] text-[var(--err)]">
                {agyError}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button onClick={() => setAgyDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={agyFinishing}>
                {agyFinishing ? 'Finishing…' : 'Finish'}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-col gap-3">
            {agyError ? (
              <div role="alert" className="text-[12.5px] text-[var(--err)]">
                {agyError}
              </div>
            ) : null}
            <div className="flex items-center justify-end">
              <Button onClick={() => setAgyDialogOpen(false)}>Close</Button>
            </div>
          </div>
        )}
      </SettingsDialog>

      {/* Gemini API Key Dialog */}
      <SettingsDialog
        open={geminiDialogOpen}
        onOpenChange={setGeminiDialogOpen}
        title="Gemini API Key"
        description={
          hasGeminiKey
            ? 'Replace or remove your saved Gemini API key.'
            : 'Add a Gemini API key for voice and fallback tasks.'
        }
      >
        <form onSubmit={handleGeminiSave} className="flex flex-col gap-3">
          <TextInput
            type="password"
            value={geminiKeyVal}
            onChange={(e) => {
              setGeminiKeyVal(e.target.value);
              setGeminiError('');
            }}
            placeholder="Paste Gemini API key…"
            autoComplete="off"
            autoFocus
            disabled={geminiBusy}
            required
          />

          {geminiError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {geminiError}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 pt-1">
            <div>
              {hasGeminiKey ? (
                <Button
                  variant="danger"
                  disabled={geminiBusy}
                  onClick={() => void handleGeminiRemove()}
                >
                  Remove
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button disabled={geminiBusy} onClick={() => setGeminiDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={geminiBusy}>
                {geminiBusy ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </form>
      </SettingsDialog>
    </div>
  );
}
