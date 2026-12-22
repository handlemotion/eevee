import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  extractPeopleFromMcpResult,
  harvestPeopleFromMcpResult,
} from '../src/memory/passive-people.js';
import { listPeople, upsertPerson } from '../src/memory/people.js';

function createMemoryD1(): D1Database {
  const db = new DatabaseSync(':memory:');
  const makeStmt = (sql: string, params: unknown[] = []) => ({
    bind: (...next: unknown[]) => makeStmt(sql, next),
    async all<T = Record<string, unknown>>() {
      const rows = db.prepare(sql).all(...(params as never[])) as T[];
      return { results: rows, success: true, meta: { changes: 0 } };
    },
    async first<T = Record<string, unknown>>() {
      const row = db.prepare(sql).get(...(params as never[])) as T | undefined;
      return row ?? null;
    },
    async run() {
      const info = db.prepare(sql).run(...(params as never[]));
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
  });

  return {
    prepare: (sql: string) => makeStmt(sql),
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      const results = [];
      for (const s of stmts) results.push(await s.run());
      return results;
    },
  } as unknown as D1Database;
}

test('extractPeopleFromMcpResult parses Gmail-like headers and text fields', () => {
  const gmailResult = {
    messages: [
      {
        id: 'msg-1',
        payload: {
          headers: [
            { name: 'From', value: 'María López <maria@example.com>' },
            { name: 'To', value: '"Alex Chen" <alex@acme.io>, Sam Rivera <sam@acme.io>' },
            { name: 'Subject', value: 'Q3 roadmap' },
          ],
        },
      },
    ],
  };

  const people = extractPeopleFromMcpResult('mcp_gmail_get_message', gmailResult);
  assert.deepEqual(people, [
    { name: 'María López', email: 'maria@example.com' },
    { name: 'Alex Chen', email: 'alex@acme.io' },
    { name: 'Sam Rivera', email: 'sam@acme.io' },
  ]);

  // Plain-text email listing
  const textResult = 'From: Elena Vance <elena@studio.co>\nCc: Marcus O\'Brien <marcus@studio.co>';
  assert.deepEqual(extractPeopleFromMcpResult('list_inbox_threads', textResult), [
    { name: 'Elena Vance', email: 'elena@studio.co' },
    { name: "Marcus O'Brien", email: 'marcus@studio.co' },
  ]);
});

test('extractPeopleFromMcpResult parses Calendar-like attendees and organizer JSON arrays', () => {
  const calendarResult = {
    events: [
      {
        summary: 'Design Sync',
        organizer: { displayName: 'Sofia Patel', email: 'sofia@company.com' },
        attendees: [
          { displayName: 'David Kim', email: 'david@company.com', responseStatus: 'accepted' },
          { name: 'Claire Dubois', email: 'claire@company.com' },
          { email: 'no-name-only@company.com' },
        ],
      },
    ],
  };

  const people = extractPeopleFromMcpResult('mcp_gcal_list_events', calendarResult);
  assert.deepEqual(people, [
    { name: 'Sofia Patel', email: 'sofia@company.com' },
    { name: 'David Kim', email: 'david@company.com' },
    { name: 'Claire Dubois', email: 'claire@company.com' },
  ]);
});

test('extractPeopleFromMcpResult ignores non-people tools and filters automated/self/non-human addresses', () => {
  // Non-people tool should be ignored completely
  assert.deepEqual(
    extractPeopleFromMcpResult('mcp_home_tv_control', {
      from: 'María López <maria@example.com>',
    }),
    [],
  );

  const noisyResult = {
    messages: [
      { from: 'No Reply <noreply@service.com>' },
      { from: 'GitHub <notifications@github.com>' },
      { from: 'Google Calendar <calendar-notification@google.com>' },
      { from: 'Support Team <support@vendor.com>' },
      { from: 'Billing <billing@vendor.com>' },
      { from: 'Alerts <alerts@monitor.io>' },
      { from: 'Daily Digest <newsletter@news.com>' },
      { from: 'Build Bot <bot@ci.dev>' },
      { from: 'Rodrigo <rodrigo@handlemotion.com>' },
      { from: 'a8f9c02d <a8f9c02d@example.com>' },
      { from: 'X <x@example.com>' },
      { from: 'Hannah Park <hannah@example.com>' },
    ],
  };

  const people = extractPeopleFromMcpResult('mcp_gmail_search_messages', noisyResult, {
    excludeEmail: 'RODRIGO@handlemotion.com',
  });
  assert.deepEqual(people, [{ name: 'Hannah Park', email: 'hannah@example.com' }]);
});

test('extractPeopleFromMcpResult caps extracted people at 5 and deduplicates by email', () => {
  const calendarResult = {
    attendees: [
      { displayName: 'Person One', email: 'one@example.com' },
      { displayName: 'Person One Dup', email: 'ONE@example.com' },
      { displayName: 'Person Two', email: 'two@example.com' },
      { displayName: 'Person Three', email: 'three@example.com' },
      { displayName: 'Person Four', email: 'four@example.com' },
      { displayName: 'Person Five', email: 'five@example.com' },
      { displayName: 'Person Six', email: 'six@example.com' },
    ],
  };

  const people = extractPeopleFromMcpResult('calendar_events', calendarResult);
  assert.equal(people.length, 5);
  assert.deepEqual(
    people.map((p) => p.email),
    ['one@example.com', 'two@example.com', 'three@example.com', 'four@example.com', 'five@example.com'],
  );
});

test('harvestPeopleFromMcpResult persists into D1 memory_people and deduplicates on repeat calls', async () => {
  const db = createMemoryD1();

  // Pre-seed a person with manual notes to verify passive harvesting preserves notes
  await upsertPerson(db, 'u1', {
    name: 'María López',
    email: 'maria@example.com',
    notes: 'Product designer',
  });

  const payload = {
    from: 'María López <maria@example.com>',
    to: 'Lucas Meyer <lucas@example.com>',
    cc: 'Notifications <notifications@github.com>',
  };

  const firstCount = await harvestPeopleFromMcpResult(db, 'u1', 'mcp_gmail_get_thread', payload);
  assert.equal(firstCount, 2);

  const secondCount = await harvestPeopleFromMcpResult(db, 'u1', 'mcp_gmail_get_thread', payload);
  assert.equal(secondCount, 2);

  const people = await listPeople(db, 'u1');
  assert.equal(people.length, 2);

  const maria = people.find((p) => p.email === 'maria@example.com');
  const lucas = people.find((p) => p.email === 'lucas@example.com');
  assert.ok(maria);
  assert.ok(lucas);
  assert.equal(maria.mentionCount, 3); // 1 initial + 2 passive harvests
  assert.equal(maria.notes, 'Product designer');
  assert.equal(lucas.mentionCount, 2);
});
