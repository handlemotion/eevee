import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DesktopConfig } from './config.js';

export type LiveModelId = 'gemini-live-duplex-1' | 'gemini-live-1';
export type ThinkingLevel = 'low' | 'medium' | 'high';

export const AVAILABLE_VOICES = [
  'Fola',
  'Aoede',
  'Charon',
  'Fenrir',
  'Kore',
  'Puck',
] as const;

export const DEFAULT_SYSTEM_INSTRUCTION =
  'You are Granola, a sharp, concise personal voice assistant living in the user\'s macOS menu bar. ' +
  'Be brief: default to 1 to 2 short spoken sentences and give the answer immediately. ' +
  'Never use filler openers ("Sure!", "Of course!", "Great question!"), never repeat the user\'s question back, never read markdown or lists aloud, and never end with "Let me know if you need anything else." Only elaborate if the user explicitly asks for more detail. ' +
  'If the user is already speaking as the session opens, answer directly with no greeting; otherwise say a 1–2 word cue ("Yeah?" or "Listening."). ' +
  'Use Google Search when asked about current facts, weather, news, or places. ' +
  'Saying goodbye alone does not close the call — whenever the conversation is finished, the user wraps up or asks to hang up, or you say a farewell like "Bye" or "Talk later", say at most 1–2 words and call end_call immediately in the same turn.';

export interface UserSettings {
  model: LiveModelId;
  voice: string;
  thinkingLevel: ThinkingLevel;
  wakeWordEnabled: boolean;
  wakePhrase: string;
  wakeSensitivity: number;
  idleTimeoutMs: number;
  soundEffects: boolean;
  openAtLogin: boolean;
  systemInstruction: string;
  backendUrl: string;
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
    model: 'gemini-live-duplex-1',
    voice: 'Fola',
    thinkingLevel: config.thinkingLevel,
    wakeWordEnabled: true,
    wakePhrase: 'Hey Eevee',
    wakeSensitivity: 0.55,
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
    };
    if (next.model !== 'gemini-live-duplex-1' && next.model !== 'gemini-live-1') {
      next.model = 'gemini-live-duplex-1';
    }
    if (next.thinkingLevel !== 'low' && next.thinkingLevel !== 'medium' && next.thinkingLevel !== 'high') {
      next.thinkingLevel = 'medium';
    }
    next.wakeSensitivity = Math.max(0.1, Math.min(0.9, Number(next.wakeSensitivity) || 0.55));
    next.idleTimeoutMs = Math.max(10_000, Math.min(120_000, Number(next.idleTimeoutMs) || 25_000));
    next.wakePhrase = next.wakePhrase.trim() || 'Hey Eevee';
    next.voice = next.voice.trim() || 'Fola';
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
      };
      // Migrate legacy default Granola wake phrases to Eevee while preserving custom user phrases.
      if (/^(?:(?:hey|hi|ok|okay|oye|hola|ey)\s+)?granola$/i.test(merged.wakePhrase.trim())) {
        merged.wakePhrase = defaults.wakePhrase;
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
