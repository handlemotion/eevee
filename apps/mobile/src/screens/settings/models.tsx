import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState } from 'react-native';
import { api, errorMessage } from '@/api/client';
import type { AccountSettings, SettingsOverview } from '@/api/types';
import { Button, Favicon, Row, Section, SelectRow } from '@/components/kit';
import { useSettings } from '@/providers/settings';
import { useToast } from '@/providers/toast';
import { promptForValue } from '@/utils/prompt';
import type { Tone } from '@/utils/tasks';
import { SettingsGate } from './settings-gate';

const TASK_ENGINES: { value: NonNullable<AccountSettings['taskEngine']>; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'eevee', label: 'Eevee (Hosted)' },
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'OpenAI Codex' },
  { value: 'agy', label: 'Google Antigravity' },
];
const THINKING: { value: AccountSettings['thinkingLevel']; label: string }[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

export function Models() {
  return <SettingsGate>{(overview) => <Content overview={overview} />}</SettingsGate>;
}

function Content({ overview: { settings, claude, codex, antigravity, billing } }: { overview: SettingsOverview }) {
  const toast = useToast();
  const { update, refresh, setPart } = useSettings();
  const [busy, setBusy] = useState<string | null>(null);
  const codexPollInFlight = useRef(false);

  const checkCodex = useCallback(
    async (quiet = false) => {
      if (codexPollInFlight.current) return;
      codexPollInFlight.current = true;
      try {
        const next = await api<NonNullable<SettingsOverview['codex']>>('/v1/codex/sign-in/poll', { method: 'POST', body: {} });
        setPart({ codex: next });
        if (next.connected) toast.success('OpenAI Codex connected');
        else if (next.error && !quiet) throw new Error(next.error);
        else if (next.error && quiet) toast.error('Could not connect OpenAI Codex', next.error);
      } finally {
        codexPollInFlight.current = false;
      }
    },
    [setPart, toast],
  );

  // Self-resolve Codex device auth automatically once approved in the browser.
  const codexSigningIn = !codex?.connected && codex?.state === 'signing_in';
  useEffect(() => {
    if (!codexSigningIn) return;
    const timer = setInterval(() => {
      void checkCodex(true).catch(() => {});
    }, 3000);
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void checkCodex(true).catch(() => {});
    });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [codexSigningIn, checkCodex]);

  const run = async (name: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(name);
    try {
      await action();
    } catch (err) {
      toast.error(`Could not connect ${name}`, errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const disconnect = (name: string, path: string) =>
    Alert.alert(`Disconnect ${name}?`, 'You can connect it again at any time.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Disconnect',
        style: 'destructive',
        onPress: () =>
          void run(name, async () => {
            await api(path, { method: 'DELETE' });
            await refresh();
          }),
      },
    ]);

  /** These sign-ins end on an address only a computer can open, so the person copies it back here. */
  const finishByPasting = async (name: string, url: string, finishPath: string) => {
    await WebBrowser.openBrowserAsync(url);
    promptForValue({
      title: `Finish ${name} sign-in`,
      message: 'After you approve, the last page will not load. Copy its address and paste it here.',
      submit: 'Finish',
      onSubmit: async (value) => {
        await api(finishPath, { method: 'POST', body: { url: value } });
        await refresh();
        toast.success(`${name} connected`);
      },
    });
  };

  const connectClaude = () =>
    promptForValue({
      title: 'Connect Claude Code',
      message: 'Run `claude setup-token` on your computer and paste the token it prints.',
      submit: 'Connect',
      secret: true,
      onSubmit: async (token) => {
        setPart({ claude: await api<SettingsOverview['claude']>('/v1/claude/connect', { method: 'POST', body: { token } }) });
        toast.success('Claude Code connected');
      },
    });

  const connectCodex = () =>
    run('OpenAI Codex', async () => {
      const started = await api<NonNullable<SettingsOverview['codex']>>('/v1/codex/sign-in', { method: 'POST', body: {} });
      setPart({ codex: started });
      const { userCode, verificationUrl } = started;
      if (!userCode || !verificationUrl) throw new Error(started.error ?? 'OpenAI did not return a code. Try again.');
      Alert.alert('Enter this code at OpenAI', `${userCode}\n\nThis connects automatically once you approve.`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Copy and open',
          isPreferred: true,
          onPress: () =>
            void run('OpenAI Codex', async () => {
              await Clipboard.setStringAsync(userCode);
              await WebBrowser.openBrowserAsync(verificationUrl);
              await checkCodex(true);
            }),
        },
      ]);
    });

  const connectAntigravity = () =>
    run('Google Antigravity', async () => {
      const next = await api<NonNullable<SettingsOverview['antigravity']>>('/v1/antigravity/sign-in', { method: 'POST', body: {} });
      setPart({ antigravity: next });
      if (!next?.url) throw new Error(next?.error ?? 'Google did not return a sign-in page. Try again.');
      await finishByPasting('Google Antigravity', next.url, '/v1/antigravity/sign-in/finish');
    });

  const service = (options: {
    name: string;
    site: string;
    status: { connected: boolean; state?: string } | null;
    detail: string;
    path: string;
    connect: () => unknown;
    check?: () => Promise<void>;
  }) => {
    const { name, status, check } = options;
    const signingIn = !status?.connected && status?.state === 'signing_in';
    const starting = !status?.connected && !signingIn && busy === name && name !== 'Claude Code';
    const tone: Tone = status?.connected ? 'ok' : signingIn || starting ? 'warn' : 'idle';
    return (
      <Row
        title={name}
        subtitle={starting ? 'Starting sign-in machine… (~1 min)' : options.detail}
        tone={tone}
        toneLabel={status?.connected ? 'Connected' : signingIn || starting ? 'Signing in' : 'Not connected'}
        icon={<Favicon url={options.site} name={name} />}
        trailing={
          status?.connected ? (
            <Button title="Disconnect" accessibilityLabel={`Disconnect ${name}`} disabled={busy !== null} onPress={() => disconnect(name, options.path)} />
          ) : signingIn && check ? (
            <Button title="Check" accessibilityLabel={`Check ${name} sign-in`} busy={busy === name} disabled={busy !== null} onPress={() => void run(name, check)} />
          ) : (
            <Button title="Connect" accessibilityLabel={`Connect ${name}`} variant="primary" busy={busy === name} disabled={busy !== null} onPress={() => options.connect()} />
          )
        }
      />
    );
  };

  const planActive = Boolean(billing?.active);

  return (
    <>
      <Section title="Chat" footer="Hosted by Eevee — no API keys needed.">
        <Row
          title="Hosted chat"
          subtitle={
            planActive
              ? billing?.legacyGrace
                ? 'Migration period active'
                : 'Included in your Eevee plan'
              : 'Eevee plan required'
          }
          tone={planActive ? 'ok' : 'idle'}
          toneLabel={planActive ? (billing?.legacyGrace ? 'Migrating' : 'Active') : 'Subscription required'}
        />
        <SelectRow
          title="Thinking depth"
          value={settings.thinkingLevel}
          options={THINKING}
          onChange={(thinkingLevel) => void update({ thinkingLevel })}
        />
      </Section>
      <Section title="Tasks" footer="Eevee’s hosted engine works out of the box. Connect a coding CLI below only if you prefer your own subscription.">
        <SelectRow
          title="Engine"
          value={settings.taskEngine ?? 'auto'}
          options={TASK_ENGINES}
          onChange={(taskEngine) => void update({ taskEngine })}
        />
        <Row
          title="Hosted engine"
          subtitle={planActive ? 'Included in your Eevee plan · No CLI sub needed' : 'Eevee plan required'}
          tone={planActive ? 'ok' : 'idle'}
          toneLabel={planActive ? 'Included' : 'Subscription required'}
        />
        {service({
          name: 'Claude Code',
          site: 'https://claude.ai',
          status: claude,
          detail: 'Claude Pro or Max',
          path: '/v1/claude',
          connect: connectClaude,
        })}
        {service({
          name: 'OpenAI Codex',
          site: 'https://openai.com',
          status: codex,
          detail: 'ChatGPT subscription',
          path: '/v1/codex',
          connect: connectCodex,
          check: checkCodex,
        })}
        {service({
          name: 'Antigravity',
          site: 'https://antigravity.google',
          status: antigravity,
          detail: 'Google AI subscription',
          path: '/v1/antigravity',
          connect: connectAntigravity,
        })}
      </Section>
    </>
  );
}
