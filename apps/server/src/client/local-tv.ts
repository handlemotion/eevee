import { EEVEE_LOCAL_BRIDGE_PORTS, type DiscoveredTv } from '@eevee/shared';

function buildCandidatePorts(preferredPorts?: number[]): number[] {
  const seen = new Set<number>();
  const ports: number[] = [];
  for (const p of [...(preferredPorts ?? []), ...EEVEE_LOCAL_BRIDGE_PORTS]) {
    if (Number.isInteger(p) && p >= 1024 && p <= 65535 && !seen.has(p)) {
      seen.add(p);
      ports.push(p);
    }
  }
  return ports;
}

function isAbortOrTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || err.name === 'TimeoutError';
}

export interface LocalTvScanResult {
  reachable: boolean;
  port: number | null;
  tvs: DiscoveredTv[];
}

export interface LocalTvPairResult {
  ok: boolean;
  ip: string;
  name: string;
  mac?: string;
  udn?: string;
  paired: boolean;
}

export async function probeLocalBridge(preferredPorts?: number[]): Promise<number | null> {
  for (const port of buildCandidatePorts(preferredPorts)) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(1_200),
      });
      if (!res.ok) continue;
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; app?: string };
      if (data.ok === true && data.app === 'eevee-desktop') {
        return port;
      }
    } catch (err) {
      if (isAbortOrTimeout(err)) break;
    }
  }
  return null;
}

export async function scanLocalTvs(preferredPorts?: number[]): Promise<LocalTvScanResult> {
  for (const port of buildCandidatePorts(preferredPorts)) {
    const startedAt = Date.now();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/tvs/scan`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) {
        if (res.status === 403 || res.status >= 500) {
          return { reachable: true, port, tvs: [] };
        }
        continue;
      }
      const data = (await res.json().catch(() => ({}))) as { tvs?: unknown };
      const tvs = Array.isArray(data.tvs) ? (data.tvs as DiscoveredTv[]) : [];
      return { reachable: true, port, tvs };
    } catch (err) {
      // Stop probing fallback ports if a live port timed out rather than refusing quickly.
      if (isAbortOrTimeout(err) || Date.now() - startedAt > 1_500) {
        return { reachable: false, port: null, tvs: [] };
      }
    }
  }
  return { reachable: false, port: null, tvs: [] };
}

export async function pairLocalTv(
  port: number,
  tv: { ip: string; name?: string; mac?: string; udn?: string },
): Promise<LocalTvPairResult> {
  const res = await fetch(`http://127.0.0.1:${port}/tvs/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(tv),
    signal: AbortSignal.timeout(35_000),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message =
      (typeof data.message === 'string' && data.message) ||
      (typeof data.error === 'string' && data.error) ||
      `Pairing failed (${res.status})`;
    throw new Error(message);
  }
  return {
    ok: data.ok === true,
    ip: typeof data.ip === 'string' ? data.ip : tv.ip,
    name: typeof data.name === 'string' ? data.name : tv.name || 'LG webOS TV',
    ...(typeof data.mac === 'string' && data.mac ? { mac: data.mac } : tv.mac ? { mac: tv.mac } : {}),
    ...(typeof data.udn === 'string' && data.udn ? { udn: data.udn } : tv.udn ? { udn: tv.udn } : {}),
    paired: data.paired === true,
  };
}

export async function syncLocalTvConfig(
  preferredPorts: number[],
  tv: { ip: string; name?: string; mac?: string },
): Promise<boolean> {
  for (const port of buildCandidatePorts(preferredPorts)) {
    const startedAt = Date.now();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/tvs/sync-config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(tv),
        signal: AbortSignal.timeout(1_500),
      });
      return res.ok;
    } catch (err) {
      if (isAbortOrTimeout(err) || Date.now() - startedAt > 1_000) {
        return false;
      }
    }
  }
  return false;
}
