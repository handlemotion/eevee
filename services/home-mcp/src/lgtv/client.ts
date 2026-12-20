import { loadPersistedTvKey, savePersistedTvKey, type LgTvConfig } from '../config.js';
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

export class LgTvClient {
  private reqCounter = 1;

  constructor(private readonly config: LgTvConfig) {}

  isConfigured(): boolean {
    return Boolean(this.config.ip);
  }

  hasPairingKey(): boolean {
    if (!this.config.ip) return false;
    return Boolean(this.config.clientKey || loadPersistedTvKey(this.config.keyStorePath, this.config.ip));
  }

  getStatusSummary(): Record<string, unknown> {
    return {
      name: this.config.name,
      configured: this.isConfigured(),
      ip: this.config.ip ?? null,
      macConfigured: Boolean(this.config.mac),
      paired: this.hasPairingKey(),
    };
  }

  async powerOn(waitForReady = true): Promise<{ woke: boolean; ready: boolean; message: string }> {
    if (!this.config.mac) {
      throw new Error(
        'LGTV_MAC is not configured. Set LGTV_MAC (e.g. AA:BB:CC:DD:EE:FF) to wake the LG TV over Wake-on-LAN.',
      );
    }

    await sendWakeOnLan(this.config.mac, {
      broadcastAddress: this.config.broadcastAddress,
    });

    if (!waitForReady || !this.config.ip) {
      return {
        woke: true,
        ready: false,
        message: `Sent Wake-on-LAN magic packet to ${this.config.name}.`,
      };
    }

    // Poll briefly until webOS accepts a socket connection (usually 3-8 seconds).
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        await this.withSession(async () => undefined, 2_500);
        return {
          woke: true,
          ready: true,
          message: `${this.config.name} is awake and connected.`,
        };
      } catch {
        await new Promise((r) => setTimeout(r, 1_200));
      }
    }

    return {
      woke: true,
      ready: false,
      message: `Sent Wake-on-LAN to ${this.config.name}. It may still be booting — make sure "Turn On via Wi-Fi / Mobile TV On" is enabled in the TV settings.`,
    };
  }

  async powerOff(): Promise<Record<string, unknown>> {
    return this.request('ssap://system/turnOff');
  }

  async launchApp(
    appNameOrId: string,
    params?: Record<string, unknown>,
  ): Promise<{ appId: string; response: Record<string, unknown> }> {
    const appId = resolveLgAppId(appNameOrId);
    const payload: Record<string, unknown> = { id: appId };
    if (params && Object.keys(params).length > 0) {
      payload.params = params;
    }
    const response = await this.request('ssap://system.launcher/launch', payload);
    return { appId, response };
  }

  async listApps(): Promise<TvAppInfo[]> {
    const res = await this.request('ssap://com.webos.applicationManager/listLaunchPoints');
    const points = Array.isArray(res.launchPoints) ? res.launchPoints : [];
    return points
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((item) => ({
        id: String(item.id ?? ''),
        title: String(item.title ?? item.id ?? ''),
      }))
      .filter((item) => item.id !== '');
  }

  async listInputs(): Promise<TvInputInfo[]> {
    const res = await this.request('ssap://tv/getExternalInputList');
    const devices = Array.isArray(res.devices) ? res.devices : [];
    return devices
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((item) => ({
        id: String(item.id ?? ''),
        label: String(item.label ?? item.id ?? ''),
        connected: typeof item.connected === 'boolean' ? item.connected : undefined,
      }))
      .filter((item) => item.id !== '');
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

  async request(uri: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.withSession(async (send) => send(uri, payload));
  }

  private async withSession<T>(
    fn: (send: (uri: string, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>,
    connectTimeoutMs = 5_000,
  ): Promise<T> {
    if (!this.config.ip) {
      throw new Error(
        'LG TV is not configured. Set LGTV_IP (and optionally LGTV_MAC for Wake-on-LAN) in your environment or ~/.eevee-home/config.json.',
      );
    }

    const ip = this.config.ip;
    const candidateUrls = this.config.port
      ? [`${this.config.port === 3001 ? 'wss' : 'ws'}://${ip}:${this.config.port}`]
      : [`wss://${ip}:3001`, `ws://${ip}:3000`];

    let ws: MinimalWebSocket | null = null;
    let lastError: Error | null = null;

    for (const url of candidateUrls) {
      const candidate = new MinimalWebSocket({
        url,
        timeoutMs: connectTimeoutMs,
        rejectUnauthorized: false,
      });
      try {
        await candidate.connect();
        ws = candidate;
        break;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        candidate.close();
      }
    }

    if (!ws) {
      throw new Error(
        `Could not connect to ${this.config.name} at ${ip}. Is the TV turned on and connected to the same Wi-Fi? (${lastError?.message ?? 'connection failed'})`,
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

    try {
      await this.register(activeWs, ip, pending);

      const send = (uri: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const id = `req_${this.reqCounter++}`;
        return new Promise<Record<string, unknown>>((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`LG TV request timed out (${uri})`));
          }, 8_000);

          pending.set(id, {
            resolve: (msg) => {
              clearTimeout(timer);
              resolve(msg.payload ?? { returnValue: true });
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });

          activeWs.sendText(
            JSON.stringify({
              id,
              type: 'request',
              uri,
              ...(payload ? { payload } : {}),
            }),
          );
        });
      };

      return await fn(send);
    } finally {
      activeWs.close();
    }
  }

  private async register(
    ws: MinimalWebSocket,
    ip: string,
    pending: Map<
      string,
      { resolve: (msg: SsapMessage) => void; reject: (err: Error) => void; onPrompt?: () => void }
    >,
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
