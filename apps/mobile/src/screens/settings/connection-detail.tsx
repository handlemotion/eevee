import { RECOMMENDED_MCPS } from '@eevee/shared';
import { Stack, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { api, errorMessage } from '@/api/client';
import type { McpAuthMode, McpConnection } from '@/api/types';
import { Button, Card, Field, FormError, Page, Row, Section, SelectRow, Toggle } from '@/components/kit';
import { useAccount } from '@/providers/eevee';
import { useToast } from '@/providers/toast';
import { signInToConnection } from '@/utils/connect';
import { confirmDestructive } from '@/utils/prompt';
import { connectionStatus } from './connections';

const AUTH_MODES: { value: McpAuthMode; label: string }[] = [
  { value: 'auto', label: 'Auto-detect' },
  { value: 'oauth', label: 'OAuth' },
  { value: 'token', label: 'Token' },
  { value: 'none', label: 'None' },
];

/** `id` is a connection, `new`, or `preset:<id>` for a recommended service that needs details first. */
export function ConnectionDetail({ id }: { id: string }) {
  const router = useRouter();
  const toast = useToast();
  const { connections, setConnections, refreshConnections } = useAccount();
  const existing = connections.find((c) => c.id === id);
  const preset = id.startsWith('preset:') ? RECOMMENDED_MCPS.find((p) => p.id === id.slice(7)) : undefined;
  const from = existing ?? preset;

  const [name, setName] = useState(from?.name ?? '');
  const [url, setUrl] = useState(from?.url ?? '');
  const [authMode, setAuthMode] = useState<McpAuthMode>(from?.authMode ?? 'auto');
  const [token, setToken] = useState('');
  const [headerName, setHeaderName] = useState(existing?.authHeaderName ?? '');
  const [clientId, setClientId] = useState(existing?.oauthClientId ?? '');
  const [clientSecret, setClientSecret] = useState('');
  const [scopes, setScopes] = useState(existing?.oauthScopes ?? '');
  const [showOAuth, setShowOAuth] = useState(Boolean(preset?.requiresOAuthClient || existing?.oauthClientId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const usesOAuth = authMode === 'auto' || authMode === 'oauth';
  const status = existing ? connectionStatus(existing) : null;
  const ready = name.trim() !== '' && url.trim() !== '' && !(preset?.requiresOAuthClient && !clientId.trim());
  const path = `/v1/mcp/connections/${encodeURIComponent(existing?.id ?? '')}`;

  const replace = (connection: McpConnection) =>
    setConnections((prev) =>
      prev.some((c) => c.id === connection.id)
        ? prev.map((c) => (c.id === connection.id ? connection : c))
        : [...prev, connection],
    );

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const signIn = async (connectionId: string) => {
    await signInToConnection(connectionId);
    await refreshConnections();
  };

  const save = () =>
    run(async () => {
      const { connection } = await api<{ connection: McpConnection }>('/v1/mcp/connections', {
        method: 'POST',
        body: {
          ...(existing ? { id: existing.id } : {}),
          name: name.trim(),
          url: url.trim(),
          authMode,
          enabled: existing?.enabled ?? true,
          ...(authMode === 'token' ? { authHeaderName: headerName.trim() } : {}),
          ...(authMode === 'token' && token.trim() ? { authToken: token.trim() } : {}),
          ...(usesOAuth
            ? {
                oauthClientId: clientId.trim(),
                oauthScopes: scopes.trim(),
                ...(clientSecret.trim() ? { oauthClientSecret: clientSecret.trim() } : {}),
              }
            : {}),
        },
      });
      replace(connection);
      setToken('');
      setClientSecret('');
      if (!existing) router.setParams({ id: connection.id });
      if (connection.state === 'auth_required' && connection.enabled) await signIn(connection.id);
      else if (connection.state === 'error') throw new Error(connection.error ?? 'Could not reach that server.');
      else toast.success(`${connection.name} saved`);
    });

  const patch = (body: Record<string, unknown>) =>
    run(async () => {
      const { connection } = await api<{ connection: McpConnection }>(path, { method: 'PATCH', body });
      replace(connection);
    });

  const post = (action: 'refresh' | 'oauth/signout') =>
    run(async () => {
      const { connection } = await api<{ connection: McpConnection }>(`${path}/${action}`, { method: 'POST', body: {} });
      replace(connection);
      if (action === 'refresh' && connection.error) throw new Error(connection.error);
    });

  const remove = () =>
    confirmDestructive(`Remove ${existing?.name ?? 'connection'}?`, 'Eevee can no longer use it.', 'Remove', () =>
      void run(async () => {
        await api(path, { method: 'DELETE' });
        router.back();
        setConnections((prev) => prev.filter((c) => c.id !== existing?.id));
      }),
    );

  return (
    <>
      <Stack.Screen options={{ title: from?.name ?? 'Add custom MCP' }} />
      <Page>
        {existing && status ? (
          <Section title="Status">
            <Row
              title={status.label}
              subtitle={existing.error}
              tone={status.tone}
              trailing={<Button title="Refresh" disabled={busy} onPress={() => void post('refresh')} />}
            />
            <Row
              title="Enabled"
              trailing={<Toggle label="Enabled" value={existing.enabled} disabled={busy} onChange={(enabled) => void patch({ enabled })} />}
            />
            {existing.authMode === 'auto' || existing.authMode === 'oauth' ? (
              <Row
                title="Account"
                subtitle={existing.oauthStatus.authenticated ? 'Signed in' : 'Not signed in'}
                trailing={
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    {existing.oauthStatus.authenticated ? (
                      <Button title="Sign out" disabled={busy} onPress={() => void post('oauth/signout')} />
                    ) : null}
                    {status.tone === 'warn' ? (
                      <Button title="Sign in" variant="primary" disabled={busy} onPress={() => void run(() => signIn(existing.id))} />
                    ) : null}
                  </View>
                }
              />
            ) : null}
          </Section>
        ) : null}

        <Section title="Server">
          <View style={{ gap: 14, padding: 14 }}>
            <Field label="Name" value={name} onChangeText={setName} placeholder="My server" />
            <Field
              label="Server URL"
              value={url}
              onChangeText={setUrl}
              placeholder="https://example.com/mcp"
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>
          <SelectRow title="Authentication" value={authMode} options={AUTH_MODES} onChange={setAuthMode} />
          {authMode === 'token' ? (
            <View style={{ gap: 14, padding: 14 }}>
              <Field
                label="API key or bearer token"
                value={token}
                onChangeText={setToken}
                placeholder={existing?.secretConfigured ? 'Unchanged' : 'Paste token…'}
                secret
              />
              <Field
                label="Header name (optional)"
                value={headerName}
                onChangeText={setHeaderName}
                placeholder="Authorization"
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
          ) : null}
          {usesOAuth && !showOAuth ? <Row title="Use my own OAuth client" onPress={() => setShowOAuth(true)} /> : null}
          {usesOAuth && showOAuth ? (
            <View style={{ gap: 14, padding: 14 }}>
              <Field label="OAuth Client ID" value={clientId} onChangeText={setClientId} autoCapitalize="none" autoCorrect={false} />
              <Field
                label="OAuth Client Secret (optional)"
                value={clientSecret}
                onChangeText={setClientSecret}
                placeholder={existing?.oauthClientId ? 'Unchanged' : ''}
                secret
              />
              <Field label="Scopes (optional)" value={scopes} onChangeText={setScopes} autoCapitalize="none" autoCorrect={false} />
            </View>
          ) : null}
        </Section>

        <FormError message={error} />
        <Button
          size="lg"
          variant="primary"
          title={existing ? 'Save' : 'Connect'}
          busy={busy}
          disabled={!ready}
          onPress={() => void save()}
        />

        {existing && existing.tools.length > 0 ? (
          <Section title="Tools">
            {existing.tools.map((tool) => {
              const on = !existing.disabledTools.includes(tool.name);
              return (
                <Row
                  key={tool.name}
                  title={tool.name}
                  subtitle={tool.description}
                  trailing={
                    <Toggle
                      label={tool.name}
                      value={on}
                      disabled={busy}
                      onChange={(next) =>
                        void patch({
                          disabledTools: next
                            ? existing.disabledTools.filter((t) => t !== tool.name)
                            : [...existing.disabledTools, tool.name],
                        })
                      }
                    />
                  }
                />
              );
            })}
          </Section>
        ) : null}

        {existing ? (
          <Card>
            <Row title="Remove connection" danger chevron={false} onPress={remove} />
          </Card>
        ) : null}
      </Page>
    </>
  );
}
