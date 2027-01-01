import assert from 'node:assert/strict';
import test from 'node:test';
import type { CloudMcpDiscoveredTool } from '../src/mcp/types.js';
import {
  computeNextCheckDelayMs,
  detectAmbientPulseWindow,
  isDuplicateCandidate,
  isDuplicateDeliveryText,
  isWithinQuietHours,
  normalizeProactiveSettings,
  runProactiveCheck,
  type ConnectedMcpSource,
} from '../src/proactive/engine.js';
import { GeminiProactiveAdapter } from '../src/proactive/model.js';
import {
  buildTemplateContext,
  extractSourceDeltas,
  isReadOnlyCandidate,
  substituteTemplateArgs,
} from '../src/proactive/mcp-generic.js';
import {
  buildWatchRecordFromInput,
  formatActiveWatchesContext,
  formatRecentProactiveContext,
  PROACTIVE_LIVE_TOOLS,
} from '../src/proactive/tools.js';
import { createCloudLiveInteraction } from '../src/live/interactions.js';
import type { Env } from '../src/env.js';
import {
  DEFAULT_PROACTIVE_SETTINGS,
  type ProactiveAlertRecord,
  type ProactiveAlertStatus,
  type ProactiveModelAdapter,
  type ProactiveSourceCursor,
  type ProactiveSourcePlan,
  type ProactiveStorage,
  type ProactiveWatchRecord,
} from '../src/proactive/types.js';

function makeInMemoryStorage(): ProactiveStorage {
  const plans = new Map<string, ProactiveSourcePlan>();
  const cursors = new Map<string, ProactiveSourceCursor>();
  const seen = new Map<string, Set<string>>();
  const watches = new Map<string, ProactiveWatchRecord>();
  const alerts = new Map<string, ProactiveAlertRecord>();

  return {
    getSourcePlan: (id) => plans.get(id) ?? null,
    saveSourcePlan: (plan) => void plans.set(plan.connectionId, plan),
    listSourcePlans: () => [...plans.values()],
    getCursor: (key) => cursors.get(key) ?? null,
    saveCursor: (cursor) => void cursors.set(cursor.sourceKey, cursor),
    hasSeenItem: (key, fp) => seen.get(key)?.has(fp) ?? false,
    markItemsSeen: (key, fps) => {
      const bucket = seen.get(key) ?? new Set<string>();
      for (const fp of fps) bucket.add(fp);
      seen.set(key, bucket);
    },
    listActiveWatches: (now) =>
      [...watches.values()].filter(
        (w) =>
          w.state === 'active' &&
          (!w.expiresAt || (w.notifyOnExpiry ? w.expiresAt >= now - 24 * 60 * 60_000 : w.expiresAt >= now)) &&
          (w.repeatEveryHours || w.repeatEveryMinutes ? true : w.dueAt >= now - 24 * 60 * 60_000),
      ),
    upsertWatch: (watch) => void watches.set(watch.id, watch),
    deleteWatch: (id) => watches.delete(id),
    markWatchState: (id, state, now) => {
      const existing = watches.get(id);
      if (existing) watches.set(id, { ...existing, state, updatedAt: now });
    },
    listRecentAlerts: (sinceMs, limit = 20) =>
      [...alerts.values()]
        .filter((a) => a.sentAt >= sinceMs)
        .sort((a, b) => b.sentAt - a.sentAt)
        .slice(0, limit),
    findAlertByFingerprint: (fp) => [...alerts.values()].find((a) => a.fingerprint === fp) ?? null,
    saveAlert: (alert) => void alerts.set(alert.id, alert),
    updateAlertStatus: (id, status: ProactiveAlertStatus) => {
      const existing = alerts.get(id);
      if (!existing) return false;
      alerts.set(id, { ...existing, status });
      return true;
    },
    countSentAlertsSince: (sinceMs, excludeCritical = false) =>
      [...alerts.values()].filter(
        (a) =>
          a.sentAt >= sinceMs &&
          a.status !== 'resolved' &&
          (!excludeCritical || a.urgency !== 'critical'),
      ).length,
  };
}

function tool(overrides: Partial<CloudMcpDiscoveredTool> & { name: string }): CloudMcpDiscoveredTool {
  return {
    qualifiedName: overrides.qualifiedName ?? `mcp_srv_${overrides.name}`,
    description: overrides.description ?? overrides.name,
    inputSchema: overrides.inputSchema ?? { type: 'object', properties: {} },
    readOnlyHint: overrides.readOnlyHint ?? false,
    destructiveHint: overrides.destructiveHint ?? false,
    enabled: overrides.enabled ?? true,
    name: overrides.name,
  };
}

test('isReadOnlyCandidate allows safe read tools and blocks mutating or destructive tools', () => {
  assert.equal(isReadOnlyCandidate(tool({ name: 'list_messages', readOnlyHint: true })), true);
  assert.equal(isReadOnlyCandidate(tool({ name: 'search_issues' })), true);
  assert.equal(isReadOnlyCandidate(tool({ name: 'send_email' })), false);
  assert.equal(isReadOnlyCandidate(tool({ name: 'delete_event', readOnlyHint: true, destructiveHint: true })), false);
  assert.equal(isReadOnlyCandidate(tool({ name: 'create_ticket' })), false);
  assert.equal(isReadOnlyCandidate(tool({ name: 'get_status', enabled: false })), false);
});

test('substituteTemplateArgs fills dynamic date and timestamp placeholders', () => {
  const nowMs = Date.parse('2026-12-21T19:00:00Z');
  const lastPolledAt = Date.parse('2026-12-21T18:00:00Z');
  const ctx = buildTemplateContext(nowMs, lastPolledAt, 'America/Mexico_City');
  const resolved = substituteTemplateArgs(
    { q: 'after:{{since_slash_date}}', from: '{{since_iso}}', until: '{{week_ahead_date}}', nested: ['{{today_date}}'] },
    ctx,
  );
  assert.equal(resolved.q, 'after:2026/12/21');
  assert.equal(resolved.from, '2026-12-21T18:00:00.000Z');
  assert.equal(resolved.until, '2027-01-04');
  assert.deepEqual(resolved.nested, ['2026-12-21']);
});

test('extractSourceDeltas unwraps MCP text JSON, strips volatile keys, and detects unchanged payloads', async () => {
  const raw1 = {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          etag: 'abc1',
          nextPageToken: 'p1',
          messages: [{ id: 'm1', subject: 'United confirmation SAN->DEN Jan 29' }],
        }),
      },
    ],
  };
  const raw2 = {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          etag: 'xyz9',
          nextPageToken: 'p2',
          messages: [{ id: 'm1', subject: 'United confirmation SAN->DEN Jan 29' }],
        }),
      },
    ],
  };

  const first = await extractSourceDeltas({
    sourceKey: 'mail:0:search',
    connectionId: 'mail',
    serverName: 'Mail',
    toolName: 'mcp_mail_search',
    rawResult: raw1,
    previousHash: null,
  });
  assert.equal(first.changed, true);
  assert.equal(first.items.length, 1);

  const second = await extractSourceDeltas({
    sourceKey: 'mail:0:search',
    connectionId: 'mail',
    serverName: 'Mail',
    toolName: 'mcp_mail_search',
    rawResult: raw2,
    previousHash: first.payloadHash,
  });
  assert.equal(second.changed, false);
  assert.equal(second.items.length, 0);
});

test('isWithinQuietHours defaults to off and handles explicit midnight-wrap windows', () => {
  const lateNightUtc = Date.parse('2026-12-22T05:00:00Z'); // 23:00 in Mexico City (UTC-6)
  const noonUtc = Date.parse('2026-12-21T18:00:00Z'); // 12:00 in Mexico City
  assert.equal(isWithinQuietHours(lateNightUtc, DEFAULT_PROACTIVE_SETTINGS, 'America/Mexico_City'), false);
  assert.equal(
    isWithinQuietHours(lateNightUtc, { ...DEFAULT_PROACTIVE_SETTINGS, quietHoursStart: 22, quietHoursEnd: 7 }, 'America/Mexico_City'),
    true,
  );
  assert.equal(
    isWithinQuietHours(noonUtc, { ...DEFAULT_PROACTIVE_SETTINGS, quietHoursStart: 22, quietHoursEnd: 7 }, 'America/Mexico_City'),
    false,
  );
});

test('runProactiveCheck works with any MCP server, caches plans, skips unchanged polls, and delivers plain-text cited warnings', async () => {
  const storage = makeInMemoryStorage();
  const delivered: string[] = [];
  let jsonCalls = 0;
  let toolLoopCalls = 0;

  const adapter: ProactiveModelAdapter = {
    id: 'mock:helium',
    async generateJson<T>(input: { systemInstruction: string; prompt: string }): Promise<T | null> {
      jsonCalls += 1;
      if (input.systemInstruction.includes('background polling')) {
        return {
          enabled: true,
          calls: [
            {
              toolName: 'mcp_custom_list_updates',
              args: { since: '{{since_iso}}' },
              description: 'Check recent updates',
            },
          ],
        } as T;
      }
      return {
        decision: 'notify',
        candidates: [
          {
            fingerprint: 'flight-conflict:jan-29',
            urgency: 'critical',
            category: 'travel',
            title: 'Overlapping United flights on Jan 29',
            summary: 'New SAN->DEN overlaps EWR->SAL with free 24h cancellation active.',
            sourceHints: ['verify cancellation deadline'],
            dueAt: '2026-12-22T15:00:00Z',
          },
        ],
      } as T;
    },
    async runWithTools(input) {
      toolLoopCalls += 1;
      await input.executeTool('track_watch', {
        kind: 'cancellation',
        title: 'United 24h free cancel expires',
        details: 'Verify flight conflict was fixed before window closes',
        dueAtIso: '2026-12-22T15:00:00Z',
        sourceRef: 'https://mail.google.com/mail/u/0/#inbox/123',
      });
      return {
        ok: true,
        text: '**Overlapping flight on Jan 29:** Your [SAN→DEN](https://mail.google.com/mail/u/0/#inbox/123) booking conflicts with EWR→SAL. Free 24h cancellation runs until tomorrow morning, want me to pull it up?',
        suppressed: false,
        toolCallsUsed: 1,
      };
    },
  };

  const sources: ConnectedMcpSource[] = [
    {
      id: 'conn-1',
      name: 'CustomInbox',
      enabledTools: [tool({ name: 'list_updates', qualifiedName: 'mcp_custom_list_updates', readOnlyHint: true })],
      readOnlyTools: [tool({ name: 'list_updates', qualifiedName: 'mcp_custom_list_updates', readOnlyHint: true })],
    },
  ];

  const payload = {
    items: [{ id: 'upd-1', text: 'United confirmation SAN->DEN Jan 29, 24h free cancel' }],
  };
  const now = Date.parse('2026-12-21T19:00:00Z');

  const first = await runProactiveCheck({
    adapter,
    storage,
    settings: normalizeProactiveSettings({ enabled: true }),
    sources,
    callMcpTool: async () => ({ result: payload }),
    memoryContext: '',
    timeContext: 'Current local time: Mon, Dec 21, 2026, 1:00 PM (America/Mexico_City).',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now,
  });

  assert.equal(first.plannedSources, 1);
  assert.equal(first.checkedSources, 1);
  assert.equal(first.newDeltas, 1);
  assert.equal(first.triaged, true);
  assert.equal(first.sent, 1);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.includes('**'), false, 'markdown bold should be stripped');
  assert.equal(
    delivered[0]!.includes('[SAN→DEN](https://mail.google.com/mail/u/0/#inbox/123)'),
    true,
    'clickable markdown source link should be preserved',
  );
  assert.equal(storage.listActiveWatches(now).length, 1, 'watch should be recorded for deadline follow-up');
  assert.equal(jsonCalls, 2); // 1 plan + 1 triage
  assert.equal(toolLoopCalls, 1);

  // Second run with unchanged MCP response must cost $0 LLM tokens.
  const second = await runProactiveCheck({
    adapter,
    storage,
    settings: normalizeProactiveSettings({ enabled: true }),
    sources,
    callMcpTool: async () => ({ result: payload }),
    memoryContext: '',
    timeContext: 'Current local time: Mon, Dec 21, 2026, 1:15 PM (America/Mexico_City).',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now: now + 15 * 60_000,
  });

  assert.equal(second.plannedSources, 0, 'plan should be cached');
  assert.equal(second.newDeltas, 0);
  assert.equal(second.triaged, false, 'unchanged payload must skip LLM triage');
  assert.equal(second.sent, 0);
  assert.equal(jsonCalls, 2, 'zero additional LLM JSON calls on unchanged poll');
  assert.equal(toolLoopCalls, 1, 'zero additional tool loop calls on unchanged poll');

  // Imminent watch tightens poll cadence to <= 5 min.
  const soonDelay = computeNextCheckDelayMs(
    DEFAULT_PROACTIVE_SETTINGS,
    storage.listActiveWatches(now),
    Date.parse('2026-12-22T12:00:00Z'),
    'America/Mexico_City',
  );
  assert.equal(soonDelay, 5 * 60_000);
});

test('runProactiveCheck deduplicates already-sent alerts without blocking new ones and suppresses [NO_REPLY]', async () => {
  const storage = makeInMemoryStorage();
  const now = Date.parse('2026-12-21T19:00:00Z');
  storage.saveAlert({
    id: 'a-dup',
    fingerprint: 'already-sent',
    category: 'email',
    urgency: 'timely',
    title: 'Already sent',
    text: 'hi',
    status: 'sent',
    sentAt: now - 60_000,
    expiresAt: null,
  });

  let verifyCalls = 0;
  const adapter: ProactiveModelAdapter = {
    id: 'mock:helium',
    async generateJson<T>(input: { systemInstruction: string }): Promise<T | null> {
      if (input.systemInstruction.includes('background polling')) {
        return {
          enabled: true,
          calls: [{ toolName: 'mcp_srv_list_items', args: {}, description: 'list' }],
        } as T;
      }
      return {
        decision: 'notify',
        candidates: [
          {
            fingerprint: 'already-sent',
            urgency: 'timely',
            category: 'email',
            title: 'Duplicate alert',
            summary: 'Should be deduplicated',
            sourceHints: [],
            dueAt: null,
          },
          {
            fingerprint: 'new-1',
            urgency: 'timely',
            category: 'security',
            title: 'Suspicious login',
            summary: 'Fresh alert should proceed to verification',
            sourceHints: [],
            dueAt: null,
          },
        ],
      } as T;
    },
    async runWithTools() {
      verifyCalls += 1;
      return { ok: true, text: '[NO_REPLY]', suppressed: true, toolCallsUsed: 0 };
    },
  };

  const sources: ConnectedMcpSource[] = [
    {
      id: 'c1',
      name: 'Srv',
      enabledTools: [tool({ name: 'list_items', qualifiedName: 'mcp_srv_list_items', readOnlyHint: true })],
      readOnlyTools: [tool({ name: 'list_items', qualifiedName: 'mcp_srv_list_items', readOnlyHint: true })],
    },
  ];

  const delivered: string[] = [];
  const res = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool: async () => ({ result: { items: [{ id: 'x1', text: 'new event' }] } }),
    memoryContext: '',
    timeContext: 'Mon Dec 21 2026 1:00 PM',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now,
  });

  assert.equal(res.candidates, 1, 'duplicate fingerprint should be skipped while fresh candidate runs');
  assert.equal(verifyCalls, 1);
  assert.equal(res.sent, 0, '[NO_REPLY] should suppress delivery');
  assert.equal(delivered.length, 0);
});

test('runProactiveCheck runs scheduled one-shot and recurring check-ins with provider-agnostic web_search even without MCP sources', async () => {
  const storage = makeInMemoryStorage();
  const now = Date.parse('2026-12-28T15:00:00Z');
  const delivered: string[] = [];
  const searchedQueries: string[] = [];

  storage.upsertWatch({
    id: 'ci-oneshot',
    kind: 'check_in',
    title: 'Recheck Amtrak BOS-NYC prices',
    details: 'Check current Acela round-trip price for Jan 10',
    dueAt: now - 60_000,
    sourceRef: null,
    repeatEveryHours: null,
    expiresAt: null,
    state: 'active',
    createdAt: now - 86_400_000,
    updatedAt: now - 86_400_000,
  });

  storage.upsertWatch({
    id: 'ci-recurring',
    kind: 'check_in',
    title: 'Watch Lisbon hotel rate',
    details: 'Flag if rate drops below $180/night',
    dueAt: now - 30_000,
    sourceRef: null,
    repeatEveryHours: 24,
    expiresAt: now + 7 * 86_400_000,
    state: 'active',
    createdAt: now - 86_400_000,
    updatedAt: now - 86_400_000,
  });

  const adapter: ProactiveModelAdapter = {
    id: 'mock:multi-provider',
    async generateJson() {
      throw new Error('Stage 1 triage should not run for explicit due check-ins with zero MCP sources');
    },
    async webSearch(query) {
      searchedQueries.push(query);
      return { query, summary: 'Amtrak BOS-NYC is $94 (down from $138). Hotel is $195.' };
    },
    async runWithTools(input) {
      await input.executeTool('web_search', { query: 'Amtrak BOS NYC Jan 10 price' });
      if (input.prompt.includes('Watch Lisbon hotel rate')) {
        return { ok: true, text: '[NO_REPLY]', suppressed: true, toolCallsUsed: 1 };
      }
      return {
        ok: true,
        text: 'Amtrak BOS to NYC dropped to $94 for Jan 10 (was $138). Want me to hold or pull up the booking?',
        suppressed: false,
        toolCallsUsed: 1,
      };
    },
  };

  const res = await runProactiveCheck({
    adapter,
    storage,
    settings: { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false },
    sources: [],
    callMcpTool: async () => null,
    memoryContext: '',
    timeContext: 'Mon Dec 28 2026 9:00 AM',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now,
  });

  assert.equal(res.sent, 1);
  assert.equal(delivered.length, 1);
  assert.equal(searchedQueries.length, 2);
  assert.equal(delivered[0]!.includes('$94'), true);

  // One-shot check-in resolved; recurring check-in rescheduled +24h.
  const remaining = storage.listActiveWatches(now);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]!.id, 'ci-recurring');
  assert.equal(remaining[0]!.dueAt, now + 24 * 3_600_000);

  // Even when passive polling is disabled, computeNextCheckDelayMs wakes right on time for the upcoming check-in.
  const nextDelay = computeNextCheckDelayMs(
    { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false },
    remaining,
    now,
    'America/Mexico_City',
  );
  assert.equal(nextDelay, 24 * 3_600_000);
});

test('conditional watch stays silent until triggered, saves observation baseline, and auto-resolves once triggered', async () => {
  const storage = makeInMemoryStorage();
  const t0 = Date.parse('2026-12-21T19:00:00Z'); // 1:00 PM Mexico City
  const created = buildWatchRecordFromInput(
    {
      title: 'Alex reply on Q4 deck',
      details: 'Check Gmail thread with Alex about the Q4 deck',
      condition: 'Alex replies to the thread',
      kind: 'reply',
      dueAtIso: new Date(t0 + 60_000).toISOString(),
      repeatEveryMinutes: 30,
      expiresAtIso: new Date(t0 + 3 * 24 * 3_600_000).toISOString(),
      notifyOnExpiry: true,
      sourceRef: 'https://mail.google.com/mail/u/0/#inbox/thread-alex',
    },
    t0,
  );
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.equal(created.watch.resolveOnTrigger, true);
  assert.equal(created.watch.repeatEveryMinutes, 30);
  storage.upsertWatch(created.watch);

  // Alarm wakes right on time for the 30-min watch even when passive polling is off.
  assert.equal(
    computeNextCheckDelayMs({ ...DEFAULT_PROACTIVE_SETTINGS, enabled: false }, storage.listActiveWatches(t0), t0),
    60_000,
  );

  let checkNumber = 0;
  let secondPrompt = '';
  const delivered: string[] = [];

  const adapter: ProactiveModelAdapter = {
    id: 'mock:helium',
    async generateJson() {
      return null;
    },
    async runWithTools(input) {
      checkNumber += 1;
      if (checkNumber === 1) {
        await input.executeTool('update_watch_note', {
          observation: 'No reply from Alex yet; last message is still from user at 12:30 PM.',
        });
        return { ok: true, text: '[NO_REPLY]', suppressed: true, toolCallsUsed: 1 };
      }
      secondPrompt = input.prompt;
      return {
        ok: true,
        text: 'Alex just replied on the [Q4 deck thread](https://mail.google.com/mail/u/0/#inbox/thread-alex): he is good with Thursday at 3pm and asked for the latest numbers. Want me to send them over?',
        suppressed: false,
        toolCallsUsed: 1,
      };
    },
  };

  // Check #1: condition not met -> silent, saves baseline observation, reschedules +30m.
  const t1 = t0 + 2 * 60_000;
  const r1 = await runProactiveCheck({
    adapter,
    storage,
    settings: { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false },
    sources: [],
    callMcpTool: async () => null,
    memoryContext: '',
    timeContext: 'Mon Dec 21 2026 1:02 PM',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now: t1,
  });
  assert.equal(r1.sent, 0);
  const afterFirst = storage.listActiveWatches(t1);
  assert.equal(afterFirst.length, 1);
  assert.equal(afterFirst[0]!.dueAt, t1 + 30 * 60_000);
  assert.match(afterFirst[0]!.lastObservation ?? '', /No reply from Alex yet/);

  // Check #2: Alex replied -> receives previous baseline, delivers once, and auto-retires (no nagging!).
  const t2 = t1 + 31 * 60_000;
  const r2 = await runProactiveCheck({
    adapter,
    storage,
    settings: { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false },
    sources: [],
    callMcpTool: async () => null,
    memoryContext: '',
    timeContext: 'Mon Dec 21 2026 1:33 PM',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now: t2,
  });
  assert.equal(r2.sent, 1);
  assert.equal(delivered.length, 1);
  assert.match(secondPrompt, /No reply from Alex yet/);
  assert.equal(storage.listActiveWatches(t2).length, 0, 'conditional watch must auto-resolve once triggered');
});

test('conditional watch calls resolve_watch silently when user already handled it in recent chat', async () => {
  const storage = makeInMemoryStorage();
  const now = Date.parse('2026-12-21T20:00:00Z');
  storage.upsertWatch({
    id: 'w-alex',
    kind: 'reply',
    title: 'Alex reply on Q4 deck',
    details: 'Check if Alex replied to the Q4 deck email',
    condition: 'Alex replies to the thread',
    dueAt: now - 60_000,
    sourceRef: null,
    repeatEveryMinutes: 60,
    expiresAt: now + 24 * 3_600_000,
    resolveOnTrigger: true,
    notifyOnExpiry: false,
    state: 'active',
    createdAt: now - 3_600_000,
    updatedAt: now - 3_600_000,
  });

  let sawRecentChat = false;
  const delivered: string[] = [];
  const adapter: ProactiveModelAdapter = {
    id: 'mock:helium',
    async generateJson() {
      return null;
    },
    async runWithTools(input) {
      sawRecentChat = input.prompt.includes('Alex just called me, all sorted');
      await input.executeTool('resolve_watch', { reason: 'user already spoke with Alex' });
      return { ok: true, text: '[NO_REPLY]', suppressed: true, toolCallsUsed: 1 };
    },
  };

  const res = await runProactiveCheck({
    adapter,
    storage,
    settings: { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false },
    sources: [],
    callMcpTool: async () => null,
    memoryContext: '',
    timeContext: 'Mon Dec 21 2026 2:00 PM',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [{ role: 'user', text: 'Alex just called me, all sorted on Q4', createdAt: now - 120_000 }],
    onDeliver: async (p) => void delivered.push(p.text),
    now,
  });

  assert.equal(sawRecentChat, true, 'watch check should receive recent conversation context');
  assert.equal(res.sent, 0);
  assert.equal(delivered.length, 0);
  assert.equal(storage.listActiveWatches(now).length, 0, 'resolve_watch must retire the watch cleanly');
});

test('notifyOnExpiry runs one final check at deadline and retires, and pre-event weather watch uses ambientContext', async () => {
  const storage = makeInMemoryStorage();
  const now = Date.parse('2026-12-21T22:00:00Z'); // 4:00 PM Mexico City (2h before 6pm event)

  storage.upsertWatch({
    id: 'w-expiry',
    kind: 'reply',
    title: 'Alex reply by Thursday',
    details: 'Check if Alex replied before deadline',
    condition: 'Alex replies to the thread',
    dueAt: now + 3_600_000, // next poll would be after expiry
    sourceRef: null,
    repeatEveryHours: 4,
    expiresAt: now - 1_000, // just reached deadline
    resolveOnTrigger: true,
    notifyOnExpiry: true,
    state: 'active',
    createdAt: now - 48 * 3_600_000,
    updatedAt: now - 4 * 3_600_000,
  });

  storage.upsertWatch({
    id: 'w-rain',
    kind: 'weather',
    title: 'Rain before 6pm dinner',
    details: 'Check if it will rain around 6pm outdoor dinner',
    condition: 'rain chance >= 40% around 6pm',
    dueAt: now - 30_000,
    sourceRef: null,
    repeatEveryHours: null,
    expiresAt: null,
    resolveOnTrigger: true,
    notifyOnExpiry: false,
    state: 'active',
    createdAt: now - 6 * 3_600_000,
    updatedAt: now - 6 * 3_600_000,
  });

  const prompts: string[] = [];
  const delivered: string[] = [];
  const adapter: ProactiveModelAdapter = {
    id: 'mock:helium',
    async generateJson() {
      return null;
    },
    async runWithTools(input) {
      prompts.push(input.prompt);
      if (input.prompt.includes('FINAL EXPIRY CHECK')) {
        return {
          ok: true,
          text: 'Alex still has not replied before your deadline. Want me to send a quick bump?',
          suppressed: false,
          toolCallsUsed: 0,
        };
      }
      if (input.prompt.includes('80% rain chance')) {
        return {
          ok: true,
          text: 'Heads up, 80% chance of rain before your 6pm dinner. Grab an umbrella or want me to move it indoors?',
          suppressed: false,
          toolCallsUsed: 0,
        };
      }
      return { ok: true, text: '[NO_REPLY]', suppressed: true, toolCallsUsed: 0 };
    },
  };

  const res = await runProactiveCheck({
    adapter,
    storage,
    settings: { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false },
    sources: [],
    callMcpTool: async () => null,
    memoryContext: '',
    timeContext: 'Mon Dec 21 2026 4:00 PM (America/Mexico_City)',
    ambientContext: 'Approximate user location: Mexico City, MX. Current local weather: 18°C, rain showers, 80% rain chance.',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now,
  });

  assert.equal(res.sent, 2);
  assert.equal(prompts.some((p) => p.includes('FINAL EXPIRY CHECK')), true);
  assert.equal(prompts.some((p) => p.includes('80% rain chance')), true);
  assert.equal(delivered.some((d) => d.includes('still has not replied')), true);
  assert.equal(delivered.some((d) => d.includes('80% chance of rain')), true);
  assert.equal(storage.listActiveWatches(now).length, 0, 'both watches must retire after firing');
});

test('semantic candidate deduplication and delivery text deduplication suppress noisy repeats while allowing critical escalations', () => {
  const storage = makeInMemoryStorage();
  const now = Date.parse('2026-12-21T19:00:00Z');
  const existing: ProactiveAlertRecord = {
    id: 'a1',
    fingerprint: 'flight-ua123-delay',
    category: 'travel',
    urgency: 'timely',
    title: 'United flight UA123 delayed to 9:25 AM',
    text: 'Your flight UA123 to Mexico City moved from 8:10 to 9:25 AM, gate B14.',
    status: 'sent',
    sentAt: now - 2 * 3_600_000,
    expiresAt: null,
  };
  storage.saveAlert(existing);

  // Different fingerprint string with normalized equivalence or high token overlap is deduplicated.
  assert.equal(
    isDuplicateCandidate(
      {
        fingerprint: 'FLIGHT_UA123_DELAY',
        urgency: 'timely',
        title: 'UA123 delayed',
        summary: 'Flight moved to 9:25 AM',
      },
      [existing],
      storage,
      now,
    ),
    true,
  );
  assert.equal(
    isDuplicateCandidate(
      {
        fingerprint: 'new-fp-ua123',
        urgency: 'timely',
        title: 'United flight UA123 delayed to 9:25 AM',
        summary: 'Flight UA123 to Mexico City moved from 8:10 to 9:25 AM at gate B14',
      },
      [existing],
      storage,
      now,
    ),
    true,
  );
  // Genuine escalation to critical is allowed through.
  assert.equal(
    isDuplicateCandidate(
      {
        fingerprint: 'flight-ua123-delay',
        urgency: 'critical',
        title: 'United flight UA123 cancelled',
        summary: 'Flight UA123 was cancelled',
      },
      [existing],
      storage,
      now,
    ),
    false,
  );
  // Near-identical delivery phrasing is suppressed.
  assert.equal(
    isDuplicateDeliveryText(
      'Your flight UA123 to Mexico City moved from 8:10 to 9:25 AM, gate B14!',
      [existing],
      now,
    ),
    true,
  );
  assert.equal(
    isDuplicateDeliveryText(
      'Alex just replied about the Q4 deck and asked to move Thursday to 4pm.',
      [existing],
      now,
    ),
    false,
  );
});

test('morning and evening ambient pulses run at most once per window and stay silent on [NO_REPLY]', async () => {
  const storage = makeInMemoryStorage();
  const morningUtc = Date.parse('2026-12-22T14:30:00Z'); // 8:30 AM America/Mexico_City
  const eveningUtc = Date.parse('2026-12-23T01:30:00Z'); // 7:30 PM America/Mexico_City
  assert.equal(detectAmbientPulseWindow(morningUtc, 'America/Mexico_City'), 'morning');
  assert.equal(detectAmbientPulseWindow(eveningUtc, 'America/Mexico_City'), 'evening');
  assert.equal(detectAmbientPulseWindow(Date.parse('2026-12-22T19:00:00Z'), 'America/Mexico_City'), null);

  storage.saveSourcePlan({
    connectionId: 'cal-1',
    serverName: 'Calendar',
    toolsHash: 'ignored',
    enabled: true,
    calls: [{ toolName: 'mcp_cal_list_events', args: {}, description: 'list events' }],
    failureCount: 0,
    backoffUntil: null,
    updatedAt: morningUtc - 3_600_000,
  });

  const sources: ConnectedMcpSource[] = [
    {
      id: 'cal-1',
      name: 'Calendar',
      enabledTools: [tool({ name: 'list_events', qualifiedName: 'mcp_cal_list_events', readOnlyHint: true })],
      readOnlyTools: [tool({ name: 'list_events', qualifiedName: 'mcp_cal_list_events', readOnlyHint: true })],
    },
  ];

  // Pre-seed cursor hash matching payload so Stage 0 produces 0 new deltas; morning pulse still evaluates once.
  const emptyPayload = { events: [] };
  const initialDelta = await extractSourceDeltas({
    sourceKey: 'cal-1:0:mcp_cal_list_events',
    connectionId: 'cal-1',
    serverName: 'Calendar',
    toolName: 'mcp_cal_list_events',
    rawResult: emptyPayload,
    previousHash: null,
  });
  storage.saveCursor({
    sourceKey: 'cal-1:0:mcp_cal_list_events',
    lastHash: initialDelta.payloadHash,
    lastPolledAt: morningUtc - 900_000,
  });

  let pulseCalls = 0;
  const delivered: string[] = [];
  const adapter: ProactiveModelAdapter = {
    id: 'mock:helium',
    async generateJson<T>(input: { systemInstruction: string }): Promise<T | null> {
      if (input.systemInstruction.includes('background polling')) {
        return {
          enabled: true,
          calls: [{ toolName: 'mcp_cal_list_events', args: {}, description: 'list events' }],
        } as T;
      }
      return { decision: 'silent', candidates: [] } as T;
    },
    async runWithTools(input) {
      pulseCalls += 1;
      if (input.systemInstruction.includes('quiet morning glance')) {
        // Nothing warrants interrupting -> silent!
        return { ok: true, text: '[NO_REPLY]', suppressed: true, toolCallsUsed: 1 };
      }
      return {
        ok: true,
        text: 'Quick heads up for tomorrow: 7:30am flight to Denver and check-in is open now. Want me to pull up your boarding pass?',
        suppressed: false,
        toolCallsUsed: 1,
      };
    },
  };

  // First run in morning window: runs pulse, returns [NO_REPLY] -> 0 sent.
  const m1 = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool: async () => ({ result: emptyPayload }),
    memoryContext: '',
    timeContext: 'Tue Dec 22 2026 8:30 AM (America/Mexico_City)',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now: morningUtc,
  });
  assert.equal(m1.ambientPulse, 'morning');
  assert.equal(m1.sent, 0);
  assert.equal(pulseCalls, 1);

  // Second run 15 minutes later in same morning window: pulse already checked today -> 0 extra LLM calls!
  const m2 = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool: async () => ({ result: emptyPayload }),
    memoryContext: '',
    timeContext: 'Tue Dec 22 2026 8:45 AM (America/Mexico_City)',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now: morningUtc + 15 * 60_000,
  });
  assert.equal(m2.ambientPulse, null);
  assert.equal(pulseCalls, 1, 'morning pulse must not run twice in the same day');

  // Evening window: concrete early flight tomorrow -> delivers 1 crisp heads-up.
  const e1 = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool: async () => ({ result: emptyPayload }),
    memoryContext: '',
    timeContext: 'Tue Dec 22 2026 7:30 PM (America/Mexico_City)',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now: eveningUtc,
  });
  assert.equal(e1.ambientPulse, 'evening');
  assert.equal(e1.sent, 1);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0]!, /7:30am flight to Denver/);
});

test('live voice sessions register natural follow-through watch tools and hidden context formatters stay concise', async () => {
  assert.deepEqual(
    PROACTIVE_LIVE_TOOLS.map((t) => t.name),
    ['schedule_check_in', 'list_check_ins', 'cancel_check_in'],
  );

  const watchCtx = formatActiveWatchesContext([
    {
      id: 'w-1',
      kind: 'reply',
      title: 'Alex reply on Q4 deck',
      details: 'Check Gmail',
      condition: 'Alex replies by Thursday',
      dueAt: Date.parse('2026-12-22T18:00:00Z'),
      sourceRef: 'https://mail.google.com/mail/u/0/#inbox/abc',
      state: 'active',
      createdAt: Date.parse('2026-12-22T16:00:00Z'),
      updatedAt: Date.parse('2026-12-22T16:00:00Z'),
    },
  ]);
  assert.match(watchCtx, /Alex reply on Q4 deck/);
  assert.match(watchCtx, /Alex replies by Thursday/);

  const alertCtx = formatRecentProactiveContext(
    [
      {
        id: 'a-1',
        fingerprint: 'fp-1',
        category: 'reply',
        urgency: 'timely',
        title: 'Alex replied',
        text: 'Alex replied saying Thursday at 3pm works.',
        status: 'sent',
        sentAt: Date.parse('2026-12-22T16:30:00Z'),
        expiresAt: null,
      },
    ],
    Date.parse('2026-12-22T17:00:00Z'),
  );
  assert.match(alertCtx, /Alex replied saying Thursday at 3pm works/);

  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url, body });
    if (url.endsWith('/interactions')) {
      return Response.json({ id: 'int-1' });
    }
    return Response.json({ auth_token: 'tok-1', expires_at: '2026-12-22T18:00:00Z' });
  };

  const emptyStmt = {
    bind: () => emptyStmt,
    all: async () => ({ results: [] }),
    first: async () => null,
    run: async () => ({ success: true }),
  };
  const fakeEnv = {
    DB: { prepare: () => emptyStmt },
    GEMINI_API_KEY: 'test-gemini-key',
  } as unknown as Env;

  await createCloudLiveInteraction(fakeEnv, 'user-1', { fetchImpl: fakeFetch });
  const tools = (calls[0]!.body.tools as Array<{ name?: string }>) ?? [];
  const toolNames = tools.map((t) => t.name).filter(Boolean);
  assert.equal(toolNames.includes('schedule_check_in'), true);
  assert.equal(toolNames.includes('list_check_ins'), true);
  assert.equal(toolNames.includes('cancel_check_in'), true);
});

test('plain reminders wake Eevee to write a natural message while timers stay zero-LLM', async () => {
  const now = Date.UTC(2026, 11, 23, 16, 45);
  const storage = makeInMemoryStorage();
  storage.upsertWatch({
    id: 'rem-meeting',
    kind: 'reminder',
    title: 'Crossway clients meeting',
    details: 'Reminder: meeting with Crossway clients starts at 11:00 am (in 15 minutes).',
    dueAt: now - 1_000,
    sourceRef: null,
    state: 'active',
    createdAt: now - 60 * 60_000,
    updatedAt: now - 60 * 60_000,
  });
  storage.upsertWatch({
    id: 'tmr-pasta',
    kind: 'timer',
    title: 'pasta',
    details: 'pasta timer is done.',
    dueAt: now - 1_000,
    sourceRef: null,
    state: 'active',
    createdAt: now - 10 * 60_000,
    updatedAt: now - 10 * 60_000,
  });

  const modelCalls: Array<{ effort: string; prompt: string }> = [];
  const adapter: ProactiveModelAdapter = {
    id: 'test:model',
    async generateJson() {
      return null;
    },
    async runWithTools(input) {
      modelCalls.push({ effort: input.effort, prompt: input.prompt });
      return {
        ok: true,
        text: 'heads up, your Crossway clients meeting starts in 15 min',
        suppressed: false,
        toolCallsUsed: 0,
      };
    },
  };

  const delivered: string[] = [];
  const summary = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources: [],
    callMcpTool: async () => null,
    memoryContext: '',
    timeContext: 'Current local time: Wednesday, Dec 23, 10:45 AM.',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now,
  });

  assert.equal(summary.sent, 2);
  assert.equal(modelCalls.length, 1);
  assert.equal(modelCalls[0]!.effort, 'low');
  assert.match(modelCalls[0]!.prompt, /Crossway clients meeting/);
  assert.deepEqual(delivered, [
    'heads up, your Crossway clients meeting starts in 15 min',
    "time's up: pasta",
  ]);
  assert.equal(storage.listActiveWatches(now).length, 0);
});

test('plain reminder falls back cleanly without double-prefixing if model call fails', async () => {
  const now = Date.UTC(2026, 11, 23, 16, 45);
  const storage = makeInMemoryStorage();
  storage.upsertWatch({
    id: 'rem-fallback',
    kind: 'reminder',
    title: 'Crossway clients meeting',
    details: 'Reminder: meeting with Crossway clients starts at 11:00 am (in 15 minutes).',
    dueAt: now - 1_000,
    sourceRef: null,
    state: 'active',
    createdAt: now - 60 * 60_000,
    updatedAt: now - 60 * 60_000,
  });

  const adapter: ProactiveModelAdapter = {
    id: 'test:failing',
    async generateJson() {
      return null;
    },
    async runWithTools() {
      return { ok: false, text: '', suppressed: false, toolCallsUsed: 0, error: 'timeout' };
    },
  };

  const delivered: string[] = [];
  const summary = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources: [],
    callMcpTool: async () => null,
    memoryContext: '',
    timeContext: 'Current local time: Wednesday, Dec 23, 10:45 AM.',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now,
  });

  assert.equal(summary.sent, 1);
  assert.deepEqual(delivered, ['meeting with Crossway clients starts at 11:00 am (in 15 minutes).']);
  assert.equal(storage.listActiveWatches(now).length, 0);
});

/** One due check of a recurring conditional watch, with scripted verdicts. */
async function runRecurringWatch(verdicts: Array<{ happened: number; looked: number } | null>, reply = 'Alex replied') {
  const storage = makeInMemoryStorage();
  const now = Date.parse('2026-12-21T19:00:00Z');
  const created = buildWatchRecordFromInput(
    { title: 'Alex reply', details: 'Gmail', condition: 'Alex replies', kind: 'reply', dueAtIso: new Date(now + 60_000).toISOString(), repeatEveryMinutes: 30 },
    now,
  );
  assert.ok(created.ok);
  storage.upsertWatch(created.watch);
  const runs: string[] = [];
  const delivered: string[] = [];
  const adapter: ProactiveModelAdapter = {
    id: 'mock',
    generateJson: async () => null,
    webSearch: async () => ({ summary: 'inbox' }),
    async runWithTools(input) {
      runs.push(input.light ? 'light' : 'full');
      await input.executeTool('web_search', { query: 'alex' });
      return { ok: true, text: reply, suppressed: false, toolCallsUsed: 1 };
    },
    judgeWatch: async () => verdicts.shift() ?? null,
  };
  await runProactiveCheck({
    adapter, storage, settings: { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false }, sources: [], callMcpTool: async () => null,
    memoryContext: '', timeContext: '', recentChatMessages: [], onDeliver: async (p) => void delivered.push(p.text), now: now + 120_000,
  });
  return { runs, delivered, active: storage.listActiveWatches(now + 120_000).length };
}

test('a recurring watch with nothing to report ends after the light look and stays active', async () => {
  const r = await runRecurringWatch([{ happened: 0.01, looked: 0.98 }]);
  assert.deepEqual(r, { runs: ['light'], delivered: [], active: 1 });
});

test('a recurring watch runs the full check when it may have happened, or when the verdict is missing', async () => {
  const hit = await runRecurringWatch([{ happened: 0.99, looked: 0.99 }, { happened: 0.99, looked: 0.99 }]);
  assert.deepEqual(hit, { runs: ['light', 'full'], delivered: ['Alex replied'], active: 0 });
  const unknown = await runRecurringWatch([null, null]);
  assert.deepEqual(unknown, { runs: ['light', 'full'], delivered: ['Alex replied'], active: 0 });
});

test('a full check does not message that it has not happened yet', async () => {
  const r = await runRecurringWatch([{ happened: 0.4, looked: 0.9 }, { happened: 0.02, looked: 0.9 }], 'no reply from Alex yet');
  assert.deepEqual(r, { runs: ['light', 'full'], delivered: [], active: 1 });
});

test('saying a source could not be read does not close the watch', async () => {
  const r = await runRecurringWatch([{ happened: 0.9, looked: 0.01 }, { happened: 0.9, looked: 0.01 }], 'your Gmail session expired');
  assert.deepEqual(r, { runs: ['light', 'full'], delivered: ['your Gmail session expired'], active: 1 });
});

test('scheduled task watches wake directly, can launch delegate_task, and resolve cleanly', async () => {
  const storage = makeInMemoryStorage();
  const createdAt = Date.parse('2026-12-26T20:30:00Z');
  const dueAt = createdAt + 30 * 60_000;
  const created = buildWatchRecordFromInput(
    {
      title: 'Search pieces on Amazon and Mercado Libre',
      details: 'Start searching for the pieces on Mercado Libre and Amazon and pull links and prices.',
      kind: 'task',
      inMinutes: 30,
    },
    createdAt,
  );
  assert.ok(created.ok);
  assert.equal(created.watch.kind, 'task');
  storage.upsertWatch(created.watch);

  // Overdue or due direct watches must never be dropped by computeNextCheckDelayMs even when passive polling is off.
  const delayBefore = computeNextCheckDelayMs(
    { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false },
    [created.watch],
    createdAt,
  );
  assert.equal(delayBefore, 30 * 60_000);
  const delayOverdue = computeNextCheckDelayMs(
    { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false },
    [created.watch],
    dueAt + 5_000,
  );
  assert.ok(delayOverdue > 0 && delayOverdue <= 30_000, `expected quick retry for overdue watch, got ${delayOverdue}`);

  const delegated: Array<{ title?: string; task: string; target?: string }> = [];
  const delivered: string[] = [];
  let sawDelegateTool = false;
  let sawAnswerByMs: number | undefined;
  let sawTimeoutMs: number | undefined;

  const adapter: ProactiveModelAdapter = {
    id: 'mock',
    generateJson: async () => null,
    webSearch: async () => ({ summary: 'ok' }),
    async runWithTools(input) {
      sawDelegateTool = input.tools.some((t) => t.name === 'delegate_task');
      sawAnswerByMs = input.answerByMs;
      sawTimeoutMs = input.timeoutMs;
      const res = await input.executeTool('delegate_task', {
        title: 'Search pieces on Amazon & Mercado Libre',
        task: 'Find the pieces on Amazon and Mercado Libre with direct product links and prices.',
        target: 'cloud',
      });
      assert.equal(res.ok, true);
      return { ok: true, text: '[NO_REPLY]', suppressed: true, toolCallsUsed: 1 };
    },
  };

  const summary = await runProactiveCheck({
    adapter,
    storage,
    settings: { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false },
    sources: [],
    callMcpTool: async () => null,
    delegateTask: async (args) => {
      delegated.push(args);
      return { ok: true, taskId: 'task-sched-1', status: 'provisioning' };
    },
    memoryContext: '',
    timeContext: 'Sat Dec 26 2026 3:00 PM',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now: dueAt + 1_000,
  });

  assert.equal(sawDelegateTool, true, 'due watch must expose delegate_task');
  assert.ok(
    typeof sawAnswerByMs === 'number' && typeof sawTimeoutMs === 'number' && sawAnswerByMs < sawTimeoutMs,
    `watch check must set answerByMs (${sawAnswerByMs}) below timeoutMs (${sawTimeoutMs})`,
  );
  assert.equal(delegated.length, 1);
  assert.equal(delivered.length, 0, 'started task speaks for itself via its live pill');
  assert.equal(storage.listActiveWatches(dueAt + 1_000).length, 0, 'one-shot scheduled task resolves once started');
  assert.equal(summary.dueWatches, 1);
});

test('watch web_search is capped and a failed check retries quickly instead of waiting 30 minutes', async () => {
  const storage = makeInMemoryStorage();
  const now = Date.parse('2026-12-26T21:00:00Z');
  storage.upsertWatch({
    id: 'w-fail',
    kind: 'check_in',
    title: 'Check prices',
    details: 'Search Amazon and Mercado Libre',
    dueAt: now - 1_000,
    sourceRef: null,
    state: 'active',
    createdAt: now - 30 * 60_000,
    updatedAt: now - 30 * 60_000,
  });

  let searchCalls = 0;
  const searchResults: Array<Record<string, unknown>> = [];
  const adapter: ProactiveModelAdapter = {
    id: 'mock',
    generateJson: async () => null,
    webSearch: async (q) => {
      searchCalls += 1;
      return { query: q, summary: 'result' };
    },
    async runWithTools(input) {
      for (let i = 0; i < 5; i += 1) {
        searchResults.push(await input.executeTool('web_search', { query: `q${i}` }));
      }
      return { ok: false, text: '', suppressed: false, toolCallsUsed: 5, error: 'The request timed out.' };
    },
  };

  const summary = await runProactiveCheck({
    adapter,
    storage,
    settings: { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false },
    sources: [],
    callMcpTool: async () => null,
    memoryContext: '',
    timeContext: '',
    recentChatMessages: [],
    onDeliver: async () => {},
    now,
  });

  assert.equal(searchCalls, 3, 'watch web_search should be capped at 3 calls');
  assert.ok(typeof searchResults[3]?.error === 'string', '4th search should return limit error');
  assert.equal(summary.errors.length, 1);
  const remaining = storage.listActiveWatches(now);
  assert.equal(remaining.length, 1);
  const retryDelayMs = remaining[0]!.dueAt - now;
  assert.ok(retryDelayMs > 0 && retryDelayMs <= 3 * 60_000, `expected quick retry <= 3m, got ${retryDelayMs}ms`);
});

test('proactive gate and verify stages pass timestamped chat + location and suppress expected local login alerts', async () => {
  const storage = makeInMemoryStorage();
  const now = Date.parse('2027-01-01T16:45:00Z'); // 10:45 AM America/Mexico_City
  const grokChatAt = Date.parse('2027-01-01T16:43:00Z'); // 10:43 AM (2m ago)

  let capturedDecisionBody: Record<string, unknown> | null = null;
  const mockDecisionFetch: typeof fetch = async (_url, init) => {
    capturedDecisionBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return Response.json({
      answers: {
        worth_notifying: { noul: 0.12, confidence: 0.91 },
        delta_0: { noul: 0.12 },
        delta_0_urgency: { choice: 'fyi' },
        delta_0_category: { choice: 'security' },
      },
      usageMetadata: { promptTokenCount: 250 },
    });
  };

  const gateAdapter = new GeminiProactiveAdapter({ apiKey: 'test-key', fetchImpl: mockDecisionFetch });
  const gateRes = await gateAdapter.shouldNotify({
    prompt: 'Approximate user location: Zapopan, Jalisco, MX (20.72, -103.39).',
    deltas: [{ index: 0, summary: '[Gmail / list] Grok: New login from a new IP (Chrome on Mac, Zapopan)' }],
  });

  assert.equal(gateRes?.notify, false);
  const questions = (capturedDecisionBody as { questions?: Record<string, { criteria?: Record<string, string> }> } | null)?.questions;
  assert.match(questions?.worth_notifying?.criteria?.false_description ?? '', /routine sign-in\/new-IP/i);
  assert.match(questions?.worth_notifying?.criteria?.true_description ?? '', /unexpected city\/country/i);
  assert.match(questions?.delta_0?.criteria?.false_description ?? '', /location\/metro area/i);
  assert.match(questions?.delta_0_urgency?.criteria?.fyi ?? '', /own city\/metro area/i);

  let triageSystem = '';
  let triagePrompt = '';
  let verifySystem = '';
  let verifyPrompt = '';
  const delivered: string[] = [];

  const adapter: ProactiveModelAdapter = {
    id: 'mock:proactive',
    async generateJson<T>(input: { feature: string; systemInstruction: string; prompt: string }): Promise<T | null> {
      if (input.feature === 'proactive_plan') {
        return {
          enabled: true,
          calls: [{ toolName: 'mcp_gmail_list', args: {}, description: 'Check inbox' }],
        } as T;
      }
      triageSystem = input.systemInstruction;
      triagePrompt = input.prompt;
      return {
        decision: 'notify',
        candidates: [
          {
            fingerprint: 'grok-new-ip-login',
            urgency: 'critical',
            category: 'security',
            title: 'Grok new IP login',
            summary: 'New login email arrived from Grok.',
            sourceHints: ['read full email'],
            dueAt: null,
          },
        ],
      } as T;
    },
    async runWithTools(input) {
      verifySystem = input.systemInstruction;
      verifyPrompt = input.prompt;
      return { ok: true, text: '[NO_REPLY]', suppressed: true, toolCallsUsed: 1 };
    },
  };

  const sources: ConnectedMcpSource[] = [
    {
      id: 'conn-gmail',
      name: 'Gmail',
      enabledTools: [tool({ name: 'list', qualifiedName: 'mcp_gmail_list', readOnlyHint: true })],
      readOnlyTools: [tool({ name: 'list', qualifiedName: 'mcp_gmail_list', readOnlyHint: true })],
    },
  ];

  const summary = await runProactiveCheck({
    adapter,
    storage,
    settings: DEFAULT_PROACTIVE_SETTINGS,
    sources,
    callMcpTool: async () => ({
      result: {
        items: [{ id: 'm-grok', subject: 'Grok: New login from a new IP (Chrome on Mac, Zapopan)' }],
      },
    }),
    memoryContext: '',
    timeContext: 'Current local time: Friday, Jan 1, 2027, 10:45 AM (America/Mexico_City)',
    ambientContext: 'Approximate user location: Zapopan, Jalisco, MX (20.72, -103.39).',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [
      {
        role: 'user',
        text: 'do any of the grok xai plans include api credits $$ like openai or claude do',
        createdAt: grokChatAt,
      },
    ],
    onDeliver: async (p) => void delivered.push(p.text),
    now,
  });

  assert.equal(summary.sent, 0);
  assert.equal(delivered.length, 0);
  assert.match(triageSystem, /routine sign-in\/new-IP\/new-device\/OTP/i);
  assert.match(triagePrompt, /Approximate user location: Zapopan, Jalisco, MX/);
  assert.match(triagePrompt, /\[10:43 AM, 2m ago\] user: do any of the grok xai plans/);
  assert.match(verifySystem, /Never ask "was that you\?"/i);
  assert.match(verifySystem, /assume it was the user and reply with exactly \[NO_REPLY\]/i);
  assert.match(verifyPrompt, /\[10:43 AM, 2m ago\] user: do any of the grok xai plans/);
});
