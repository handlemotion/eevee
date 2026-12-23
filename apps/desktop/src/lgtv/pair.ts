import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import tls from 'node:tls';
import { isPrivateLanIpv4, normalizeMacAddress } from '@eevee/shared';
import { resolveMacFromArp } from './discover.js';

const REGISTER_PERMISSIONS = [
  'LAUNCH',
  'LAUNCH_WEBAPP',
  'APP_TO_APP',
  'CLOSE',
  'TEST_OPEN',
  'TEST_PROTECTED',
  'CONTROL_AUDIO',
  'CONTROL_DISPLAY',
  'CONTROL_INPUT_JOYSTICK',
  'CONTROL_INPUT_MEDIA_RECORDING',
  'CONTROL_INPUT_MEDIA_PLAYBACK',
  'CONTROL_INPUT_TV',
  'CONTROL_POWER',
  'READ_APP_STATUS',
  'READ_CURRENT_CHANNEL',
  'READ_INPUT_DEVICE_LIST',
  'READ_NETWORK_STATE',
  'READ_RUNNING_APPS',
  'READ_TV_CHANNEL_LIST',
  'WRITE_NOTIFICATION_TOAST',
  'READ_POWER_STATE',
  'READ_COUNTRY_INFO',
  'READ_INSTALLED_APPS',
];

export const REGISTER_MANIFEST = {
  manifestVersion: 1,
  appVersion: '1.1',
  signed: {
    created: '20140509',
    appId: 'com.lge.test',
    vendorId: 'com.lge',
    localizedAppNames: {
      '': 'Eevee Home Control',
    },
    localizedVendorNames: {
      '': 'Eevee',
    },
    permissions: REGISTER_PERMISSIONS,
    serial: '2f930e2d2cfe083771f68e4fe7bb07',
  },
  permissions: REGISTER_PERMISSIONS,
};

interface SsapMessage {
  id?: string;
  type?: string;
  error?: string;
  payload?: Record<string, unknown>;
}

/**
 * Compact zero-dependency RFC 6455 WebSocket client supporting LG webOS
 * self-signed TLS certificates on port 3001 (`wss://`) and plaintext port 3000 (`ws://`).
 */
export class MinimalWebSocket extends EventEmitter {
  private socket: net.Socket | tls.TLSSocket | null = null;
  private buffer = Buffer.alloc(0);
  private handshakeDone = false;
  private closed = false;
  private fragmentedOpcode = 0;
  private fragmentedChunks: Buffer[] = [];

  constructor(private readonly options: { url: string; timeoutMs?: number; rejectUnauthorized?: boolean }) {
    super();
  }

  async connect(): Promise<void> {
    const parsed = new URL(this.options.url);
    const isSecure = parsed.protocol === 'wss:';
    const host = parsed.hostname;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : isSecure ? 443 : 80;
    const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
    const timeoutMs = this.options.timeoutMs ?? 4_000;
    const key = randomBytes(16).toString('base64');

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.close();
        reject(err);
      };

      const timer = setTimeout(() => {
        fail(new Error(`WebSocket connection to ${this.options.url} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const onConnect = (): void => {
        const request = [
          `GET ${path} HTTP/1.1`,
          `Host: ${host}:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '\r\n',
        ].join('\r\n');
        socket.write(request);
      };

      const socket = isSecure
        ? tls.connect(
            {
              host,
              port,
              rejectUnauthorized: this.options.rejectUnauthorized ?? false,
              servername: net.isIP(host) ? undefined : host,
            },
            onConnect,
          )
        : net.connect({ host, port }, onConnect);

      this.socket = socket;

      socket.on('error', (err) => {
        if (!settled) {
          fail(err instanceof Error ? err : new Error(String(err)));
        } else if (!this.closed) {
          this.emit('error', err);
        }
      });

      socket.on('close', () => {
        if (!settled) {
          fail(new Error('WebSocket closed before handshake completed'));
          return;
        }
        if (!this.closed) {
          this.closed = true;
          this.emit('close');
        }
      });

      socket.on('data', (chunk: Buffer) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        if (!this.handshakeDone) {
          const headerEnd = this.buffer.indexOf('\r\n\r\n');
          if (headerEnd === -1) return;
          const headerText = this.buffer.subarray(0, headerEnd).toString('utf8');
          this.buffer = this.buffer.subarray(headerEnd + 4);
          const statusLine = headerText.split('\r\n')[0] ?? '';
          if (!statusLine.includes('101')) {
            fail(new Error(`WebSocket upgrade failed: ${statusLine}`));
            return;
          }
          this.handshakeDone = true;
          settled = true;
          clearTimeout(timer);
          resolve();
        }
        this.drainFrames();
      });
    });
  }

  sendText(text: string): void {
    if (!this.socket || this.closed) {
      throw new Error('WebSocket is not open');
    }
    this.sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.socket && !this.socket.destroyed && this.handshakeDone) {
        this.sendFrame(0x8, Buffer.alloc(0));
      }
    } catch {
      // Best-effort close frame.
    }
    this.socket?.destroy();
    this.socket = null;
    this.emit('close');
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    if (!this.socket || this.socket.destroyed) return;
    const len = payload.length;
    const mask = randomBytes(4);
    let header: Buffer;

    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }

    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) {
      masked[i] = payload[i]! ^ mask[i % 4]!;
    }

    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  private drainFrames(): void {
    while (this.buffer.length >= 2) {
      const byte1 = this.buffer[0]!;
      const byte2 = this.buffer[1]!;
      const fin = (byte1 & 0x80) !== 0;
      const opcode = byte1 & 0x0f;
      const masked = (byte2 & 0x80) !== 0;
      let payloadLen = byte2 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < offset + 2) return;
        payloadLen = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.buffer.length < offset + 8) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(offset));
        offset += 8;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) return;

      let maskKey: Buffer | null = null;
      if (masked) {
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = payload[i]! ^ maskKey[i % 4]!;
        }
      }

      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        this.sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x0) {
        this.fragmentedChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragmentedChunks);
          const resolvedOpcode = this.fragmentedOpcode;
          this.fragmentedChunks = [];
          this.fragmentedOpcode = 0;
          if (resolvedOpcode === 0x1) {
            this.emit('message', full.toString('utf8'));
          }
        }
      } else if (!fin) {
        this.fragmentedOpcode = opcode;
        this.fragmentedChunks = [payload];
      } else if (opcode === 0x1) {
        this.emit('message', payload.toString('utf8'));
      }
    }
  }
}

export function defaultHomeStateDir(): string {
  return process.env.HOME_MCP_STATE_DIR?.trim() || join(homedir(), '.eevee-home');
}

function readJsonFile<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJsonFile(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

function extractMacFromConnectionStatus(payload: Record<string, unknown> | undefined): string | undefined {
  if (!payload) return undefined;
  const wifi = payload.wifi as Record<string, unknown> | undefined;
  const wired = payload.wired as Record<string, unknown> | undefined;
  for (const candidate of [wifi?.macAddress, wired?.macAddress]) {
    if (typeof candidate === 'string') {
      const normalized = normalizeMacAddress(candidate);
      if (normalized) return normalized;
    }
  }
  return undefined;
}

export function readLocalTvState(stateDir: string = defaultHomeStateDir()): {
  ip?: string;
  name?: string;
  mac?: string;
  clientKey?: string;
  keys: Record<string, string>;
} {
  const configPath = join(stateDir, 'config.json');
  const keyPath = join(stateDir, 'lgtv-key.json');
  const config = readJsonFile<Record<string, unknown>>(configPath) ?? {};
  const tv =
    config.tv && typeof config.tv === 'object' && !Array.isArray(config.tv)
      ? (config.tv as Record<string, unknown>)
      : {};
  const rawIp = typeof tv.ip === 'string' ? tv.ip.trim() : '';
  const ip = isPrivateLanIpv4(rawIp) ? rawIp : undefined;
  const name = typeof tv.name === 'string' && tv.name.trim() ? tv.name.trim().slice(0, 80) : undefined;
  const mac = typeof tv.mac === 'string' ? normalizeMacAddress(tv.mac) : undefined;
  const rawKeys = readJsonFile<Record<string, unknown>>(keyPath) ?? {};
  const keys: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawKeys)) {
    if (typeof v === 'string' && v.trim()) {
      keys[k] = v.trim();
    }
  }
  const clientKey =
    (ip && keys[ip]) ||
    (typeof tv.clientKey === 'string' && tv.clientKey.trim() ? tv.clientKey.trim() : undefined) ||
    keys.default ||
    undefined;
  return {
    ...(ip ? { ip } : {}),
    ...(name ? { name } : {}),
    ...(mac ? { mac } : {}),
    ...(clientKey ? { clientKey } : {}),
    keys,
  };
}

export function saveLocalTvClientKey(
  ip: string,
  clientKey: string,
  stateDir: string = defaultHomeStateDir(),
): void {
  const trimmedIp = ip.trim();
  const trimmedKey = clientKey.trim();
  if (!isPrivateLanIpv4(trimmedIp) || !trimmedKey) return;
  const keyStorePath = join(stateDir, 'lgtv-key.json');
  const existingKeys = readJsonFile<Record<string, string>>(keyStorePath) ?? {};
  if (existingKeys[trimmedIp] === trimmedKey && existingKeys.default === trimmedKey) {
    return;
  }
  writeJsonFile(keyStorePath, {
    ...existingKeys,
    [trimmedIp]: trimmedKey,
    default: trimmedKey,
  });
}

export function syncHomeMcpTvConfig(
  tv: { ip: string; name?: string; mac?: string; clientKey?: string },
  stateDir: string = defaultHomeStateDir(),
): void {
  const ip = tv.ip.trim();
  if (!isPrivateLanIpv4(ip)) {
    throw new Error('TV IP address must be a valid private LAN IPv4 address.');
  }

  const configPath = join(stateDir, 'config.json');
  const existing = readJsonFile<Record<string, unknown>>(configPath) ?? {};
  const existingTv =
    existing.tv && typeof existing.tv === 'object' && !Array.isArray(existing.tv)
      ? (existing.tv as Record<string, unknown>)
      : {};

  const nextTv: Record<string, unknown> = {
    ...existingTv,
    ip,
  };
  if (tv.name?.trim()) {
    nextTv.name = tv.name.trim().slice(0, 80);
  }
  const normalizedMac = tv.mac ? normalizeMacAddress(tv.mac) : undefined;
  if (normalizedMac) {
    nextTv.mac = normalizedMac;
  }

  const changed =
    existingTv.ip !== nextTv.ip ||
    existingTv.name !== nextTv.name ||
    existingTv.mac !== nextTv.mac;
  if (changed || !existsSync(configPath)) {
    writeJsonFile(configPath, {
      ...existing,
      tv: nextTv,
    });
  }

  if (tv.clientKey?.trim()) {
    saveLocalTvClientKey(ip, tv.clientKey, stateDir);
  }
}

export interface PairLgTvInput {
  ip: string;
  name?: string;
  mac?: string;
  udn?: string;
}

export interface PairLgTvResult {
  ok: true;
  ip: string;
  name: string;
  mac?: string;
  udn?: string;
  clientKey?: string;
  paired: true;
}

export async function pairLgTv(
  input: PairLgTvInput,
  options: { stateDir?: string; timeoutMs?: number } = {},
): Promise<PairLgTvResult> {
  const ip = input.ip.trim();
  if (!isPrivateLanIpv4(ip)) {
    throw new Error('TV IP address must be a valid private LAN IPv4 address.');
  }

  const stateDir = options.stateDir ?? defaultHomeStateDir();
  const keyStorePath = join(stateDir, 'lgtv-key.json');
  const existingKeys = readJsonFile<Record<string, string>>(keyStorePath) ?? {};
  const savedKey = existingKeys[ip] || existingKeys.default || undefined;
  const tvName = input.name?.trim().slice(0, 80) || 'LG webOS TV';
  const timeoutMs = options.timeoutMs ?? 30_000;

  const candidates = [`wss://${ip}:3001`, `ws://${ip}:3000`].map(
    (url) =>
      new MinimalWebSocket({
        url,
        timeoutMs: 4_000,
        rejectUnauthorized: false,
      }),
  );

  let ws: MinimalWebSocket | null = null;
  let lastError: Error | null = null;
  try {
    ws = await Promise.any(
      candidates.map(async (candidate) => {
        await candidate.connect();
        return candidate;
      }),
    );
    for (const candidate of candidates) {
      if (candidate !== ws) candidate.close();
    }
  } catch (err) {
    for (const candidate of candidates) {
      candidate.close();
    }
    const firstErr = err instanceof AggregateError && err.errors.length > 0 ? err.errors[0] : err;
    lastError = firstErr instanceof Error ? firstErr : new Error(String(firstErr));
  }

  if (!ws) {
    throw new Error(
      `Could not reach ${tvName} at ${ip}. Is the TV turned on and connected to the same Wi-Fi? (${lastError?.message ?? 'connection failed'})`,
    );
  }

  const activeWs = ws;
  const pending = new Map<
    string,
    { resolve: (msg: SsapMessage) => void; reject: (err: Error) => void; onPrompt?: () => void }
  >();

  activeWs.on('message', (raw: string) => {
    let msg: SsapMessage;
    try {
      msg = JSON.parse(raw) as SsapMessage;
    } catch {
      return;
    }
    if (!msg.id) return;
    const waiter = pending.get(msg.id);
    if (!waiter) return;

    if (msg.type === 'response' && msg.payload?.pairingType === 'PROMPT') {
      waiter.onPrompt?.();
      return;
    }

    pending.delete(msg.id);
    if (msg.type === 'error') {
      waiter.reject(new Error(msg.error || 'LG TV returned an error'));
    } else {
      waiter.resolve(msg);
    }
  });

  activeWs.on('close', () => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error('LG TV closed the connection'));
    }
    pending.clear();
  });

  let resolvedMac = input.mac ? normalizeMacAddress(input.mac) : undefined;
  let resolvedClientKey = savedKey;

  try {
    const regId = 'reg_1';
    const regResponse = await new Promise<SsapMessage>((resolve, reject) => {
      let prompted = false;
      const timer = setTimeout(() => {
        pending.delete(regId);
        reject(
          new Error(
            prompted
              ? `Pairing prompt shown on ${tvName}. Press "Accept" on the TV remote and try again.`
              : `Pairing request to ${tvName} timed out.`,
          ),
        );
      }, timeoutMs);

      pending.set(regId, {
        onPrompt: () => {
          prompted = true;
        },
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      activeWs.sendText(
        JSON.stringify({
          id: regId,
          type: 'register',
          payload: {
            forcePairing: false,
            pairingType: 'PROMPT',
            ...(savedKey ? { 'client-key': savedKey } : {}),
            manifest: REGISTER_MANIFEST,
          },
        }),
      );
    });

    const newKey =
      typeof regResponse.payload?.['client-key'] === 'string'
        ? regResponse.payload['client-key']
        : undefined;
    if (newKey) {
      resolvedClientKey = newKey;
      writeJsonFile(keyStorePath, {
        ...existingKeys,
        [ip]: newKey,
        default: newKey,
      });
    }

    if (!resolvedMac) {
      try {
        const statusId = 'req_status';
        const statusMsg = await new Promise<SsapMessage>((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(statusId);
            reject(new Error('Status request timed out'));
          }, 2_000);
          pending.set(statusId, {
            resolve: (msg) => {
              clearTimeout(timer);
              resolve(msg);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
          activeWs.sendText(
            JSON.stringify({
              id: statusId,
              type: 'request',
              uri: 'ssap://com.webos.service.connectionmanager/getstatus',
            }),
          );
        });
        resolvedMac = extractMacFromConnectionStatus(statusMsg.payload);
      } catch {
        // Best-effort fallback below.
      }
    }
  } finally {
    activeWs.close();
  }

  if (!resolvedMac) {
    resolvedMac = await resolveMacFromArp(ip);
  }

  syncHomeMcpTvConfig(
    {
      ip,
      name: tvName,
      mac: resolvedMac,
    },
    stateDir,
  );

  return {
    ok: true,
    ip,
    name: tvName,
    ...(resolvedMac ? { mac: resolvedMac } : {}),
    ...(input.udn ? { udn: input.udn } : {}),
    ...(resolvedClientKey ? { clientKey: resolvedClientKey } : {}),
    paired: true,
  };
}
