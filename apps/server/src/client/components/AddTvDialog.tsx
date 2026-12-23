import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type Computer, type DiscoveredTv } from '../api.js';
import { CheckIcon, RefreshIcon, TvIcon } from '../icons.js';
import { pairLocalTv, scanLocalTvs, syncLocalTvConfig } from '../local-tv.js';
import { Button, IconBadge, RowDivider, SettingsCard, SettingsDialog, TextInput } from './SettingsKit.js';
import { notify } from './Toast.js';

function mergeDiscoveredTvs(lists: DiscoveredTv[][]): DiscoveredTv[] {
  const byIp = new Map<string, DiscoveredTv>();
  for (const list of lists) {
    for (const tv of list) {
      if (!tv?.ip) continue;
      const existing = byIp.get(tv.ip);
      if (!existing) {
        byIp.set(tv.ip, tv);
      } else {
        byIp.set(tv.ip, {
          ...existing,
          ...tv,
          name: tv.name || existing.name,
          mac: tv.mac || existing.mac,
          model: tv.model || existing.model,
          udn: tv.udn || existing.udn,
        });
      }
    }
  }
  return Array.from(byIp.values()).sort(
    (a, b) => a.name.localeCompare(b.name) || a.ip.localeCompare(b.ip),
  );
}

export function AddTvDialog({
  open,
  onOpenChange,
  computers,
  onTvAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  computers: Computer[];
  onTvAdded: (computer: Computer) => void;
}) {
  const preferredPorts = useMemo(
    () =>
      computers
        .map((c) => c.settings?.localBridgePort)
        .filter((p): p is number => typeof p === 'number' && Number.isInteger(p)),
    [computers],
  );

  const cloudDiscoveredTvs = useMemo(
    () => mergeDiscoveredTvs(computers.map((c) => c.settings?.discoveredTvs ?? [])),
    [computers],
  );

  const existingTvs = useMemo(() => computers.filter((c) => c.kind === 'tv'), [computers]);

  const [scanning, setScanning] = useState(false);
  const [hasScanned, setHasScanned] = useState(false);
  const [bridgePort, setBridgePort] = useState<number | null>(null);
  const [liveTvs, setLiveTvs] = useState<DiscoveredTv[]>([]);
  const [pairingIp, setPairingIp] = useState<string | null>(null);
  const [savingIp, setSavingIp] = useState<string | null>(null);
  const [failedPairTv, setFailedPairTv] = useState<DiscoveredTv | null>(null);
  const [scanError, setScanError] = useState('');

  const [manualOpen, setManualOpen] = useState(false);
  const [newTvName, setNewTvName] = useState('Living Room TV');
  const [newTvIp, setNewTvIp] = useState('');
  const [newTvMac, setNewTvMac] = useState('');
  const [manualSaving, setManualSaving] = useState(false);
  const [manualError, setManualError] = useState('');

  const scanTokenRef = useRef(0);

  const discoveredTvs = useMemo(
    () => mergeDiscoveredTvs([cloudDiscoveredTvs, liveTvs]),
    [cloudDiscoveredTvs, liveTvs],
  );

  const isAlreadyAdded = useCallback(
    (tv: DiscoveredTv) =>
      existingTvs.some(
        (c) =>
          c.settings?.tvIp === tv.ip ||
          (Boolean(tv.udn) && Boolean(c.settings?.tvUdn) && c.settings?.tvUdn === tv.udn),
      ),
    [existingTvs],
  );

  const runScan = useCallback(async () => {
    const token = ++scanTokenRef.current;
    setScanning(true);
    setScanError('');
    setFailedPairTv(null);
    try {
      const result = await scanLocalTvs(preferredPorts);
      if (scanTokenRef.current !== token) return;
      setBridgePort(result.reachable ? result.port : null);
      if (result.reachable) {
        setLiveTvs(result.tvs);
      }
      setHasScanned(true);
      const totalFound = mergeDiscoveredTvs([
        cloudDiscoveredTvs,
        result.reachable ? result.tvs : [],
      ]).length;
      if (totalFound === 0) {
        setManualOpen(true);
      }
    } catch (err) {
      if (scanTokenRef.current !== token) return;
      setScanError(err instanceof Error ? err.message : 'Scan failed');
      setHasScanned(true);
      if (cloudDiscoveredTvs.length === 0) {
        setManualOpen(true);
      }
    } finally {
      if (scanTokenRef.current === token) {
        setScanning(false);
      }
    }
  }, [cloudDiscoveredTvs, preferredPorts]);

  useEffect(() => {
    if (!open) {
      scanTokenRef.current += 1;
      setScanning(false);
      setHasScanned(false);
      setPairingIp(null);
      setSavingIp(null);
      setFailedPairTv(null);
      setScanError('');
      setManualError('');
      setManualOpen(false);
      return;
    }
    void runScan();
  }, [open, runScan]);

  const registerTv = useCallback(
    async (tv: { name: string; ip: string; mac?: string; udn?: string; clientKey?: string; paired?: boolean }) => {
      const { computer } = await api<{ computer: Computer }>('/v1/computers/register', {
        method: 'POST',
        body: JSON.stringify({
          name: tv.name,
          platform: 'webos',
          capabilities: ['tv', 'apps', 'wol', 'media'],
          settings: {
            tvIp: tv.ip,
            ...(tv.mac ? { tvMac: tv.mac } : {}),
            ...(tv.udn ? { tvUdn: tv.udn } : {}),
            ...(tv.paired || tv.clientKey ? { tvPaired: true } : {}),
          },
          ...(tv.clientKey ? { tvClientKey: tv.clientKey } : {}),
        }),
      });
      onTvAdded(computer);
      return computer;
    },
    [onTvAdded],
  );

  async function handleConnectDiscovered(tv: DiscoveredTv) {
    setScanError('');
    setFailedPairTv(null);

    if (bridgePort !== null) {
      setPairingIp(tv.ip);
      try {
        const paired = await pairLocalTv(bridgePort, {
          ip: tv.ip,
          name: tv.name,
          mac: tv.mac,
          udn: tv.udn,
        });
        const computer = await registerTv({
          name: paired.name || tv.name,
          ip: paired.ip || tv.ip,
          mac: paired.mac || tv.mac,
          udn: paired.udn || tv.udn,
          ...(paired.clientKey ? { clientKey: paired.clientKey } : {}),
          paired: paired.paired,
        });
        onOpenChange(false);
        notify.success('TV connected & paired', {
          description: `${computer.name} (${paired.ip || tv.ip})`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not pair with TV';
        setScanError(msg);
        setFailedPairTv(tv);
      } finally {
        setPairingIp(null);
      }
      return;
    }

    setSavingIp(tv.ip);
    try {
      const computer = await registerTv({
        name: tv.name,
        ip: tv.ip,
        mac: tv.mac,
        udn: tv.udn,
      });
      onOpenChange(false);
      notify.success('TV added', {
        description: `${computer.name} — accept the prompt on your TV screen the first time Eevee connects.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not add TV';
      setScanError(msg);
      notify.error('Could not add TV', { description: msg });
    } finally {
      setSavingIp(null);
    }
  }

  async function handleSaveWithoutPairing(tv: DiscoveredTv) {
    setSavingIp(tv.ip);
    setScanError('');
    try {
      const computer = await registerTv({
        name: tv.name,
        ip: tv.ip,
        mac: tv.mac,
        udn: tv.udn,
      });
      void syncLocalTvConfig(preferredPorts, {
        name: tv.name,
        ip: tv.ip,
        mac: tv.mac,
      });
      onOpenChange(false);
      notify.success('TV added', {
        description: `${computer.name} (${tv.ip}) saved without pairing.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not add TV';
      setScanError(msg);
      notify.error('Could not add TV', { description: msg });
    } finally {
      setSavingIp(null);
    }
  }

  async function handleManualSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = newTvName.trim();
    const trimmedIp = newTvIp.trim();
    const trimmedMac = newTvMac.trim();
    if (!trimmedName || !trimmedIp) {
      setManualError('Enter a name and IP address for the TV.');
      return;
    }
    setManualSaving(true);
    setManualError('');
    try {
      const computer = await registerTv({
        name: trimmedName,
        ip: trimmedIp,
        ...(trimmedMac ? { mac: trimmedMac } : {}),
      });
      void syncLocalTvConfig(preferredPorts, {
        name: trimmedName,
        ip: trimmedIp,
        ...(trimmedMac ? { mac: trimmedMac } : {}),
      });
      setNewTvName('Living Room TV');
      setNewTvIp('');
      setNewTvMac('');
      onOpenChange(false);
      notify.success('TV added', {
        description: `${computer.name} (${trimmedIp})`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not add TV';
      setManualError(msg);
      notify.error('Could not add TV', { description: msg });
    } finally {
      setManualSaving(false);
    }
  }

  const busy = pairingIp !== null || savingIp !== null || manualSaving;

  return (
    <SettingsDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add LG webOS TV"
      description="Scan your Wi-Fi to discover and pair your LG TV automatically, or enter its IP and MAC below."
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <span className="text-[12px] text-[var(--muted)]">Nearby LG TVs</span>
            <Button disabled={scanning || busy} onClick={() => void runScan()}>
              <RefreshIcon className={scanning ? 'animate-spin motion-reduce:animate-none' : ''} />
              <span>{scanning ? 'Scanning…' : 'Scan'}</span>
            </Button>
          </div>

          <SettingsCard>
            {scanning && discoveredTvs.length === 0 ? (
              <div className="min-h-[52px] flex items-center gap-2.5 px-3 py-3 text-[12.5px] text-[var(--muted)]">
                <span>Scanning your Wi-Fi for LG TVs…</span>
              </div>
            ) : discoveredTvs.length > 0 ? (
              discoveredTvs.map((tv, idx) => {
                const added = isAlreadyAdded(tv);
                const isPairingThis = pairingIp === tv.ip;
                const isSavingThis = savingIp === tv.ip;
                const subtitle = [tv.model, tv.ip, tv.mac].filter(Boolean).join(' · ');

                return (
                  <div key={tv.ip}>
                    {idx > 0 ? <RowDivider /> : null}
                    <div className="flex items-center justify-between gap-3 min-h-[56px] px-3 py-2">
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        <IconBadge>
                          <TvIcon />
                        </IconBadge>
                        <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                          <span className="text-[13px] font-normal text-[var(--text)] truncate">
                            {tv.name}
                          </span>
                          <span className="text-[11.5px] text-[var(--muted)] truncate">
                            {subtitle}
                          </span>
                        </div>
                      </div>

                      {added ? (
                        <span className="inline-flex items-center gap-1 text-[12px] text-[var(--muted)] shrink-0">
                          <CheckIcon />
                          <span>Added</span>
                        </span>
                      ) : (
                        <Button
                          variant="primary"
                          disabled={busy}
                          onClick={() => void handleConnectDiscovered(tv)}
                        >
                          {isPairingThis
                            ? 'Accept on TV…'
                            : isSavingThis
                              ? 'Adding…'
                              : 'Connect'}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })
            ) : hasScanned ? (
              <div className="min-h-[52px] flex items-center px-3 py-3 text-[12.5px] leading-relaxed text-[var(--muted)]">
                {bridgePort !== null
                  ? 'No LG TVs found on your Wi-Fi. Make sure the TV is turned on and on the same network, then scan again.'
                  : 'Open Eevee Desktop on this computer and allow local network access to scan automatically, or enter your TV details below.'}
              </div>
            ) : (
              <div className="min-h-[52px] flex items-center px-3 py-3 text-[12.5px] text-[var(--muted)]">
                Click Scan to search your Wi-Fi for LG TVs.
              </div>
            )}
          </SettingsCard>

          {pairingIp !== null ? (
            <div className="text-[12px] text-[var(--muted)] px-0.5">
              Press Accept on the popup on your LG TV screen.
            </div>
          ) : null}

          {scanError ? (
            <div role="alert" className="flex flex-col gap-2 text-[12.5px] text-[var(--err)] px-0.5">
              <span>{scanError}</span>
              {failedPairTv ? (
                <div>
                  <Button
                    disabled={busy}
                    onClick={() => void handleSaveWithoutPairing(failedPairTv)}
                  >
                    Save without pairing
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex flex-col gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => setManualOpen((prev) => !prev)}
            className="self-start h-6 px-0.5 border-0 bg-transparent text-[12px] text-[var(--muted)] cursor-pointer select-none transition-colors duration-150 ease-out hover:text-[var(--text)]"
          >
            {manualOpen ? 'Hide manual setup' : 'Enter IP & MAC manually'}
          </button>

          {manualOpen ? (
            <form onSubmit={handleManualSubmit} className="flex flex-col gap-3">
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] text-[var(--muted)] px-0.5">Name</span>
                <TextInput
                  value={newTvName}
                  onChange={(e) => {
                    setNewTvName(e.target.value);
                    setManualError('');
                  }}
                  placeholder="Living Room TV"
                  maxLength={80}
                  disabled={busy}
                  required
                />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] text-[var(--muted)] px-0.5">TV IP address</span>
                <TextInput
                  value={newTvIp}
                  onChange={(e) => {
                    setNewTvIp(e.target.value);
                    setManualError('');
                  }}
                  placeholder="192.168.1.245"
                  disabled={busy}
                  required
                />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] text-[var(--muted)] px-0.5">
                  MAC address (optional, for Wake-on-LAN)
                </span>
                <TextInput
                  value={newTvMac}
                  onChange={(e) => setNewTvMac(e.target.value)}
                  placeholder="34:E6:E6:0B:75:32"
                  disabled={busy}
                />
              </label>

              {manualError ? (
                <div role="alert" className="text-[12.5px] text-[var(--err)]">
                  {manualError}
                </div>
              ) : null}

              <div className="flex items-center justify-end gap-2 pt-1">
                <Button disabled={busy} onClick={() => onOpenChange(false)}>
                  Cancel
                </Button>
                <Button type="submit" variant="primary" disabled={busy}>
                  {manualSaving ? 'Adding…' : 'Add TV'}
                </Button>
              </div>
            </form>
          ) : (
            <div className="flex items-center justify-end pt-1">
              <Button disabled={busy} onClick={() => onOpenChange(false)}>
                Close
              </Button>
            </div>
          )}
        </div>
      </div>
    </SettingsDialog>
  );
}
