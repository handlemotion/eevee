/**
 * Fast inline Places & Live Travel Time reflex tools (`find_places`, `get_travel_time`).
 *
 * Designed for <1s everyday voice/chat lookups without ever spawning a cloud task:
 * - Automatically grounds `near` / `origin` using the user's ambient location.
 * - Uses Google Places API (New) and Google Routes API (TRAFFIC_AWARE) when
 *   `GOOGLE_MAPS_API_KEY` is configured (~150-350ms).
 * - Falls back seamlessly to fast low-thinking Gemini grounded search when a
 *   Gemini API key is available, or OpenStreetMap Nominatim + OSRM otherwise.
 * - Caches results in-isolate (3m for places, 2m for live travel time) so
 *   immediate follow-ups return in 0ms.
 */

import type { UserLocation } from '@eevee/shared';
import { loadUserLocation } from '../context/ambient.js';
import type { Env } from '../env.js';
import { runEdgeWebSearch } from '../chat/edge-chat.js';
import { getSecret } from '../secrets.js';

const PLACES_CACHE_TTL_MS = 3 * 60_000;
const TRAVEL_CACHE_TTL_MS = 2 * 60_000;
const MAX_CACHE_ENTRIES = 128;
const EXTERNAL_API_TIMEOUT_MS = 4_500;

interface CacheEntry {
  value: Record<string, unknown>;
  expiresAt: number;
}

const placesCache = new Map<string, CacheEntry>();
const travelCache = new Map<string, CacheEntry>();

export function clearPlacesCaches(): void {
  placesCache.clear();
  travelCache.clear();
}

function setBoundedCache(map: Map<string, CacheEntry>, key: string, value: Record<string, unknown>, ttlMs: number, now: number): void {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { value, expiresAt: now + ttlMs });
}

function formatLocationLabel(loc: UserLocation | null | undefined): string {
  if (!loc) return '';
  return [loc.city, loc.region, loc.country]
    .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    .join(', ');
}

function hasCoords(loc: UserLocation | null | undefined): loc is UserLocation & { latitude: number; longitude: number } {
  return Boolean(
    loc &&
      typeof loc.latitude === 'number' &&
      Number.isFinite(loc.latitude) &&
      typeof loc.longitude === 'number' &&
      Number.isFinite(loc.longitude),
  );
}

function parseGoogleDurationSeconds(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const match = /^(\d+(?:\.\d+)?)s$/i.exec(raw.trim());
  if (!match) return null;
  const secs = Number(match[1]);
  return Number.isFinite(secs) ? Math.round(secs) : null;
}

function formatEtaMinutes(seconds: number): string {
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h} hr ${m} min` : `${h} hr`;
}

export interface PlacesToolExecOptions {
  location?: UserLocation | null;
  geminiApiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  now?: number;
}

async function resolveMapsKey(env: Env, userId: string): Promise<string> {
  const userKey = await getSecret(env, userId, 'GOOGLE_MAPS_API_KEY').catch(() => undefined);
  return (userKey?.trim() || env.GOOGLE_MAPS_API_KEY?.trim() || '');
}

async function resolveGeminiKey(env: Env, userId: string, provided?: string): Promise<string> {
  if (provided?.trim()) return provided.trim();
  const hosted = env.GEMINI_API_KEY?.trim() || '';
  if (hosted) return hosted;
  const { isUserInLegacyGrace } = await import('../billing/store.js');
  if (env.DB && (await isUserInLegacyGrace(env.DB, userId).catch(() => false))) {
    const userKey = await getSecret(env, userId, 'GEMINI_API_KEY').catch(() => undefined);
    if (userKey?.trim()) return userKey.trim();
  }
  return '';
}

export async function executeFindPlaces(
  env: Env,
  userId: string,
  args: Record<string, unknown>,
  opts: PlacesToolExecOptions = {},
): Promise<Record<string, unknown>> {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) return { error: 'query is required' };

  const nearArg = typeof args.near === 'string' ? args.near.trim() : '';
  const openNow = args.openNow !== false;
  const limit =
    typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(8, Math.round(args.limit)))
      : 4;
  const now = opts.now ?? Date.now();
  const fetchImpl = opts.fetchImpl ?? fetch;

  const location =
    opts.location !== undefined
      ? opts.location
      : await loadUserLocation(env.DB, userId).catch(() => null);
  const locationLabel = nearArg || formatLocationLabel(location);

  const cacheKey = [
    query.toLowerCase().replace(/\s+/g, ' '),
    locationLabel.toLowerCase(),
    openNow ? 'open' : 'any',
    String(limit),
    !nearArg && hasCoords(location) ? `${location.latitude.toFixed(2)},${location.longitude.toFixed(2)}` : '',
  ].join('|');

  const cached = placesCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const mapsKey = await resolveMapsKey(env, userId);
  if (mapsKey) {
    try {
      const body: Record<string, unknown> = {
        textQuery: nearArg ? `${query} near ${nearArg}` : locationLabel ? `${query} in ${locationLabel}` : query,
        openNow,
        maxResultCount: limit,
      };
      if (!nearArg && hasCoords(location)) {
        body.locationBias = {
          circle: {
            center: { latitude: location.latitude, longitude: location.longitude },
            radius: 8_000,
          },
        };
      }

      const res = await fetchImpl('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': mapsKey,
          'x-goog-fieldmask':
            'places.displayName,places.formattedAddress,places.rating,places.userRatingCount,places.currentOpeningHours.openNow,places.priceLevel,places.googleMapsUri',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(EXTERNAL_API_TIMEOUT_MS),
      });

      if (res.ok) {
        const data = (await res.json()) as {
          places?: Array<{
            displayName?: { text?: string };
            formattedAddress?: string;
            rating?: number;
            userRatingCount?: number;
            currentOpeningHours?: { openNow?: boolean };
            priceLevel?: string;
            googleMapsUri?: string;
          }>;
        };
        const places = (data.places ?? []).slice(0, limit).map((p) => ({
          name: p.displayName?.text ?? 'Unknown',
          address: p.formattedAddress ?? '',
          ...(typeof p.rating === 'number' ? { rating: p.rating } : {}),
          ...(typeof p.userRatingCount === 'number' ? { reviewCount: p.userRatingCount } : {}),
          ...(typeof p.currentOpeningHours?.openNow === 'boolean' ? { openNow: p.currentOpeningHours.openNow } : {}),
          ...(p.priceLevel ? { priceLevel: p.priceLevel } : {}),
          ...(p.googleMapsUri ? { mapsUrl: p.googleMapsUri } : {}),
        }));
        const payload: Record<string, unknown> = {
          ok: true,
          source: 'google_places',
          query,
          near: locationLabel || null,
          openNowFilter: openNow,
          count: places.length,
          places,
        };
        setBoundedCache(placesCache, cacheKey, payload, PLACES_CACHE_TTL_MS, now);
        return payload;
      }
    } catch {
      // Fall through to grounded search fallback.
    }
  }

  const geminiKey = await resolveGeminiKey(env, userId, opts.geminiApiKey);
  const exaApiKey = env.EXA_API_KEY?.trim() || undefined;
  if (geminiKey || exaApiKey) {
    const searchQuery = [
      `Top ${limit}`,
      openNow ? 'currently open' : '',
      query,
      locationLabel ? `near ${locationLabel}` : 'nearby',
      '(names, neighborhood or street, rating, and current hours)',
    ]
      .filter(Boolean)
      .join(' ');
    const searchRes = await runEdgeWebSearch(geminiKey ?? '', searchQuery, {
      model: opts.model,
      thinkingLevel: 'low',
      ...(exaApiKey ? { exaApiKey } : {}),
      ...(env.DB ? { db: env.DB } : {}),
      fetchImpl,
      now,
    });
    if (!searchRes.error) {
      const payload: Record<string, unknown> = {
        ok: true,
        source: 'grounded_search',
        query,
        near: locationLabel || null,
        openNowFilter: openNow,
        summary: searchRes.summary,
      };
      setBoundedCache(placesCache, cacheKey, payload, PLACES_CACHE_TTL_MS, now);
      return payload;
    }
  }

  // Zero-key OpenStreetMap Nominatim fallback
  try {
    const q = locationLabel ? `${query} ${locationLabel}` : query;
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=${limit}&q=${encodeURIComponent(q)}`;
    const res = await fetchImpl(url, {
      headers: { accept: 'application/json', 'user-agent': 'EeveeAssistant/1.0' },
      signal: AbortSignal.timeout(EXTERNAL_API_TIMEOUT_MS),
    });
    if (res.ok) {
      const rows = (await res.json()) as Array<{
        name?: string;
        display_name?: string;
        lat?: string;
        lon?: string;
        type?: string;
      }>;
      const places = (Array.isArray(rows) ? rows : []).slice(0, limit).map((r) => ({
        name: r.name || r.display_name?.split(',')[0] || query,
        address: r.display_name ?? '',
        ...(r.type ? { category: r.type } : {}),
      }));
      const payload: Record<string, unknown> = {
        ok: true,
        source: 'openstreetmap',
        query,
        near: locationLabel || null,
        openNowFilter: false,
        count: places.length,
        places,
        note: 'OpenStreetMap results do not include live open-now status.',
      };
      setBoundedCache(placesCache, cacheKey, payload, PLACES_CACHE_TTL_MS, now);
      return payload;
    }
  } catch {
    // Fall through to error.
  }

  return { error: 'Could not look up nearby places right now.' };
}

export async function executeGetTravelTime(
  env: Env,
  userId: string,
  args: Record<string, unknown>,
  opts: PlacesToolExecOptions = {},
): Promise<Record<string, unknown>> {
  const destination = typeof args.destination === 'string' ? args.destination.trim() : '';
  if (!destination) return { error: 'destination is required' };

  const rawMode = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : 'driving';
  const mode: 'driving' | 'walking' | 'transit' | 'bicycling' =
    rawMode === 'walking' || rawMode === 'transit' || rawMode === 'bicycling' ? rawMode : 'driving';
  const originArg = typeof args.origin === 'string' ? args.origin.trim() : '';
  const now = opts.now ?? Date.now();
  const fetchImpl = opts.fetchImpl ?? fetch;

  const location =
    opts.location !== undefined
      ? opts.location
      : await loadUserLocation(env.DB, userId).catch(() => null);
  const originLabel = originArg || formatLocationLabel(location);

  const cacheKey = [
    originLabel.toLowerCase(),
    destination.toLowerCase(),
    mode,
    !originArg && hasCoords(location) ? `${location.latitude.toFixed(2)},${location.longitude.toFixed(2)}` : '',
  ].join('|');

  const cached = travelCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const mapsKey = await resolveMapsKey(env, userId);
  if (mapsKey && (originArg || hasCoords(location) || originLabel)) {
    try {
      const travelModeMap = {
        driving: 'DRIVE',
        walking: 'WALK',
        transit: 'TRANSIT',
        bicycling: 'BICYCLE',
      } as const;
      const originPayload =
        !originArg && hasCoords(location)
          ? { location: { latLng: { latitude: location.latitude, longitude: location.longitude } } }
          : { address: originLabel };
      const body: Record<string, unknown> = {
        origin: originPayload,
        destination: { address: destination },
        travelMode: travelModeMap[mode],
        ...(mode === 'driving' ? { routingPreference: 'TRAFFIC_AWARE' } : {}),
      };

      const res = await fetchImpl('https://routes.googleapis.com/directions/v2:computeRoutes', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': mapsKey,
          'x-goog-fieldmask': 'routes.duration,routes.staticDuration,routes.distanceMeters,routes.description',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(EXTERNAL_API_TIMEOUT_MS),
      });

      if (res.ok) {
        const data = (await res.json()) as {
          routes?: Array<{
            duration?: string;
            staticDuration?: string;
            distanceMeters?: number;
            description?: string;
          }>;
        };
        const route = data.routes?.[0];
        const durationSec = parseGoogleDurationSeconds(route?.duration);
        if (route && durationSec !== null) {
          const staticSec = parseGoogleDurationSeconds(route.staticDuration);
          const delayMin =
            staticSec !== null ? Math.max(0, Math.round((durationSec - staticSec) / 60)) : undefined;
          const distanceKm =
            typeof route.distanceMeters === 'number'
              ? Math.round((route.distanceMeters / 1000) * 10) / 10
              : undefined;
          const payload: Record<string, unknown> = {
            ok: true,
            source: 'google_routes',
            origin: originLabel || 'current location',
            destination,
            mode,
            durationSeconds: durationSec,
            eta: formatEtaMinutes(durationSec),
            ...(distanceKm !== undefined ? { distanceKm } : {}),
            ...(delayMin !== undefined ? { trafficDelayMinutes: delayMin } : {}),
            ...(route.description ? { routeSummary: route.description } : {}),
          };
          setBoundedCache(travelCache, cacheKey, payload, TRAVEL_CACHE_TTL_MS, now);
          return payload;
        }
      }
    } catch {
      // Fall through to grounded search fallback.
    }
  }

  const geminiKey = await resolveGeminiKey(env, userId, opts.geminiApiKey);
  const exaApiKey = env.EXA_API_KEY?.trim() || undefined;
  if (geminiKey || exaApiKey) {
    const searchQuery = [
      `Current live ${mode} travel time and traffic`,
      originLabel ? `from ${originLabel}` : '',
      `to ${destination} right now (ETA in minutes, distance, and traffic conditions)`,
    ]
      .filter(Boolean)
      .join(' ');
    const searchRes = await runEdgeWebSearch(geminiKey ?? '', searchQuery, {
      model: opts.model,
      thinkingLevel: 'low',
      ...(exaApiKey ? { exaApiKey } : {}),
      ...(env.DB ? { db: env.DB } : {}),
      fetchImpl,
      now,
    });
    if (!searchRes.error) {
      const payload: Record<string, unknown> = {
        ok: true,
        source: 'grounded_search',
        origin: originLabel || null,
        destination,
        mode,
        summary: searchRes.summary,
      };
      setBoundedCache(travelCache, cacheKey, payload, TRAVEL_CACHE_TTL_MS, now);
      return payload;
    }
  }

  return { error: 'Could not estimate travel time right now.' };
}

export async function executePlacesTool(
  env: Env,
  userId: string,
  name: string,
  args: Record<string, unknown>,
  opts: PlacesToolExecOptions = {},
): Promise<Record<string, unknown>> {
  if (name === 'find_places') {
    return executeFindPlaces(env, userId, args, opts);
  }
  if (name === 'get_travel_time') {
    return executeGetTravelTime(env, userId, args, opts);
  }
  return { error: `Unknown places tool: ${name}` };
}
