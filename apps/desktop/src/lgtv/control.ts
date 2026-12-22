/**
 * Instant LAN reflex controller for paired LG webOS TVs in Eevee Desktop.
 *
 * Lets Voice Eevee execute TV commands (power, apps, inputs, volume, mute,
 * media playback, toasts) directly from the desktop app in milliseconds with
 * zero cloud round-trip and no separate `home-mcp` process required:
 * - Reads paired TV IP/MAC & client-key from `~/.eevee-home/` (auto-reloading on disk changes)
 * - Races `wss://:3001` and `ws://:3000` in parallel and remembers the fastest port
 * - Pools the authenticated SSAP WebSocket session for 120s so follow-up commands
 *   ("turn it down", "mute", "pause") fire in <20ms
 * - Caches installed apps & external inputs for 5 minutes
 * - Sends Wake-on-LAN magic packets automatically when waking or launching an app on a sleeping TV
 */

import dgram from 'node:dgram';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isPrivateLanIpv4, normalizeMacAddress, type LiveInteractionTool } from '@eevee/shared';
import { defaultHomeStateDir, MinimalWebSocket, REGISTER_MANIFEST } from './pair.js';

export const DESKTOP_TV_CONTROL_TOOL_NAME = 'tv_control';

export const DESKTOP_TV_CONTROL_TOOL: LiveInteractionTool = {
  type: 'function',
  name: DESKTOP_TV_CONTROL_TOOL_NAME,
  description:
    'Instant direct LAN control of the user\'s paired LG webOS TV: power on (Wake-on-LAN), power off, launch apps (netflix, youtube, apple_music, spotify, prime, disney, max, plex, twitch, etc.), list apps, switch HDMI inputs, list inputs, set/adjust volume, mute/unmute, play/pause/stop media, show a toast, or check status. Always call directly for TV requests — never use delegate_task.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'status',
          'power_on',
          'power_off',
          'launch_app',
          'list_apps',
          'switch_input',
          'list_inputs',
          'set_volume',
          'volume_up',
          'volume_down',
          'mute',
          'unmute',
          'play',
          'pause',
          'stop',
          'toast',
        ],
        description: 'TV action to perform.',
      },
      app: {
        type: 'string',
        description: 'App name or webOS app ID when action="launch_app" (e.g. "netflix", "youtube", "spotify").',
      },
      content_id: {
        type: 'string',
        description: 'Optional deep-link content ID or URL when launching an app.',
      },
      input: {
        type: 'string',
        description: 'External input ID when action="switch_input" (e.g. "HDMI_1", "HDMI_2").',
      },
      volume: {
        type: 'number',
        minimum: 0,
        maximum: 100,
        description: 'Volume level 0-100 when action="set_volume".',
      },
      message: {
        type: 'string',
        description: 'Toast text when action="toast".',
      },
      wake_first: {
        type: 'boolean',
        description: 'When action="launch_app", automatically send Wake-on-LAN if the TV is asleep (default true).',
      },
    },
    required: ['action'],
  },
};

export const DESKTOP_LG_APP_ALIASES: Record<string, string> = {
  netflix: 'netflix',
  youtube: 'youtube.leanback.v4',
  yt: 'youtube.leanback.v4',
  apple_music: 'com.apple.applemusic',
  'apple music': 'com.apple.applemusic',
  applemusic: 'com.apple.applemusic',
  apple_tv: 'com.apple.appletv',
  'apple tv': 'com.apple.appletv',
  appletv: 'com.apple.appletv',
  spotify: 'spotify-beehive',
  prime: 'amazon',
  'prime video': 'amazon',
  amazon: 'amazon',
  disney: 'com.disney.disneyplus-prod',
  'disney+': 'com.disney.disneyplus-prod',
  disneyplus: 'com.disney.disneyplus-prod',
  hbo: 'com.wbd.stream',
  'hbo max': 'com.wbd.stream',
  max: 'com.wbd.stream',
  hulu: 'hulu',
  tubi: 'com.tubitv.ott.tubi',
  vix: 'vix',
  plex: 'cdp-30',
  twitch: 'tv.twitch.tv.starshot.lg',
  browser: 'com.webos.app.browser',
  hdmi1: 'com.webos.app.hdmi1',
  hdmi2: 'com.webos.app.hdmi2',
  hdmi3: 'com.webos.app.hdmi3',
  hdmi4: 'com.webos.app.hdmi4',
};

export function resolveDesktopLgAppId(nameOrId: string): string {
  const trimmed = nameOrId.trim();
  const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
  const spaced = trimmed.toLowerCase().replace(/[_-]+/g, ' ');
  return DESKTOP_LG_APP_ALIASES[normalized] ?? DESKTOP_LG_APP_ALIASES[spaced] ?? trimmed;
}

export function buildWolMagicPacket(mac: string): Buffer {
  const normalized = normalizeMacAddress(mac);
  if (!normalized) {
    throw new Error(`Invalid MAC address: ${mac}`);
  }
  const macBytes = Buffer.from(
    normalized.split(':').map((octet) => Number.parseInt(octet, 16)),
  );
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i += 1) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

async function sendWolPacket(mac: string, broadcastAddress = '255.255.255.255'): Promise<void> {
  const packet = buildWolMagicPacket(mac);
  await new Promise<void>((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', (err) => {
      try {
        socket.close();
      } catch {
        // ignore
      }
      reject(err);
    });
    socket.bind(() => {
      try {
        socket.setBroadcast(true);
      } catch {
        // Best-effort broadcast flag.
      }
      let sent = 0;
      const sendOnce = (): void => {
        socket.send(packet, 9, broadcastAddress, (err) => {
          if (err) {
            socket.close();
            reject(err);
            return;
          }
          sent += 1;
          if (sent >= 3) {
            socket.close();
            resolve();
          } else {
            setTimeout(sendOnce, 50);
          }
        });
      };
      sendOnce();
    });
  });
}

interface StoredTvConfig {
  ip?: string;
  name: string;
  mac?: string;
  broadcastAddress?: string;
  clientKey?: string;
}

interface SsapMessage {
  id?: string;
  type?: string;
  error?: string;
  payload?: Record<string, unknown>;
}

interface PendingWaiter {
  resolve: (msg: SsapMessage) => void;
  reject: (err: Error) => void;
}

interface PooledSession {
  ws: MinimalWebSocket;
  ip: string;
  port: number;
  pending: Map<string, PendingWaiter>;
  idleTimer?: NodeJS.Timeout;
  closed: boolean;
}

export interface DesktopLgTvControllerOptions {
  stateDir?: string;
  idleTtlMs?: number;
  listCacheTtlMs?: number;
  requestImpl?: (
    uri: string,
    payload?: Record<string, unknown>,
    connectTimeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  sendWolImpl?: (mac: string, broadcastAddress?: string) => Promise<void>;
}

class SsapCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsapCommandError';
  }
}

const DEFAULT_IDLE_TTL_MS = 120_000;
const DEFAULT_LIST_CACHE_TTL_MS = 5 * 60_000;

export class DesktopLgTvController {
  private readonly stateDir: string;
  private readonly idleTtlMs: number;
  private readonly listCacheTtlMs: number;
  private readonly sendWolFn: (mac: string, broadcastAddress?: string) => Promise<void>;
  private readonly customRequestFn?: DesktopLgTvControllerOptions['requestImpl'];

  private config: StoredTvConfig = { name: 'LG TV' };
  private lastConfigMtimeMs = -1;
  private lastKeyMtimeMs = -1;
  private preferredPort: number | undefined;
  private activeSession: PooledSession | null = null;
  private reqCounter = 1;
  private appsCache: { ip: string; items: Array<{ id: string; title: string }>; expiresAt: number } | null = null;
  private inputsCache: {
    ip: string;
    items: Array<{ id: string; label: string; connected?: boolean }>;
    expiresAt: number;
  } | null = null;

  constructor(options: DesktopLgTvControllerOptions = {}) {
    this.stateDir = options.stateDir ?? defaultHomeStateDir();
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.listCacheTtlMs = options.listCacheTtlMs ?? DEFAULT_LIST_CACHE_TTL_MS;
    this.sendWolFn = options.sendWolImpl ?? sendWolPacket;
    this.customRequestFn = options.requestImpl;
    this.refreshConfig();
  }

  refreshConfig(): StoredTvConfig {
    const configPath = join(this.stateDir, 'config.json');
    const keyPath = join(this.stateDir, 'lgtv-key.json');

    let configChanged = false;
    if (existsSync(configPath)) {
      try {
        const mtimeMs = statSync(configPath).mtimeMs;
        if (mtimeMs !== this.lastConfigMtimeMs) {
          this.lastConfigMtimeMs = mtimeMs;
          const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as { tv?: Record<string, unknown> };
          const tv = parsed?.tv;
          if (tv && typeof tv === 'object') {
            const rawIp = typeof tv.ip === 'string' ? tv.ip.trim() : '';
            const nextIp = isPrivateLanIpv4(rawIp) ? rawIp : undefined;
            if (nextIp !== this.config.ip) {
              this.close();
              this.preferredPort = undefined;
              this.appsCache = null;
              this.inputsCache = null;
            }
            this.config = {
              ip: nextIp,
              name: typeof tv.name === 'string' && tv.name.trim() ? tv.name.trim().slice(0, 80) : 'LG TV',
              mac: typeof tv.mac === 'string' ? normalizeMacAddress(tv.mac) : undefined,
              broadcastAddress:
                typeof tv.broadcastAddress === 'string' && tv.broadcastAddress.trim()
                  ? tv.broadcastAddress.trim()
                  : undefined,
              clientKey:
                typeof tv.clientKey === 'string' && tv.clientKey.trim()
                  ? tv.clientKey.trim()
                  : this.config.clientKey,
            };
            configChanged = true;
          }
        }
      } catch {
        // Ignore unreadable config file.
      }
    }

    if (existsSync(keyPath)) {
      try {
        const keyMtimeMs = statSync(keyPath).mtimeMs;
        if (keyMtimeMs !== this.lastKeyMtimeMs || configChanged) {
          this.lastKeyMtimeMs = keyMtimeMs;
          const keys = JSON.parse(readFileSync(keyPath, 'utf8')) as Record<string, unknown>;
          const ipKey = this.config.ip ? keys[this.config.ip] : undefined;
          const key =
            typeof ipKey === 'string' && ipKey.trim()
              ? ipKey.trim()
              : typeof keys.default === 'string' && keys.default.trim()
                ? keys.default.trim()
                : undefined;
          if (key) {
            this.config.clientKey = key;
          }
        }
      } catch {
        // Ignore unreadable key file.
      }
    }

    return this.config;
  }

  isConfigured(): boolean {
    const cfg = this.refreshConfig();
    return Boolean(cfg.ip && cfg.clientKey);
  }

  getStatusSummary(): Record<string, unknown> {
    const cfg = this.refreshConfig();
    return {
      name: cfg.name,
      configured: Boolean(cfg.ip),
      paired: Boolean(cfg.ip && cfg.clientKey),
      ip: cfg.ip ?? null,
      macConfigured: Boolean(cfg.mac),
    };
  }

  close(): void {
    const session = this.activeSession;
    if (!session) return;
    this.activeSession = null;
    session.closed = true;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    session.ws.close();
  }

  async execute(args: Record<string, unknown>): Promise<{ isError: boolean; result: Record<string, unknown> }> {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    try {
      const result = await this.dispatchAction(action, args);
      return { isError: false, result };
    } catch (error) {
      return {
        isError: true,
        result: { error: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  private async dispatchAction(action: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cfg = this.refreshConfig();
    switch (action) {
      case 'status':
        return this.getStatusSummary();

      case 'power_on': {
        if (!cfg.mac) {
          throw new Error('TV MAC address is not saved yet. Re-pair the TV in Settings to enable Wake-on-LAN.');
        }
        await this.sendWolFn(cfg.mac, cfg.broadcastAddress);
        return { ok: true, action: 'power_on', woke: true, tv: cfg.name };
      }

      case 'power_off': {
        await this.request('ssap://system/turnOff');
        this.close();
        return { ok: true, action: 'power_off', tv: cfg.name };
      }

      case 'launch_app': {
        const app = typeof args.app === 'string' ? args.app.trim() : '';
        if (!app) throw new Error('Missing required parameter "app" for action="launch_app".');
        const contentId = typeof args.content_id === 'string' ? args.content_id.trim() : '';
        const params = contentId ? { contentTarget: contentId, contentId } : undefined;
        const wakeFirst = args.wake_first !== false && Boolean(cfg.mac);
        const launched = await this.launchApp(app, params, wakeFirst);
        return { ok: true, action: 'launch_app', appId: launched.appId, wokeTv: launched.wokeTv, tv: cfg.name };
      }

      case 'list_apps': {
        const apps = await this.listApps();
        return { ok: true, tv: cfg.name, count: apps.length, apps };
      }

      case 'list_inputs': {
        const inputs = await this.listInputs();
        return { ok: true, tv: cfg.name, count: inputs.length, inputs };
      }

      case 'switch_input': {
        const input = typeof args.input === 'string' ? args.input.trim() : '';
        if (!input) throw new Error('Missing required parameter "input" (e.g. "HDMI_1").');
        const normalized = input.toUpperCase().replace(/\s+/g, '_');
        const canonical = /^HDMI[1-4]$/.test(normalized) ? `HDMI_${normalized.slice(4)}` : normalized;
        await this.request('ssap://tv/switchInput', { inputId: canonical });
        return { ok: true, action: 'switch_input', input: canonical, tv: cfg.name };
      }

      case 'set_volume': {
        if (typeof args.volume !== 'number' || !Number.isFinite(args.volume)) {
          throw new Error('Missing numeric "volume" (0-100).');
        }
        const volume = Math.max(0, Math.min(100, Math.round(args.volume)));
        await this.request('ssap://audio/setVolume', { volume });
        return { ok: true, action: 'set_volume', volume, tv: cfg.name };
      }

      case 'volume_up':
        await this.request('ssap://audio/volumeUp');
        return { ok: true, action: 'volume_up', tv: cfg.name };

      case 'volume_down':
        await this.request('ssap://audio/volumeDown');
        return { ok: true, action: 'volume_down', tv: cfg.name };

      case 'mute':
        await this.request('ssap://audio/setMute', { mute: true });
        return { ok: true, action: 'mute', tv: cfg.name };

      case 'unmute':
        await this.request('ssap://audio/setMute', { mute: false });
        return { ok: true, action: 'unmute', tv: cfg.name };

      case 'play':
        await this.request('ssap://media.controls/play');
        return { ok: true, action: 'play', tv: cfg.name };

      case 'pause':
        await this.request('ssap://media.controls/pause');
        return { ok: true, action: 'pause', tv: cfg.name };

      case 'stop':
        await this.request('ssap://media.controls/stop');
        return { ok: true, action: 'stop', tv: cfg.name };

      case 'toast': {
        const message = typeof args.message === 'string' ? args.message.trim() : '';
        if (!message) throw new Error('Missing required parameter "message" for action="toast".');
        await this.request('ssap://system.notifications/createToast', { message });
        return { ok: true, action: 'toast', message, tv: cfg.name };
      }

      default:
        throw new Error(`Unsupported tv_control action "${action}".`);
    }
  }

  private async launchApp(
    appNameOrId: string,
    params: Record<string, unknown> | undefined,
    wakeIfAsleep: boolean,
  ): Promise<{ appId: string; wokeTv: boolean }> {
    const appId = resolveDesktopLgAppId(appNameOrId);
    const buildPayload = (id: string): Record<string, unknown> => ({
      id,
      ...(params && Object.keys(params).length > 0 ? { params } : {}),
    });

    const tryLaunch = async (connectTimeoutMs?: number): Promise<string> => {
      try {
        await this.request('ssap://system.launcher/launch', buildPayload(appId), connectTimeoutMs);
        return appId;
      } catch (err) {
        if (err instanceof SsapCommandError) {
          const installed = await this.listApps().catch(() => []);
          const key = appNameOrId.toLowerCase().replace(/[^a-z0-9]+/g, '');
          const match = installed.find(
            (a) =>
              a.title.toLowerCase().replace(/[^a-z0-9]+/g, '') === key ||
              a.id.toLowerCase().replace(/[^a-z0-9]+/g, '') === key ||
              a.title.toLowerCase().replace(/[^a-z0-9]+/g, '').includes(key),
          );
          if (match && match.id !== appId) {
            await this.request('ssap://system.launcher/launch', buildPayload(match.id), connectTimeoutMs);
            return match.id;
          }
        }
        throw err;
      }
    };

    try {
      const resolvedId = await tryLaunch(wakeIfAsleep ? 1_500 : 3_000);
      return { appId: resolvedId, wokeTv: false };
    } catch (firstErr) {
      if (!wakeIfAsleep || !this.config.mac || firstErr instanceof SsapCommandError) {
        throw firstErr;
      }
      await this.sendWolFn(this.config.mac, this.config.broadcastAddress);
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          const resolvedId = await tryLaunch(1_500);
          return { appId: resolvedId, wokeTv: true };
        } catch (err) {
          if (err instanceof SsapCommandError) throw err;
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      throw new Error(`Sent Wake-on-LAN to ${this.config.name}, but it is still booting. Try launching "${appNameOrId}" again in a moment.`);
    }
  }

  private async listApps(): Promise<Array<{ id: string; title: string }>> {
    const cfg = this.refreshConfig();
    const ip = cfg.ip ?? '';
    const now = Date.now();
    if (this.appsCache && this.appsCache.ip === ip && this.appsCache.expiresAt > now) {
      return this.appsCache.items;
    }
    const res = await this.request('ssap://com.webos.applicationManager/listLaunchPoints');
    const points = Array.isArray(res.launchPoints) ? res.launchPoints : [];
    const items = points
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((item) => ({ id: String(item.id ?? ''), title: String(item.title ?? item.id ?? '') }))
      .filter((item) => item.id !== '');
    if (ip) {
      this.appsCache = { ip, items, expiresAt: now + this.listCacheTtlMs };
    }
    return items;
  }

  private async listInputs(): Promise<Array<{ id: string; label: string; connected?: boolean }>> {
    const cfg = this.refreshConfig();
    const ip = cfg.ip ?? '';
    const now = Date.now();
    if (this.inputsCache && this.inputsCache.ip === ip && this.inputsCache.expiresAt > now) {
      return this.inputsCache.items;
    }
    const res = await this.request('ssap://tv/getExternalInputList');
    const devices = Array.isArray(res.devices) ? res.devices : [];
    const items = devices
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((item) => ({
        id: String(item.id ?? ''),
        label: String(item.label ?? item.id ?? ''),
        connected: typeof item.connected === 'boolean' ? item.connected : undefined,
      }))
      .filter((item) => item.id !== '');
    if (ip) {
      this.inputsCache = { ip, items, expiresAt: now + this.listCacheTtlMs };
    }
    return items;
  }

  private async request(
    uri: string,
    payload?: Record<string, unknown>,
    connectTimeoutMs = 3_000,
  ): Promise<Record<string, unknown>> {
    if (this.customRequestFn) {
      return this.customRequestFn(uri, payload, connectTimeoutMs);
    }

    const reused = this.activeSession !== null && !this.activeSession.closed;
    try {
      const session = await this.ensureSession(connectTimeoutMs);
      return await this.sendOnSession(session, uri, payload);
    } catch (err) {
      if (reused && !(err instanceof SsapCommandError)) {
        this.close();
        const fresh = await this.ensureSession(connectTimeoutMs);
        return await this.sendOnSession(fresh, uri, payload);
      }
      throw err;
    }
  }

  private bumpIdleTimer(session: PooledSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (this.activeSession === session) {
        this.close();
      }
    }, this.idleTtlMs);
    session.idleTimer.unref();
  }

  private async connectFastestPort(ip: string, connectTimeoutMs: number): Promise<{ ws: MinimalWebSocket; port: number }> {
    const trySingle = async (port: number): Promise<{ ws: MinimalWebSocket; port: number }> => {
      const ws = new MinimalWebSocket({
        url: `${port === 3001 ? 'wss' : 'ws'}://${ip}:${port}`,
        timeoutMs: connectTimeoutMs,
        rejectUnauthorized: false,
      });
      await ws.connect();
      return { ws, port };
    };

    if (this.preferredPort !== undefined) {
      try {
        return await trySingle(this.preferredPort);
      } catch {
        this.preferredPort = undefined;
      }
    }

    const candidates = [3001, 3000].map((port) => ({
      port,
      ws: new MinimalWebSocket({
        url: `${port === 3001 ? 'wss' : 'ws'}://${ip}:${port}`,
        timeoutMs: connectTimeoutMs,
        rejectUnauthorized: false,
      }),
    }));

    try {
      const winner = await Promise.any(
        candidates.map(async (c) => {
          await c.ws.connect();
          return c;
        }),
      );
      for (const c of candidates) {
        if (c.ws !== winner.ws) c.ws.close();
      }
      this.preferredPort = winner.port;
      return winner;
    } catch (aggErr) {
      for (const c of candidates) c.ws.close();
      const firstErr = aggErr instanceof AggregateError && aggErr.errors.length > 0 ? aggErr.errors[0] : aggErr;
      throw firstErr instanceof Error ? firstErr : new Error(String(firstErr));
    }
  }

  private async ensureSession(connectTimeoutMs: number): Promise<PooledSession> {
    const cfg = this.refreshConfig();
    if (!cfg.ip) {
      throw new Error('No paired LG TV configured. Pair your TV in Eevee Settings first.');
    }

    if (this.activeSession && !this.activeSession.closed && this.activeSession.ip === cfg.ip) {
      this.bumpIdleTimer(this.activeSession);
      return this.activeSession;
    }

    this.close();
    const connected = await this.connectFastestPort(cfg.ip, connectTimeoutMs);
    const pending = new Map<string, PendingWaiter>();
    const session: PooledSession = {
      ws: connected.ws,
      ip: cfg.ip,
      port: connected.port,
      pending,
      closed: false,
    };

    connected.ws.on('message', (raw: string) => {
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
        return;
      }
      pending.delete(msg.id);
      if (msg.type === 'error') {
        waiter.reject(new SsapCommandError(msg.error || 'LG TV returned an error'));
      } else {
        waiter.resolve(msg);
      }
    });

    const onDisconnect = (): void => {
      session.closed = true;
      if (session.idleTimer) {
        clearTimeout(session.idleTimer);
        session.idleTimer = undefined;
      }
      if (this.activeSession === session) {
        this.activeSession = null;
      }
      for (const waiter of pending.values()) {
        waiter.reject(new Error('LG TV closed the connection'));
      }
      pending.clear();
    };

    connected.ws.on('close', onDisconnect);
    connected.ws.on('error', onDisconnect);

    try {
      const regId = `reg_${this.reqCounter++}`;
      await new Promise<SsapMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(regId);
          reject(new Error('LG TV registration timed out.'));
        }, 5_000);
        pending.set(regId, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        connected.ws.sendText(
          JSON.stringify({
            id: regId,
            type: 'register',
            payload: {
              forcePairing: false,
              pairingType: 'PROMPT',
              ...(cfg.clientKey ? { 'client-key': cfg.clientKey } : {}),
              manifest: REGISTER_MANIFEST,
            },
          }),
        );
      });
    } catch (err) {
      session.closed = true;
      connected.ws.close();
      throw err;
    }

    this.activeSession = session;
    this.bumpIdleTimer(session);
    return session;
  }

  private sendOnSession(
    session: PooledSession,
    uri: string,
    payload?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.bumpIdleTimer(session);
    const id = `req_${this.reqCounter++}`;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`LG TV request timed out (${uri})`));
      }, 6_000);
      session.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          this.bumpIdleTimer(session);
          resolve(msg.payload ?? { returnValue: true });
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      session.ws.sendText(
        JSON.stringify({
          id,
          type: 'request',
          uri,
          ...(payload ? { payload } : {}),
        }),
      );
    });
  }
}
