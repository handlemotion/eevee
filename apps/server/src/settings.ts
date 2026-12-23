import {
  AVAILABLE_VOICES,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_LIVE_MODEL,
  DEFAULT_THINKING_LEVEL,
  DEFAULT_VOICE,
  LIVE_MODEL_IDS,
  isPrivateLanIpv4,
  normalizeMacAddress,
  type DiscoveredTv,
  type LiveModelId,
  type ThinkingLevel,
} from '@eevee/shared';

import {
  DEFAULT_PROACTIVE_SETTINGS,
  normalizeProactiveSettings,
} from './proactive/engine.js';
import type { ProactiveSettings } from './proactive/types.js';

export { AVAILABLE_VOICES, type DiscoveredTv, type LiveModelId, type ProactiveSettings, type ThinkingLevel };

export type ChatEngine = 'auto' | 'chatgpt' | 'gemini';
export type TaskEngine = 'auto' | 'claude' | 'codex' | 'agy';

export interface AccountSettings {
  model: LiveModelId;
  voice: string;
  thinkingLevel: ThinkingLevel;
  idleTimeoutMs: number;
  chatEngine: ChatEngine;
  taskEngine: TaskEngine;
  chatgptModel?: string;
  codexModel?: string;
  claudeModel?: string;
  proactive: ProactiveSettings;
}

export interface AudioOutputOption {
  id: string;
  label: string;
}

export interface DeviceSettings {
  wakeWordEnabled: boolean;
  wakeSensitivity: number;
  soundEffects: boolean;
  audioOutputId?: string;
  audioOutputLabel?: string;
  availableOutputs?: AudioOutputOption[];
  audioAlias?: string;
  tvIp?: string;
  tvMac?: string;
  tvUdn?: string;
  tvPaired?: boolean;
  discoveredTvs?: DiscoveredTv[];
  localBridgePort?: number;
}

export const DEFAULT_ACCOUNT_SETTINGS: AccountSettings = {
  model: DEFAULT_LIVE_MODEL,
  voice: DEFAULT_VOICE,
  thinkingLevel: DEFAULT_THINKING_LEVEL,
  idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
  chatEngine: 'auto',
  taskEngine: 'auto',
  proactive: DEFAULT_PROACTIVE_SETTINGS,
};

export const DEFAULT_DEVICE_SETTINGS: DeviceSettings = {
  wakeWordEnabled: true,
  wakeSensitivity: 0.55,
  soundEffects: true,
};

export function parseSettingsJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function normalizeAccountSettings(
  raw: Partial<Record<string, unknown>> | null | undefined,
  base: AccountSettings = DEFAULT_ACCOUNT_SETTINGS,
): AccountSettings {
  const input = raw ?? {};
  const model: LiveModelId =
    typeof input.model === 'string' && (LIVE_MODEL_IDS as readonly string[]).includes(input.model)
      ? (input.model as LiveModelId)
      : base.model;
  const voiceRaw = typeof input.voice === 'string' ? input.voice.trim() : '';
  const voice =
    voiceRaw && (AVAILABLE_VOICES as readonly string[]).includes(voiceRaw)
      ? voiceRaw
      : base.voice;
  const thinkingLevel: ThinkingLevel =
    input.thinkingLevel === 'low' || input.thinkingLevel === 'medium' || input.thinkingLevel === 'high'
      ? input.thinkingLevel
      : base.thinkingLevel;
  const idleNum = typeof input.idleTimeoutMs === 'number' ? input.idleTimeoutMs : Number(input.idleTimeoutMs);
  const idleTimeoutMs = Number.isFinite(idleNum)
    ? Math.max(10_000, Math.min(120_000, Math.round(idleNum)))
    : base.idleTimeoutMs;
  const chatEngine: ChatEngine =
    input.chatEngine === 'auto' || input.chatEngine === 'chatgpt' || input.chatEngine === 'gemini'
      ? input.chatEngine
      : base.chatEngine;
  const taskEngine: TaskEngine =
    input.taskEngine === 'auto' ||
    input.taskEngine === 'claude' ||
    input.taskEngine === 'codex' ||
    input.taskEngine === 'agy'
      ? input.taskEngine
      : base.taskEngine;
  const chatgptModel =
    'chatgptModel' in input
      ? typeof input.chatgptModel === 'string' && input.chatgptModel.trim()
        ? input.chatgptModel.trim().slice(0, 80)
        : undefined
      : base.chatgptModel;
  const codexModel =
    'codexModel' in input
      ? typeof input.codexModel === 'string' && input.codexModel.trim()
        ? input.codexModel.trim().slice(0, 80)
        : undefined
      : base.codexModel;
  const claudeModel =
    'claudeModel' in input
      ? typeof input.claudeModel === 'string' && input.claudeModel.trim()
        ? input.claudeModel.trim().slice(0, 80)
        : undefined
      : base.claudeModel;
  const rawProactive =
    input.proactive && typeof input.proactive === 'object' && !Array.isArray(input.proactive)
      ? (input.proactive as Partial<Record<string, unknown>>)
      : undefined;
  const proactive = normalizeProactiveSettings(rawProactive, base.proactive ?? DEFAULT_PROACTIVE_SETTINGS);

  return {
    model,
    voice,
    thinkingLevel,
    idleTimeoutMs,
    chatEngine,
    taskEngine,
    ...(chatgptModel ? { chatgptModel } : {}),
    ...(codexModel ? { codexModel } : {}),
    ...(claudeModel ? { claudeModel } : {}),
    proactive,
  };
}

function normalizeOutputs(raw: unknown): AudioOutputOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: AudioOutputOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim().slice(0, 200) : '';
    const label = typeof rec.label === 'string' ? rec.label.trim().slice(0, 120) : '';
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label });
    if (out.length >= 24) break;
  }
  return out;
}

function normalizeDiscoveredTvs(raw: unknown): DiscoveredTv[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: DiscoveredTv[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const ip = typeof rec.ip === 'string' ? rec.ip.trim() : '';
    if (!isPrivateLanIpv4(ip) || seen.has(ip)) continue;
    seen.add(ip);

    const nameRaw = typeof rec.name === 'string' ? rec.name.trim().slice(0, 80) : '';
    const name = nameRaw || 'LG webOS TV';
    const mac = typeof rec.mac === 'string' ? normalizeMacAddress(rec.mac) : undefined;
    const model = typeof rec.model === 'string' ? rec.model.trim().slice(0, 80) : '';
    const udn = typeof rec.udn === 'string' ? rec.udn.trim().slice(0, 120) : '';
    const seenAt =
      typeof rec.seenAt === 'number' && Number.isFinite(rec.seenAt) && rec.seenAt > 0
        ? Math.round(rec.seenAt)
        : undefined;

    out.push({
      name,
      ip,
      ...(mac ? { mac } : {}),
      ...(model ? { model } : {}),
      ...(udn ? { udn } : {}),
      ...(seenAt !== undefined ? { seenAt } : {}),
    });
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeOptionalPort(
  input: Record<string, unknown>,
  key: string,
  fallback: number | undefined,
): number | undefined {
  if (!(key in input)) return fallback;
  const raw = input[key];
  if (raw === null || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(num) || num < 1024 || num > 65535) return fallback;
  return num;
}

function normalizeOptionalString(
  input: Record<string, unknown>,
  key: string,
  fallback: string | undefined,
  maxLen: number,
): string | undefined {
  if (!(key in input)) return fallback;
  const raw = input[key];
  if (raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().slice(0, maxLen);
  return trimmed === '' ? undefined : trimmed;
}

export function normalizeDeviceSettings(
  raw: Partial<Record<string, unknown>> | null | undefined,
  base: DeviceSettings = DEFAULT_DEVICE_SETTINGS,
): DeviceSettings {
  const input = (raw ?? {}) as Record<string, unknown>;
  const wakeWordEnabled =
    typeof input.wakeWordEnabled === 'boolean' ? input.wakeWordEnabled : base.wakeWordEnabled;
  const sensNum =
    typeof input.wakeSensitivity === 'number' ? input.wakeSensitivity : Number(input.wakeSensitivity);
  const wakeSensitivity = Number.isFinite(sensNum)
    ? Math.max(0.1, Math.min(0.9, Math.round(sensNum * 100) / 100))
    : base.wakeSensitivity;
  const soundEffects =
    typeof input.soundEffects === 'boolean' ? input.soundEffects : base.soundEffects;

  const audioOutputId = normalizeOptionalString(input, 'audioOutputId', base.audioOutputId, 200);
  const audioOutputLabel = audioOutputId
    ? normalizeOptionalString(input, 'audioOutputLabel', base.audioOutputLabel, 120)
    : undefined;
  const availableOutputs =
    'availableOutputs' in input
      ? normalizeOutputs(input.availableOutputs) ?? base.availableOutputs
      : base.availableOutputs;
  const audioAlias = normalizeOptionalString(input, 'audioAlias', base.audioAlias, 60);
  const tvIp = normalizeOptionalString(input, 'tvIp', base.tvIp, 64);
  const rawTvMac = normalizeOptionalString(input, 'tvMac', base.tvMac, 32);
  const tvMac = rawTvMac ? normalizeMacAddress(rawTvMac) ?? rawTvMac : undefined;
  const tvUdn = normalizeOptionalString(input, 'tvUdn', base.tvUdn, 120);
  const tvPaired =
    'tvPaired' in input
      ? typeof input.tvPaired === 'boolean'
        ? input.tvPaired
        : base.tvPaired
      : base.tvPaired;
  const discoveredTvs =
    'discoveredTvs' in input
      ? normalizeDiscoveredTvs(input.discoveredTvs) ?? base.discoveredTvs
      : base.discoveredTvs;
  const localBridgePort = normalizeOptionalPort(input, 'localBridgePort', base.localBridgePort);

  return {
    wakeWordEnabled,
    wakeSensitivity,
    soundEffects,
    ...(audioOutputId ? { audioOutputId } : {}),
    ...(audioOutputLabel ? { audioOutputLabel } : {}),
    ...(availableOutputs && availableOutputs.length > 0 ? { availableOutputs } : {}),
    ...(audioAlias ? { audioAlias } : {}),
    ...(tvIp ? { tvIp } : {}),
    ...(tvMac ? { tvMac } : {}),
    ...(tvUdn ? { tvUdn } : {}),
    ...(tvPaired !== undefined ? { tvPaired } : {}),
    ...(discoveredTvs && discoveredTvs.length > 0 ? { discoveredTvs } : {}),
    ...(localBridgePort !== undefined ? { localBridgePort } : {}),
  };
}
