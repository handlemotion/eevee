import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { useState } from 'react';
import { Alert } from 'react-native';
import { api, errorMessage } from '@/api/client';
import type { AccountSettings, SettingsOverview } from '@/api/types';
import { Button, Favicon, Row, Section, SelectRow } from '@/components/kit';
import { useApiKeyRow } from '@/hooks/use-api-key';
import { useSettings } from '@/providers/settings';
import { useToast } from '@/providers/toast';
import { KeyIcon } from '@/components/icons';
import { useTheme } from '@/theme';
import { promptForValue } from '@/utils/prompt';
import type { Tone } from '@/utils/tasks';
import { SettingsGate } from './settings-gate';

const CHAT_ENGINES: { value: NonNullable<AccountSettings['chatEngine']>; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'chatgpt', label: 'ChatGPT / OpenAI' },
  { value: 'gemini', label: 'Gemini' },
];
const TASK_ENGINES: { value: NonNullable<AccountSettings['taskEngine']>; label: string }[] = [
  { value: 'auto', label: 'Auto' },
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

function Content({ overview: { settings, chatgpt, claude, codex, antigravity } }: { overview: SettingsOverview }) {
  const { colors } = useTheme();
  const toast = useToast();
  const { update, refresh, setPart } = useSettings();
  const openAiKey = useApiKeyRow('OPENAI_API_KEY');
  const geminiKey = useApiKeyRow('GEMINI_API_KEY');
  const [busy, setBusy] = useState<string | null>(null);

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

  const connectChatGpt = () =>
    run('ChatGPT', async () => {
      const started = await api<{ url: string; mode: 'paste' | 'redirect' }>('/v1/chatgpt/sign-in', { method: 'POST', body: {} });
      if (started.mode === 'paste') {
        await finishByPasting('ChatGPT', started.url, '/v1/chatgpt/sign-in/finish');
      } else {
        await WebBrowser.openBrowserAsync(started.url);
        await refresh();
      }
    });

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
      Alert.alert('Enter this code at OpenAI', userCode, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Copy and open',
          isPreferred: true,
          onPress: () =>
            void run('OpenAI Codex', async () => {
              await Clipboard.setStringAsync(userCode);
              await WebBrowser.openBrowserAsync(verificationUrl);
              await checkCodex();
            }),
        },
      ]);
    });

  const checkCodex = async () => {
    const next = await api<NonNullable<SettingsOverview['codex']>>('/v1/codex/sign-in/poll', { method: 'POST', body: {} });
    setPart({ codex: next });
    if (next.connected) toast.success('OpenAI Codex connected');
    else if (next.error) throw new Error(next.error);
  };

  const connectAntigravity = () =>
    run('Google Antigravity', async () => {
      await api('/v1/antigravity/sign-in', { method: 'POST', body: {} });
      const next = await api<SettingsOverview>('/v1/settings/overview');
      setPart({ antigravity: next.antigravity });
      if (!next.antigravity?.url) throw new Error(next.antigravity?.error ?? 'Google did not return a sign-in page. Try again.');
      await finishByPasting('Google Antigravity', next.antigravity.url, '/v1/antigravity/sign-in/finish');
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
    const tone: Tone = status?.connected ? 'ok' : signingIn ? 'warn' : 'idle';
    return (
      <Row
        title={name}
        subtitle={options.detail}
        tone={tone}
        toneLabel={status?.connected ? 'Connected' : signingIn ? 'Signing in' : 'Not connected'}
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

  return (
    <>
      <Section title="Chat">
        <SelectRow
          title="Engine"
          value={settings.chatEngine ?? 'auto'}
          options={CHAT_ENGINES}
          onChange={(chatEngine) => void update({ chatEngine })}
        />
        <SelectRow
          title="Thinking depth"
          value={settings.thinkingLevel}
          options={THINKING}
          onChange={(thinkingLevel) => void update({ thinkingLevel })}
        />
        {service({
          name: 'ChatGPT',
          site: 'https://chatgpt.com',
          status: chatgpt,
          detail: chatgpt?.connected ? (chatgpt.email ?? 'Subscription') : 'Use your subscription',
          path: '/v1/chatgpt',
          connect: connectChatGpt,
        })}
        <Row {...openAiKey} icon={<KeyIcon size={18} color={colors.muted} />} />
        <Row {...geminiKey} icon={<KeyIcon size={18} color={colors.muted} />} />
      </Section>
      <Section title="Tasks">
        <SelectRow
          title="Engine"
          value={settings.taskEngine ?? 'auto'}
          options={TASK_ENGINES}
          onChange={(taskEngine) => void update({ taskEngine })}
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
