import assert from 'node:assert/strict';
import test from 'node:test';
import type { CloudMcpDiscoveredTool } from '../src/mcp/types.js';
import {
  computeNextCheckDelayMs,
  isWithinQuietHours,
  normalizeProactiveSettings,
  runProactiveCheck,
  type ConnectedMcpSource,
} from '../src/proactive/engine.js';
import {
  buildTemplateContext,
  extractSourceDeltas,
  isReadOnlyCandidate,
  substituteTemplateArgs,
} from '../src/proactive/mcp-generic.js';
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
          (!w.expiresAt || w.expiresAt >= now) &&
          (w.repeatEveryHours ? true : w.dueAt >= now - 24 * 60 * 60_000),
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

test('isWithinQuietHours handles midnight-wrap windows and disabled mode', () => {
  const lateNightUtc = Date.parse('2026-12-22T05:00:00Z'); // 23:00 in Mexico City (UTC-6)
  const noonUtc = Date.parse('2026-12-21T18:00:00Z'); // 12:00 in Mexico City
  assert.equal(isWithinQuietHours(lateNightUtc, DEFAULT_PROACTIVE_SETTINGS, 'America/Mexico_City'), true);
  assert.equal(isWithinQuietHours(noonUtc, DEFAULT_PROACTIVE_SETTINGS, 'America/Mexico_City'), false);
  assert.equal(
    isWithinQuietHours(lateNightUtc, { ...DEFAULT_PROACTIVE_SETTINGS, quietHoursStart: -1, quietHoursEnd: -1 }, 'America/Mexico_City'),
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

test('runProactiveCheck enforces daily non-critical cap while allowing critical alerts and suppresses [NO_REPLY]', async () => {
  const storage = makeInMemoryStorage();
  const now = Date.parse('2026-12-21T19:00:00Z');
  for (let i = 0; i < 3; i += 1) {
    storage.saveAlert({
      id: `a-${i}`,
      fingerprint: `old-${i}`,
      category: 'email',
      urgency: 'timely',
      title: `Old ${i}`,
      text: 'hi',
      status: 'sent',
      sentAt: now - (i + 1) * 60_000,
      expiresAt: null,
    });
  }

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
            fingerprint: 'timely-4',
            urgency: 'timely',
            category: 'email',
            title: 'Fourth non-critical alert today',
            summary: 'Should be blocked by daily limit',
            sourceHints: [],
            dueAt: null,
          },
          {
            fingerprint: 'crit-1',
            urgency: 'critical',
            category: 'security',
            title: 'Suspicious login',
            summary: 'Critical alert bypasses daily cap',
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
    settings: { ...DEFAULT_PROACTIVE_SETTINGS, maxDailyAlerts: 3 },
    sources,
    callMcpTool: async () => ({ result: { items: [{ id: 'x1', text: 'new event' }] } }),
    memoryContext: '',
    timeContext: 'Mon Dec 21 2026 1:00 PM',
    timeZone: 'America/Mexico_City',
    recentChatMessages: [],
    onDeliver: async (p) => void delivered.push(p.text),
    now,
  });

  assert.equal(res.candidates, 1, 'only critical candidate should bypass daily cap');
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
