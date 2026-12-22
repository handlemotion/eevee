/**
 * Optional instant LAN smart-home reflex controller for Eevee Desktop.
 *
 * Automatically activates when the user configures either:
 * - Philips Hue Bridge (`hue.bridgeIp` + `hue.apiKey` in `~/.eevee-home/config.json`
 *   or `HUE_BRIDGE_IP` + `HUE_API_KEY`), or
 * - Home Assistant (`homeAssistant.url` + `homeAssistant.token` in `~/.eevee-home/config.json`
 *   or `HOME_ASSISTANT_URL` + `HOME_ASSISTANT_TOKEN`).
 *
 * Zero settings UI bloat — auto-reloads `~/.eevee-home/config.json` on disk changes,
 * matching `DesktopLgTvController`.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  HOME_CONTROL_TOOL,
  HOME_CONTROL_TOOL_NAME,
  isPrivateLanIpv4,
} from '@eevee/shared';
import { defaultHomeStateDir } from '../lgtv/pair.js';

export { HOME_CONTROL_TOOL, HOME_CONTROL_TOOL_NAME };

export interface StoredHueConfig {
  bridgeIp: string;
  apiKey: string;
}

export interface StoredHomeAssistantConfig {
  url: string;
  token: string;
}

export interface StoredHomeConfig {
  hue?: StoredHueConfig;
  homeAssistant?: StoredHomeAssistantConfig;
}

export interface DesktopHomeControllerOptions {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 2_500;

function isAllowedHomeAssistantUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase();
      return (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host.endsWith('.local') ||
        host.endsWith('.lan') ||
        isPrivateLanIpv4(host)
      );
    }
    return false;
  } catch {
    return false;
  }
}

export class DesktopHomeController {
  private readonly stateDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  private config: StoredHomeConfig = {};
  private lastConfigMtimeMs = -1;

  constructor(options: DesktopHomeControllerOptions = {}) {
    this.stateDir = options.stateDir ?? defaultHomeStateDir();
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.refreshConfig();
  }

  refreshConfig(): StoredHomeConfig {
    let fileHue: StoredHueConfig | undefined;
    let fileHa: StoredHomeAssistantConfig | undefined;

    const configPath = join(this.stateDir, 'config.json');
    if (existsSync(configPath)) {
      try {
        const mtimeMs = statSync(configPath).mtimeMs;
        if (mtimeMs !== this.lastConfigMtimeMs) {
          this.lastConfigMtimeMs = mtimeMs;
          const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as {
            hue?: Record<string, unknown>;
            homeAssistant?: Record<string, unknown>;
          };
          if (parsed?.hue && typeof parsed.hue === 'object') {
            const ip = typeof parsed.hue.bridgeIp === 'string' ? parsed.hue.bridgeIp.trim() : '';
            const key = typeof parsed.hue.apiKey === 'string' ? parsed.hue.apiKey.trim() : '';
            if (isPrivateLanIpv4(ip) && key) {
              fileHue = { bridgeIp: ip, apiKey: key };
            }
          }
          if (parsed?.homeAssistant && typeof parsed.homeAssistant === 'object') {
            const url = typeof parsed.homeAssistant.url === 'string' ? parsed.homeAssistant.url.trim().replace(/\/+$/, '') : '';
            const token = typeof parsed.homeAssistant.token === 'string' ? parsed.homeAssistant.token.trim() : '';
            if (isAllowedHomeAssistantUrl(url) && token) {
              fileHa = { url, token };
            }
          }
          this.config = {
            ...(fileHue ? { hue: fileHue } : {}),
            ...(fileHa ? { homeAssistant: fileHa } : {}),
          };
        }
      } catch {
        // Ignore unreadable config file.
      }
    }

    // Environment variables fill in if file config is not present.
    const envHueIp = this.env.HUE_BRIDGE_IP?.trim() ?? '';
    const envHueKey = this.env.HUE_API_KEY?.trim() ?? '';
    const envHaUrl = this.env.HOME_ASSISTANT_URL?.trim().replace(/\/+$/, '') ?? '';
    const envHaToken = this.env.HOME_ASSISTANT_TOKEN?.trim() ?? '';

    const hue =
      this.config.hue ?? (isPrivateLanIpv4(envHueIp) && envHueKey ? { bridgeIp: envHueIp, apiKey: envHueKey } : undefined);
    const homeAssistant =
      this.config.homeAssistant ??
      (isAllowedHomeAssistantUrl(envHaUrl) && envHaToken ? { url: envHaUrl, token: envHaToken } : undefined);

    return {
      ...(hue ? { hue } : {}),
      ...(homeAssistant ? { homeAssistant } : {}),
    };
  }

  isConfigured(): boolean {
    const cfg = this.refreshConfig();
    return Boolean(cfg.hue || cfg.homeAssistant);
  }

  async execute(args: Record<string, unknown>): Promise<{ isError: boolean; result: Record<string, unknown> }> {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    const brightness =
      typeof args.brightness === 'number' && Number.isFinite(args.brightness)
        ? Math.max(0, Math.min(100, Math.round(args.brightness)))
        : undefined;

    try {
      const cfg = this.refreshConfig();
      if (!cfg.hue && !cfg.homeAssistant) {
        throw new Error('No Philips Hue bridge or Home Assistant instance is configured in ~/.eevee-home/config.json.');
      }
      if (action === 'status') {
        return {
          isError: false,
          result: {
            ok: true,
            hueConfigured: Boolean(cfg.hue),
            homeAssistantConfigured: Boolean(cfg.homeAssistant),
          },
        };
      }
      if (cfg.homeAssistant) {
        const result = await this.dispatchHomeAssistant(cfg.homeAssistant, action, target, brightness);
        return { isError: false, result };
      }
      const result = await this.dispatchHue(cfg.hue!, action, target, brightness);
      return { isError: false, result };
    } catch (error) {
      return {
        isError: true,
        result: { error: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  private async fetchJson(url: string, init?: RequestInit): Promise<unknown> {
    const res = await this.fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Smart-home request failed (${res.status}): ${text.slice(0, 140)}`);
    }
    return res.json();
  }

  private async dispatchHomeAssistant(
    ha: StoredHomeAssistantConfig,
    action: string,
    target: string,
    brightness?: number,
  ): Promise<Record<string, unknown>> {
    const headers = {
      Authorization: `Bearer ${ha.token}`,
      'Content-Type': 'application/json',
    };

    const states = (await this.fetchJson(`${ha.url}/api/states`, { headers })) as Array<{
      entity_id?: string;
      state?: string;
      attributes?: { friendly_name?: string };
    }>;

    const relevant = (Array.isArray(states) ? states : []).filter((s) => {
      const id = s.entity_id ?? '';
      return (
        id.startsWith('light.') ||
        id.startsWith('switch.') ||
        id.startsWith('scene.') ||
        id.startsWith('fan.') ||
        id.startsWith('climate.')
      );
    });

    if (action === 'list_devices') {
      return {
        ok: true,
        provider: 'home_assistant',
        count: relevant.length,
        devices: relevant.slice(0, 40).map((s) => ({
          id: s.entity_id,
          name: s.attributes?.friendly_name ?? s.entity_id,
          state: s.state,
        })),
      };
    }

    if (!target) {
      throw new Error(`Missing required "target" for action="${action}".`);
    }

    const q = target.toLowerCase();
    const match =
      relevant.find((s) => (s.entity_id ?? '').toLowerCase() === q) ??
      relevant.find((s) => (s.attributes?.friendly_name ?? '').toLowerCase() === q) ??
      relevant.find(
        (s) =>
          (s.attributes?.friendly_name ?? '').toLowerCase().includes(q) ||
          (s.entity_id ?? '').toLowerCase().includes(q),
      );

    if (!match?.entity_id) {
      throw new Error(`No Home Assistant device or scene matching "${target}" found.`);
    }

    const entityId = match.entity_id;
    const domain = entityId.split('.')[0] || 'homeassistant';
    const service =
      action === 'activate_scene'
        ? 'turn_on'
        : action === 'set_brightness'
          ? 'turn_on'
          : action === 'turn_on' || action === 'turn_off' || action === 'toggle'
            ? action
            : '';

    if (!service) {
      throw new Error(`Unsupported home_control action "${action}".`);
    }

    const body: Record<string, unknown> = { entity_id: entityId };
    if (brightness !== undefined && (action === 'set_brightness' || action === 'turn_on') && domain === 'light') {
      body.brightness_pct = brightness;
    }

    await this.fetchJson(`${ha.url}/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

    return {
      ok: true,
      provider: 'home_assistant',
      action,
      entityId,
      name: match.attributes?.friendly_name ?? entityId,
      ...(brightness !== undefined ? { brightness } : {}),
    };
  }

  private async dispatchHue(
    hue: StoredHueConfig,
    action: string,
    target: string,
    brightness?: number,
  ): Promise<Record<string, unknown>> {
    const base = `http://${hue.bridgeIp}/api/${encodeURIComponent(hue.apiKey)}`;
    const [lightsRaw, groupsRaw] = await Promise.all([
      this.fetchJson(`${base}/lights`) as Promise<Record<string, { name?: string; state?: { on?: boolean; bri?: number } }>>,
      this.fetchJson(`${base}/groups`).catch(() => ({})) as Promise<
        Record<string, { name?: string; action?: { on?: boolean } }>
      >,
    ]);

    const lights = Object.entries(lightsRaw ?? {}).map(([id, info]) => ({
      id,
      kind: 'light' as const,
      name: info?.name ?? `Light ${id}`,
      on: Boolean(info?.state?.on),
    }));
    const groups = Object.entries(groupsRaw ?? {}).map(([id, info]) => ({
      id,
      kind: 'group' as const,
      name: info?.name ?? `Room ${id}`,
      on: Boolean(info?.action?.on),
    }));

    if (action === 'list_devices') {
      return {
        ok: true,
        provider: 'hue',
        lights,
        rooms: groups,
      };
    }

    if (!target) {
      throw new Error(`Missing required "target" for action="${action}".`);
    }

    const q = target.toLowerCase();
    const all = [...groups, ...lights];
    const match =
      all.find((item) => item.name.toLowerCase() === q) ??
      all.find((item) => item.name.toLowerCase().includes(q));

    if (!match) {
      throw new Error(`No Hue light or room matching "${target}" found.`);
    }

    const statePayload: Record<string, unknown> = {};
    if (action === 'turn_on') statePayload.on = true;
    else if (action === 'turn_off') statePayload.on = false;
    else if (action === 'toggle') statePayload.on = !match.on;
    else if (action === 'set_brightness') {
      if (brightness === undefined) throw new Error('Missing numeric "brightness" (0-100).');
      statePayload.on = brightness > 0;
      if (brightness > 0) statePayload.bri = Math.max(1, Math.min(254, Math.round((brightness / 100) * 254)));
    } else {
      throw new Error(`Unsupported Hue action "${action}".`);
    }

    if (brightness !== undefined && action === 'turn_on' && brightness > 0) {
      statePayload.bri = Math.max(1, Math.min(254, Math.round((brightness / 100) * 254)));
    }

    const endpoint =
      match.kind === 'group' ? `${base}/groups/${match.id}/action` : `${base}/lights/${match.id}/state`;
    await this.fetchJson(endpoint, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(statePayload),
    });

    return {
      ok: true,
      provider: 'hue',
      action,
      target: match.name,
      kind: match.kind,
      ...(brightness !== undefined ? { brightness } : {}),
    };
  }
}
