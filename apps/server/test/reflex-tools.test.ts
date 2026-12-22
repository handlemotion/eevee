import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTimerDuration, parseTimerDurationSeconds } from '@eevee/shared';
import { runUnifiedChatTurn } from '../src/chat/agent.js';
import { evaluateInlineDelegationRedirect, selectAdaptiveThinkingLevel } from '../src/chat/routing.js';
import type { Env } from '../src/env.js';
import { createCloudLiveInteraction } from '../src/live/interactions.js';
import { clearPlacesCaches, executeFindPlaces, executeGetTravelTime } from '../src/reflex/places.js';
import { executeServerTimerTool } from '../src/reflex/timers.js';

function makeReflexStubEnv(opts?: {
  mapsApiKey?: string;
  onTaskCreate?: () => void;
}) {
  const watches: Array<Record<string, unknown>> = [];
  const emptyAll = async () => ({ results: [] });
  const emptyFirst = async () => null;
  const emptyRun = async () => ({ success: true, meta: { changes: 1 } });

  const env = {
    GEMINI_API_KEY: 'test-gemini-key',
    ...(opts?.mapsApiKey ? { GOOGLE_MAPS_API_KEY: opts.mapsApiKey } : {}),
    DB: {
      prepare() {
        return {
          bind() {
            return { all: emptyAll, first: emptyFirst, run: emptyRun };
          },
          all: emptyAll,
          first: emptyFirst,
          run: emptyRun,
        };
      },
      batch: async () => [],
    } as unknown as D1Database,
    TASKS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async () => {
            opts?.onTaskCreate?.();
            return Response.json({ taskId: 'unexpected-task', status: 'queued' }, { status: 202 });
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
    CONFIRMATIONS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ({ fetch: async () => Response.json({ ok: true }) }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
    TEXT_SESSIONS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async (url: string, init?: RequestInit) => {
            if (url.includes('/proactive/context')) {
              return Response.json({ watches, recentAlerts: [] });
            }
            if (init?.method === 'POST' && url.includes('/proactive/watches')) {
              const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
              const record = {
                id: `watch-timer-${watches.length + 1}`,
                kind: body.kind ?? 'timer',
                title: body.title ?? 'Timer',
                details: body.details ?? '',
                dueAt: Date.parse(String(body.dueAtIso)),
              };
              watches.push(record);
              return Response.json({ ok: true, watch: record });
            }
            if (init?.method === 'DELETE' && url.includes('/proactive/watches/')) {
              const id = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
              const idx = watches.findIndex((w) => w.id === id);
              if (idx >= 0) watches.splice(idx, 1);
              return Response.json({ ok: true });
            }
            return Response.json({ watches });
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  } as unknown as Env;

  return { env, watches };
}

test('parseTimerDurationSeconds and formatTimerDuration handle numeric and human durations', () => {
  assert.equal(parseTimerDurationSeconds({ durationMinutes: 10 }), 600);
  assert.equal(parseTimerDurationSeconds({ durationSeconds: 45 }), 45);
  assert.equal(parseTimerDurationSeconds({ duration: '1h 15m' }), 4500);
  assert.equal(parseTimerDurationSeconds({ duration: '2:30' }), 150);
  assert.equal(parseTimerDurationSeconds({ duration: '90s' }), 90);
  assert.equal(parseTimerDurationSeconds({}), null);

  assert.equal(formatTimerDuration(600), '10m');
  assert.equal(formatTimerDuration(4500), '1h 15m');
  assert.equal(formatTimerDuration(95), '1m 35s');
  assert.equal(formatTimerDuration(45), '45s');
});

test('executeServerTimerTool supports full set, list, and cancel lifecycle', async () => {
  const { env } = makeReflexStubEnv();
  const now = 1_800_000_000_000;

  const set1 = await executeServerTimerTool(env, 'u1', 'set_timer', { durationMinutes: 10, label: 'Pasta' }, now);
  assert.equal(set1.ok, true);
  assert.equal(set1.formattedDuration, '10m');

  const set2 = await executeServerTimerTool(env, 'u1', 'set_timer', { durationSeconds: 120, label: 'Tea' }, now);
  assert.equal(set2.ok, true);

  const listed = await executeServerTimerTool(env, 'u1', 'list_timers', {}, now + 30_000);
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 2);
  const timers = listed.timers as Array<{ label: string; remainingSeconds: number }>;
  assert.equal(timers[0]!.label, 'Tea');
  assert.equal(timers[0]!.remainingSeconds, 90);
  assert.equal(timers[1]!.label, 'Pasta');
  assert.equal(timers[1]!.remainingSeconds, 570);

  const cancelPasta = await executeServerTimerTool(env, 'u1', 'cancel_timer', { label: 'pasta' }, now + 30_000);
  assert.equal(cancelPasta.ok, true);
  assert.equal(cancelPasta.remainingCount, 1);

  const cancelAll = await executeServerTimerTool(env, 'u1', 'cancel_timer', { all: true }, now + 30_000);
  assert.equal(cancelAll.ok, true);
  assert.equal(cancelAll.remainingCount, 0);
});

test('executeFindPlaces and executeGetTravelTime use Google Maps APIs when configured and cache responses', async () => {
  clearPlacesCaches();
  const { env } = makeReflexStubEnv({ mapsApiKey: 'test-maps-key' });
  const now = 1_800_000_000_000;
  let fetchCount = 0;

  const mockFetch = (async (url: RequestInfo | URL) => {
    fetchCount += 1;
    const u = String(url);
    if (u.includes('places.googleapis.com')) {
      return Response.json({
        places: [
          {
            displayName: { text: 'Deigo Ramen' },
            formattedAddress: 'Calle de Hamburgo 70, Juárez, CDMX',
            rating: 4.6,
            userRatingCount: 1240,
            currentOpeningHours: { openNow: true },
          },
        ],
      });
    }
    if (u.includes('routes.googleapis.com')) {
      return Response.json({
        routes: [
          {
            duration: '1320s',
            staticDuration: '960s',
            distanceMeters: 6400,
            description: 'Av. Paseo de la Reforma',
          },
        ],
      });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

  const loc = { city: 'Mexico City', region: 'CDMX', country: 'MX', latitude: 19.42, longitude: -99.16 };

  const p1 = await executeFindPlaces(env, 'u1', { query: 'ramen', openNow: true }, { location: loc, fetchImpl: mockFetch, now });
  const p2 = await executeFindPlaces(env, 'u1', { query: 'ramen', openNow: true }, { location: loc, fetchImpl: mockFetch, now: now + 10_000 });
  assert.equal(p1.ok, true);
  assert.equal(p1.source, 'google_places');
  assert.equal((p1.places as Array<{ name: string }>)[0]!.name, 'Deigo Ramen');
  assert.deepEqual(p1, p2);
  assert.equal(fetchCount, 1);

  const t1 = await executeGetTravelTime(env, 'u1', { destination: 'Polanco', mode: 'driving' }, { location: loc, fetchImpl: mockFetch, now });
  const t2 = await executeGetTravelTime(env, 'u1', { destination: 'Polanco', mode: 'driving' }, { location: loc, fetchImpl: mockFetch, now: now + 10_000 });
  assert.equal(t1.ok, true);
  assert.equal(t1.source, 'google_routes');
  assert.equal(t1.eta, '22 min');
  assert.equal(t1.trafficDelayMinutes, 6);
  assert.equal(t1.distanceKm, 6.4);
  assert.deepEqual(t1, t2);
  assert.equal(fetchCount, 2);
});

test('routing fast-paths timers, places/traffic, and media/home controls inline without delegate_task', () => {
  // Adaptive thinking level -> low for reflex prompts
  assert.equal(selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: 'how long to Polanco right now?' }]), 'low');
  assert.equal(selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: 'ramen open near me' }]), 'low');
  assert.equal(selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: 'dim the living room lights' }]), 'low');
  assert.equal(selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: 'cancel my pasta timer' }]), 'low');

  const tools = [
    'web_search',
    'set_timer',
    'list_timers',
    'cancel_timer',
    'find_places',
    'get_travel_time',
    'media_control',
    'home_control',
    'tv_control',
    'schedule_check_in',
  ];

  const timerRedirect = evaluateInlineDelegationRedirect({
    task: 'Set a 10 minute timer for pasta',
    availableToolNames: tools,
  });
  assert.equal(timerRedirect.shouldRedirectInline, true);
  assert.equal(timerRedirect.category, 'timer_reminder');
  assert.ok(timerRedirect.suggestedTools.includes('set_timer'));

  const trafficRedirect = evaluateInlineDelegationRedirect({
    task: 'How long to Polanco right now with traffic?',
    availableToolNames: tools,
  });
  assert.equal(trafficRedirect.shouldRedirectInline, true);
  assert.equal(trafficRedirect.category, 'places_traffic');
  assert.ok(trafficRedirect.suggestedTools.includes('get_travel_time'));

  const placesRedirect = evaluateInlineDelegationRedirect({
    task: 'Find ramen open near me',
    availableToolNames: tools,
  });
  assert.equal(placesRedirect.shouldRedirectInline, true);
  assert.equal(placesRedirect.category, 'places_traffic');
  assert.ok(placesRedirect.suggestedTools.includes('find_places'));

  const mediaRedirect = evaluateInlineDelegationRedirect({
    task: 'Pause Spotify and turn down the volume',
    availableToolNames: tools,
  });
  assert.equal(mediaRedirect.shouldRedirectInline, true);
  assert.equal(mediaRedirect.category, 'home_media');
  assert.ok(mediaRedirect.suggestedTools.includes('media_control'));

  const lightsRedirect = evaluateInlineDelegationRedirect({
    task: 'Turn off the living room lights',
    availableToolNames: tools,
  });
  assert.equal(lightsRedirect.shouldRedirectInline, true);
  assert.equal(lightsRedirect.category, 'home_media');
  assert.ok(lightsRedirect.suggestedTools.includes('home_control'));
});

test('Live voice and unified chat register and execute reflex tools inline with zero cloud tasks', async () => {
  clearPlacesCaches();
  let taskStarts = 0;
  const { env } = makeReflexStubEnv({
    mapsApiKey: 'test-maps-key',
    onTaskCreate: () => {
      taskStarts += 1;
    },
  });

  // 1. Live voice registers timer & places tools
  let createdTools: Array<{ name?: string }> = [];
  const mockLiveFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/interactions')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { tools?: Array<{ name?: string }> };
      createdTools = body.tools ?? [];
      return Response.json({ id: 'int-reflex-1' });
    }
    return Response.json({ auth_token: 'tok-reflex', expires_at: new Date(Date.now() + 600_000).toISOString() });
  }) as unknown as typeof fetch;

  await createCloudLiveInteraction(env, 'user-reflex', {
    location: null,
    fetchImpl: mockLiveFetch,
  });

  const liveToolNames = createdTools.map((t) => t.name).filter(Boolean);
  assert.ok(liveToolNames.includes('set_timer'));
  assert.ok(liveToolNames.includes('list_timers'));
  assert.ok(liveToolNames.includes('cancel_timer'));
  assert.ok(liveToolNames.includes('find_places'));
  assert.ok(liveToolNames.includes('get_travel_time'));

  // 2. Unified chat executes get_travel_time inline when user asks "how long to Polanco right now?"
  let geminiRound = 0;
  const mockChatFetch = (async (url: RequestInfo | URL) => {
    const u = String(url);
    if (u.includes('routes.googleapis.com')) {
      return Response.json({
        routes: [{ duration: '1080s', staticDuration: '900s', distanceMeters: 5200, description: 'Reforma' }],
      });
    }
    geminiRound += 1;
    if (geminiRound === 1) {
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ functionCall: { name: 'get_travel_time', args: { destination: 'Polanco', mode: 'driving' } } }],
            },
          },
        ],
      });
    }
    return Response.json({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: 'About 18 minutes driving via Reforma (3 min traffic delay).' }],
          },
        },
      ],
    });
  }) as unknown as typeof fetch;

  const chatRes = await runUnifiedChatTurn({
    env,
    userId: 'user-reflex',
    apiKey: 'test-key',
    messages: [{ role: 'user', text: 'how long to Polanco right now?' }],
    mode: 'auto',
    location: { city: 'Mexico City', region: 'CDMX', country: 'MX', latitude: 19.42, longitude: -99.16 },
    fetchImpl: mockChatFetch,
  });

  assert.equal(chatRes.ok, true);
  assert.equal(chatRes.thinkingLevel, 'low');
  assert.equal(taskStarts, 0);
  assert.equal(chatRes.startedTasks.length, 0);
  assert.match(chatRes.reply, /18 minutes/i);
});
