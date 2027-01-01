/**
 * Ambient location & fast edge-cached weather service shared by Voice, Chat, and Proactive checks.
 *
 * - Extracts approximate user location from Cloudflare's `request.cf` with zero latency.
 * - Persists the user's last-known location in `user_settings.settings_json` so
 *   background proactive checks also know the user's city, timezone, and local weather.
 * - Caches Open-Meteo current weather + today's high/low/rain chance for 15 minutes
 *   in Cloudflare's edge Cache API (`caches.default`), keyed by rounded coordinates,
 *   so repeated voice calls & chats answer weather questions with 0ms tool latency.
 */

import {
  formatCurrentTimeContext,
  formatLocationAndWeatherContext,
  type AmbientWeather,
  type UserLocation,
} from '@eevee/shared';
import { parseSettingsJson } from '../settings.js';
import { upsertLocationStakeOnWrite } from '../world/stakes.js';

const OPEN_METEO_BASE = 'https://api.open-meteo.com/v1/forecast';
const WEATHER_CACHE_TTL_SECONDS = 15 * 60; // 15 minutes
const WEATHER_CACHE_TTL_MS = WEATHER_CACHE_TTL_SECONDS * 1000;
const LOCATION_SAVE_THROTTLE_MS = 15 * 60_000; // 15 minutes
const LOCATION_CACHE_TTL_MS = 60_000; // 60 seconds in-isolate hot cache
const MAX_WEATHER_CACHE_ENTRIES = 200;

interface WeatherCacheEntry {
  weather: AmbientWeather;
  expiresAt: number;
}

interface LocationCacheEntry {
  location: UserLocation | null;
  expiresAt: number;
}

const weatherMemoryCache = new Map<string, WeatherCacheEntry>();
const locationMemoryCache = new WeakMap<D1Database, Map<string, LocationCacheEntry>>();

/** Clears in-isolate ambient weather & location caches (primarily for deterministic tests). */
export function clearAmbientCaches(): void {
  weatherMemoryCache.clear();
}

function getDbLocationCache(db: D1Database): Map<string, LocationCacheEntry> {
  let map = locationMemoryCache.get(db);
  if (!map) {
    map = new Map();
    locationMemoryCache.set(db, map);
  }
  return map;
}

function setWeatherMemoryCache(key: string, weather: AmbientWeather, now: number): void {
  if (weatherMemoryCache.size >= MAX_WEATHER_CACHE_ENTRIES) {
    const oldestKey = weatherMemoryCache.keys().next().value;
    if (oldestKey !== undefined) weatherMemoryCache.delete(oldestKey);
  }
  weatherMemoryCache.set(key, {
    weather,
    expiresAt: now + WEATHER_CACHE_TTL_MS,
  });
}

interface CfPropertiesLike {
  city?: unknown;
  region?: unknown;
  regionCode?: unknown;
  country?: unknown;
  timezone?: unknown;
  latitude?: unknown;
  longitude?: unknown;
  postalCode?: unknown;
}

function cleanStr(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() !== '' ? val.trim() : undefined;
}

function cleanCoord(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Extracts approximate city/region/country/timezone/coords from Cloudflare's `request.cf`. */
export function extractLocationFromRequest(request: Request, now = Date.now()): UserLocation | null {
  const cf = (request as Request & { cf?: CfPropertiesLike }).cf;
  if (!cf || typeof cf !== 'object') return null;

  const city = cleanStr(cf.city);
  const region = cleanStr(cf.region) ?? cleanStr(cf.regionCode);
  const country = cleanStr(cf.country);
  const timezone = cleanStr(cf.timezone);
  const postalCode = cleanStr(cf.postalCode);
  const latitude = cleanCoord(cf.latitude);
  const longitude = cleanCoord(cf.longitude);

  if (!city && !region && !country && latitude === undefined) return null;

  return {
    ...(city ? { city } : {}),
    ...(region ? { region } : {}),
    ...(country ? { country } : {}),
    ...(timezone ? { timezone } : {}),
    ...(postalCode ? { postalCode } : {}),
    ...(latitude !== undefined && longitude !== undefined ? { latitude, longitude } : {}),
    updatedAt: now,
  };
}

/** Normalizes a persisted location object from `user_settings.settings_json`. */
export function parseStoredLocation(raw: unknown): UserLocation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const city = cleanStr(obj.city);
  const region = cleanStr(obj.region);
  const country = cleanStr(obj.country);
  const timezone = cleanStr(obj.timezone);
  const postalCode = cleanStr(obj.postalCode);
  const latitude = cleanCoord(obj.latitude);
  const longitude = cleanCoord(obj.longitude);
  const updatedAt = cleanCoord(obj.updatedAt);

  if (!city && !region && !country && latitude === undefined) return null;
  return {
    ...(city ? { city } : {}),
    ...(region ? { region } : {}),
    ...(country ? { country } : {}),
    ...(timezone ? { timezone } : {}),
    ...(postalCode ? { postalCode } : {}),
    ...(latitude !== undefined && longitude !== undefined ? { latitude, longitude } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

/** Loads the user's last-known approximate location from `user_settings.settings_json`. */
export async function loadUserLocation(db: D1Database, userId: string, now = Date.now()): Promise<UserLocation | null> {
  const dbCache = getDbLocationCache(db);
  const cached = dbCache.get(userId);
  if (cached && cached.expiresAt > now) {
    return cached.location;
  }

  const row = await db
    .prepare('select settings_json as settingsJson from user_settings where user_id = ?')
    .bind(userId)
    .first<{ settingsJson: string }>()
    .catch(() => null);
  const parsed = parseSettingsJson(row?.settingsJson);
  const location = parseStoredLocation(parsed.lastLocation);
  dbCache.set(userId, { location, expiresAt: now + LOCATION_CACHE_TTL_MS });
  return location;
}

/**
 * Persists `lastLocation` inside `user_settings.settings_json` without clobbering
 * any existing account settings. Skips writes when the same city was saved within 15 minutes.
 */
export async function saveUserLocation(
  db: D1Database,
  userId: string,
  location: UserLocation,
  now = Date.now(),
): Promise<void> {
  const stampedLocation: UserLocation = { ...location, updatedAt: now };
  getDbLocationCache(db).set(userId, {
    location: stampedLocation,
    expiresAt: now + LOCATION_CACHE_TTL_MS,
  });

  const row = await db
    .prepare('select settings_json as settingsJson from user_settings where user_id = ?')
    .bind(userId)
    .first<{ settingsJson: string }>()
    .catch(() => null);
  const parsed = parseSettingsJson(row?.settingsJson);
  const prev = parseStoredLocation(parsed.lastLocation);

  const movedFar =
    typeof prev?.latitude === 'number' &&
    typeof prev?.longitude === 'number' &&
    typeof location.latitude === 'number' &&
    typeof location.longitude === 'number' &&
    (Math.abs(prev.latitude - location.latitude) >= 0.005 || Math.abs(prev.longitude - location.longitude) >= 0.005);

  if (
    prev &&
    !movedFar &&
    prev.city === location.city &&
    prev.country === location.country &&
    prev.timezone === location.timezone &&
    typeof prev.updatedAt === 'number' &&
    now - prev.updatedAt < LOCATION_SAVE_THROTTLE_MS
  ) {
    return;
  }

  const nextJson = JSON.stringify({
    ...parsed,
    lastLocation: stampedLocation,
  });

  await db
    .prepare(
      'insert into user_settings (user_id, settings_json, updated_at) values (?, ?, ?) ' +
        'on conflict (user_id) do update set settings_json = excluded.settings_json, updated_at = excluded.updated_at',
    )
    .bind(userId, nextJson, now)
    .run();

  // Keep Tier 1 location world stake updated whenever the user's city changes.
  if (location.city && prev?.city !== location.city) {
    await upsertLocationStakeOnWrite(db, userId, location, now).catch(() => {});
  }
}

/** Decodes WMO weather interpretation codes returned by Open-Meteo. */
export function decodeWmoWeatherCode(code: number): string {
  if (code === 0) return 'clear';
  if (code === 1) return 'mostly clear';
  if (code === 2) return 'partly cloudy';
  if (code === 3) return 'overcast';
  if (code === 45 || code === 48) return 'foggy';
  if (code >= 51 && code <= 57) return 'drizzle';
  if (code >= 61 && code <= 65) return 'rain';
  if (code === 66 || code === 67) return 'freezing rain';
  if (code >= 71 && code <= 77) return 'snow';
  if (code >= 80 && code <= 82) return 'rain showers';
  if (code === 85 || code === 86) return 'snow showers';
  if (code === 95) return 'thunderstorm';
  if (code === 96 || code === 99) return 'thunderstorm with hail';
  return 'variable skies';
}

function gridBucket(coord: number): string {
  // 0.05° grid (~5km) maximizes edge cache hit rate while staying hyper-local.
  return (Math.round(coord * 20) / 20).toFixed(2);
}

function getDefaultEdgeCache(): Cache | null {
  try {
    const c = (globalThis as { caches?: { default?: Cache } }).caches?.default;
    return c ?? null;
  } catch {
    return null;
  }
}

/**
 * Fetches current local weather from Open-Meteo with a 15-minute Cloudflare edge cache.
 * When `timeoutMs` is set, returns `null` if the upstream fetch takes longer than the
 * budget (while still populating the cache in the background when `waitUntil` is provided).
 */
export async function fetchFastWeather(
  location: UserLocation | null | undefined,
  opts?: {
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    waitUntil?: (promise: Promise<unknown>) => void;
    now?: number;
  },
): Promise<AmbientWeather | null> {
  if (
    !location ||
    typeof location.latitude !== 'number' ||
    !Number.isFinite(location.latitude) ||
    typeof location.longitude !== 'number' ||
    !Number.isFinite(location.longitude)
  ) {
    return null;
  }

  const latBucket = gridBucket(location.latitude);
  const lonBucket = gridBucket(location.longitude);
  const bucketKey = `${latBucket}/${lonBucket}`;
  const cacheKeyUrl = `https://eevee-ambient-cache.internal/weather/${bucketKey}`;
  const now = opts?.now ?? Date.now();

  const memHit = weatherMemoryCache.get(bucketKey);
  if (memHit && memHit.expiresAt > now && memHit.weather.fetchedAt <= now) {
    return memHit.weather;
  }

  const edgeCache = getDefaultEdgeCache();

  if (edgeCache) {
    try {
      const cached = await edgeCache.match(cacheKeyUrl);
      if (cached) {
        const data = (await cached.json()) as AmbientWeather;
        if (typeof data?.temperatureC === 'number') {
          setWeatherMemoryCache(bucketKey, data, now);
          return data;
        }
      }
    } catch {
      // Cache miss or unavailable; fall through to live fetch.
    }
  }

  const fetchImpl = opts?.fetchImpl ?? fetch;
  const url =
    `${OPEN_METEO_BASE}?latitude=${encodeURIComponent(latBucket)}&longitude=${encodeURIComponent(lonBucket)}` +
    '&current=temperature_2m,apparent_temperature,weather_code' +
    '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
    '&timezone=auto&forecast_days=1';

  const loadPromise: Promise<AmbientWeather | null> = (async () => {
    try {
      const res = await fetchImpl(url, { headers: { accept: 'application/json' } });
      if (!res.ok) return null;
      const body = (await res.json()) as {
        current?: {
          temperature_2m?: unknown;
          apparent_temperature?: unknown;
          weather_code?: unknown;
        };
        daily?: {
          temperature_2m_max?: unknown[];
          temperature_2m_min?: unknown[];
          precipitation_probability_max?: unknown[];
        };
      };

      const temp = cleanCoord(body.current?.temperature_2m);
      if (temp === undefined) return null;
      const feels = cleanCoord(body.current?.apparent_temperature) ?? temp;
      const code = cleanCoord(body.current?.weather_code) ?? -1;
      const highC = cleanCoord(body.daily?.temperature_2m_max?.[0]);
      const lowC = cleanCoord(body.daily?.temperature_2m_min?.[0]);
      const rainChancePct = cleanCoord(body.daily?.precipitation_probability_max?.[0]);

      const weather: AmbientWeather = {
        temperatureC: temp,
        apparentTemperatureC: feels,
        condition: decodeWmoWeatherCode(code),
        ...(highC !== undefined ? { highC } : {}),
        ...(lowC !== undefined ? { lowC } : {}),
        ...(rainChancePct !== undefined ? { rainChancePct } : {}),
        fetchedAt: now,
      };

      setWeatherMemoryCache(bucketKey, weather, now);

      if (edgeCache) {
        try {
          await edgeCache.put(
            cacheKeyUrl,
            new Response(JSON.stringify(weather), {
              headers: {
                'content-type': 'application/json',
                'cache-control': `public, max-age=${WEATHER_CACHE_TTL_SECONDS}`,
              },
            }),
          );
        } catch {
          // Best-effort edge cache write.
        }
      }
      return weather;
    } catch {
      return null;
    }
  })();

  if (opts?.waitUntil) {
    opts.waitUntil(loadPromise);
  }

  if (typeof opts?.timeoutMs === 'number' && opts.timeoutMs > 0) {
    return Promise.race([
      loadPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), opts.timeoutMs)),
    ]);
  }

  return loadPromise;
}

/**
 * Builds the combined time + location + local weather context strings for
 * Voice, Chat, and Proactive sessions.
 */
export function buildAmbientContextStrings(opts: {
  location?: UserLocation | null;
  weather?: AmbientWeather | null;
  timeZone?: string;
  now?: Date;
}): { timeContext: string; ambientContext: string } {
  const effectiveTimeZone = opts.timeZone?.trim() || opts.location?.timezone?.trim() || undefined;
  const timeContext = formatCurrentTimeContext({
    ...(opts.now ? { now: opts.now } : {}),
    ...(effectiveTimeZone ? { timeZone: effectiveTimeZone } : {}),
  });
  const ambientContext = formatLocationAndWeatherContext({
    location: opts.location ?? null,
    weather: opts.weather ?? null,
  });
  return { timeContext, ambientContext };
}
