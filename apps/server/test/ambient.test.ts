import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAmbientContextStrings,
  decodeWmoWeatherCode,
  extractLocationFromRequest,
  fetchFastWeather,
} from '../src/context/ambient.js';

test('extractLocationFromRequest reads Cloudflare request.cf location fields', () => {
  const req = new Request('https://eevee.work/v1/live/interactions') as Request & {
    cf?: Record<string, unknown>;
  };
  req.cf = {
    city: 'Mexico City',
    region: 'Mexico City',
    country: 'MX',
    timezone: 'America/Mexico_City',
    latitude: '19.4326',
    longitude: '-99.1332',
    postalCode: '06700',
  };

  const loc = extractLocationFromRequest(req, 1_750_000_000_000);
  assert.deepEqual(loc, {
    city: 'Mexico City',
    region: 'Mexico City',
    country: 'MX',
    timezone: 'America/Mexico_City',
    postalCode: '06700',
    latitude: 19.4326,
    longitude: -99.1332,
    updatedAt: 1_750_000_000_000,
  });

  const plainReq = new Request('https://eevee.work/health');
  assert.equal(extractLocationFromRequest(plainReq), null);
});

test('fetchFastWeather decodes Open-Meteo weather and formats ambient context strings', async () => {
  assert.equal(decodeWmoWeatherCode(0), 'clear');
  assert.equal(decodeWmoWeatherCode(2), 'partly cloudy');
  assert.equal(decodeWmoWeatherCode(61), 'rain');
  assert.equal(decodeWmoWeatherCode(95), 'thunderstorm');

  const fakeFetch = (async () =>
    new Response(
      JSON.stringify({
        current: {
          temperature_2m: 21.4,
          apparent_temperature: 20.1,
          weather_code: 2,
        },
        daily: {
          temperature_2m_max: [24.2],
          temperature_2m_min: [11.3],
          precipitation_probability_max: [15],
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch;

  const loc = {
    city: 'Mexico City',
    region: 'CDMX',
    country: 'MX',
    timezone: 'America/Mexico_City',
    latitude: 19.43,
    longitude: -99.13,
  };

  const weather = await fetchFastWeather(loc, { fetchImpl: fakeFetch, now: 1_750_000_000_000 });
  assert.deepEqual(weather, {
    temperatureC: 21.4,
    apparentTemperatureC: 20.1,
    condition: 'partly cloudy',
    highC: 24.2,
    lowC: 11.3,
    rainChancePct: 15,
    fetchedAt: 1_750_000_000_000,
  });

  const { timeContext, ambientContext } = buildAmbientContextStrings({
    location: loc,
    weather,
    now: new Date('2026-12-20T00:30:00Z'),
  });
  assert.match(timeContext, /Current local time:/);
  assert.match(timeContext, /America\/Mexico_City/);
  assert.match(ambientContext, /Approximate user location: Mexico City, CDMX, MX/);
  assert.match(ambientContext, /Current local weather: 21°C \(71°F\), feels like 20°C \(68°F\), partly cloudy, high 24°C \/ low 11°C, 15% rain chance/);
});

test('saveUserLocation updates immediately when GPS coordinates shift within the same city', async () => {
  const { saveUserLocation } = await import('../src/context/ambient.js');
  let storedJson: string | null = null;
  let writes = 0;
  const db = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        first: async () => (storedJson ? { settingsJson: storedJson } : null),
        run: async () => {
          if (sql.includes('insert into user_settings')) {
            storedJson = String(args[1]);
            writes += 1;
          }
          return { success: true };
        },
      }),
    }),
  } as unknown as D1Database;

  const base = { city: 'Mexico City', country: 'MX', timezone: 'America/Mexico_City', latitude: 19.419, longitude: -99.162 };
  await saveUserLocation(db, 'u-gps', base, 1_800_000_000_000);
  // Same spot 2 minutes later: throttled.
  await saveUserLocation(db, 'u-gps', { ...base, latitude: 19.4192, longitude: -99.1621 }, 1_800_000_120_000);
  assert.equal(writes, 1);
  // Moved ~2km across town 2 minutes later: saved immediately despite same city.
  await saveUserLocation(db, 'u-gps', { ...base, latitude: 19.436, longitude: -99.195 }, 1_800_000_180_000);
  assert.equal(writes, 2);
});
