import { loadPersistedTvKey, readDiskTvConfig, savePersistedTvKey, type LgTvConfig } from '../config.js';
import { sendWakeOnLan } from './wol.js';
import { MinimalWebSocket } from './ws.js';

export const LG_APP_ALIASES: Record<string, string> = {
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
  'mercado play': 'com.mercadolibre.mercadoplay',
  mercado_play: 'com.mercadolibre.mercadoplay',
  plex: 'cdp-30',
  twitch: 'tv.twitch.tv.starshot.lg',
  browser: 'com.webos.app.browser',
  hdmi1: 'com.webos.app.hdmi1',
  hdmi2: 'com.webos.app.hdmi2',
  hdmi3: 'com.webos.app.hdmi3',
  hdmi4: 'com.webos.app.hdmi4',
};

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

const REGISTER_MANIFEST = {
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

export interface TvAppInfo {
  id: string;
  title: string;
}

export interface TvInputInfo {
  id: string;
  label: string;
  connected?: boolean;
}

/** Resolves a friendly app name like "Netflix" or "Apple Music" to its webOS app ID. */
export function resolveLgAppId(nameOrId: string): string {
  const trimmed = nameOrId.trim();
  const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
  const spaced = trimmed.toLowerCase().replace(/[_-]+/g, ' ');
  return LG_APP_ALIASES[normalized] ?? LG_APP_ALIASES[spaced] ?? trimmed;
}

/** Normalizes app names for fuzzy matching against `listLaunchPoints` titles/IDs. */
function normalizeAppMatchKey(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Finds the best matching installed app ID from `listApps()` for a friendly name. */
export function matchInstalledApp(query: string, apps: TvAppInfo[]): TvAppInfo | undefined {
  const target = normalizeAppMatchKey(query);
  if (!target) return undefined;

  // 1. Exact normalized title or ID match
  const exact = apps.find(
    (a) => normalizeAppMatchKey(a.title) === target || normalizeAppMatchKey(a.id) === target,
  );
  if (exact) return exact;

  // 2. Title or ID contains the target (e.g. "applemusic" in "Apple Music" or "com.apple.applemusic")
  const contains = apps.find(
    (a) => normalizeAppMatchKey(a.title).includes(target) || normalizeAppMatchKey(a.id).includes(target),
  );
  return contains;
}

class SsapRemoteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsapRemoteError';
  }
}

interface PendingSsapWaiter {
  resolve: (msg: SsapMessage) => void;
  reject: (err: Error) => void;
  onPrompt?: () => void;
}

interface PooledSsapSession {
  ws: MinimalWebSocket;
  ip: string;
  port: number;
  pending: Map<string, PendingSsapWaiter>;
  idleTimer?: NodeJS.Timeout;
  closed: boolean;
}

const SESSION_IDLE_TTL_MS = 120_000;
const TV_LIST_CACHE_TTL_MS = 5 * 60_000;

export class LgTvClient {
  private reqCounter = 1;
  private preferredPort: number | undefined;
  private activeSession: PooledSsapSession | null = null;
  private lastConfigMtimeMs = -1;
  private appsCache: { ip: string; items: TvAppInfo[]; expiresAt: number } | null = null;
  private inputsCache: { ip: string; items: TvInputInfo[]; expiresAt: number } | null = null;

  constructor(private readonly config: LgTvConfig) {
    this.preferredPort = config.port;
  }

  /**
   * Reloads TV fields from `~/.eevee-home/config.json` when the file changes on
   * disk (e.g. after pairing a TV in Eevee Settings), without overwriting
   * explicit environment variable overrides.
   */
  refreshConfigFromDisk(): void {
    const cfg = this.config;
    if (!cfg?.configPath) return;
    const disk = readDiskTvConfig(cfg.configPath);
    if (!disk || disk.mtimeMs === this.lastConfigMtimeMs) return;
    this.lastConfigMtimeMs = disk.mtimeMs;
    const locked = cfg.envLockedFields ?? {};

    const nextIp = !locked.ip && disk.tv.ip?.trim() ? disk.tv.ip.trim() : cfg.ip;
    if (nextIp !== cfg.ip) {
      cfg.ip = nextIp;
      this.close();
      this.preferredPort = cfg.port;
      this.appsCache = null;
      this.inputsCache = null;
    }
    if (!locked.mac && disk.tv.mac?.trim()) cfg.mac = disk.tv.mac.trim();
    if (!locked.port && typeof disk.tv.port === 'number' && disk.tv.port > 0) {
      cfg.port = disk.tv.port;
      this.preferredPort = disk.tv.port;
    }
    if (!locked.broadcastAddress && disk.tv.broadcastAddress?.trim()) {
      cfg.broadcastAddress = disk.tv.broadcastAddress.trim();
    }
    if (!locked.clientKey && disk.tv.clientKey?.trim()) cfg.clientKey = disk.tv.clientKey.trim();
    if (!locked.name && disk.tv.name?.trim()) cfg.name = disk.tv.name.trim();
  }

  getTvName(): string {
    this.refreshConfigFromDisk();
    return this.config?.name || 'LG TV';
  }

  hasMacConfigured(): boolean {
    this.refreshConfigFromDisk();
    return Boolean(this.config?.mac);
  }

  isConfigured(): boolean {
    this.refreshConfigFromDisk();
    return Boolean(this.config?.ip);
  }

  hasPairingKey(): boolean {
    this.refreshConfigFromDisk();
    if (!this.config?.ip) return false;
    return Boolean(this.config.clientKey || loadPersistedTvKey(this.config.keyStorePath, this.config.ip));
  }

  getStatusSummary(): Record<string, unknown> {
    this.refreshConfigFromDisk();
    return {
      name: this.config.name,
      configured: this.isConfigured(),
      ip: this.config.ip ?? null,
      macConfigured: Boolean(this.config.mac),
      paired: this.hasPairingKey(),
    };
  }

  /** Closes any pooled WebSocket session cleanly. */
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

  async powerOn(waitForReady = true): Promise<{ woke: boolean; ready: boolean; message: string }> {
    this.refreshConfigFromDisk();
    if (!this.config.mac) {
      throw new Error(
        'LGTV_MAC is not configured. Set LGTV_MAC (e.g. AA:BB:CC:DD:EE:FF) to wake the LG TV over Wake-on-LAN.',
      );
    }

    await sendWakeOnLan(this.config.mac, {
      broadcastAddress: this.config.broadcastAddress,
      intervalMs: 50,
    });

    if (!waitForReady || !this.config.ip) {
      return {
        woke: true,
        ready: false,
        message: `Sent Wake-on-LAN magic packet to ${this.config.name}.`,
      };
    }

    // Poll with fast parallel port race until webOS accepts a socket connection
    // (usually 2-6 seconds). Keeps the registered session pooled so the next
    // command (like launchApp) executes immediately with zero reconnect delay.
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      try {
        await this.ensureSession(1_500);
        return {
          woke: true,
          ready: true,
          message: `${this.config.name} is awake and connected.`,
        };
      } catch {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise((r) => setTimeout(r, Math.min(400, remaining)));
      }
    }

    return {
      woke: true,
      ready: false,
      message: `Sent Wake-on-LAN to ${this.config.name}. It may still be booting — make sure "Turn On via Wi-Fi / Mobile TV On" is enabled in the TV settings.`,
    };
  }

  async powerOff(): Promise<Record<string, unknown>> {
    const res = await this.request('ssap://system/turnOff');
    this.close();
    return res;
  }

  async launchApp(
    appNameOrId: string,
    params?: Record<string, unknown>,
    options?: { connectTimeoutMs?: number },
  ): Promise<{ appId: string; response: Record<string, unknown> }> {
    const appId = resolveLgAppId(appNameOrId);
    const buildPayload = (id: string): Record<string, unknown> => {
      const payload: Record<string, unknown> = { id };
      if (params && Object.keys(params).length > 0) {
        payload.params = params;
      }
      return payload;
    };

    try {
      const response = await this.request(
        'ssap://system.launcher/launch',
        buildPayload(appId),
        options?.connectTimeoutMs,
      );
      return { appId, response };
    } catch (err) {
      // If the TV itself rejected the app ID (connected & registered, so TV is awake),
      // look up the real installed app ID via listApps() on the already-open session and retry.
      if (err instanceof SsapRemoteError) {
        try {
          const installed = await this.listApps();
          const match = matchInstalledApp(appNameOrId, installed);
          if (match && match.id !== appId) {
            const response = await this.request(
              'ssap://system.launcher/launch',
              buildPayload(match.id),
              options?.connectTimeoutMs,
            );
            return { appId: match.id, response };
          }
        } catch {
          // Fall through and throw the original error.
        }
      }
      throw err;
    }
  }

  async listApps(opts?: { forceRefresh?: boolean }): Promise<TvAppInfo[]> {
    this.refreshConfigFromDisk();
    const ip = this.config.ip ?? '';
    const now = Date.now();
    if (!opts?.forceRefresh && this.appsCache && this.appsCache.ip === ip && this.appsCache.expiresAt > now) {
      return this.appsCache.items;
    }
    const res = await this.request('ssap://com.webos.applicationManager/listLaunchPoints');
    const points = Array.isArray(res.launchPoints) ? res.launchPoints : [];
    const items = points
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((item) => ({
        id: String(item.id ?? ''),
        title: String(item.title ?? item.id ?? ''),
      }))
      .filter((item) => item.id !== '');
    if (ip) {
      this.appsCache = { ip, items, expiresAt: now + TV_LIST_CACHE_TTL_MS };
    }
    return items;
  }

  async listInputs(opts?: { forceRefresh?: boolean }): Promise<TvInputInfo[]> {
    this.refreshConfigFromDisk();
    const ip = this.config.ip ?? '';
    const now = Date.now();
    if (!opts?.forceRefresh && this.inputsCache && this.inputsCache.ip === ip && this.inputsCache.expiresAt > now) {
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
      this.inputsCache = { ip, items, expiresAt: now + TV_LIST_CACHE_TTL_MS };
    }
    return items;
  }

  async switchInput(inputId: string): Promise<Record<string, unknown>> {
    const normalized = inputId.trim().toUpperCase().replace(/\s+/g, '_');
    const canonical = /^HDMI[1-4]$/.test(normalized)
      ? `HDMI_${normalized.slice(4)}`
      : normalized;
    return this.request('ssap://tv/switchInput', { inputId: canonical });
  }

  async setVolume(volume: number): Promise<Record<string, unknown>> {
    const clamped = Math.max(0, Math.min(100, Math.round(volume)));
    return this.request('ssap://audio/setVolume', { volume: clamped });
  }

  async volumeUp(): Promise<Record<string, unknown>> {
    return this.request('ssap://audio/volumeUp');
  }

  async volumeDown(): Promise<Record<string, unknown>> {
    return this.request('ssap://audio/volumeDown');
  }

  async setMute(mute: boolean): Promise<Record<string, unknown>> {
    return this.request('ssap://audio/setMute', { mute });
  }

  async mediaControl(
    action: 'play' | 'pause' | 'stop' | 'rewind' | 'fastForward',
  ): Promise<Record<string, unknown>> {
    const uriMap: Record<typeof action, string> = {
      play: 'ssap://media.controls/play',
      pause: 'ssap://media.controls/pause',
      stop: 'ssap://media.controls/stop',
      rewind: 'ssap://media.controls/rewind',
      fastForward: 'ssap://media.controls/fastForward',
    };
    return this.request(uriMap[action]);
  }

  async showToast(message: string): Promise<Record<string, unknown>> {
    return this.request('ssap://system.notifications/createToast', { message });
  }

  async request(
    uri: string,
    payload?: Record<string, unknown>,
    connectTimeoutMs = 3_000,
  ): Promise<Record<string, unknown>> {
    const reused = this.activeSession !== null && !this.activeSession.closed;
    try {
      const session = await this.ensureSession(connectTimeoutMs);
      return await this.sendOnSession(session, uri, payload);
    } catch (err) {
      // If a previously pooled socket went stale (e.g. TV closed idle socket),
      // transparently reconnect once and retry.
      if (reused && !(err instanceof SsapRemoteError)) {
        this.close();
        const fresh = await this.ensureSession(connectTimeoutMs);
        return await this.sendOnSession(fresh, uri, payload);
      }
      throw err;
    }
  }

  private bumpIdleTimer(session: PooledSsapSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (this.activeSession === session) {
        this.close();
      }
    }, SESSION_IDLE_TTL_MS);
    session.idleTimer.unref();
  }

  private async connectFastestPort(
    ip: string,
    connectTimeoutMs: number,
  ): Promise<{ ws: MinimalWebSocket; port: number }> {
    const explicitPort = this.config.port ?? this.preferredPort;
    const trySingle = async (port: number): Promise<{ ws: MinimalWebSocket; port: number }> => {
      const protocol = port === 3001 ? 'wss' : 'ws';
      const candidate = new MinimalWebSocket({
        url: `${protocol}://${ip}:${port}`,
        timeoutMs: connectTimeoutMs,
        rejectUnauthorized: false,
      });
      await candidate.connect();
      return { ws: candidate, port };
    };

    // If we know the working port, try it directly first (zero wasted sockets).
    if (explicitPort !== undefined) {
      try {
        return await trySingle(explicitPort);
      } catch (err) {
        // If this was only a cached preferredPort (not user-pinned config.port),
        // clear it and fall back to racing both ports.
        if (this.config.port !== undefined) {
          throw err;
        }
        this.preferredPort = undefined;
      }
    }

    // Race wss://:3001 and ws://:3000 in parallel so port-3000 TVs don't stall
    // for 5s and sleeping TVs fail in 1x timeout instead of 2x timeout.
    const candidates: Array<{ port: number; ws: MinimalWebSocket }> = [3001, 3000].map((port) => ({
      port,
      ws: new MinimalWebSocket({
        url: `${port === 3001 ? 'wss' : 'ws'}://${ip}:${port}`,
        timeoutMs: connectTimeoutMs,
        rejectUnauthorized: false,
      }),
    }));

    let winner: MinimalWebSocket | null = null;
    try {
      const result = await Promise.any(
        candidates.map(async (entry) => {
          await entry.ws.connect();
          return entry;
        }),
      );
      winner = result.ws;
      for (const entry of candidates) {
        if (entry.ws !== winner) {
          entry.ws.close();
        }
      }
      this.preferredPort = result.port;
      return result;
    } catch (aggErr) {
      for (const entry of candidates) {
        entry.ws.close();
      }
      const firstErr =
        aggErr instanceof AggregateError && aggErr.errors.length > 0
          ? aggErr.errors[0]
          : aggErr;
      throw firstErr instanceof Error ? firstErr : new Error(String(firstErr));
    }
  }

  private async ensureSession(connectTimeoutMs = 3_000): Promise<PooledSsapSession> {
    this.refreshConfigFromDisk();
    if (!this.config.ip) {
      throw new Error(
        'LG TV is not configured. Set LGTV_IP (and optionally LGTV_MAC for Wake-on-LAN) in your environment or ~/.eevee-home/config.json.',
      );
    }

    const ip = this.config.ip;
    if (this.activeSession && !this.activeSession.closed && this.activeSession.ip === ip) {
      this.bumpIdleTimer(this.activeSession);
      return this.activeSession;
    }

    this.close();

    let connected: { ws: MinimalWebSocket; port: number };
    try {
      connected = await this.connectFastestPort(ip, connectTimeoutMs);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Could not connect to ${this.config.name} at ${ip}. Is the TV turned on and connected to the same Wi-Fi? (${message})`,
      );
    }

    const pending = new Map<string, PendingSsapWaiter>();
    const session: PooledSsapSession = {
      ws: connected.ws,
      ip,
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
        waiter.onPrompt?.();
        return;
      }

      pending.delete(msg.id);
      if (msg.type === 'error') {
        waiter.reject(new SsapRemoteError(msg.error || 'LG TV returned an error'));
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
      await this.register(connected.ws, ip, pending);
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
    session: PooledSsapSession,
    uri: string,
    payload?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.bumpIdleTimer(session);
    const id = `req_${this.reqCounter++}`;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`LG TV request timed out (${uri})`));
      }, 8_000);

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

  private async register(
    ws: MinimalWebSocket,
    ip: string,
    pending: Map<string, PendingSsapWaiter>,
  ): Promise<void> {
    const savedKey = this.config.clientKey || loadPersistedTvKey(this.config.keyStorePath, ip);
    const id = `reg_${this.reqCounter++}`;

    const response = await new Promise<SsapMessage>((resolve, reject) => {
      let prompted = false;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            prompted
              ? `Pairing prompt shown on ${this.config.name}. Please press "Accept" on the TV remote and try again.`
              : `LG TV registration timed out.`,
          ),
        );
      }, savedKey ? 6_000 : 25_000);

      pending.set(id, {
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

      ws.sendText(
        JSON.stringify({
          id,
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
      typeof response.payload?.['client-key'] === 'string'
        ? response.payload['client-key']
        : undefined;
    if (newKey && newKey !== savedKey) {
      savePersistedTvKey(this.config.keyStorePath, ip, newKey);
    }
  }
}
