import { api, errorMessage } from '@/api/client';
import type { SettingsOverview, VoiceProfileSummary } from '@/api/types';
import { KeyIcon } from '@/components/icons';
import { Button, Row, Section, SelectRow, Toggle } from '@/components/kit';
import { useApiKeyRow } from '@/hooks/use-api-key';
import { useSettings } from '@/providers/settings';
import { useToast } from '@/providers/toast';
import { useTheme } from '@/theme';
import { confirmDestructive } from '@/utils/prompt';
import { isOpenAiVoice, VOICE_MODELS, voiceOptions, withModel } from '@/utils/voice-options';
import { SettingsGate } from './settings-gate';

const SILENCE = [
  { value: 15_000, label: '15 seconds' },
  { value: 25_000, label: '25 seconds' },
  { value: 45_000, label: '45 seconds' },
  { value: 60_000, label: '1 minute' },
];

export function VoiceSettings() {
  return <SettingsGate>{(overview) => <Content overview={overview} />}</SettingsGate>;
}

function Content({ overview: { settings, voiceProfile } }: { overview: SettingsOverview }) {
  const { colors } = useTheme();
  const { update } = useSettings();
  const key = useApiKeyRow(isOpenAiVoice(settings.model) ? 'OPENAI_API_KEY' : 'GEMINI_API_KEY');
  return (
    <>
      <Section title="Calls">
        <SelectRow
          title="Engine"
          value={settings.model}
          options={VOICE_MODELS}
          onChange={(model) => void update(withModel(settings, model))}
        />
        <SelectRow
          title="Spoken voice"
          value={settings.voice}
          options={voiceOptions(settings.model)}
          onChange={(voice) => void update({ voice })}
        />
        <SelectRow
          title="Silence timeout"
          value={settings.idleTimeoutMs}
          options={SILENCE}
          onChange={(idleTimeoutMs) => void update({ idleTimeoutMs })}
        />
        <Row {...key} icon={<KeyIcon size={18} color={colors.muted} />} />
      </Section>
      <Recognition profile={voiceProfile} />
    </>
  );
}

function Recognition({ profile }: { profile: VoiceProfileSummary | null }) {
  const toast = useToast();
  const { setPart, refresh } = useSettings();

  const change = async (path: string, method: 'PATCH' | 'DELETE', body?: unknown) => {
    try {
      const res = await api<{ summary?: VoiceProfileSummary }>(`/v1/voice-profile${path}`, { method, body });
      setPart({ voiceProfile: res.summary ?? null });
    } catch (err) {
      toast.error('Could not update voice recognition', errorMessage(err));
      void refresh();
    }
  };

  if (!profile?.enrolled) {
    return (
      <Section title="Voice recognition" footer="Open Eevee on your computer to teach it your voice.">
        <Row title="Your voice" value="Not enrolled" />
      </Section>
    );
  }
  return (
    <>
      <Section title="Voice recognition" footer="When on, Eevee only acts on requests spoken in your voice.">
        <Row title="Your voice" tone="ok" toneLabel="Enrolled" value={`${profile.sampleCount} samples`} />
        <Row
          title="Require my voice"
          trailing={
            <Toggle
              label="Require my voice"
              value={profile.requireVoiceAuth}
              onChange={(requireVoiceAuth) => {
                setPart({ voiceProfile: { ...profile, requireVoiceAuth } });
                void change('/settings', 'PATCH', { requireVoiceAuth });
              }}
            />
          }
        />
        <Row
          title="Delete voiceprint"
          danger
          chevron={false}
          onPress={() =>
            confirmDestructive('Delete your voiceprint?', 'Eevee will no longer tell your voice from others.', 'Delete', () =>
              void change('', 'DELETE'),
            )
          }
        />
      </Section>
      {profile.knownSpeakers.length > 0 ? (
        <Section title="People Eevee knows">
          {profile.knownSpeakers.map((s) => (
            <Row
              key={s.id}
              title={s.label}
              trailing={
                <Button
                  title="Forget"
                  accessibilityLabel={`Forget ${s.label}`}
                  onPress={() => void change(`/speakers/${encodeURIComponent(s.id)}`, 'DELETE')}
                />
              }
            />
          ))}
        </Section>
      ) : null}
    </>
  );
}
