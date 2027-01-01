/**
 * Fast inline Places & Live Travel Time reflex tools (`find_places`, `get_travel_time`).
 *
 * Designed for fast everyday voice/chat lookups without ever spawning a cloud task:
 * - Automatically grounds `near` / `origin` using the user's ambient location & exact coords.
 * - Uses Google Places API (New) with SKU-aware Pro vs Enterprise field masks and Google Routes
 *   API (gating `TRAFFIC_AWARE` on live driving requests) when `GOOGLE_MAPS_API_KEY` is configured.
 * - Falls back to Gemini Grounding with Google Maps (`tools: [{ google_maps: {} }]` + `latLng`,
 *   5k free/mo, hyper-local with ratings/hours/Maps URIs), then Exa `/search` `type: "lite"` with
 *   `userLocation`, and finally OpenStreetMap Nominatim + OSRM (free routing).
 * - Caches results across isolates via Cloudflare `caches.default` + in-isolate Map (3m places, 2m travel).
 */

import { buildGoogleMapsUrl, LIVE_INTERACTIONS_API_BASE, type UserLocation } from '@eevee/shared';
import { loadUserLocation } from '../context/ambient.js';
import type { Env } from '../env.js';
import { LIGHT_UTILITY_MODEL } from '../chat/constants.js';
import { runEdgeWebSearch } from '../chat/edge-chat.js';
import {
  GOOGLE_GROUNDING_FREE_MONTHLY_LIMIT,
  getGoogleGroundingMonthlyUsage,
  recordGoogleGroundingUsage,
} from '../chat/search-quota.js';
import { getSecret } from '../secrets.js';
import { extractGeminiUsage, logLlmUsage, type GeminiUsageMetadata } from '../telemetry/llm-usage.js';

const PLACES_CACHE_TTL_MS = 3 * 60_000;
const PLACES_CACHE_TTL_SECONDS = Math.round(PLACES_CACHE_TTL_MS / 1000);
const TRAVEL_CACHE_TTL_MS = 2 * 60_000;
const TRAVEL_CACHE_TTL_SECONDS = Math.round(TRAVEL_CACHE_TTL_MS / 1000);
const MAX_CACHE_ENTRIES = 128;
const EXTERNAL_API_TIMEOUT_MS = 4_500;
const MAPS_GROUNDING_TIMEOUT_MS = 6_500;

const PLACES_PRO_FIELDMASK =
  'places.displayName,places.formattedAddress,places.location,places.googleMapsUri';
const PLACES_ENTERPRISE_FIELDMASK =
  'places.displayName,places.formattedAddress,places.location,places.rating,places.userRatingCount,places.currentOpeningHours.openNow,places.priceLevel,places.googleMapsUri';

const ENTERPRISE_PLACES_QUERY_RE =
  /\b(rating|rated|best|top|review|reviews|cheap|affordable|expensive|price|open|hours|abierto|abierta|horario|precio|barato|mejor|mejores|reseñ|calific)/i;
const CLOSEST_PLACES_QUERY_RE =
  /\b(closest|nearest|near\s+me|walking\s+distance|m[aá]s\s+cercan[oa]|cerca\s+de\s+m[ií])\b/i;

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

function getEdgeCache(hasCustomFetch: boolean): Cache | null {
  if (hasCustomFetch) return null;
  try {
    return (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default ?? null;
  } catch {
    return null;
  }
}

function edgePlacesCacheReq(kind: 'places' | 'travel', key: string): Request {
  return new Request(`https://eevee-places-cache.internal/v1/${kind}?k=${encodeURIComponent(key)}`);
}

async function readEdgeCache(
  cache: Cache | null,
  kind: 'places' | 'travel',
  key: string,
): Promise<Record<string, unknown> | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(edgePlacesCacheReq(kind, key));
    if (!hit) return null;
    const parsed = (await hit.json().catch(() => null)) as Record<string, unknown> | null;
    return parsed && parsed.ok === true ? parsed : null;
  } catch {
    return null;
  }
}

function writeEdgeCache(
  cache: Cache | null,
  kind: 'places' | 'travel',
  key: string,
  value: Record<string, unknown>,
  ttlSeconds: number,
): void {
  if (!cache) return;
  void cache
    .put(
      edgePlacesCacheReq(kind, key),
      new Response(JSON.stringify(value), {
        headers: {
          'content-type': 'application/json',
          'cache-control': `public, max-age=${ttlSeconds}`,
        },
      }),
    )
    .catch(() => {});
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

function invokeFetch(
  fetchImpl: typeof fetch | undefined,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  return fetchImpl && fetchImpl !== globalThis.fetch
    ? fetchImpl(input, init)
    : globalThis.fetch(input, init);
}

interface GeminiMapsGroundingResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string; thought?: boolean }>;
    };
    groundingMetadata?: {
      groundingChunks?: Array<{
        maps?: {
          uri?: string;
          title?: string;
          placeId?: string;
          text?: string;
        };
      }>;
    };
  }>;
  usageMetadata?: GeminiUsageMetadata;
}

async function runGeminiMapsGroundingPlaces(opts: {
  geminiKey: string;
  query: string;
  nearArg: string;
  locationLabel: string;
  location: UserLocation | null;
  openNow: boolean;
  limit: number;
  model?: string;
  db?: D1Database;
  userId?: string;
  fetchImpl?: typeof fetch;
  now: number;
}): Promise<Record<string, unknown> | null> {
  const model = opts.model?.trim() || LIGHT_UTILITY_MODEL;
  const prompt = [
    `List up to ${opts.limit}`,
    opts.openNow ? 'currently open' : '',
    opts.query,
    opts.nearArg ? `near ${opts.nearArg}` : opts.locationLabel ? `near ${opts.locationLabel}` : 'near me',
    'with exact street address, rating, and opening hours. Plain text only, concise.',
  ]
    .filter(Boolean)
    .join(' ');

  const body: Record<string, unknown> = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    tools: [{ google_maps: {} }],
    generationConfig: {
      maxOutputTokens: 768,
      ...(model === LIGHT_UTILITY_MODEL || model.includes('gemini-3') || model.includes('helium')
        ? { thinkingConfig: { thinkingLevel: model === LIGHT_UTILITY_MODEL ? 'minimal' : 'low' } }
        : {}),
    },
  };
  if (!opts.nearArg && hasCoords(opts.location)) {
    body.toolConfig = {
      retrievalConfig: {
        latLng: {
          latitude: opts.location.latitude,
          longitude: opts.location.longitude,
        },
      },
    };
  }

  const startedAt = Date.now();
  try {
    const res = await invokeFetch(
      opts.fetchImpl,
      `${LIVE_INTERACTIONS_API_BASE}/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': opts.geminiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(MAPS_GROUNDING_TIMEOUT_MS),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as GeminiMapsGroundingResponse | null;
    const candidate = data?.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    const summary = parts
      .filter((p) => p.thought !== true && typeof p.text === 'string')
      .map((p) => p.text ?? '')
      .join('')
      .trim();

    const mapsPlaces: Array<{ name: string; mapsUrl?: string; placeId?: string; details?: string }> = [];
    const sources: Array<{ title: string; url: string }> = [];
    const seenUris = new Set<string>();
    for (const chunk of candidate?.groundingMetadata?.groundingChunks ?? []) {
      const m = chunk?.maps;
      if (!m) continue;
      const uri = typeof m.uri === 'string' && /^https?:\/\//i.test(m.uri.trim()) ? m.uri.trim() : undefined;
      const rawTitle = typeof m.title === 'string' ? m.title.replace(/\s*-\s*Google Maps\s*$/i, '').trim() : '';
      if (!rawTitle && !uri) continue;
      const rawPlaceId = typeof m.placeId === 'string' && m.placeId.trim() ? m.placeId.trim() : undefined;
      const mapsUrl =
        uri ??
        buildGoogleMapsUrl({
          query: rawTitle ? (opts.locationLabel ? `${rawTitle}, ${opts.locationLabel}` : rawTitle) : undefined,
          ...(rawPlaceId ? { placeId: rawPlaceId } : {}),
        });
      if (mapsUrl) {
        const key = mapsUrl.toLowerCase();
        if (seenUris.has(key)) continue;
        seenUris.add(key);
        sources.push({ title: rawTitle || 'Google Maps', url: mapsUrl });
      }
      mapsPlaces.push({
        name: rawTitle || 'Place',
        ...(mapsUrl ? { mapsUrl } : {}),
        ...(rawPlaceId ? { placeId: rawPlaceId } : {}),
        ...(typeof m.text === 'string' && m.text.trim() ? { details: m.text.trim().slice(0, 320) } : {}),
      });
      if (mapsPlaces.length >= opts.limit) break;
    }

    if (!summary && mapsPlaces.length === 0) return null;

    if (data?.usageMetadata) {
      logLlmUsage({
        feature: 'reflex_places',
        model,
        usage: extractGeminiUsage(data.usageMetadata, model),
        ...(opts.userId ? { userId: opts.userId } : {}),
        latencyMs: Date.now() - startedAt,
        meta: { provider: 'google_maps_grounding', groundedPlaces: mapsPlaces.length },
      });
    }
    if (opts.db) {
      await recordGoogleGroundingUsage(opts.db, 1, opts.now);
    }

    return {
      ok: true,
      source: 'google_maps_grounding',
      query: opts.query,
      near: opts.locationLabel || null,
      openNowFilter: opts.openNow,
      ...(mapsPlaces.length > 0 ? { count: mapsPlaces.length, places: mapsPlaces } : {}),
      ...(summary ? { summary } : {}),
      ...(sources.length > 0 ? { sources } : {}),
    };
  } catch {
    return null;
  }
}

async function runOsrmTravelEstimate(opts: {
  originLat: number;
  originLon: number;
  originLabel: string;
  destination: string;
  mode: 'driving' | 'walking' | 'bicycling';
  fetchImpl?: typeof fetch;
}): Promise<Record<string, unknown> | null> {
  try {
    const geocodeQ = opts.originLabel ? `${opts.destination}, ${opts.originLabel}` : opts.destination;
    const geoRes = await invokeFetch(
      opts.fetchImpl,
      `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(geocodeQ)}`,
      {
        headers: { accept: 'application/json', 'user-agent': 'EeveeAssistant/1.0' },
        signal: AbortSignal.timeout(2_500),
      },
    );
    if (!geoRes.ok) return null;
    const rows = (await geoRes.json()) as Array<{ lat?: string; lon?: string }>;
    const destLat = Number(rows?.[0]?.lat);
    const destLon = Number(rows?.[0]?.lon);
    if (!Number.isFinite(destLat) || !Number.isFinite(destLon)) return null;

    const profile = opts.mode === 'walking' ? 'foot' : opts.mode === 'bicycling' ? 'bike' : 'driving';
    const routeUrl = `https://router.project-osrm.org/route/v1/${profile}/${opts.originLon},${opts.originLat};${destLon},${destLat}?overview=false`;
    const routeRes = await invokeFetch(opts.fetchImpl, routeUrl, {
      headers: { accept: 'application/json', 'user-agent': 'EeveeAssistant/1.0' },
      signal: AbortSignal.timeout(2_500),
    });
    if (!routeRes.ok) return null;
    const routeData = (await routeRes.json()) as {
      routes?: Array<{ duration?: number; distance?: number }>;
    };
    const route = routeData.routes?.[0];
    if (typeof route?.duration !== 'number' || !Number.isFinite(route.duration)) return null;

    const durationSec = Math.round(route.duration);
    const distanceKm =
      typeof route.distance === 'number' && Number.isFinite(route.distance)
        ? Math.round((route.distance / 1000) * 10) / 10
        : undefined;
    return {
      ok: true,
      source: 'osrm',
      origin: opts.originLabel || 'current location',
      destination: opts.destination,
      mode: opts.mode,
      durationSeconds: durationSec,
      eta: formatEtaMinutes(durationSec),
      ...(distanceKm !== undefined ? { distanceKm } : {}),
      note: 'Estimated without live traffic.',
    };
  } catch {
    return null;
  }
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
  // Default openNow to false so evening/night asks for daytime spots ("best brunch", "museums") are not emptied out.
  const openNow = args.openNow === true;
  const needsEnterpriseFields = openNow || ENTERPRISE_PLACES_QUERY_RE.test(query);
  const isClosestQuery = CLOSEST_PLACES_QUERY_RE.test(query);
  const limit =
    typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(8, Math.round(args.limit)))
      : 4;
  const now = opts.now ?? Date.now();
  const fetchImpl = opts.fetchImpl;
  const edgeCache = getEdgeCache(Boolean(opts.fetchImpl));

  const location =
    opts.location !== undefined
      ? opts.location
      : await loadUserLocation(env.DB, userId).catch(() => null);
  const locationLabel = nearArg || formatLocationLabel(location);

  const cacheKey = [
    query.toLowerCase().replace(/\s+/g, ' '),
    locationLabel.toLowerCase(),
    openNow ? 'open' : 'any',
    needsEnterpriseFields ? 'ent' : 'pro',
    String(limit),
    !nearArg && hasCoords(location) ? `${location.latitude.toFixed(2)},${location.longitude.toFixed(2)}` : '',
  ].join('|');

  const cached = placesCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  const edgeHit = await readEdgeCache(edgeCache, 'places', cacheKey);
  if (edgeHit) {
    setBoundedCache(placesCache, cacheKey, edgeHit, PLACES_CACHE_TTL_MS, now);
    return edgeHit;
  }

  const cacheAndReturnPlaces = (payload: Record<string, unknown>): Record<string, unknown> => {
    setBoundedCache(placesCache, cacheKey, payload, PLACES_CACHE_TTL_MS, now);
    writeEdgeCache(edgeCache, 'places', cacheKey, payload, PLACES_CACHE_TTL_SECONDS);
    return payload;
  };

  const mapsKey = await resolveMapsKey(env, userId);
  if (mapsKey) {
    try {
      const body: Record<string, unknown> = {
        textQuery: nearArg ? `${query} near ${nearArg}` : locationLabel ? `${query} in ${locationLabel}` : query,
        ...(openNow ? { openNow: true } : {}),
        ...(isClosestQuery ? { rankPreference: 'DISTANCE' } : {}),
        maxResultCount: limit,
      };
      if (!nearArg && hasCoords(location)) {
        body.locationBias = {
          circle: {
            center: { latitude: location.latitude, longitude: location.longitude },
            radius: isClosestQuery ? 2_500 : 8_000,
          },
        };
      }

      const res = await invokeFetch(fetchImpl, 'https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': mapsKey,
          'x-goog-fieldmask': needsEnterpriseFields ? PLACES_ENTERPRISE_FIELDMASK : PLACES_PRO_FIELDMASK,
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
        const places = (data.places ?? []).slice(0, limit).map((p) => {
          const name = p.displayName?.text ?? 'Unknown';
          const address = p.formattedAddress ?? '';
          const mapsUrl =
            p.googleMapsUri ||
            buildGoogleMapsUrl({
              query: address ? `${name}, ${address}` : locationLabel ? `${name}, ${locationLabel}` : name,
            });
          return {
            name,
            address,
            ...(typeof p.rating === 'number' ? { rating: p.rating } : {}),
            ...(typeof p.userRatingCount === 'number' ? { reviewCount: p.userRatingCount } : {}),
            ...(typeof p.currentOpeningHours?.openNow === 'boolean' ? { openNow: p.currentOpeningHours.openNow } : {}),
            ...(p.priceLevel ? { priceLevel: p.priceLevel } : {}),
            ...(mapsUrl ? { mapsUrl } : {}),
          };
        });
        return cacheAndReturnPlaces({
          ok: true,
          source: 'google_places',
          query,
          near: locationLabel || null,
          openNowFilter: openNow,
          count: places.length,
          places,
        });
      }
    } catch {
      // Fall through to Gemini Maps grounding fallback.
    }
  }

  const geminiKey = await resolveGeminiKey(env, userId, opts.geminiApiKey);
  const exaApiKey = env.EXA_API_KEY?.trim() || undefined;

  // Prefer Gemini Grounding with Google Maps (exact lat/lng, 5k free/mo, real Maps URIs & hours).
  if (geminiKey) {
    const withinFreeCap =
      !exaApiKey || !env.DB || (await getGoogleGroundingMonthlyUsage(env.DB, now)) < GOOGLE_GROUNDING_FREE_MONTHLY_LIMIT;
    if (withinFreeCap) {
      const mapsGrounded = await runGeminiMapsGroundingPlaces({
        geminiKey,
        query,
        nearArg,
        locationLabel,
        location,
        openNow,
        limit,
        model: opts.model,
        db: env.DB,
        userId,
        fetchImpl,
        now,
      });
      if (mapsGrounded) {
        return cacheAndReturnPlaces(mapsGrounded);
      }
    }
  }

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
      ...(exaApiKey ? { exaApiKey } : {}),
      ...(location ? { location } : {}),
      ...(env.DB ? { db: env.DB } : {}),
      fetchImpl,
      now,
    });
    if (!searchRes.error) {
      return cacheAndReturnPlaces({
        ok: true,
        source: 'grounded_search',
        query,
        near: locationLabel || null,
        openNowFilter: openNow,
        summary: searchRes.summary,
        ...(Array.isArray(searchRes.sources) && searchRes.sources.length > 0 ? { sources: searchRes.sources } : {}),
      });
    }
  }

  // Zero-key OpenStreetMap Nominatim fallback
  try {
    const q = locationLabel ? `${query} ${locationLabel}` : query;
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=${limit}&q=${encodeURIComponent(q)}`;
    const res = await invokeFetch(fetchImpl, url, {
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
      const places = (Array.isArray(rows) ? rows : []).slice(0, limit).map((r) => {
        const name = r.name || r.display_name?.split(',')[0] || query;
        const address = r.display_name ?? '';
        const lat = Number(r.lat);
        const lon = Number(r.lon);
        const mapsUrl = buildGoogleMapsUrl({
          query: address || (locationLabel ? `${name}, ${locationLabel}` : name),
          ...(Number.isFinite(lat) && Number.isFinite(lon) ? { latitude: lat, longitude: lon } : {}),
        });
        return {
          name,
          address,
          ...(r.type ? { category: r.type } : {}),
          ...(mapsUrl ? { mapsUrl } : {}),
        };
      });
      return cacheAndReturnPlaces({
        ok: true,
        source: 'openstreetmap',
        query,
        near: locationLabel || null,
        openNowFilter: false,
        count: places.length,
        places,
        note: 'OpenStreetMap results do not include live open-now status.',
      });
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
  const liveTraffic = mode === 'driving' && args.liveTraffic !== false;
  const originArg = typeof args.origin === 'string' ? args.origin.trim() : '';
  const now = opts.now ?? Date.now();
  const fetchImpl = opts.fetchImpl;
  const edgeCache = getEdgeCache(Boolean(opts.fetchImpl));

  const location =
    opts.location !== undefined
      ? opts.location
      : await loadUserLocation(env.DB, userId).catch(() => null);
  const originLabel = originArg || formatLocationLabel(location);

  const cacheKey = [
    originLabel.toLowerCase(),
    destination.toLowerCase(),
    mode,
    liveTraffic ? 'live' : 'static',
    !originArg && hasCoords(location) ? `${location.latitude.toFixed(2)},${location.longitude.toFixed(2)}` : '',
  ].join('|');

  const cached = travelCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  const edgeHit = await readEdgeCache(edgeCache, 'travel', cacheKey);
  if (edgeHit) {
    setBoundedCache(travelCache, cacheKey, edgeHit, TRAVEL_CACHE_TTL_MS, now);
    return edgeHit;
  }

  const cacheAndReturnTravel = (payload: Record<string, unknown>): Record<string, unknown> => {
    const mapsUrl =
      typeof payload.mapsUrl === 'string' && payload.mapsUrl
        ? payload.mapsUrl
        : buildGoogleMapsUrl({
            destination: originLabel && !destination.includes(',') ? `${destination}, ${originLabel}` : destination,
            ...(originArg ? { origin: originArg } : {}),
            travelMode: mode,
          });
    const enriched = mapsUrl ? { ...payload, mapsUrl } : payload;
    setBoundedCache(travelCache, cacheKey, enriched, TRAVEL_CACHE_TTL_MS, now);
    writeEdgeCache(edgeCache, 'travel', cacheKey, enriched, TRAVEL_CACHE_TTL_SECONDS);
    return enriched;
  };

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
        // Only pay Pro SKU (`TRAFFIC_AWARE`) when live driving traffic is actually requested.
        ...(liveTraffic ? { routingPreference: 'TRAFFIC_AWARE' } : {}),
      };

      const res = await invokeFetch(fetchImpl, 'https://routes.googleapis.com/directions/v2:computeRoutes', {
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
            liveTraffic && staticSec !== null ? Math.max(0, Math.round((durationSec - staticSec) / 60)) : undefined;
          const distanceKm =
            typeof route.distanceMeters === 'number'
              ? Math.round((route.distanceMeters / 1000) * 10) / 10
              : undefined;
          return cacheAndReturnTravel({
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
          });
        }
      }
    } catch {
      // Fall through to OSRM / grounded search fallback.
    }
  }

  // Free OSRM routing for walking, bicycling, or non-live driving when origin coords are known.
  if (!originArg && hasCoords(location) && (mode === 'walking' || mode === 'bicycling' || (mode === 'driving' && !liveTraffic))) {
    const osrm = await runOsrmTravelEstimate({
      originLat: location.latitude,
      originLon: location.longitude,
      originLabel,
      destination,
      mode,
      fetchImpl,
    });
    if (osrm) {
      return cacheAndReturnTravel(osrm);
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
      preferGoogle: true,
      fresh: true,
      ...(exaApiKey ? { exaApiKey } : {}),
      ...(location ? { location } : {}),
      ...(env.DB ? { db: env.DB } : {}),
      fetchImpl,
      now,
    });
    if (!searchRes.error) {
      return cacheAndReturnTravel({
        ok: true,
        source: 'grounded_search',
        origin: originLabel || null,
        destination,
        mode,
        summary: searchRes.summary,
      });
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
