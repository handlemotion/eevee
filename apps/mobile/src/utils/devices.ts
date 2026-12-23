import { isCloudWorkerDevice } from '@eevee/shared';
import type { Computer } from '@/api/types';
import { formatLastSeen } from './format';
import type { Tone } from './tasks';

function platformLabel(platform?: string): string {
  const p = (platform ?? '').toLowerCase();
  if (p.includes('webos') || p.startsWith('tv')) return 'LG webOS TV';
  if (p.includes('darwin') || p.includes('mac')) {
    return p.includes('arm64') ? 'macOS · Apple Silicon' : p.includes('x64') ? 'macOS · Intel' : 'macOS';
  }
  if (p.includes('win')) return 'Windows';
  return p.includes('linux') ? 'Linux' : 'Computer';
}

const seenWithin = (d: Computer, ms: number) => Date.now() - d.lastSeenAt < ms;

export function describeDevice(device: Computer, all: Computer[], autoWakes: boolean): { tone: Tone; subtitle: string } {
  const label = platformLabel(device.platform);
  if (device.kind === 'tv') {
    const { tvIp, tvPaired } = device.settings ?? {};
    if (!tvIp) return { tone: 'idle', subtitle: `${label} · Unconfigured` };
    if (!tvPaired) return { tone: 'warn', subtitle: `${label} · Pair it from Eevee on your computer` };
    // A TV is only reachable through a computer on the same Wi-Fi.
    const reachable = all.some((d) => d.kind !== 'tv' && !isCloudWorkerDevice(d) && seenWithin(d, 60_000));
    return reachable
      ? { tone: 'ok', subtitle: `${label} · Ready` }
      : { tone: 'idle', subtitle: `${label} · Paired · Desktop offline` };
  }
  if (isCloudWorkerDevice(device)) {
    if (seenWithin(device, 120_000)) return { tone: 'ok', subtitle: 'Cloud Machine · Awake' };
    return { tone: 'idle', subtitle: `Cloud Machine · ${autoWakes ? 'Sleeping (auto-wakes)' : formatLastSeen(device.lastSeenAt)}` };
  }
  const output = device.settings?.audioAlias || device.settings?.audioOutputLabel;
  return {
    tone: seenWithin(device, 60_000) ? 'ok' : 'idle',
    subtitle: [label, output, formatLastSeen(device.lastSeenAt)].filter(Boolean).join(' · '),
  };
}
