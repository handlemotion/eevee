export interface DiscoveredTv {
  name: string;
  ip: string;
  mac?: string;
  model?: string;
  udn?: string;
  seenAt?: number;
}

export const EEVEE_LOCAL_BRIDGE_PORTS = [47821, 47822, 47823] as const;
export const EEVEE_LOCAL_BRIDGE_DEFAULT_PORT = 47821;

/**
 * Strictly validates a dotted-quad IPv4 address and returns true only for
 * private/link-local LAN ranges (`10/8`, `172.16/12`, `192.168/16`, `169.254/16`).
 */
export function isPrivateLanIpv4(ip: string): boolean {
  if (typeof ip !== 'string') return false;
  const trimmed = ip.trim();
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(trimmed);
  if (!match) return false;

  const octets: number[] = [];
  for (let i = 1; i <= 4; i += 1) {
    const part = match[i]!;
    if (part.length > 1 && part.startsWith('0')) return false;
    const value = Number.parseInt(part, 10);
    if (!Number.isFinite(value) || value < 0 || value > 255) return false;
    octets.push(value);
  }

  const [a, b] = octets as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

/**
 * Normalizes a MAC address string (accepting `:` or `-` separators and 1–2 hex
 * digits per octet, such as macOS `arp` output `34:e6:e6:b:75:32`) into
 * uppercase colon-separated form (`34:E6:E6:0B:75:32`).
 * Rejects malformed, zero, and broadcast addresses.
 */
export function normalizeMacAddress(raw: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const sep = trimmed.includes(':') ? ':' : trimmed.includes('-') ? '-' : null;
  if (!sep) return undefined;

  const parts = trimmed.split(sep);
  if (parts.length !== 6) return undefined;

  const normalized: string[] = [];
  for (const part of parts) {
    if (!/^[0-9a-fA-F]{1,2}$/.test(part)) return undefined;
    normalized.push(part.padStart(2, '0').toUpperCase());
  }

  const result = normalized.join(':');
  if (result === '00:00:00:00:00:00' || result === 'FF:FF:FF:FF:FF:FF') {
    return undefined;
  }
  return result;
}
