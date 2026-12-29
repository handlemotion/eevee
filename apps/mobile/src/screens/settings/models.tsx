import type { AccountSettings, SettingsOverview } from '@/api/types';
import { Row, Section, SelectRow } from '@/components/kit';
import { useSettings } from '@/providers/settings';
import { SettingsGate } from './settings-gate';

const THINKING: { value: AccountSettings['thinkingLevel']; label: string }[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

export function Models() {
  return <SettingsGate>{(overview) => <Content overview={overview} />}</SettingsGate>;
}

function Content({ overview: { settings, billing } }: { overview: SettingsOverview }) {
  const { update } = useSettings();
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
      <Section title="Tasks" footer="Hosted by Eevee — runs on your cloud machine with no external CLI subscriptions.">
        <Row
          title="Hosted engine"
          subtitle={planActive ? 'Included in your Eevee plan' : 'Eevee plan required'}
          tone={planActive ? 'ok' : 'idle'}
          toneLabel={planActive ? 'Active' : 'Subscription required'}
        />
      </Section>
    </>
  );
}
