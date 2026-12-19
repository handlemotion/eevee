import { useCallback, useEffect, useState } from 'react';
import { api, type McpAuthMode, type McpConnection } from '../api.js';
import {
  EllipsisIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon,
} from '../icons.js';
import { notify } from './Toast.js';
import {
  Button,
  IconBadge,
  InlineSelect,
  Menu,
  RowDivider,
  SettingsCard,
  SettingsDialog,
  SettingsSection,
  StatusDot,
  TextInput,
  ToggleSwitch,
} from './UiPrimitives.js';

const AUTH_MODE_OPTIONS: Array<{ value: McpAuthMode; label: string }> = [
  { value: 'auto', label: 'Auto (OAuth)' },
  { value: 'oauth', label: 'OAuth 2.1' },
  { value: 'token', label: 'Bearer token' },
  { value: 'none', label: 'None' },
];

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}

function faviconUrlFor(rawUrl: string): string | null {
  try {
    const { hostname } = new URL(rawUrl);
    if (!hostname || hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
      return null;
    }
    return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=64`;
  } catch {
    return null;
  }
}

function McpServerIcon({ url }: { url: string }) {
  const [failed, setFailed] = useState(false);
  const src = faviconUrlFor(url);

  useEffect(() => {
    setFailed(false);
  }, [url]);

  if (!src || failed) {
    return <PlugIcon />;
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

function statusTone(conn: McpConnection): 'connected' | 'signing_in' | 'error' | 'idle' {
  if (!conn.enabled) return 'idle';
  if (conn.state === 'connected') return 'connected';
  if (conn.state === 'auth_required' || conn.state === 'authorizing') return 'signing_in';
  if (conn.state === 'error') return 'error';
  return 'idle';
}

function statusTitle(conn: McpConnection): string {
  if (!conn.enabled) return 'Disabled';
  if (conn.state === 'connected') return 'Connected';
  if (conn.state === 'auth_required') return 'Sign-in required';
  if (conn.state === 'authorizing') return 'Authorizing';
  if (conn.state === 'error') return 'Connection error';
  return 'Disconnected';
}

function connectionSubtitle(conn: McpConnection): { text: string; isError: boolean } {
  const host = hostOf(conn.url);
  if (!conn.enabled) return { text: `${host} · Disabled`, isError: false };
  if (conn.state === 'connected') {
    const enabledCount = conn.tools.filter((t) => t.enabled).length;
    const toolLabel = `${enabledCount} tool${enabledCount === 1 ? '' : 's'}`;
    return { text: `${host} · ${toolLabel}`, isError: false };
  }
  if (conn.state === 'auth_required') {
    return { text: conn.error || `${host} · Sign in to connect`, isError: false };
  }
  if (conn.state === 'authorizing') {
    return { text: `${host} · Finish OAuth sign-in`, isError: false };
  }
  if (conn.state === 'error') {
    return { text: conn.error || `${host} · Connection failed`, isError: true };
  }
  return { text: host, isError: false };
}

export function ConnectionsSection() {
  const [connections, setConnections] = useState<McpConnection[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  // Add / Edit dialog state
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<McpConnection | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [authMode, setAuthMode] = useState<McpAuthMode>('auto');
  const [authToken, setAuthToken] = useState('');
  const [authHeaderName, setAuthHeaderName] = useState('');
  const [oauthClientId, setOauthClientId] = useState('');
  const [oauthClientSecret, setOauthClientSecret] = useState('');
  const [oauthScopes, setOauthScopes] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  const loadConnections = useCallback(async () => {
    try {
      const { connections: list } = await api<{ connections: McpConnection[] }>('/v1/mcp/connections');
      setConnections(list);
      setLoadError('');
    } catch (e) {
      setConnections([]);
      setLoadError(e instanceof Error ? e.message : 'Failed to load MCP connections');
    }
  }, []);

  useEffect(() => {
    void loadConnections();
  }, [loadConnections]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const connectedName = params.get('mcp_connected');
    const mcpErr = params.get('mcp_error');
    if (connectedName) {
      notify.success(`${connectedName} connected`, {
        description: 'Ready for Eevee voice and background tasks.',
        id: 'mcp-oauth-ok',
      });
    } else if (mcpErr) {
      notify.error('MCP sign-in failed', { description: mcpErr, id: 'mcp-oauth-err' });
    }
    if (connectedName || mcpErr) {
      params.delete('mcp_connected');
      params.delete('mcp_error');
      const next = params.toString();
      const cleanUrl = `${window.location.pathname}${next ? `?${next}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', cleanUrl);
    }
  }, []);

  function openAddDialog() {
    setEditing(null);
    setName('');
    setUrl('');
    setAuthMode('auto');
    setAuthToken('');
    setAuthHeaderName('');
    setOauthClientId('');
    setOauthClientSecret('');
    setOauthScopes('');
    setEnabled(true);
    setShowAdvanced(false);
    setFormError('');
    setDialogOpen(true);
  }

  function openEditDialog(conn: McpConnection) {
    setEditing(conn);
    setName(conn.name);
    setUrl(conn.url);
    setAuthMode(conn.authMode);
    setAuthToken('');
    setAuthHeaderName(conn.authHeaderName ?? '');
    setOauthClientId(conn.oauthClientId ?? '');
    setOauthClientSecret('');
    setOauthScopes(conn.oauthScopes ?? '');
    setEnabled(conn.enabled);
    setShowAdvanced(Boolean(conn.oauthClientId || conn.oauthScopes));
    setFormError('');
    setDialogOpen(true);
  }

  async function startOAuthRedirect(id: string) {
    setBusyId(id);
    try {
      const { url: authUrl } = await api<{ url: string }>(
        `/v1/mcp/connections/${encodeURIComponent(id)}/oauth/start`,
        {
          method: 'POST',
          body: JSON.stringify({ returnTo: '/' }),
        },
      );
      window.location.href = authUrl;
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not start OAuth sign-in';
      notify.error('OAuth sign-in failed', { description: msg });
      setFormError(msg);
      setBusyId(null);
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    if (!trimmedName || !trimmedUrl) {
      setFormError('Enter a name and remote MCP server URL.');
      return;
    }

    setSaving(true);
    setFormError('');
    try {
      const payload: Record<string, unknown> = {
        ...(editing ? { id: editing.id } : {}),
        name: trimmedName,
        url: trimmedUrl,
        authMode,
        enabled,
        ...(authMode === 'token' ? { authHeaderName: authHeaderName.trim() } : {}),
        ...(authMode === 'token' && authToken.trim() !== '' ? { authToken: authToken.trim() } : {}),
        ...(authMode === 'auto' || authMode === 'oauth'
          ? {
              oauthClientId: oauthClientId.trim(),
              oauthScopes: oauthScopes.trim(),
              ...(oauthClientSecret.trim() !== '' ? { oauthClientSecret: oauthClientSecret.trim() } : {}),
            }
          : {}),
      };

      const { connection } = await api<{ connection: McpConnection }>('/v1/mcp/connections', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      setConnections((prev) => {
        if (!prev) return [connection];
        const exists = prev.some((c) => c.id === connection.id);
        return exists ? prev.map((c) => (c.id === connection.id ? connection : c)) : [...prev, connection];
      });

      // Seamless remote OAuth flow: if the server asks for OAuth, redirect immediately.
      if (
        connection.enabled &&
        connection.state === 'auth_required' &&
        (authMode === 'oauth' || (!editing && authMode === 'auto'))
      ) {
        await startOAuthRedirect(connection.id);
        return;
      }

      setDialogOpen(false);
      if (connection.state === 'connected') {
        notify.success(`${connection.name} connected`, {
          description: `${connection.tools.length} tool${connection.tools.length === 1 ? '' : 's'} ready for Eevee and tasks.`,
        });
      } else if (connection.state === 'error' && connection.error) {
        notify.error(`Saved ${connection.name}`, { description: connection.error });
      } else {
        notify.success(`${connection.name} saved`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not save connection';
      setFormError(msg);
      notify.error('Could not save connection', { description: msg });
    } finally {
      setSaving(false);
    }
  }

  async function handleRefresh(conn: McpConnection) {
    setBusyId(conn.id);
    try {
      const { connection } = await api<{ connection: McpConnection }>(
        `/v1/mcp/connections/${encodeURIComponent(conn.id)}/refresh`,
        { method: 'POST', body: '{}' },
      );
      setConnections((prev) => (prev ? prev.map((c) => (c.id === connection.id ? connection : c)) : prev));
      if (editing?.id === connection.id) setEditing(connection);
      if (connection.state === 'connected') {
        notify.success(`Refreshed ${connection.name}`, {
          description: `${connection.tools.length} tool${connection.tools.length === 1 ? '' : 's'} discovered.`,
        });
      } else if (connection.state === 'auth_required') {
        notify.error(`${connection.name} needs sign-in`, {
          description: connection.error || 'Click Sign in to authorize.',
        });
      } else if (connection.error) {
        notify.error(`Could not reach ${connection.name}`, { description: connection.error });
      }
    } catch (err) {
      notify.error('Refresh failed', {
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleEnabled(conn: McpConnection, nextEnabled: boolean) {
    setBusyId(conn.id);
    try {
      const { connection } = await api<{ connection: McpConnection }>(
        `/v1/mcp/connections/${encodeURIComponent(conn.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ enabled: nextEnabled }),
        },
      );
      setConnections((prev) => (prev ? prev.map((c) => (c.id === connection.id ? connection : c)) : prev));
      if (editing?.id === connection.id) {
        setEditing(connection);
        setEnabled(connection.enabled);
      }
    } catch (err) {
      notify.error('Could not update connection', {
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleTool(conn: McpConnection, toolName: string, nextEnabled: boolean) {
    const disabled = new Set(conn.disabledTools);
    if (nextEnabled) disabled.delete(toolName);
    else disabled.add(toolName);
    const nextDisabled = [...disabled];

    // Optimistic update inside modal & list
    const applyLocal = (c: McpConnection): McpConnection =>
      c.id !== conn.id
        ? c
        : {
            ...c,
            disabledTools: nextDisabled,
            tools: c.tools.map((t) => (t.name === toolName ? { ...t, enabled: c.enabled && nextEnabled } : t)),
          };
    setConnections((prev) => (prev ? prev.map(applyLocal) : prev));
    if (editing?.id === conn.id) setEditing((prev) => (prev ? applyLocal(prev) : prev));

    try {
      const { connection } = await api<{ connection: McpConnection }>(
        `/v1/mcp/connections/${encodeURIComponent(conn.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ disabledTools: nextDisabled }),
        },
      );
      setConnections((prev) => (prev ? prev.map((c) => (c.id === connection.id ? connection : c)) : prev));
      if (editing?.id === connection.id) setEditing(connection);
    } catch (err) {
      notify.error('Could not update tool', {
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
      void loadConnections();
    }
  }

  async function handleOAuthSignOut(conn: McpConnection) {
    setBusyId(conn.id);
    try {
      const { connection } = await api<{ connection: McpConnection }>(
        `/v1/mcp/connections/${encodeURIComponent(conn.id)}/oauth/signout`,
        { method: 'POST', body: '{}' },
      );
      setConnections((prev) => (prev ? prev.map((c) => (c.id === connection.id ? connection : c)) : prev));
      if (editing?.id === connection.id) setEditing(connection);
      notify.success(`Signed out of ${conn.name}`);
    } catch (err) {
      notify.error('Could not sign out', {
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleRemove(conn: McpConnection) {
    setBusyId(conn.id);
    try {
      await api(`/v1/mcp/connections/${encodeURIComponent(conn.id)}`, { method: 'DELETE' });
      setConnections((prev) => (prev ? prev.filter((c) => c.id !== conn.id) : prev));
      if (editing?.id === conn.id) {
        setDialogOpen(false);
        setEditing(null);
      }
      notify.success('Connection removed', { description: conn.name });
    } catch (err) {
      notify.error('Could not remove connection', {
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <>
      <SettingsSection title="MCP Servers">
        <SettingsCard>
          {connections === null ? (
            <div className="min-h-[52px] flex items-center px-3 py-3 text-[12.5px] text-[var(--muted)]">
              Loading…
            </div>
          ) : loadError ? (
            <div className="min-h-[52px] flex items-center px-3 py-3 text-[12.5px] text-[var(--err)]">
              {loadError}
            </div>
          ) : (
            <>
              {connections.map((conn, idx) => {
              const sub = connectionSubtitle(conn);
              const isBusy = busyId === conn.id;
              const needsSignIn =
                conn.enabled && (conn.state === 'auth_required' || conn.state === 'authorizing');

              return (
                <div key={conn.id}>
                  {idx > 0 ? <RowDivider /> : null}
                  <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <IconBadge>
                        <McpServerIcon url={conn.url} />
                      </IconBadge>
                      <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                        <div className="flex items-center gap-[7px] min-w-0">
                          <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                            {conn.name}
                          </span>
                          <StatusDot tone={statusTone(conn)} title={statusTitle(conn)} />
                        </div>
                        <span
                          title={sub.text}
                          className={`text-[12px] truncate ${
                            sub.isError ? 'text-[var(--err)]' : 'text-[var(--muted)]'
                          }`}
                        >
                          {sub.text}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {needsSignIn ? (
                        <Button
                          variant="primary"
                          disabled={isBusy}
                          onClick={() => void startOAuthRedirect(conn.id)}
                        >
                          {isBusy ? 'Opening…' : 'Sign in'}
                        </Button>
                      ) : null}

                      <Menu.Root>
                        <Menu.Trigger
                          aria-label={`Options for ${conn.name}`}
                          disabled={isBusy}
                          className="inline-flex items-center justify-center w-7 h-7 p-0 border-0 rounded-[7px] bg-transparent text-[var(--muted)] cursor-pointer shrink-0 transition-[background-color,color] duration-150 ease-out hover:bg-[var(--btn-bg)] hover:text-[var(--text)] data-[popup-open]:bg-[var(--btn-bg)] data-[popup-open]:text-[var(--text)] disabled:opacity-45"
                        >
                          <EllipsisIcon />
                        </Menu.Trigger>
                        <Menu.Portal>
                          <Menu.Positioner sideOffset={6} align="end" className="z-50">
                            <Menu.Popup className="ui-popup min-w-[176px] rounded-[10px] p-1 outline-none">
                              <Menu.Item
                                onClick={() => openEditDialog(conn)}
                                className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--text)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                              >
                                <span className="inline-flex items-center gap-2">
                                  <span className="text-[var(--muted)]">
                                    <PencilIcon />
                                  </span>
                                  <span>Manage</span>
                                </span>
                              </Menu.Item>
                              {conn.enabled ? (
                                <Menu.Item
                                  onClick={() => void handleRefresh(conn)}
                                  className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--text)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                                >
                                  <span className="inline-flex items-center gap-2">
                                    <span className="text-[var(--muted)]">
                                      <RefreshIcon />
                                    </span>
                                    <span>Refresh tools</span>
                                  </span>
                                </Menu.Item>
                              ) : null}
                              <Menu.Item
                                onClick={() => void handleToggleEnabled(conn, !conn.enabled)}
                                className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--text)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                              >
                                <span>{conn.enabled ? 'Disable' : 'Enable'}</span>
                              </Menu.Item>
                              {conn.oauthStatus.authenticated ? (
                                <Menu.Item
                                  onClick={() => void handleOAuthSignOut(conn)}
                                  className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--text)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                                >
                                  <span>Sign out OAuth</span>
                                </Menu.Item>
                              ) : null}
                              <div className="my-1 h-px bg-[var(--row-divider)]" />
                              <Menu.Item
                                onClick={() => void handleRemove(conn)}
                                className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--err)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                              >
                                <span className="inline-flex items-center gap-2">
                                  <TrashIcon />
                                  <span>Remove</span>
                                </span>
                              </Menu.Item>
                            </Menu.Popup>
                          </Menu.Positioner>
                        </Menu.Portal>
                      </Menu.Root>
                    </div>
                  </div>
                </div>
              );
              })}

              {connections.length > 0 ? <RowDivider /> : null}
              <button
                type="button"
                onClick={openAddDialog}
                className="w-full flex items-center gap-3 h-[52px] px-3 border-0 bg-transparent text-left cursor-pointer select-none transition-colors duration-150 ease-out hover:bg-[var(--row-hover)] active:bg-[var(--btn-bg)] group"
              >
                <span
                  aria-hidden="true"
                  className="w-[34px] h-[34px] rounded-[8px] border border-dashed border-[var(--card-border)] text-[var(--muted)] inline-flex items-center justify-center shrink-0 transition-colors duration-150 ease-out group-hover:text-[var(--text)]"
                >
                  <PlusIcon />
                </span>
                <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <span className="text-[13.5px] font-normal text-[var(--muted)] transition-colors duration-150 ease-out group-hover:text-[var(--text)]">
                    Add MCP server
                  </span>
                  {connections.length === 0 ? (
                    <span className="text-[12px] text-[var(--muted)] opacity-75 truncate">
                      Shared across Eevee and background tasks
                    </span>
                  ) : null}
                </div>
              </button>
            </>
          )}
        </SettingsCard>
      </SettingsSection>

      {/* Add / Manage MCP Connection Dialog */}
      <SettingsDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open) setDialogOpen(false);
        }}
        title={editing ? editing.name : 'Add MCP Connection'}
        description={
          editing
            ? 'Available to Eevee for quick voice actions and to Tasks for multi-step workflows.'
            : 'Connect a remote MCP server over Streamable HTTP. OAuth 2.1 servers sign in automatically.'
        }
      >
        <form onSubmit={handleSave} className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-[var(--muted)] px-0.5">Name</span>
            <TextInput
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setFormError('');
              }}
              placeholder="Linear, Notion, Stripe…"
              maxLength={80}
              disabled={saving}
              autoFocus={!editing}
              required
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-[var(--muted)] px-0.5">Server URL</span>
            <TextInput
              type="url"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                setFormError('');
              }}
              placeholder="https://mcp.example.com/mcp"
              disabled={saving}
              required
            />
          </label>

          <SettingsCard>
            <div className="flex items-center justify-between gap-3 h-[46px] px-3">
              <span className="text-[13px] font-normal text-[var(--text)]">Authentication</span>
              <InlineSelect
                ariaLabel="Authentication mode"
                value={authMode}
                options={AUTH_MODE_OPTIONS}
                disabled={saving}
                onChange={setAuthMode}
              />
            </div>
            {editing ? (
              <>
                <RowDivider />
                <div className="flex items-center justify-between gap-3 h-[46px] px-3">
                  <span className="text-[13px] font-normal text-[var(--text)]">Enabled</span>
                  <ToggleSwitch
                    ariaLabel="Enable connection"
                    checked={enabled}
                    onChange={setEnabled}
                    disabled={saving}
                  />
                </div>
              </>
            ) : null}
          </SettingsCard>

          {authMode === 'token' ? (
            <div className="flex flex-col gap-2.5">
              <label className="flex flex-col gap-1">
                <span className="text-[12px] text-[var(--muted)] px-0.5">
                  {editing?.secretConfigured ? 'New token (leave blank to keep saved)' : 'Bearer token or API key'}
                </span>
                <TextInput
                  type="password"
                  value={authToken}
                  onChange={(e) => {
                    setAuthToken(e.target.value);
                    setFormError('');
                  }}
                  placeholder="Paste token…"
                  autoComplete="off"
                  disabled={saving}
                  required={!editing?.secretConfigured}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[12px] text-[var(--muted)] px-0.5">Header name (optional)</span>
                <TextInput
                  value={authHeaderName}
                  onChange={(e) => setAuthHeaderName(e.target.value)}
                  placeholder="Authorization"
                  disabled={saving}
                />
              </label>
            </div>
          ) : null}

          {authMode === 'auto' || authMode === 'oauth' ? (
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => setShowAdvanced((v) => !v)}
                className="self-start px-0.5 py-0 border-0 bg-transparent text-[12px] text-[var(--muted)] hover:text-[var(--text)] cursor-pointer"
              >
                {showAdvanced ? 'Hide advanced OAuth options' : 'Advanced OAuth options'}
              </button>
              {showAdvanced ? (
                <div className="flex flex-col gap-2.5">
                  <label className="flex flex-col gap-1">
                    <span className="text-[12px] text-[var(--muted)] px-0.5">OAuth Client ID (optional)</span>
                    <TextInput
                      value={oauthClientId}
                      onChange={(e) => setOauthClientId(e.target.value)}
                      placeholder="Leave empty for Dynamic Client Registration"
                      disabled={saving}
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[12px] text-[var(--muted)] px-0.5">OAuth Client Secret (optional)</span>
                    <TextInput
                      type="password"
                      value={oauthClientSecret}
                      onChange={(e) => setOauthClientSecret(e.target.value)}
                      placeholder="Leave empty unless required by provider"
                      autoComplete="off"
                      disabled={saving}
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[12px] text-[var(--muted)] px-0.5">Scopes (optional)</span>
                    <TextInput
                      value={oauthScopes}
                      onChange={(e) => setOauthScopes(e.target.value)}
                      placeholder="Space-separated scopes"
                      disabled={saving}
                    />
                  </label>
                </div>
              ) : null}
            </div>
          ) : null}

          {editing && editing.tools.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between px-0.5">
                <span className="text-[12px] text-[var(--muted)]">
                  Tools ({editing.tools.filter((t) => t.enabled).length}/{editing.tools.length})
                </span>
                <button
                  type="button"
                  disabled={busyId === editing.id}
                  onClick={() => void handleRefresh(editing)}
                  className="inline-flex items-center gap-1 px-1 py-0 border-0 bg-transparent text-[12px] text-[var(--muted)] hover:text-[var(--text)] cursor-pointer disabled:opacity-45"
                >
                  <RefreshIcon />
                  <span>Refresh</span>
                </button>
              </div>
              <SettingsCard>
                <div className="max-h-[168px] overflow-y-auto">
                  {editing.tools.map((tool, i) => (
                    <div key={tool.name}>
                      {i > 0 ? <RowDivider /> : null}
                      <div className="flex items-center justify-between gap-2.5 px-3 py-2">
                        <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                          <span className="text-[12.5px] font-normal text-[var(--text)] truncate">
                            {tool.name}
                          </span>
                          <span
                            title={tool.description}
                            className="text-[11.5px] text-[var(--muted)] truncate"
                          >
                            {tool.description}
                          </span>
                        </div>
                        <ToggleSwitch
                          ariaLabel={`Toggle ${tool.name}`}
                          checked={!editing.disabledTools.includes(tool.name)}
                          disabled={!editing.enabled || saving}
                          onChange={(next) => void handleToggleTool(editing, tool.name, next)}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </SettingsCard>
            </div>
          ) : null}

          {formError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {formError}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-1.5">
              {editing ? (
                <Button
                  variant="danger"
                  disabled={saving || busyId === editing.id}
                  onClick={() => void handleRemove(editing)}
                >
                  Remove
                </Button>
              ) : null}
              {editing && (editing.state === 'auth_required' || editing.oauthStatus.authenticated) ? (
                <Button
                  disabled={saving || busyId === editing.id}
                  onClick={() => void startOAuthRedirect(editing.id)}
                >
                  {editing.oauthStatus.authenticated ? 'Re-auth' : 'Sign in'}
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button disabled={saving} onClick={() => setDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={saving}>
                {saving ? 'Connecting…' : editing ? 'Save' : 'Connect'}
              </Button>
            </div>
          </div>
        </form>
      </SettingsDialog>
    </>
  );
}
