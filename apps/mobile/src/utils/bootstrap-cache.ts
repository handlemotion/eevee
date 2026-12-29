import { File, Paths } from 'expo-file-system';
import type { Bootstrap, SettingsOverview } from '@/api/types';
import { compactBootstrapForCache, fingerprintToken } from './bootstrap-cache-pure';

export { compactBootstrapForCache, fingerprintToken };

const BOOTSTRAP_CACHE_FILE = 'eevee-bootstrap-cache-v1.json';
const SETTINGS_CACHE_FILE = 'eevee-settings-cache-v1.json';
/** Ignore caches older than 14 days so very stale installs do a clean load. */
const MAX_CACHE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

interface CacheEnvelope<T> {
  version: 1;
  tokenHash: string;
  savedAt: number;
  data: T;
}

function cacheFile(name: string): File {
  return new File(Paths.cache, name);
}

function readCache<T>(name: string, token: string | null): T | null {
  if (!token) return null;
  try {
    const file = cacheFile(name);
    if (!file.exists) return null;
    const raw = file.textSync();
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw) as Partial<CacheEnvelope<T>>;
    if (parsed.version !== 1 || parsed.tokenHash !== fingerprintToken(token) || !parsed.data) return null;
    if (typeof parsed.savedAt !== 'number' || Date.now() - parsed.savedAt > MAX_CACHE_AGE_MS) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

function writeCache<T>(name: string, token: string | null, data: T): void {
  if (!token) return;
  try {
    const envelope: CacheEnvelope<T> = {
      version: 1,
      tokenHash: fingerprintToken(token),
      savedAt: Date.now(),
      data,
    };
    cacheFile(name).writeSync(JSON.stringify(envelope));
  } catch {
    // Ignore transient disk write errors; memory state remains authoritative.
  }
}

function removeCache(name: string): void {
  try {
    const file = cacheFile(name);
    if (file.exists) file.delete();
  } catch {
    // Ignore cleanup errors.
  }
}

export function loadBootstrapCache(token: string | null): Bootstrap | null {
  const cached = readCache<Bootstrap>(BOOTSTRAP_CACHE_FILE, token);
  if (!cached || !cached.user?.id || !Array.isArray(cached.messages)) return null;
  return cached;
}

export function saveBootstrapCache(token: string | null, boot: Bootstrap): void {
  writeCache(BOOTSTRAP_CACHE_FILE, token, compactBootstrapForCache(boot));
}

export function loadSettingsCache(token: string | null): SettingsOverview | null {
  const cached = readCache<SettingsOverview>(SETTINGS_CACHE_FILE, token);
  if (!cached || !cached.settings) return null;
  return cached;
}

export function saveSettingsCache(token: string | null, overview: SettingsOverview): void {
  writeCache(SETTINGS_CACHE_FILE, token, overview);
}

/** Wipes cached account snapshots immediately on sign-out or 401 so another account never sees stale data. */
export function clearMobileCaches(): void {
  removeCache(BOOTSTRAP_CACHE_FILE);
  removeCache(SETTINGS_CACHE_FILE);
}
