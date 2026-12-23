import { useId, useState } from 'react';
import { normalizeMcpUrl, type McpConnectRequestView } from '@eevee/shared';
import { api, openOAuthUrl, type McpConnection } from '../api.js';
import { Button, RowDivider, ServiceFavicon, TextInput } from './SettingsKit.js';
import { CHAT_CARD_SURFACE_CLASS, CHAT_CARD_WIDTH_CLASS, SmoothHeight } from './SmoothHeight.js';
import { notify } from './Toast.js';

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl;
  }
}

export interface McpConnectCardProps {
  request: McpConnectRequestView;
  connections: readonly McpConnection[];
  onConnectionUpdated?: (connection: McpConnection) => void;
}

export function McpConnectCard({
  request,
  connections,
  onConnectionUpdated,
}: McpConnectCardProps) {
  const [busy, setBusy] = useState(false);
  const [formMode, setFormMode] = useState<'none' | 'token' | 'oauth_client'>('none');
  const [authToken, setAuthToken] = useState('');
  const [oauthClientId, setOauthClientId] = useState(request.oauthClientId ?? '');
  const [oauthClientSecret, setOauthClientSecret] = useState('');
  const [error, setError] = useState('');
  const tokenInputId = useId();
  const clientIdInputId = useId();
  const clientSecretInputId = useId();

  const normReqUrl = normalizeMcpUrl(request.url);
  const existing =
    (request.connectionId ? connections.find((c) => c.id === request.connectionId) : undefined) ??
    connections.find((c) => normalizeMcpUrl(c.url) === normReqUrl);

  const isConnected = Boolean(existing?.enabled && existing.state === 'connected');
  const needsSignIn = Boolean(
    existing?.enabled && (existing.state === 'auth_required' || existing.state === 'authorizing'),
  );
  const subtitle = request.description?.trim() || hostOf(request.url);
  const faviconUrl = request.faviconUrl || request.url;

  async function startOAuth(connectionId: string) {
    const { url: authUrl } = await api<{ url: string }>(
      `/v1/mcp/connections/${encodeURIComponent(connectionId)}/oauth/start`,
      {
        method: 'POST',
        body: JSON.stringify({ returnTo: '/?mcp_from=chat' }),
      },
    );
    openOAuthUrl(authUrl);
  }

  async function upsertAndConnect(extra?: {
    authToken?: string;
    oauthClientId?: string;
    oauthClientSecret?: string;
  }) {
    setBusy(true);
    setError('');
    try {
      const payload: Record<string, unknown> = {
        ...(existing ? { id: existing.id } : {}),
        name: request.name,
        url: request.url,
        authMode: request.authMode,
        enabled: true,
        ...(request.authHeaderName ? { authHeaderName: request.authHeaderName } : {}),
        ...(extra?.authToken?.trim() ? { authToken: extra.authToken.trim() } : {}),
        ...(request.oauthScopes ? { oauthScopes: request.oauthScopes } : {}),
        ...(extra?.oauthClientId?.trim() || request.oauthClientId
          ? { oauthClientId: extra?.oauthClientId?.trim() || request.oauthClientId }
          : {}),
        ...(extra?.oauthClientSecret?.trim()
          ? { oauthClientSecret: extra.oauthClientSecret.trim() }
          : {}),
      };

      const { connection } = await api<{ connection: McpConnection }>('/v1/mcp/connections', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      onConnectionUpdated?.(connection);

      if (connection.enabled && connection.state === 'auth_required') {
        try {
          await startOAuth(connection.id);
          setFormMode('none');
          setAuthToken('');
          setOauthClientSecret('');
          return;
        } catch (oauthErr) {
          const msg = oauthErr instanceof Error ? oauthErr.message : 'Could not start sign-in.';
          if (/dynamic client registration|oauth client id/i.test(msg)) {
            setFormMode('oauth_client');
          }
          setError(msg);
          return;
        }
      }

      if (connection.state === 'connected') {
        setFormMode('none');
        setAuthToken('');
        setOauthClientSecret('');
        notify.success(`${connection.name} connected`);
      } else if (connection.state === 'error' && connection.error) {
        setError(connection.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : `Could not connect ${request.name}.`);
    } finally {
      setBusy(false);
    }
  }

  async function handlePrimaryClick() {
    if (busy || isConnected) return;
    setError('');

    if (request.authMode === 'token' && !existing?.secretConfigured) {
      setFormMode('token');
      return;
    }

    if (request.requiresOAuthClient && !existing?.oauthClientId && !request.oauthClientId) {
      setFormMode('oauth_client');
      return;
    }

    if (existing && needsSignIn && request.authMode !== 'token') {
      setBusy(true);
      try {
        await startOAuth(existing.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not start sign-in.';
        if (/dynamic client registration|oauth client id/i.test(msg)) {
          setFormMode('oauth_client');
        }
        setError(msg);
      } finally {
        setBusy(false);
      }
      return;
    }

    await upsertAndConnect();
  }

  async function handleFormSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (formMode === 'token') {
      if (!authToken.trim()) return;
      await upsertAndConnect({ authToken });
      return;
    }
    if (formMode === 'oauth_client') {
      if (!oauthClientId.trim()) return;
      await upsertAndConnect({ oauthClientId, oauthClientSecret });
    }
  }

  const showDetails = !isConnected && (formMode !== 'none' || Boolean(error));

  return (
    <SmoothHeight
      className={`${CHAT_CARD_WIDTH_CLASS} ${CHAT_CARD_SURFACE_CLASS} min-w-0`}
    >
      <div
        data-testid="mcp-connect-card"
        data-status={isConnected ? 'connected' : needsSignIn ? 'auth_required' : 'pending'}
      >
        <div className="flex items-center justify-between gap-3 px-3.5 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span
              aria-hidden="true"
              className="inline-flex size-7 shrink-0 items-center justify-center text-[var(--muted)] [&_svg]:size-[20px]"
            >
              <ServiceFavicon url={faviconUrl} size={26} className="rounded-[6px]" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-[14px] font-medium leading-[1.3] text-[var(--ink)]">
                {request.name}
              </span>
              <span title={subtitle} className="truncate text-[12.5px] leading-[1.35] text-[var(--muted)]">
                {subtitle}
              </span>
            </div>
          </div>

          <div className="shrink-0">
            {isConnected ? (
              <span className="inline-flex h-[30px] items-center rounded-full bg-[var(--btn-bg)] px-2.5 text-[13px] leading-none text-[var(--muted)] select-none">
                Connected
              </span>
            ) : formMode === 'none' ? (
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void handlePrimaryClick()}
              >
                {busy ? 'Connecting…' : needsSignIn ? 'Sign in' : 'Connect'}
              </Button>
            ) : null}
          </div>
        </div>

        {showDetails ? (
          <>
            <RowDivider />
            <div className="px-3.5 py-3">
              {formMode !== 'none' ? (
                <form onSubmit={(e) => void handleFormSubmit(e)} className="flex flex-col gap-3">
                  {formMode === 'token' ? (
                    <label htmlFor={tokenInputId} className="flex flex-col gap-1.5">
                      <span className="px-0.5 text-[12px] text-[var(--muted)]">
                        {request.authHeaderName ? `${request.authHeaderName} token` : 'API key or bearer token'}
                      </span>
                      <TextInput
                        id={tokenInputId}
                        type="password"
                        value={authToken}
                        onChange={(e) => {
                          setAuthToken(e.target.value);
                          setError('');
                        }}
                        placeholder="Paste token…"
                        autoComplete="off"
                        autoFocus
                        disabled={busy}
                        required
                      />
                    </label>
                  ) : (
                    <>
                      <label htmlFor={clientIdInputId} className="flex flex-col gap-1.5">
                        <span className="px-0.5 text-[12px] text-[var(--muted)]">OAuth Client ID</span>
                        <TextInput
                          id={clientIdInputId}
                          value={oauthClientId}
                          onChange={(e) => {
                            setOauthClientId(e.target.value);
                            setError('');
                          }}
                          placeholder="Paste client ID…"
                          autoComplete="off"
                          autoFocus
                          disabled={busy}
                          required
                        />
                      </label>
                      <label htmlFor={clientSecretInputId} className="flex flex-col gap-1.5">
                        <span className="px-0.5 text-[12px] text-[var(--muted)]">
                          OAuth Client Secret (optional)
                        </span>
                        <TextInput
                          id={clientSecretInputId}
                          type="password"
                          value={oauthClientSecret}
                          onChange={(e) => {
                            setOauthClientSecret(e.target.value);
                            setError('');
                          }}
                          placeholder="Paste client secret…"
                          autoComplete="off"
                          disabled={busy}
                        />
                      </label>
                    </>
                  )}

                  {error ? (
                    <div role="alert" className="text-[12.5px] leading-snug text-[var(--err)]">
                      {error}
                    </div>
                  ) : null}

                  <div className="flex items-center justify-end gap-2 pt-0.5">
                    <Button
                      disabled={busy}
                      onClick={() => {
                        setFormMode('none');
                        setError('');
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      variant="primary"
                      disabled={
                        busy ||
                        (formMode === 'token' ? !authToken.trim() : !oauthClientId.trim())
                      }
                    >
                      {busy ? 'Connecting…' : 'Connect'}
                    </Button>
                  </div>
                </form>
              ) : (
                <div role="alert" className="text-[12.5px] leading-snug text-[var(--err)]">
                  {error}
                </div>
              )}
            </div>
          </>
        ) : null}
      </div>
    </SmoothHeight>
  );
}
