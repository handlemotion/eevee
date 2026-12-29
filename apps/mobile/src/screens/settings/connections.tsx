import { normalizeMcpUrl, RECOMMENDED_MCP_SECTIONS, RECOMMENDED_MCPS, type RecommendedMcp } from '@eevee/shared';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { api, errorMessage } from '@/api/client';
import type { McpConnection, SettingsOverview } from '@/api/types';
import { PlusIcon } from '@/components/icons';
import { Button, Favicon, Page, Row, Section } from '@/components/kit';
import { useAccount } from '@/providers/eevee';
import { useSettings } from '@/providers/settings';
import { useToast } from '@/providers/toast';
import { useTheme } from '@/theme';
import { signInToConnection } from '@/utils/connect';
import { hostOf } from '@/utils/format';
import { confirmDestructive, promptForValue } from '@/utils/prompt';
import type { Tone } from '@/utils/tasks';

export function connectionStatus(c: McpConnection): { tone: Tone; label: string } {
  if (!c.enabled) return { tone: 'idle', label: 'Disabled' };
  switch (c.state) {
    case 'connected':
      return { tone: 'ok', label: `${c.tools.length} ${c.tools.length === 1 ? 'tool' : 'tools'}` };
    case 'auth_required':
    case 'authorizing':
      return { tone: 'warn', label: 'Sign in to connect' };
    case 'error':
      return { tone: 'err', label: 'Connection failed' };
    default:
      return { tone: 'idle', label: 'Not connected' };
  }
}

export function Connections() {
  const { colors } = useTheme();
  const router = useRouter();
  const toast = useToast();
  const { connections, setConnections, refreshConnections } = useAccount();
  const { refresh: refreshSettings } = useSettings();
  const [busy, setBusy] = useState<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      void refreshConnections().catch(() => undefined);
    }, [refreshConnections]),
  );

  const byUrl = new Map(connections.map((c) => [normalizeMcpUrl(c.url), c]));
  const presetUrls = new Set(RECOMMENDED_MCPS.map((p) => normalizeMcpUrl(p.url)));
  const custom = connections.filter((c) => !presetUrls.has(normalizeMcpUrl(c.url)));
  const open = (id: string) => router.push({ pathname: '/settings/connections/[id]', params: { id } });

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    try {
      await action();
      await refreshConnections();
    } catch (err) {
      toast.error('Could not connect', errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const connect = (preset: RecommendedMcp) => {
    // Google's servers need the person's own OAuth client, so those go through the form.
    if (preset.requiresOAuthClient) {
      open(`preset:${preset.id}`);
      return;
    }
    void run(preset.id, async () => {
      const { connection } = await api<{ connection: McpConnection }>('/v1/mcp/connections', {
        method: 'POST',
        body: { name: preset.name, url: preset.url, authMode: preset.authMode, enabled: true },
      });
      setConnections((prev) => [...prev.filter((c) => c.id !== connection.id), connection]);
      if (connection.state === 'auth_required') await signInToConnection(connection.id);
      else if (connection.state === 'connected') toast.success(`${connection.name} connected`);
      else if (connection.error) throw new Error(connection.error);
    });
  };

  const row = (c: McpConnection, faviconUrl?: string) => {
    const status = connectionStatus(c);
    return (
      <Row
        key={c.id}
        title={c.name}
        subtitle={`${hostOf(c.url)} · ${status.label}`}
        tone={status.tone}
        icon={<Favicon url={faviconUrl ?? c.url} name={c.name} />}
        trailing={
          status.tone === 'warn' ? (
            <Button
              title="Sign in"
              accessibilityLabel={`Sign in to ${c.name}`}
              variant="primary"
              busy={busy === c.id}
              disabled={busy !== null}
              onPress={() => void run(c.id, () => signInToConnection(c.id))}
            />
          ) : null
        }
        onPress={() => open(c.id)}
      />
    );
  };

  return (
    <Page onRefresh={() => Promise.all([refreshConnections(), refreshSettings()]).then(() => undefined)}>
      <Section title="Custom">
        {custom.map((c) => row(c))}
        <Row
          title="Add custom MCP"
          subtitle="Connect any remote Streamable HTTP server"
          icon={<PlusIcon size={18} color={colors.muted} />}
          onPress={() => open('new')}
        />
      </Section>
      {RECOMMENDED_MCP_SECTIONS.map((section) => (
        <Section key={section.id} title={section.title}>
          {RECOMMENDED_MCPS.filter((p) => p.category === section.id).map((preset) => {
            const existing = byUrl.get(normalizeMcpUrl(preset.url));
            if (existing) return row(existing, preset.faviconUrl);
            return (
              <Row
                key={preset.id}
                title={preset.name}
                subtitle={preset.description}
                icon={<Favicon url={preset.faviconUrl} name={preset.name} />}
                trailing={
                  <Button
                    title="Connect"
                    accessibilityLabel={`Connect ${preset.name}`}
                    busy={busy === preset.id}
                    disabled={busy !== null}
                    onPress={() => connect(preset)}
                  />
                }
              />
            );
          })}
          {section.id === 'productivity' ? <OnePasswordRow key="onepassword" /> : null}
        </Section>
      ))}
    </Page>
  );
}

function OnePasswordRow() {
  const toast = useToast();
  const { overview, refresh, setPart } = useSettings();
  const connected = Boolean(overview?.onePassword?.connected);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const connect = () =>
    promptForValue({
      title: 'Connect 1Password',
      message: 'Paste a service account token from 1Password.com.',
      submit: 'Connect',
      secret: true,
      onSubmit: async (token) => {
        const status = await api<SettingsOverview['onePassword']>('/v1/onepassword/service-account', { method: 'PUT', body: { token } });
        setPart({ onePassword: status });
        await refresh();
        toast.success('1Password connected');
      },
    });

  const disconnect = () =>
    confirmDestructive('Disconnect 1Password?', 'Eevee will no longer fill in your saved logins.', 'Disconnect', () => {
      api('/v1/onepassword', { method: 'DELETE' })
        .then(refresh)
        .catch((err: unknown) => toast.error('Could not disconnect 1Password', errorMessage(err)));
    });

  return (
    <Row
      title="1Password"
      subtitle={connected ? 'Connected' : 'Fill in saved logins during tasks'}
      tone={connected ? 'ok' : undefined}
      icon={<Favicon url="https://1password.com" name="1Password" />}
      trailing={
        <Button
          title={connected ? 'Disconnect' : 'Connect'}
          accessibilityLabel={`${connected ? 'Disconnect' : 'Connect'} 1Password`}
          onPress={connected ? disconnect : connect}
        />
      }
    />
  );
}
