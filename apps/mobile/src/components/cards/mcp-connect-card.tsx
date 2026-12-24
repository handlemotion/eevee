import { normalizeMcpUrl } from '@eevee/shared';
import { useState } from 'react';
import { View } from 'react-native';
import { api, errorMessage } from '@/api/client';
import type { McpConnection, McpConnectRequestView } from '@/api/types';
import { ConnectionsIcon } from '@/components/icons';
import { Button, Favicon, Field, FormError, IconBadge } from '@/components/kit';
import { useAccount } from '@/providers/eevee';
import { useToast } from '@/providers/toast';
import { useTheme } from '@/theme';
import { needsOAuthClient, signInToConnection } from '@/utils/connect';
import { hostOf } from '@/utils/format';
import { ChatCard, StatusPill } from './chat-card';

/** Eevee's offer to connect a service, answered without leaving the chat. */
export function McpConnectCard({ request }: { request: McpConnectRequestView }) {
  const { colors } = useTheme();
  const toast = useToast();
  const { connections, setConnections, refreshConnections } = useAccount();
  const [form, setForm] = useState<'none' | 'token' | 'oauth_client'>('none');
  const [authToken, setAuthToken] = useState('');
  const [clientId, setClientId] = useState(request.oauthClientId ?? '');
  const [clientSecret, setClientSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const url = normalizeMcpUrl(request.url);
  const existing =
    connections.find((c) => c.id === request.connectionId) ?? connections.find((c) => normalizeMcpUrl(c.url) === url);
  const connected = Boolean(existing?.enabled && existing.state === 'connected');
  const needsSignIn = Boolean(
    existing?.enabled && (existing.state === 'auth_required' || existing.state === 'authorizing'),
  );

  const signIn = async (id: string) => {
    await signInToConnection(id);
    await refreshConnections();
  };

  const upsert = async () => {
    const { connection } = await api<{ connection: McpConnection }>('/v1/mcp/connections', {
      method: 'POST',
      body: {
        ...(existing ? { id: existing.id } : {}),
        name: request.name,
        url: request.url,
        authMode: request.authMode,
        enabled: true,
        ...(request.authHeaderName ? { authHeaderName: request.authHeaderName } : {}),
        ...(request.oauthScopes ? { oauthScopes: request.oauthScopes } : {}),
        ...(authToken.trim() ? { authToken: authToken.trim() } : {}),
        ...(clientId.trim() ? { oauthClientId: clientId.trim() } : {}),
        ...(clientSecret.trim() ? { oauthClientSecret: clientSecret.trim() } : {}),
      },
    });
    setConnections((prev) => [...prev.filter((c) => c.id !== connection.id), connection]);
    if (connection.enabled && connection.state === 'auth_required') await signIn(connection.id);
    else if (connection.state === 'connected') toast.success(`${connection.name} connected`);
    else if (connection.error) throw new Error(connection.error);
  };

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
      setForm('none');
      setAuthToken('');
      setClientSecret('');
    } catch (err) {
      const message = errorMessage(err, `Could not connect ${request.name}.`);
      if (needsOAuthClient(message)) setForm('oauth_client');
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  const connect = () => {
    if (request.authMode === 'token' && !existing?.secretConfigured) setForm('token');
    else if (request.requiresOAuthClient && !existing?.oauthClientId && !request.oauthClientId) setForm('oauth_client');
    else if (existing && needsSignIn && request.authMode !== 'token') void run(() => signIn(existing.id));
    else void run(upsert);
  };

  return (
    <ChatCard
      badge={
        <Favicon
          url={request.faviconUrl || request.url}
          name={request.name}
          size={36}
          fallback={
            <IconBadge>
              <ConnectionsIcon size={20} color={colors.muted} />
            </IconBadge>
          }
        />
      }
      title={request.name}
      subtitle={request.description?.trim() || hostOf(request.url)}
      subtitleLines={2}
      trailing={
        connected ? (
          <StatusPill label="Connected" />
        ) : form === 'none' ? (
          <Button
            title={busy ? 'Connecting…' : needsSignIn ? 'Sign in' : 'Connect'}
            variant="primary"
            disabled={busy}
            onPress={connect}
          />
        ) : null
      }
    >
      {!connected && (form !== 'none' || error) ? (
        <>
          {form === 'token' ? (
            <Field
              label={request.authHeaderName ? `${request.authHeaderName} token` : 'API key or bearer token'}
              placeholder="Paste token…"
              value={authToken}
              onChangeText={setAuthToken}
              secret
              autoFocus
            />
          ) : null}
          {form === 'oauth_client' ? (
            <>
              <Field
                label="OAuth Client ID"
                placeholder="Paste client ID…"
                value={clientId}
                onChangeText={setClientId}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <Field
                label="OAuth Client Secret (optional)"
                placeholder="Paste client secret…"
                value={clientSecret}
                onChangeText={setClientSecret}
                secret
              />
            </>
          ) : null}
          <FormError message={error} />
          {form !== 'none' ? (
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
              <Button
                title="Cancel"
                disabled={busy}
                onPress={() => {
                  setForm('none');
                  setError('');
                }}
              />
              <Button
                title={busy ? 'Connecting…' : 'Connect'}
                variant="primary"
                disabled={busy || !(form === 'token' ? authToken : clientId).trim()}
                onPress={() => void run(upsert)}
              />
            </View>
          ) : null}
        </>
      ) : null}
    </ChatCard>
  );
}
