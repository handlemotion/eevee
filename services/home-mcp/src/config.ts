import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type MusicBackendMode = 'auto' | 'cider' | 'macos-music' | 'disabled';
export type MediaTarget = 'speaker' | 'tv';
export type TransportMode = 'stdio' | 'http';

export interface LgTvConfig {
  ip?: string;
  mac?: string;
  port?: number;
  broadcastAddress: string;
  clientKey?: string;
  keyStorePath: string;
  configPath?: string;
  name: string;
  /** Tracks which TV fields came from env vars so disk reloads never overwrite explicit env config. */
  envLockedFields?: Partial<Record<'ip' | 'mac' | 'port' | 'broadcastAddress' | 'clientKey' | 'name', boolean>>;
}

export interface MusicConfig {
  backend: MusicBackendMode;
  ciderUrl: string;
  ciderToken?: string;
  defaultTarget: MediaTarget;
  storefront: string;
}

export interface HttpTransportConfig {
  host: string;
  port: number;
  authToken?: string;
}

export interface HomeMcpConfig {
  transport: TransportMode;
  configPath: string;
  tv: LgTvConfig;
  music: MusicConfig;
  http: HttpTransportConfig;
}

interface DiskConfigFile {
  tv?: {
    ip?: string;
    mac?: string;
    port?: number;
    broadcastAddress?: string;
    clientKey?: string;
    name?: string;
  };
  music?: {
    backend?: MusicBackendMode;
    ciderUrl?: string;
    ciderToken?: string;
    defaultTarget?: MediaTarget;
    storefront?: string;
  };
  http?: {
    host?: string;
    port?: number;
    authToken?: string;
  };
}

function defaultStateDir(): string {
  return join(homedir(), '.eevee-home');
}

function readJsonFile<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function parseOptionalInt(value: string | undefined): number | undefined {
  if (!value || value.trim() === '') return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function normalizeBackend(raw: string | undefined): MusicBackendMode {
  if (raw === 'cider' || raw === 'macos-music' || raw === 'disabled') return raw;
  return 'auto';
}

function normalizeTarget(raw: string | undefined): MediaTarget {
  return raw === 'tv' ? 'tv' : 'speaker';
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): HomeMcpConfig {
  const stateDir = env.HOME_MCP_STATE_DIR?.trim() || defaultStateDir();
  const configPath = env.HOME_MCP_CONFIG_PATH?.trim() || join(stateDir, 'config.json');
  const keyStorePath = env.LGTV_KEY_STORE_PATH?.trim() || join(stateDir, 'lgtv-key.json');

  const disk = readJsonFile<DiskConfigFile>(configPath) ?? {};
  const cliHttp = argv.includes('--http');
  const transport: TransportMode =
    cliHttp || env.HOME_MCP_TRANSPORT?.trim().toLowerCase() === 'http' ? 'http' : 'stdio';

  const portFromCliIndex = argv.indexOf('--port');
  const portFromCli =
    portFromCliIndex !== -1 ? parseOptionalInt(argv[portFromCliIndex + 1]) : undefined;
  const hostFromCliIndex = argv.indexOf('--host');
  const hostFromCli =
    hostFromCliIndex !== -1 && argv[hostFromCliIndex + 1] ? argv[hostFromCliIndex + 1] : undefined;

  return {
    transport,
    configPath,
    tv: {
      ip: env.LGTV_IP?.trim() || disk.tv?.ip?.trim() || undefined,
      mac: env.LGTV_MAC?.trim() || disk.tv?.mac?.trim() || undefined,
      port: parseOptionalInt(env.LGTV_PORT) ?? disk.tv?.port,
      broadcastAddress:
        env.LGTV_BROADCAST?.trim() || disk.tv?.broadcastAddress?.trim() || '255.255.255.255',
      clientKey: env.LGTV_CLIENT_KEY?.trim() || disk.tv?.clientKey?.trim() || undefined,
      keyStorePath,
      configPath,
      name: env.LGTV_NAME?.trim() || disk.tv?.name?.trim() || 'LG TV',
      envLockedFields: {
        ...(env.LGTV_IP?.trim() ? { ip: true } : {}),
        ...(env.LGTV_MAC?.trim() ? { mac: true } : {}),
        ...(parseOptionalInt(env.LGTV_PORT) !== undefined ? { port: true } : {}),
        ...(env.LGTV_BROADCAST?.trim() ? { broadcastAddress: true } : {}),
        ...(env.LGTV_CLIENT_KEY?.trim() ? { clientKey: true } : {}),
        ...(env.LGTV_NAME?.trim() ? { name: true } : {}),
      },
    },
    music: {
      backend: normalizeBackend(env.MUSIC_BACKEND?.trim() || disk.music?.backend),
      ciderUrl: (env.CIDER_URL?.trim() || disk.music?.ciderUrl?.trim() || 'http://127.0.0.1:10767').replace(
        /\/+$/,
        '',
      ),
      ciderToken: env.CIDER_TOKEN?.trim() || disk.music?.ciderToken?.trim() || undefined,
      defaultTarget: normalizeTarget(env.DEFAULT_MUSIC_TARGET?.trim() || disk.music?.defaultTarget),
      storefront: (env.APPLE_MUSIC_STOREFRONT?.trim() || disk.music?.storefront?.trim() || 'us').toLowerCase(),
    },
    http: {
      host: hostFromCli || env.HOME_MCP_HOST?.trim() || disk.http?.host?.trim() || '127.0.0.1',
      port: portFromCli ?? parseOptionalInt(env.HOME_MCP_PORT) ?? disk.http?.port ?? 3847,
      authToken: env.HOME_MCP_AUTH_TOKEN?.trim() || disk.http?.authToken?.trim() || undefined,
    },
  };
}

export function readDiskTvConfig(configPath: string): {
  mtimeMs: number;
  tv: NonNullable<DiskConfigFile['tv']>;
} | null {
  if (!existsSync(configPath)) return null;
  try {
    const mtimeMs = statSync(configPath).mtimeMs;
    const disk = readJsonFile<DiskConfigFile>(configPath);
    if (!disk?.tv || typeof disk.tv !== 'object') return null;
    return { mtimeMs, tv: disk.tv };
  } catch {
    return null;
  }
}

export function loadPersistedTvKey(keyStorePath: string, tvIp: string): string | undefined {
  const store = readJsonFile<Record<string, string>>(keyStorePath);
  if (!store) return undefined;
  return store[tvIp] || store.default || undefined;
}

export function savePersistedTvKey(keyStorePath: string, tvIp: string, clientKey: string): void {
  mkdirSync(dirname(keyStorePath), { recursive: true });
  const existing = readJsonFile<Record<string, string>>(keyStorePath) ?? {};
  existing[tvIp] = clientKey;
  existing.default = clientKey;
  writeFileSync(keyStorePath, `${JSON.stringify(existing, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}
