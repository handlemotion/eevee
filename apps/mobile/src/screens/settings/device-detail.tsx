import { isCloudWorkerDevice } from '@eevee/shared';
import { Stack, useRouter } from 'expo-router';
import { api, errorMessage } from '@/api/client';
import type { Computer, DeviceSettings, SettingsOverview } from '@/api/types';
import { Card, Notice, Row, Section, SelectRow, Toggle } from '@/components/kit';
import { useSettings } from '@/providers/settings';
import { useToast } from '@/providers/toast';
import { describeDevice } from '@/utils/devices';
import { confirmDestructive, promptForValue } from '@/utils/prompt';
import { SettingsGate } from './settings-gate';

const SENSITIVITY = [
  { value: 0.35, label: 'Low' },
  { value: 0.55, label: 'Medium' },
  { value: 0.75, label: 'High' },
];

export function DeviceDetail({ id }: { id: string }) {
  return <SettingsGate>{(overview) => <Content id={id} overview={overview} />}</SettingsGate>;
}

function Content({ id, overview }: { id: string; overview: SettingsOverview }) {
  const router = useRouter();
  const toast = useToast();
  const { setPart } = useSettings();
  const device = overview.computers.find((c) => c.id === id);
  if (!device) return <Notice title="This device was removed" />;

  const { settings } = device;
  const path = `/v1/computers/${encodeURIComponent(id)}`;
  const setDevice = (next: Computer) => setPart({ computers: overview.computers.map((c) => (c.id === id ? next : c)) });

  const save = async (patch: { name?: string; settings?: Partial<DeviceSettings> }) => {
    const res = await api<{ computer: Computer }>(path, { method: 'PATCH', body: patch });
    setDevice({ ...device, ...res.computer });
  };

  const change = (patch: Partial<DeviceSettings>) => {
    if (!settings) return;
    setDevice({ ...device, settings: { ...settings, ...patch } });
    save({ settings: patch }).catch((err: unknown) => {
      setDevice(device);
      toast.error('Could not save that setting', errorMessage(err));
    });
  };

  const remove = async () => {
    try {
      await api(path, { method: 'DELETE' });
      router.back();
      setPart({ computers: overview.computers.filter((c) => c.id !== id) });
    } catch (err) {
      toast.error('Could not remove the device', errorMessage(err));
    }
  };

  const listens = settings && device.kind !== 'tv' && !isCloudWorkerDevice(device);
  // Older devices can hold a value between the choices.
  const sensitivity = SENSITIVITY.reduce((best, o) =>
    Math.abs(o.value - (settings?.wakeSensitivity ?? 0.55)) < Math.abs(best.value - (settings?.wakeSensitivity ?? 0.55)) ? o : best,
  ).value;

  return (
    <>
      <Stack.Screen options={{ title: device.name }} />
      <Section footer={describeDevice(device, overview.computers, Boolean(overview.autoWakeConfigured)).subtitle}>
        <Row
          title="Name"
          value={device.name}
          onPress={() => promptForValue({ title: 'Device name', initial: device.name, onSubmit: (name) => save({ name }) })}
        />
      </Section>
      {listens ? (
        <Section title="Listening">
          <Row
            title="“Hey Eevee” wake word"
            trailing={<Toggle label="Hey Eevee wake word" value={settings.wakeWordEnabled} onChange={(wakeWordEnabled) => change({ wakeWordEnabled })} />}
          />
          <SelectRow
            title="Sensitivity"
            value={sensitivity}
            options={SENSITIVITY}
            disabled={!settings.wakeWordEnabled}
            onChange={(wakeSensitivity) => change({ wakeSensitivity })}
          />
          <Row
            title="Listening & hangup chimes"
            trailing={<Toggle label="Listening and hangup chimes" value={settings.soundEffects} onChange={(soundEffects) => change({ soundEffects })} />}
          />
        </Section>
      ) : null}
      <Card>
        <Row
          title="Remove device"
          danger
          chevron={false}
          onPress={() =>
            confirmDestructive(`Remove ${device.name}?`, 'It comes back if Eevee signs in there again.', 'Remove', () => void remove())
          }
        />
      </Card>
    </>
  );
}
