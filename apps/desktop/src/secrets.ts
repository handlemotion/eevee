import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AVAILABLE_VOICES,
  DEFAULT_OPENAI_VOICE,
  DEFAULT_THINKING_LEVEL,
  EEVEE_VOICE_SYSTEM_INSTRUCTION as DEFAULT_SYSTEM_INSTRUCTION,
  HOSTED_VOICE_MODEL,
  OPENAI_VOICES,
  isLegacyDefaultVoiceInstruction,
  type LiveModelId,
  type ThinkingLevel,
} from '@eevee/shared';
import type { DesktopConfig } from './config.js';

export { AVAILABLE_VOICES, DEFAULT_SYSTEM_INSTRUCTION, type LiveModelId, type ThinkingLevel };

export interface AudioOutputOption {
  id: string;
  label: string;
}

export interface UserSettings {
  model: LiveModelId;
  voice: string;
  thinkingLevel: ThinkingLevel;
  idleTimeoutMs: number;
  soundEffects: boolean;
  openAtLogin: boolean;
  systemInstruction: string;
  backendUrl: string;
  audioOutputId?: string;
  audioOutputLabel?: string;
  availableOutputs?: AudioOutputOption[];
  audioAlias?: string;
}

export interface ApiKeyStatus {
  configured: boolean;
  maskedKey: string | null;
  source: 'cloud' | 'keychain' | 'env' | 'local-file' | 'none';
  keychainAvailable: boolean;
}

export interface CloudSession {
  token: string;
  email: string;
  name: string;
}

export interface SecretCipher {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface StoredSecretEnvelope {
  version: 1;
  mode: 'safeStorage' | 'plain';
  payload: string;
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 8) return '••••••••';
  return `${trimmed.slice(0, 4)}••••••${trimmed.slice(-4)}`;
}

export function defaultUserSettings(config: DesktopConfig): UserSettings {
  return {
    model: HOSTED_VOICE_MODEL,
    voice: DEFAULT_OPENAI_VOICE,
    thinkingLevel: config.thinkingLevel,
    idleTimeoutMs: config.idleTimeoutMs,
    soundEffects: true,
    openAtLogin: false,
    systemInstruction: DEFAULT_SYSTEM_INSTRUCTION,
    backendUrl: config.backendUrl,
  };
}

/**
 * Main-process-only store for the user's Gemini API key (encrypted via
 * Electron `safeStorage`, backed by macOS Keychain) and user preferences.
 *
 * The raw API key is never sent over IPC to the renderer process.
 */
export class DesktopStore {
  private readonly secretsPath: string;
  private readonly cloudSessionPath: string;
  private readonly settingsPath: string;
  private readonly deviceIdPath: string;
  private cachedSettings: UserSettings;
  private cachedDeviceId: string | undefined;

  constructor(
    private readonly options: {
      userDataDir: string;
      cipher: SecretCipher;
      defaults: DesktopConfig;
      env?: NodeJS.ProcessEnv;
    },
  ) {
    mkdirSync(options.userDataDir, { recursive: true });
    this.secretsPath = join(options.userDataDir, 'secrets.enc.json');
    this.cloudSessionPath = join(options.userDataDir, 'cloud-session.enc.json');
    this.settingsPath = join(options.userDataDir, 'settings.json');
    this.deviceIdPath = join(options.userDataDir, 'device-id.txt');
    this.cachedSettings = this.loadSettings();
  }

  getOrCreateDeviceId(): string {
    if (this.cachedDeviceId) return this.cachedDeviceId;
    if (existsSync(this.deviceIdPath)) {
      try {
        const existing = readFileSync(this.deviceIdPath, 'utf8').trim();
        if (existing !== '') {
          this.cachedDeviceId = existing;
          return existing;
        }
      } catch {
        // Fall through and regenerate.
      }
    }
    const id = randomUUID();
    writeFileSync(this.deviceIdPath, `${id}\n`, { encoding: 'utf8', mode: 0o600 });
    this.cachedDeviceId = id;
    return id;
  }

  private get env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  getSettings(): UserSettings {
    return { ...this.cachedSettings };
  }

  updateSettings(patch: Partial<UserSettings>): UserSettings {
    const next: UserSettings = {
      ...this.cachedSettings,
      ...patch,
      model: HOSTED_VOICE_MODEL,
    };
    if (next.thinkingLevel !== 'low' && next.thinkingLevel !== 'medium' && next.thinkingLevel !== 'high') {
      next.thinkingLevel = DEFAULT_THINKING_LEVEL;
    }
    next.idleTimeoutMs = Math.max(10_000, Math.min(120_000, Number(next.idleTimeoutMs) || 25_000));
    const trimmedVoice = next.voice.trim().toLowerCase();
    next.voice = (OPENAI_VOICES as readonly string[]).includes(trimmedVoice) ? trimmedVoice : DEFAULT_OPENAI_VOICE;
    next.systemInstruction = next.systemInstruction.trim() || DEFAULT_SYSTEM_INSTRUCTION;

    this.cachedSettings = next;
    writeFileSync(this.settingsPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    return { ...next };
  }

  private loadSettings(): UserSettings {
    const defaults = defaultUserSettings(this.options.defaults);
    if (!existsSync(this.settingsPath)) return defaults;
    try {
      const parsed = JSON.parse(readFileSync(this.settingsPath, 'utf8')) as Partial<UserSettings>;
      const merged: UserSettings = {
        ...defaults,
        ...parsed,
        model: HOSTED_VOICE_MODEL,
      };
      const trimmedVoice = (merged.voice ?? '').trim().toLowerCase();
      merged.voice = (OPENAI_VOICES as readonly string[]).includes(trimmedVoice) ? trimmedVoice : DEFAULT_OPENAI_VOICE;
      // Migrate legacy built-in voice system instructions to the latest fast Eevee prompt while preserving custom edits.
      if (isLegacyDefaultVoiceInstruction(merged.systemInstruction)) {
        merged.systemInstruction = defaults.systemInstruction;
      }
      return merged;
    } catch {
      return defaults;
    }
  }

  /**
   * Resolves the active Gemini API key: stored Keychain secret first, then
   * `GEMINI_API_KEY` from the process environment.
   */
  getApiKey(): { key: string | undefined; source: ApiKeyStatus['source'] } {
    if (existsSync(this.secretsPath)) {
      try {
        const envelope = JSON.parse(readFileSync(this.secretsPath, 'utf8')) as StoredSecretEnvelope;
        const buf = Buffer.from(envelope.payload, 'base64');
        if (envelope.mode === 'safeStorage') {
          if (this.options.cipher.isEncryptionAvailable()) {
            const decrypted = this.options.cipher.decryptString(buf).trim();
            if (decrypted !== '') return { key: decrypted, source: 'keychain' };
          }
        } else {
          const decoded = buf.toString('utf8').trim();
          if (decoded !== '') return { key: decoded, source: 'local-file' };
        }
      } catch {
        // Corrupt or undecryptable file: fall through to env / none.
      }
    }

    const envKey = this.env.GEMINI_API_KEY?.trim();
    if (envKey !== undefined && envKey !== '') {
      return { key: envKey, source: 'env' };
    }
    return { key: undefined, source: 'none' };
  }

  getCloudSession(): CloudSession | undefined {
    if (!existsSync(this.cloudSessionPath)) return undefined;
    try {
      const envelope = JSON.parse(readFileSync(this.cloudSessionPath, 'utf8')) as StoredSecretEnvelope;
      const buf = Buffer.from(envelope.payload, 'base64');
      const raw =
        envelope.mode === 'safeStorage' && this.options.cipher.isEncryptionAvailable()
          ? this.options.cipher.decryptString(buf)
          : buf.toString('utf8');
      const parsed = JSON.parse(raw) as Partial<CloudSession>;
      if (typeof parsed.token === 'string' && parsed.token.trim() !== '') {
        return {
          token: parsed.token.trim(),
          email: typeof parsed.email === 'string' ? parsed.email : '',
          name: typeof parsed.name === 'string' ? parsed.name : '',
        };
      }
    } catch {
      // Corrupt or unreadable session file.
    }
    return undefined;
  }

  saveCloudSession(session: CloudSession): ApiKeyStatus {
    const raw = JSON.stringify(session);
    const useSafeStorage = this.options.cipher.isEncryptionAvailable();
    const payload = useSafeStorage
      ? this.options.cipher.encryptString(raw).toString('base64')
      : Buffer.from(raw, 'utf8').toString('base64');
    const envelope: StoredSecretEnvelope = {
      version: 1,
      mode: useSafeStorage ? 'safeStorage' : 'plain',
      payload,
    };
    writeFileSync(this.cloudSessionPath, `${JSON.stringify(envelope, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      chmodSync(this.cloudSessionPath, 0o600);
    } catch {
      // best effort
    }
    return this.getApiKeyStatus();
  }

  clearCloudSession(): ApiKeyStatus {
    rmSync(this.cloudSessionPath, { force: true });
    return this.getApiKeyStatus();
  }

  getApiKeyStatus(): ApiKeyStatus {
    const cloud = this.getCloudSession();
    if (cloud !== undefined) {
      return {
        configured: true,
        maskedKey: cloud.email !== '' ? `Cloud · ${cloud.email}` : 'Cloud session',
        source: 'cloud',
        keychainAvailable: this.options.cipher.isEncryptionAvailable(),
      };
    }
    const { key, source } = this.getApiKey();
    return {
      configured: key !== undefined,
      maskedKey: key !== undefined ? maskApiKey(key) : null,
      source,
      keychainAvailable: this.options.cipher.isEncryptionAvailable(),
    };
  }

  saveApiKey(rawKey: string): ApiKeyStatus {
    const trimmed = rawKey.trim();
    if (trimmed === '') {
      throw new Error('API key cannot be empty.');
    }
    const useSafeStorage = this.options.cipher.isEncryptionAvailable();
    const payload = useSafeStorage
      ? this.options.cipher.encryptString(trimmed).toString('base64')
      : Buffer.from(trimmed, 'utf8').toString('base64');

    const envelope: StoredSecretEnvelope = {
      version: 1,
      mode: useSafeStorage ? 'safeStorage' : 'plain',
      payload,
    };

    writeFileSync(this.secretsPath, `${JSON.stringify(envelope, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      chmodSync(this.secretsPath, 0o600);
    } catch {
      // Best-effort on non-POSIX filesystems.
    }
    return this.getApiKeyStatus();
  }

  clearApiKey(): ApiKeyStatus {
    rmSync(this.secretsPath, { force: true });
    return this.getApiKeyStatus();
  }
}
