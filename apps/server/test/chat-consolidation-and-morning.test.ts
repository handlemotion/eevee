import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  formatOpenLoopsForPulse,
  maybeConsolidateChatTurns,
} from '../src/memory/chat-consolidation.js';
import { MemoryEngine } from '../src/memory/engine.js';
import type { MemoryItem, SessionTranscriptTurn } from '../src/memory/types.js';

const migrationSql = readFileSync(
  fileURLToPath(new URL('../migrations/0009_memory_engine.sql', import.meta.url)),
  'utf8',
);

function createTestD1(): D1Database & { close(): void } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(migrationSql);

  const makeStmt = (sql: string, params: unknown[] = []): D1PreparedStatement => {
    const stmt: Partial<D1PreparedStatement> = {
      bind(...values: unknown[]) {
        return makeStmt(sql, values);
      },
      async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
        const prepared = sqlite.prepare(sql);
        const row = prepared.get(...(params as Array<string | number | null>)) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        if (col) return (row[col] as T) ?? null;
        return row as T;
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const prepared = sqlite.prepare(sql);
        const rows = prepared.all(...(params as Array<string | number | null>)) as T[];
        return {
          results: rows,
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const prepared = sqlite.prepare(sql);
        const info = prepared.run(...(params as Array<string | number | null>));
        return {
          results: [] as T[],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
            changed_db: Number(info.changes ?? 0) > 0,
            changes: Number(info.changes ?? 0),
          },
        };
      },
    };
    return stmt as D1PreparedStatement;
  };

  return {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    close() {
      sqlite.close();
    },
  } as unknown as D1Database & { close(): void };
}

function makeSampleTurns(count: number): SessionTranscriptTurn[] {
  const turns: SessionTranscriptTurn[] = [];
  for (let i = 0; i < count; i += 1) {
    turns.push({
      source: i % 2 === 0 ? 'user' : 'model',
      text: i % 2 === 0 ? `User message number ${i + 1} about moving to Austin` : `Got it, noted detail ${i + 1}.`,
    });
  }
  return turns;
}

test('maybeConsolidateChatTurns skips when below minTurns without calling provider', async () => {
  const db = createTestD1();
  let fetchCalls = 0;
  const res = await maybeConsolidateChatTurns({
    db,
    userId: 'user-1',
    channel: 'chat',
    turns: makeSampleTurns(4),
    apiKey: 'gemini-test-key',
    nowMs: 1_700_000_000_000,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('should not be called');
    },
  });

  assert.deepEqual(res, { ran: false, reason: 'too_few_turns' });
  assert.equal(fetchCalls, 0);
  db.close();
});

test('maybeConsolidateChatTurns skips when memory is disabled', async () => {
  const db = createTestD1();
  const engine = new MemoryEngine(db, 'user-1');
  await engine.updateProfile({ enabled: false });

  let fetchCalls = 0;
  const res = await maybeConsolidateChatTurns({
    db,
    userId: 'user-1',
    channel: 'chat',
    turns: makeSampleTurns(6),
    apiKey: 'gemini-test-key',
    nowMs: 1_700_000_000_000,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('should not be called');
    },
  });

  assert.deepEqual(res, { ran: false, reason: 'disabled' });
  assert.equal(fetchCalls, 0);
  db.close();
});

test('maybeConsolidateChatTurns skips when no provider credentials are present', async () => {
  const db = createTestD1();
  const res = await maybeConsolidateChatTurns({
    db,
    userId: 'user-1',
    channel: 'chat',
    turns: makeSampleTurns(6),
    nowMs: 1_700_000_000_000,
  });

  assert.deepEqual(res, { ran: false, reason: 'no_provider' });
  db.close();
});

test('maybeConsolidateChatTurns runs when eligible, updates lastConsolidatedAt, and enforces cooldown', async () => {
  const db = createTestD1();
  const baseNow = 1_700_000_000_000;
  let fetchCalls = 0;

  const mockFetch: typeof fetch = async () => {
    fetchCalls += 1;
    const plan = {
      operations: [
        { op: 'ADD', kind: 'fact', text: 'Planning a move to Austin next month', salience: 0.7 },
      ],
      profileSummary: '- Moving to Austin next month',
    };
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  // First eligible run succeeds and stamps lastConsolidatedAt.
  const first = await maybeConsolidateChatTurns({
    db,
    userId: 'user-1',
    channel: 'chat',
    turns: makeSampleTurns(6),
    apiKey: 'gemini-test-key',
    nowMs: baseNow,
    fetchImpl: mockFetch,
  });
  assert.deepEqual(first, { ran: true, applied: 1, profileUpdated: true });
  assert.equal(fetchCalls, 1);

  const profileAfterFirst = await new MemoryEngine(db, 'user-1').getProfile();
  assert.equal(profileAfterFirst.lastConsolidatedAt, baseNow);

  // Within 10-minute cooldown -> skipped without calling fetch.
  const duringCooldown = await maybeConsolidateChatTurns({
    db,
    userId: 'user-1',
    channel: 'chat',
    turns: makeSampleTurns(8),
    apiKey: 'gemini-test-key',
    nowMs: baseNow + 5 * 60_000,
    fetchImpl: mockFetch,
  });
  assert.deepEqual(duringCooldown, { ran: false, reason: 'cooldown' });
  assert.equal(fetchCalls, 1);

  // After cooldown elapses -> eligible again (even with NOOP plan, stamps lastConsolidatedAt).
  const noopFetch: typeof fetch = async () => {
    fetchCalls += 1;
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ operations: [], profileSummary: null }) }] } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const afterCooldownNow = baseNow + 11 * 60_000;
  const afterCooldown = await maybeConsolidateChatTurns({
    db,
    userId: 'user-1',
    channel: 'chat',
    turns: makeSampleTurns(6),
    apiKey: 'gemini-test-key',
    nowMs: afterCooldownNow,
    fetchImpl: noopFetch,
  });
  assert.deepEqual(afterCooldown, { ran: true, applied: 0, profileUpdated: false });
  assert.equal(fetchCalls, 2);

  const profileAfterSecond = await new MemoryEngine(db, 'user-1').getProfile();
  assert.equal(profileAfterSecond.lastConsolidatedAt, afterCooldownNow);
  db.close();
});

test('formatOpenLoopsForPulse returns empty string when no active thread items exist', () => {
  const now = 1_700_000_000_000;
  const items: MemoryItem[] = [
    {
      id: 'm1',
      userId: 'u1',
      kind: 'fact',
      text: 'Lives in San Diego',
      salience: 0.8,
      mentionCount: 2,
      status: 'active',
      supersededBy: null,
      source: 'auto',
      sourceDeviceId: 'chat',
      lastReinforcedAt: now,
      expiresAt: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'm2',
      userId: 'u1',
      kind: 'thread',
      text: 'Old completed thread',
      salience: 0.6,
      mentionCount: 1,
      status: 'archived',
      supersededBy: null,
      source: 'auto',
      sourceDeviceId: 'chat',
      lastReinforcedAt: now,
      expiresAt: null,
      createdAt: now,
      updatedAt: now,
    },
  ];

  assert.equal(formatOpenLoopsForPulse([]), '');
  assert.equal(formatOpenLoopsForPulse(items), '');
});

test('formatOpenLoopsForPulse formats up to 5 active thread items as concise bullet lines', () => {
  const now = 1_700_000_000_000;
  const makeItem = (id: string, kind: MemoryItem['kind'], text: string): MemoryItem => ({
    id,
    userId: 'u1',
    kind,
    text,
    salience: 0.7,
    mentionCount: 1,
    status: 'active',
    supersededBy: null,
    source: 'auto',
    sourceDeviceId: 'chat',
    lastReinforcedAt: now,
    expiresAt: null,
    createdAt: now,
    updatedAt: now,
  });

  const items: MemoryItem[] = [
    makeItem('f1', 'fact', 'Prefers oat milk'),
    makeItem('t1', 'thread', 'Waiting on Alex reply about contract terms'),
    makeItem('t2', 'thread', 'Follow up with dentist about Friday slot'),
    makeItem('t3', 'thread', 'Renew passport before June trip'),
    makeItem('t4', 'thread', 'Review Q3 design spec'),
    makeItem('t5', 'thread', 'Confirm flights to Denver'),
    makeItem('t6', 'thread', 'Sixth thread should be capped out'),
  ];

  const formatted = formatOpenLoopsForPulse(items);
  assert.equal(
    formatted,
    [
      'Open loops:',
      '- Waiting on Alex reply about contract terms',
      '- Follow up with dentist about Friday slot',
      '- Renew passport before June trip',
      '- Review Q3 design spec',
      '- Confirm flights to Denver',
    ].join('\n'),
  );
  assert.equal(formatted.includes('Prefers oat milk'), false);
  assert.equal(formatted.includes('Sixth thread'), false);
});

test('maybeConsolidateChatTurns skips already-consolidated timestamped turns without calling provider', async () => {
  const db = createTestD1();
  const baseNow = 1_700_000_000_000;
  let fetchCalls = 0;

  // Pretend consolidation already ran at baseNow.
  await new MemoryEngine(db, 'user-delta', { now: () => baseNow }).updateProfile({
    lastConsolidatedAt: baseNow,
  });

  const oldTurns: SessionTranscriptTurn[] = Array.from({ length: 8 }, (_, i) => ({
    source: i % 2 === 0 ? 'user' : 'model',
    text: `Old conversation turn ${i + 1} from earlier about moving to Austin`,
    at: baseNow - (8 - i) * 10_000,
  }));

  // 15 minutes later (past cooldown), NO new turns after lastConsolidatedAt -> skip!
  const skipped = await maybeConsolidateChatTurns({
    db,
    userId: 'user-delta',
    channel: 'chat',
    turns: oldTurns,
    apiKey: 'gemini-test-key',
    nowMs: baseNow + 15 * 60_000,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('should not re-consolidate old turns');
    },
  });
  assert.deepEqual(skipped, { ran: false, reason: 'too_few_turns' });
  assert.equal(fetchCalls, 0);

  // Add 2 genuinely new turns after lastConsolidatedAt -> runs only on the delta window!
  const withNewTurns: SessionTranscriptTurn[] = [
    ...oldTurns,
    { source: 'user', text: 'Just switched my primary calendar to Notion Calendar', at: baseNow + 14 * 60_000 },
    { source: 'model', text: 'Nice, noted!', at: baseNow + 14 * 60_000 + 2_000 },
  ];
  let capturedPrompt = '';
  const ran = await maybeConsolidateChatTurns({
    db,
    userId: 'user-delta',
    channel: 'chat',
    turns: withNewTurns,
    apiKey: 'gemini-test-key',
    nowMs: baseNow + 15 * 60_000,
    fetchImpl: async (_url, init) => {
      fetchCalls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        contents?: Array<{ parts?: Array<{ text?: string }> }>;
      };
      capturedPrompt = body.contents?.[0]?.parts?.[0]?.text ?? '';
      return Response.json({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ operations: [], profileSummary: null }) }] } }],
      });
    },
  });
  assert.deepEqual(ran, { ran: true, applied: 0, profileUpdated: false });
  assert.equal(fetchCalls, 1);
  assert.match(capturedPrompt, /Notion Calendar/);
  // Earlier turns (turn 1..4) outside the 2-turn context window should not be resent.
  assert.equal(capturedPrompt.includes('Old conversation turn 1 '), false);
  db.close();
});
