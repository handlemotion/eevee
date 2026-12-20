import {
  AVAILABLE_VOICES,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_LIVE_MODEL,
  DEFAULT_THINKING_LEVEL,
  DEFAULT_VOICE,
  type LiveModelId,
  type ThinkingLevel,
} from '@granola/shared';

export { AVAILABLE_VOICES, type LiveModelId, type ThinkingLevel };

export interface AccountSettings {
  model: LiveModelId;
  voice: string;
  thinkingLevel: ThinkingLevel;
  idleTimeoutMs: number;
}

export interface DeviceSettings {
  wakeWordEnabled: boolean;
  wakeSensitivity: number;
  soundEffects: boolean;
}

export const DEFAULT_ACCOUNT_SETTINGS: AccountSettings = {
  model: DEFAULT_LIVE_MODEL,
  voice: DEFAULT_VOICE,
  thinkingLevel: DEFAULT_THINKING_LEVEL,
  idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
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
    input.model === 'gemini-live-1' || input.model === 'gemini-live-duplex-1'
      ? input.model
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

  return { model, voice, thinkingLevel, idleTimeoutMs };
}

export function normalizeDeviceSettings(
  raw: Partial<Record<string, unknown>> | null | undefined,
  base: DeviceSettings = DEFAULT_DEVICE_SETTINGS,
): DeviceSettings {
  const input = raw ?? {};
  const wakeWordEnabled =
    typeof input.wakeWordEnabled === 'boolean' ? input.wakeWordEnabled : base.wakeWordEnabled;
  const sensNum =
    typeof input.wakeSensitivity === 'number' ? input.wakeSensitivity : Number(input.wakeSensitivity);
  const wakeSensitivity = Number.isFinite(sensNum)
    ? Math.max(0.1, Math.min(0.9, Math.round(sensNum * 100) / 100))
    : base.wakeSensitivity;
  const soundEffects =
    typeof input.soundEffects === 'boolean' ? input.soundEffects : base.soundEffects;

  return { wakeWordEnabled, wakeSensitivity, soundEffects };
}
