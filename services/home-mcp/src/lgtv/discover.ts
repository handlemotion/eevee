import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SSDP_MULTICAST_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const SSDP_SEARCH_TARGETS = [
  'urn:lge-com:service:webos-second-screen:1',
  'urn:dial-multiscreen-org:service:dial:1',
] as const;

const LG_XML_PATTERN = /\blg\b|lg electronics|webos|lge/i;

export interface DiscoveredTv {
  name: string;
  ip: string;
  mac?: string;
  model?: string;
  udn?: string;
  seenAt?: number;
}

export interface ParsedSsdpResponse {
  ip: string;
  location?: string;
  st?: string;
  usn?: string;
  server?: string;
  mac?: string;
  isLikelyLg: boolean;
}

export interface ParsedUpnpDeviceXml {
  friendlyName?: string;
  modelName?: string;
  manufacturer?: string;
  udn?: string;
}

function isPrivateLanIpv4(ip: string): boolean {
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

function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
        }
        return full;
      }
    }
  });
}

function extractXmlTag(xml: string, tagName: string): string | undefined {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, 'i');
  const match = re.exec(xml);
  if (!match?.[1]) return undefined;
  let value = match[1].trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(value);
  if (cdata) {
    value = cdata[1] ?? '';
  } else {
    value = decodeXmlEntities(value);
  }
  const cleaned = value.replace(/\s+/g, ' ').trim();
  return cleaned === '' ? undefined : cleaned;
}

export function parseSsdpResponse(raw: string, remoteIp: string): ParsedSsdpResponse {
  const headers: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key && val) headers[key] = val;
  }

  const location = headers.location;
  const st = headers.st ?? headers.nt;
  const usn = headers.usn;
  const server = headers.server;
  const wakeup = headers.wakeup;

  let mac: string | undefined;
  if (wakeup) {
    const macMatch = /MAC=([0-9a-fA-F:-]+)/i.exec(wakeup);
    if (macMatch?.[1]) {
      mac = normalizeMacAddress(macMatch[1]);
    }
  }

  const stLower = (st ?? '').toLowerCase();
  const usnLower = (usn ?? '').toLowerCase();
  const serverLower = (server ?? '').toLowerCase();

  const isLikelyLg =
    stLower.includes('lge-com') ||
    stLower.includes('webos-second-screen') ||
    usnLower.includes('lge-com') ||
    usnLower.includes('webos-second-screen') ||
    serverLower.includes('webos') ||
    serverLower.includes('lge');

  return { ip: remoteIp, location, st, usn, server, mac, isLikelyLg };
}

export function parseUpnpDeviceXml(xml: string): ParsedUpnpDeviceXml {
  return {
    friendlyName: extractXmlTag(xml, 'friendlyName'),
    modelName: extractXmlTag(xml, 'modelName'),
    manufacturer: extractXmlTag(xml, 'manufacturer'),
    udn: extractXmlTag(xml, 'UDN'),
  };
}

export function parseArpOutput(stdout: string, ip: string): string | undefined {
  const escapedIp = ip.replace(/\./g, '\\.');
  const ipBoundary = new RegExp(`(?:^|[\\s(])${escapedIp}(?:[\\s)]|$)`);
  const macPattern = /\b([0-9a-fA-F]{1,2}(?:[:-][0-9a-fA-F]{1,2}){5})\b/;

  for (const line of stdout.split(/\r?\n/)) {
    if (!ipBoundary.test(line)) continue;
    if (/\(incomplete\)/i.test(line)) continue;
    const match = macPattern.exec(line);
    if (!match?.[1]) continue;
    const normalized = normalizeMacAddress(match[1]);
    if (normalized) return normalized;
  }
  return undefined;
}

export async function resolveMacFromArp(ip: string): Promise<string | undefined> {
  if (!isPrivateLanIpv4(ip)) return undefined;
  try {
    const args = process.platform === 'win32' ? ['-a', ip] : ['-n', ip];
    const { stdout } = await execFileAsync('arp', args, { timeout: 1_500 });
    return parseArpOutput(stdout, ip);
  } catch {
    return undefined;
  }
}

function getLocalIpv4Addresses(): string[] {
  const addresses: string[] = [];
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue;
      addresses.push(entry.address);
    }
  }
  return addresses;
}

function buildSearchPacket(searchTarget: string): Buffer {
  const lines = [
    'M-SEARCH * HTTP/1.1',
    `HOST: ${SSDP_MULTICAST_ADDR}:${SSDP_PORT}`,
    'MAN: "ssdp:discover"',
    'MX: 2',
    `ST: ${searchTarget}`,
    '',
    '',
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8');
}

function isAllowedLocationUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' && isPrivateLanIpv4(parsed.hostname);
  } catch {
    return false;
  }
}

async function fetchDeviceXml(location: string, fetchImpl: typeof fetch): Promise<ParsedUpnpDeviceXml | null> {
  if (!isAllowedLocationUrl(location)) return null;
  try {
    const res = await fetchImpl(location, {
      method: 'GET',
      signal: AbortSignal.timeout(1_500),
    });
    if (!res.ok) return null;
    const text = await res.text();
    if (!text) return null;
    return parseUpnpDeviceXml(text);
  } catch {
    return null;
  }
}

export interface DiscoverLgTvsOptions {
  timeoutMs?: number;
  fetchXml?: typeof fetch;
  resolveMac?: (ip: string) => Promise<string | undefined>;
}

interface Candidate {
  ip: string;
  location?: string;
  mac?: string;
  isLikelyLg: boolean;
}

export async function discoverLgTvs(options: DiscoverLgTvsOptions = {}): Promise<DiscoveredTv[]> {
  const timeoutMs = Math.max(500, options.timeoutMs ?? 2_200);
  const fetchImpl = options.fetchXml ?? fetch;
  const resolveMac = options.resolveMac ?? resolveMacFromArp;

  const candidates = new Map<string, Candidate>();
  const sockets: dgram.Socket[] = [];
  const localIps = getLocalIpv4Addresses();
  const bindAddresses = localIps.length > 0 ? localIps : [undefined];

  const onMessage = (msg: Buffer, rinfo: dgram.RemoteInfo): void => {
    const ip = rinfo.address;
    if (!isPrivateLanIpv4(ip)) return;
    const parsed = parseSsdpResponse(msg.toString('utf8'), ip);
    const existing = candidates.get(ip);
    if (!existing) {
      candidates.set(ip, {
        ip,
        location: parsed.location,
        mac: parsed.mac,
        isLikelyLg: parsed.isLikelyLg,
      });
    } else {
      existing.isLikelyLg = existing.isLikelyLg || parsed.isLikelyLg;
      if (!existing.mac && parsed.mac) existing.mac = parsed.mac;
      if (parsed.location && (!existing.location || parsed.isLikelyLg)) {
        existing.location = parsed.location;
      }
    }
  };

  let repeatTimer: NodeJS.Timeout | undefined;
  try {
    await Promise.all(
      bindAddresses.map(
        (addr) =>
          new Promise<void>((resolve) => {
            const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
            socket.on('message', onMessage);
            socket.on('error', () => {
              // Ignore per-NIC errors.
            });
            const finishBind = (): void => {
              sockets.push(socket);
              resolve();
            };
            try {
              if (addr) {
                socket.bind(0, addr, finishBind);
              } else {
                socket.bind(0, finishBind);
              }
            } catch {
              try {
                socket.close();
              } catch {
                // ignore
              }
              resolve();
            }
          }),
      ),
    );

    const sendAll = (): void => {
      for (const socket of sockets) {
        for (const target of SSDP_SEARCH_TARGETS) {
          const packet = buildSearchPacket(target);
          try {
            socket.send(packet, SSDP_PORT, SSDP_MULTICAST_ADDR);
          } catch {
            // Best effort per socket.
          }
        }
      }
    };

    sendAll();
    if (timeoutMs > 600) {
      repeatTimer = setTimeout(sendAll, 400);
      repeatTimer.unref();
    }

    await new Promise<void>((resolve) => {
      const done = setTimeout(resolve, timeoutMs);
      done.unref();
    });
  } finally {
    if (repeatTimer) clearTimeout(repeatTimer);
    for (const socket of sockets) {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
  }

  const seenAt = Date.now();
  const discovered: DiscoveredTv[] = [];

  await Promise.all(
    Array.from(candidates.values()).map(async (candidate) => {
      const xml = candidate.location ? await fetchDeviceXml(candidate.location, fetchImpl) : null;
      const xmlMatchesLg = Boolean(
        xml &&
          [xml.manufacturer, xml.modelName, xml.friendlyName].some(
            (field) => field && LG_XML_PATTERN.test(field),
          ),
      );
      if (!candidate.isLikelyLg && !xmlMatchesLg) return;

      const mac = candidate.mac ?? (await resolveMac(candidate.ip));
      const name = xml?.friendlyName || xml?.modelName || 'LG webOS TV';
      discovered.push({
        name: name.slice(0, 80),
        ip: candidate.ip,
        ...(mac ? { mac } : {}),
        ...(xml?.modelName ? { model: xml.modelName.slice(0, 80) } : {}),
        ...(xml?.udn ? { udn: xml.udn.slice(0, 120) } : {}),
        seenAt,
      });
    }),
  );

  discovered.sort((a, b) => a.name.localeCompare(b.name) || a.ip.localeCompare(b.ip));
  return discovered;
}
