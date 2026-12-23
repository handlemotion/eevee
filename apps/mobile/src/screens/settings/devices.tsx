import { isCloudWorkerDevice, sortDevicesCloudFirst } from '@eevee/shared';
import { useRouter } from 'expo-router';
import { CloudIcon, ComputerIcon, TvIcon } from '@/components/icons';
import { Card, Notice, Row } from '@/components/kit';
import { useTheme } from '@/theme';
import { describeDevice } from '@/utils/devices';
import { SettingsGate } from './settings-gate';

export function Devices() {
  const { colors } = useTheme();
  const router = useRouter();
  return (
    <SettingsGate>
      {({ computers, autoWakeConfigured }) => (
        <Card>
          {computers.length === 0 ? (
            <Notice title="No devices yet" detail="Install Eevee on your computer and it will show up here." />
          ) : null}
          {sortDevicesCloudFirst(computers).map((device) => {
            const Icon = device.kind === 'tv' ? TvIcon : isCloudWorkerDevice(device) ? CloudIcon : ComputerIcon;
            const { tone, subtitle } = describeDevice(device, computers, Boolean(autoWakeConfigured));
            return (
              <Row
                key={device.id}
                title={device.name}
                subtitle={subtitle}
                tone={tone}
                icon={<Icon size={18} color={colors.muted} />}
                onPress={() => router.push({ pathname: '/settings/devices/[id]', params: { id: device.id } })}
              />
            );
          })}
        </Card>
      )}
    </SettingsGate>
  );
}
