import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildCrossChannelContinuityContext,
  recordVoiceSessionTurns,
} from '../src/memory/continuity.js';
import {
  computeDecayScore,
  MemoryEngine,
  parseConsolidationResponse,
  sanitizeFtsQuery,
} from '../src/memory/engine.js';
import { executeMemoryTool } from '../src/memory/tools.js';
import { lookupPeople, upsertPerson } from '../src/memory/people.js';

const migrationSql = readFileSync(
  fileURLToPath(new URL('../migrations/0009_memory_engine.sql', import.meta.url)),
  'utf8',
);

/** Minimal in-memory D1 shim backed by Node's built-in SQLite (with FTS5). */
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

test('0009_memory_engine migration creates tables, FTS5 index, and triggers', async () => {
  const db = createTestD1();
  const tables = await db
    .prepare(
      "select name from sqlite_master where name in ('memory_profiles', 'memory_items', 'memory_items_fts') order by name",
    )
    .all<{ name: string }>();
  assert.deepEqual(
    (tables.results ?? []).map((r) => r.name),
    ['memory_items', 'memory_items_fts', 'memory_profiles'],
  );
  const triggers = await db
    .prepare("select name from sqlite_master where type = 'trigger' order by name")
    .all<{ name: string }>();
  assert.equal((triggers.results ?? []).length, 3);
  db.close();
});

test('MemoryEngine saves, deduplicates by reinforcing, searches via FTS5, and isolates users', async () => {
  const db = createTestD1();
  let clock = 1_700_000_000_000;
  const userA = new MemoryEngine(db, 'user-a', { now: () => clock });
  const userB = new MemoryEngine(db, 'user-b', { now: () => clock });

  const first = await userA.saveItem({
    kind: 'preference',
    text: 'Prefers oat milk flat whites in the morning',
    source: 'explicit',
    sourceDeviceId: 'macbook-pro',
  });
  assert.equal(first.mentionCount, 1);

  clock += 60_000;
  const dup = await userA.saveItem({
    kind: 'preference',
    text: 'prefers oat milk flat whites in the morning!',
    source: 'auto',
  });
  assert.equal(dup.id, first.id, 'normalized duplicate should reinforce instead of creating a second row');
  assert.equal(dup.mentionCount, 2);

  await userB.saveItem({ kind: 'fact', text: 'Lives in Seattle and drinks oat milk' });

  const hitsA = await userA.searchItems({ text: 'oat milk' });
  assert.equal(hitsA.length, 1);
  assert.equal(hitsA[0]?.item.id, first.id);

  const hitsB = await userB.searchItems({ text: 'oat milk' });
  assert.equal(hitsB.length, 1);
  assert.match(hitsB[0]?.item.text ?? '', /Seattle/);
  db.close();
});

test('Episodic TTL expiry and decay scoring naturally fade old events', async () => {
  const db = createTestD1();
  const DAY = 24 * 60 * 60 * 1000;
  let clock = 1_700_000_000_000;
  const engine = new MemoryEngine(db, 'user-1', { now: () => clock });

  const episode = await engine.saveItem({
    kind: 'episode',
    text: 'Stressed about Friday production deploy',
    salience: 0.7,
    ttlDays: 7,
  });
  const fact = await engine.saveItem({
    kind: 'fact',
    text: 'Works on the Eevee voice assistant',
    salience: 0.7,
  });

  // 3 days later: both active, fact decays slower than episode
  clock += 3 * DAY;
  assert.ok(computeDecayScore(fact, clock) > computeDecayScore(episode, clock));
  assert.equal((await engine.listActiveItems()).length, 2);

  // 8 days later: episode expired, fact remains active
  clock += 5 * DAY;
  const remaining = await engine.listActiveItems();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]?.id, fact.id);
  assert.equal((await engine.searchItems({ text: 'deploy' })).length, 0);
  db.close();
});

test('buildSessionMemoryContext combines Core Profile and recent items and respects enabled=false', async () => {
  const db = createTestD1();
  const engine = new MemoryEngine(db, 'user-1');

  assert.equal(await engine.buildSessionMemoryContext(), '');

  await engine.updateProfile({
    summary: '- Based in Austin\n- Usually prefers concise spoken replies',
  });
  await engine.saveItem({ kind: 'thread', text: 'Shipping cross-device memory for Eevee' });
  // Verbatim match already in profile should not be repeated in Recent notes.
  await engine.saveItem({ kind: 'fact', text: 'Based in Austin' });

  const ctx = await engine.buildSessionMemoryContext();
  assert.match(ctx, /<eevee_memory>/);
  assert.match(ctx, /Background awareness:/);
  assert.match(ctx, /Based in Austin/);
  assert.match(ctx, /\[thread\] Shipping cross-device memory for Eevee/);
  assert.equal(ctx.includes('[fact] Based in Austin'), false);

  await engine.updateProfile({ enabled: false });
  assert.equal(await engine.buildSessionMemoryContext(), '');
  db.close();
});

test('ingestSession applies conservative ADD/REINFORCE/UPDATE/ARCHIVE mutations and caps at 3', async () => {
  const db = createTestD1();
  const engine = new MemoryEngine(db, 'user-1');

  const existingHabit = await engine.saveItem({
    kind: 'habit',
    text: 'Runs every morning before work',
    salience: 0.5,
  });
  const oldThread = await engine.saveItem({
    kind: 'thread',
    text: 'Planning a trip to Chicago',
    salience: 0.6,
  });
  const oldFact = await engine.saveItem({
    kind: 'fact',
    text: 'Uses Neovim as primary editor',
    salience: 0.6,
  });

  // Short transcript is skipped without calling Gemini.
  let fetchCalls = 0;
  const skipped = await engine.ingestSession({
    turns: [{ source: 'user', text: 'hi' }],
    apiKey: 'test-key',
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('should not be called');
    },
  });
  assert.equal(skipped.skipped, true);
  assert.equal(fetchCalls, 0);

  // Full session returns 4 operations; engine must cap at 3 and update profile lightly.
  const mockFetch: typeof fetch = async () => {
    fetchCalls += 1;
    const plan = {
      operations: [
        { op: 'REINFORCE', id: existingHabit.id, salienceDelta: 0.1 },
        { op: 'UPDATE', id: oldFact.id, text: 'Switched to Cursor as primary editor', kind: 'fact' },
        { op: 'ARCHIVE', id: oldThread.id, reason: 'trip completed' },
        { op: 'ADD', kind: 'episode', text: 'This fourth op should be ignored by the cap of 3' },
      ],
      profileSummary: '- Morning runner\n- Uses Cursor for coding',
    };
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const result = await engine.ingestSession({
    turns: [
      { source: 'user', text: 'Just got back from my morning run and I switched from Neovim to Cursor today.' },
      { source: 'model', text: 'Nice run! How are you liking Cursor so far?' },
      { source: 'user', text: 'Really enjoying it, and my Chicago trip wrapped up great.' },
    ],
    deviceId: 'mac-mini',
    apiKey: 'test-key',
    fetchImpl: mockFetch,
  });

  assert.equal(fetchCalls, 1);
  assert.equal(result.skipped, false);
  assert.equal(result.applied, 3);
  assert.equal(result.profileUpdated, true);

  const active = await engine.listActiveItems();
  assert.equal(active.length, 2, 'reinforced habit + superseded fact active; archived thread + capped 4th op absent');
  assert.ok(active.some((m) => m.id === existingHabit.id && m.mentionCount === 2));
  assert.ok(active.some((m) => m.text === 'Switched to Cursor as primary editor'));

  const profile = await engine.getProfile();
  assert.equal(profile.summary, '- Morning runner\n- Uses Cursor for coding');
  assert.equal(profile.revision, 1);
  assert.ok(profile.lastConsolidatedAt !== null);
  db.close();
});

test('Live memory tools (remember, recall_memory, forget_memory) work end-to-end', async () => {
  const db = createTestD1();
  const engine = new MemoryEngine(db, 'user-1');

  const saved = await executeMemoryTool(engine, 'remember', {
    text: 'Allergic to peanuts',
    kind: 'fact',
  });
  assert.equal(saved.isError, false);

  const recalled = await executeMemoryTool(engine, 'recall_memory', { query: 'peanuts' });
  assert.equal(recalled.isError, false);
  const memories = (recalled.result as { memories: Array<{ text: string }> }).memories;
  assert.equal(memories.length, 1);
  assert.equal(memories[0]?.text, 'Allergic to peanuts');

  const forgotten = await executeMemoryTool(engine, 'forget_memory', { query: 'peanuts' });
  assert.equal(forgotten.isError, false);
  assert.equal((forgotten.result as { forgottenCount: number }).forgottenCount, 1);

  const afterForget = await executeMemoryTool(engine, 'recall_memory', { query: 'peanuts' });
  assert.equal((afterForget.result as { memories: unknown[] }).memories.length, 0);
  db.close();
});

test('parseConsolidationResponse and sanitizeFtsQuery handle noisy inputs safely', () => {
  assert.equal(sanitizeFtsQuery('  "hello" OR * world! '), '"hello"* OR "OR"* OR "world"*');
  assert.equal(sanitizeFtsQuery('   ...   '), '');

  const parsed = parseConsolidationResponse('```json\n{"operations":[{"op":"ADD","kind":"habit","text":"Drinks green tea at 3pm"}],"profileSummary":null}\n```');
  assert.equal(parsed.operations.length, 1);
  assert.equal(parsed.profileSummary, null);

  assert.deepEqual(parseConsolidationResponse('not valid json'), {
    operations: [],
    profileSummary: null,
  });
});

test('MemoryEngine v2: hybrid semantic recall + semantic dedup find paraphrases with zero keyword overlap', async () => {
  const db = createTestD1();
  const embedFn = async (text: string) => {
    const t = text.toLowerCase();
    // Deterministic 3-dim concept vectors: [dental, travel, coding]
    if (/dentist|morales|tooth|molar/.test(t)) return { model: 'test-emb', vector: [0.98, 0.1, 0.05] };
    if (/flight|monterrey|airport/.test(t)) return { model: 'test-emb', vector: [0.05, 0.99, 0.05] };
    return { model: 'test-emb', vector: [0.05, 0.05, 0.99] };
  };

  const engine = new MemoryEngine(db, 'user-v2', { embeddings: { embedFn } });
  const dentist = await engine.saveItem({ kind: 'fact', text: 'Dr. Morales is Rodrigo’s dentist in Polanco', salience: 0.8 });
  await engine.saveItem({ kind: 'episode', text: 'Booked flight to Monterrey for Friday', salience: 0.7 });

  // Paraphrase save with cosine >= 0.88 should reinforce rather than duplicate.
  const deduped = await engine.saveItem({ kind: 'fact', text: 'Rodrigo goes to Dr. Morales for dental tooth care' });
  assert.equal(deduped.id, dentist.id);
  assert.equal(deduped.mentionCount, 2);

  // Zero-lexical-overlap semantic query ("tooth appointment") must still recall Dr. Morales!
  const hits = await engine.searchItems({ text: 'tooth appointment', limit: 3 });
  assert.ok(hits.length >= 1);
  assert.equal(hits[0]?.item.id, dentist.id);
  db.close();
});

test('MemoryEngine v2: query-aware buildSessionMemoryContext surfaces Open loops and Relevant memories', async () => {
  const db = createTestD1();
  const engine = new MemoryEngine(db, 'user-ctx');
  await engine.updateProfile({ summary: '- Lives in Mexico City' });
  await engine.saveItem({ kind: 'thread', text: 'Waiting on Alex to reply about the design contract', salience: 0.85 });
  await engine.saveItem({ kind: 'fact', text: 'Favorite late-night ramen spot is Kazu Kitchen in Roma Norte', salience: 0.7 });
  await engine.saveItem({ kind: 'fact', text: 'Uses a Keychron mechanical keyboard', salience: 0.6 });

  const ctx = await engine.buildSessionMemoryContext({ queryText: 'ramen', maxRecentItems: 2 });
  assert.match(ctx, /Background awareness:/);
  assert.match(ctx, /Open loops:\n- \[thread\] Waiting on Alex/);
  assert.match(ctx, /Relevant to right now:\n- \[fact\] Favorite late-night ramen spot/);
  db.close();
});

test('MemoryEngine v2: Spanish accent-folding works in sanitizeFtsQuery and FTS recall', async () => {
  const db = createTestD1();
  const engine = new MemoryEngine(db, 'user-es');
  await engine.saveItem({ kind: 'fact', text: 'Mi mamá vive en Monterrey, México' });

  const q = sanitizeFtsQuery('¿qué dijo mi mama sobre Mexico?');
  assert.match(q, /"mama"\*/i);
  assert.match(q, /"Mexico"\*/i);

  const hits = await engine.searchItems({ text: 'mama Mexico' });
  assert.equal(hits.length, 1);
  db.close();
});

test('MemoryEngine v2: ingestTaskOutcome distills completed tasks with deterministic fallback', async () => {
  const db = createTestD1();
  const engine = new MemoryEngine(db, 'user-task');

  // Deterministic fallback when no LLM credentials are passed
  const fallback = await engine.ingestTaskOutcome({
    taskId: 't-1',
    description: 'Check flight status for AM 402 to Monterrey',
    result: 'Aeromexico flight AM 402 to Monterrey is on time, departing at 6:15 PM from Terminal 2.',
  });
  assert.equal(fallback.skipped, false);
  assert.equal(fallback.applied, 1);

  const items = await engine.listActiveItems();
  assert.equal(items.length, 1);
  assert.match(items[0]!.text, /Monterrey/);
  db.close();
});

test('Cross-channel continuity shares recent turns between Voice Calls and Chat immediately', async () => {
  const db = createTestD1();
  const now = 1_760_000_000_000;

  // Create chat_messages table as in production and insert a recent chat turn.
  await db
    .prepare(
      `create table if not exists chat_messages (
        id text primary key,
        user_id text not null,
        role text not null,
        text text not null,
        source text not null default 'text',
        error integer not null default 0,
        created_at integer not null
      )`,
    )
    .run();
  await db
    .prepare('insert into chat_messages (id, user_id, role, text, created_at) values (?, ?, ?, ?, ?)')
    .bind('m-1', 'user-x', 'user', 'Find a good ramen spot in Roma Norte for tonight', now - 120_000)
    .run();
  await db
    .prepare('insert into chat_messages (id, user_id, role, text, created_at) values (?, ?, ?, ?, ?)')
    .bind('m-2', 'user-x', 'model', 'Kazu Kitchen is open until 11pm tonight.', now - 110_000)
    .run();

  // Record a voice call right after.
  const saved = await recordVoiceSessionTurns(
    db,
    'user-x',
    'call-1',
    [
      { source: 'user', text: 'Hey book Kazu Kitchen for 8pm for two people', at: now - 40_000 },
      { source: 'model', text: 'On it, I will check 8pm availability at Kazu Kitchen.', at: now - 35_000 },
    ],
    now,
  );
  assert.equal(saved, 2);

  // Next chat message immediately sees the voice call transcript!
  const chatCtx = await buildCrossChannelContinuityContext(db, 'user-x', {
    currentChannel: 'chat',
    nowMs: now,
  });
  assert.match(chatCtx, /<recent_cross_channel>/);
  assert.match(chatCtx, /\[voice, .*\] User: Hey book Kazu Kitchen for 8pm/);

  // Next voice call immediately sees BOTH the earlier chat messages AND the previous voice call!
  const voiceCtx = await buildCrossChannelContinuityContext(db, 'user-x', {
    currentChannel: 'voice',
    nowMs: now,
  });
  assert.match(voiceCtx, /\[chat, 2m ago\] User: Find a good ramen spot/);
  assert.match(voiceCtx, /\[voice, .*\] User: Hey book Kazu Kitchen for 8pm/);
  db.close();
});

test('People / Contact Resolver deduplicates, resolves bilingual nicknames, and seeds into session memory', async () => {
  const db = createTestD1();
  const engine = new MemoryEngine(db, 'user-p');

  // Save via direct API, then update/merge via live tool using accent-folded name.
  const first = await upsertPerson(db, 'user-p', {
    name: 'María González',
    relationship: 'mom',
    aliases: ['mamá', 'mami'],
    phone: '+52 55 1234 5678',
  });
  assert.equal(first.mentionCount, 1);

  const toolSave = await executeMemoryTool(engine, 'save_person', {
    name: 'Maria Gonzalez',
    email: 'maria@example.com',
    notes: 'Lives in Guadalajara',
  });
  assert.equal(toolSave.isError, false);
  const savedPerson = (toolSave.result as { person: { id: string; email: string | null } }).person;
  assert.equal(savedPerson.id, first.id, 'accent-folded name should merge into existing person');
  assert.equal(savedPerson.email, 'maria@example.com');

  await upsertPerson(db, 'user-p', {
    name: 'Dr. Carlos Ruiz',
    relationship: 'dentist',
    phone: '55-9876-5432',
    notes: 'Clinic in Polanco',
  });

  // Bilingual alias & relationship lookups
  const momHits = await lookupPeople(db, 'user-p', 'mamá');
  assert.equal(momHits.length, 1);
  assert.equal(momHits[0]?.person.email, 'maria@example.com');
  assert.equal(momHits[0]?.person.phone, '+52 55 1234 5678');
  assert.equal(momHits[0]?.person.mentionCount, 2);

  const dentistTool = await executeMemoryTool(engine, 'lookup_person', { query: 'dentist' });
  assert.equal(dentistTool.isError, false);
  const foundPeople = (dentistTool.result as { people: Array<{ name: string }> }).people;
  assert.equal(foundPeople[0]?.name, 'Dr. Carlos Ruiz');

  // Passive seeding into <eevee_memory>
  const ctx = await engine.buildSessionMemoryContext();
  assert.match(ctx, /People you know:/);
  assert.match(ctx, /María González \(mom\)/);
  assert.match(ctx, /Dr\. Carlos Ruiz \(dentist\)/);
  db.close();
});

test('MemoryEngine.runHygienePass expires TTL items, collapses near-duplicates, and prunes stale auto episodes', async () => {
  const db = createTestD1();
  const DAY = 24 * 60 * 60 * 1000;
  let clock = 1_700_000_000_000;
  const engine = new MemoryEngine(db, 'user-h', { now: () => clock });

  // 1. Short TTL item that will expire
  const temp = await engine.saveItem({
    kind: 'episode',
    text: 'Picking up dry cleaning tomorrow afternoon',
    ttlDays: 2,
    salience: 0.4,
    source: 'auto',
  });

  // 2. Near-duplicate preferences (high Jaccard overlap, not exact match)
  const prefA = await engine.saveItem({
    kind: 'preference',
    text: 'Prefers oat milk flat whites every morning',
    salience: 0.7,
    source: 'explicit',
  });
  await engine.saveItem({
    kind: 'preference',
    text: 'Prefers oat milk flat whites in the morning always',
    salience: 0.55,
    source: 'auto',
  });

  // 3. Old low-salience auto episode without TTL that decays below 0.08
  const staleEpisode = await engine.saveItem({
    kind: 'episode',
    text: 'Walked past a street taco stand on Reforma',
    ttlDays: null,
    salience: 0.15,
    source: 'auto',
  });

  // 4. Explicit fact that must NEVER be pruned even after 60 days
  const coreFact = await engine.saveItem({
    kind: 'fact',
    text: 'Lives in Mexico City',
    salience: 0.85,
    source: 'explicit',
  });

  // Advance clock by 45 days
  clock += 45 * DAY;

  const stats = await engine.runHygienePass();
  assert.equal(stats.expired, 1);
  assert.equal(stats.deduped, 1);
  assert.equal(stats.pruned, 1);

  const remaining = await engine.listActiveItems({ limit: 50 });
  const ids = new Set(remaining.map((i) => i.id));
  assert.equal(ids.has(temp.id), false, 'expired TTL item should be archived');
  assert.equal(ids.has(staleEpisode.id), false, 'heavily decayed auto episode should be pruned');
  assert.equal(ids.has(coreFact.id), true, 'explicit core fact must remain active');
  assert.equal(ids.has(prefA.id), true, 'stronger preference should be kept');

  const keptPref = remaining.find((i) => i.id === prefA.id);
  assert.equal(keptPref?.mentionCount, 2, 'merged duplicate should sum mention counts');
  db.close();
});

test('MemoryEngine v3: single People header, stable vs dynamic cache split, relevance gating, and age cues', async () => {
  const db = createTestD1();
  const DAY = 24 * 60 * 60 * 1000;
  let clock = 1_760_000_000_000;
  const engine = new MemoryEngine(db, 'user-v3', { now: () => clock });

  await engine.updateProfile({
    summary:
      '- Lives in Mexico City (Roma Norte)\n- Works as a software engineer building Eevee\n- Usually prefers concise answers\n- Drinks oat milk flat whites in the morning',
  });
  await upsertPerson(db, 'user-v3', {
    name: 'María González',
    relationship: 'mom',
    phone: '+52 55 1234 5678',
  });
  // Insert Valeria older than 7 other colleagues so she sits outside the top-6 core people
  // and only surfaces dynamically when mentioned by name.
  await upsertPerson(
    db,
    'user-v3',
    {
      name: 'Valeria Soto',
      email: 'valeria@studio.mx',
      notes: 'Architect for kitchen remodel',
    },
    clock - 10_000,
  );
  for (let i = 1; i <= 7; i += 1) {
    await upsertPerson(
      db,
      'user-v3',
      {
        name: `Colleague ${i}`,
        email: `colleague${i}@acme.com`,
      },
      clock + i * 1_000,
    );
  }

  await engine.saveItem({ kind: 'thread', text: 'Waiting on Alex to reply about the design contract', salience: 0.85 });
  await engine.saveItem({ kind: 'fact', text: 'Favorite ramen place is Kazu Kitchen in Roma Norte', salience: 0.75 });
  await engine.saveItem({ kind: 'fact', text: 'Prefers oat milk flat whites in the morning', salience: 0.7 });

  // Advance 3 days so the thread gets a natural age cue.
  clock += 3 * DAY;

  const ramenSeed = await engine.loadSessionMemorySeed({ queryText: 'where should we get ramen tonight?' });
  assert.equal(ramenSeed.enabled, true);
  // Single "People you know:" header (no duplicate header regression).
  assert.equal((ramenSeed.stableContext.match(/People you know:/g) ?? []).length, 1);
  assert.equal((ramenSeed.context.match(/People you know:/g) ?? []).length, 1);
  // Core profile & Open loops live in cacheable stableContext; query-relevant hits live in dynamicContext.
  assert.match(ramenSeed.stableContext, /Background awareness:/);
  assert.match(ramenSeed.stableContext, /María González \(mom\)/);
  // Open loops in stableContext use a fixed UTC date instead of hourly-changing relative age ("3d ago").
  assert.match(ramenSeed.stableContext, /Waiting on Alex.*\(\d{4}-\d{2}-\d{2}\)/);
  // Advancing the clock by 6 hours must leave stableContext byte-for-byte identical (no prompt-cache bust).
  clock += 6 * 60 * 60 * 1000;
  const laterSeed = await engine.loadSessionMemorySeed({ queryText: 'where should we get ramen tonight?' });
  assert.equal(laterSeed.stableContext, ramenSeed.stableContext);
  // Rich Core Profile should suppress unrelated Recent notes dump and deduplicate oat milk via token overlap.
  assert.equal(ramenSeed.stableContext.includes('Recent notes:'), false);
  assert.equal(ramenSeed.stableContext.includes('Kazu Kitchen'), false);
  assert.match(ramenSeed.dynamicContext, /<eevee_recall>/);
  assert.match(ramenSeed.dynamicContext, /Kazu Kitchen/);

  // Mentioning a non-core contact surfaces them in dynamicContext.
  const valeriaSeed = await engine.loadSessionMemorySeed({ queryText: 'can you email Valeria about the kitchen?' });
  assert.match(valeriaSeed.dynamicContext, /Valeria Soto/);

  // Unrelated query produces EMPTY dynamicContext (zero irrelevant memory noise next to user message).
  const unrelatedSeed = await engine.loadSessionMemorySeed({ queryText: 'explain how quicksort partitioning works' });
  assert.equal(unrelatedSeed.dynamicContext, '');
  db.close();
});

test('MemoryEngine v3: BM25 ranking is not inverted and multi-term exact match beats weak single-term match', async () => {
  const db = createTestD1();
  const engine = new MemoryEngine(db, 'user-bm25');

  const weak = await engine.saveItem({
    kind: 'fact',
    text: 'Likes listening to electronic music while working late on side projects in the studio',
    salience: 0.9,
  });
  const strong = await engine.saveItem({
    kind: 'fact',
    text: 'Passport expires in November 2027 and is stored in the office safe',
    salience: 0.6,
  });

  const hits = await engine.searchItems({ text: 'passport office safe expires', limit: 5 });
  assert.ok(hits.length >= 1);
  assert.equal(hits[0]?.item.id, strong.id, 'exact multi-term match must rank #1 over high-salience weak hit');
  assert.ok(!hits.some((h) => h.item.id === weak.id));
  db.close();
});

test('MemoryEngine v3: forgetByQuery removes shadow history from Core Profile as well as active items', async () => {
  const db = createTestD1();
  const engine = new MemoryEngine(db, 'user-forget');

  await engine.updateProfile({
    summary: '- Lives in Austin, Texas\n- Drinks oat milk flat whites\n- Works on Eevee',
  });
  await engine.saveItem({ kind: 'fact', text: 'Lives in Austin, Texas', salience: 0.85 });

  const archived = await engine.forgetByQuery('Austin Texas');
  assert.equal(archived.length, 1);

  const profileAfter = await engine.getProfile();
  assert.equal(profileAfter.summary.includes('Austin'), false, 'forgotten fact must be stripped from Core Profile');
  assert.match(profileAfter.summary, /oat milk/);
  assert.match(profileAfter.summary, /Works on Eevee/);
  db.close();
});

test('MemoryEngine v3: asymmetric Gemini taskType (RETRIEVAL_DOCUMENT vs RETRIEVAL_QUERY) and slow-embedding fallback', async () => {
  const db = createTestD1();
  const seenTaskTypes: string[] = [];

  const mockFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { taskType?: string };
    if (body.taskType) seenTaskTypes.push(body.taskType);
    return Response.json({ embedding: { values: [0.9, 0.1, 0.05] } });
  };

  const engine = new MemoryEngine(db, 'user-tasktype', {
    embeddings: { geminiApiKey: 'test-gemini-key', fetchImpl: mockFetch },
  });
  await engine.updateProfile({ summary: '- Lives in CDMX' });
  await engine.saveItem({ kind: 'fact', text: 'Dr. Morales is the family dentist in Polanco' });
  await engine.searchItems({ text: 'tooth checkup' });

  assert.deepEqual(seenTaskTypes, ['RETRIEVAL_DOCUMENT', 'RETRIEVAL_QUERY']);

  // Now simulate a hung embedding API: loadSessionMemorySeed must still return Core Profile + FTS hits!
  const slowEngine = new MemoryEngine(db, 'user-tasktype', {
    embeddings: {
      geminiApiKey: 'test-gemini-key',
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    },
  });
  const seed = await slowEngine.loadSessionMemorySeed({
    queryText: 'dentist Morales Polanco',
    semanticTimeoutMs: 40,
  });
  assert.equal(seed.enabled, true);
  assert.match(seed.stableContext, /Lives in CDMX/);
  assert.match(seed.dynamicContext, /Dr\. Morales/);
  db.close();
});

test('MemoryEngine v3: conflict-aware consolidation surfaces older (>20th) contradicted items and anchors TODAY date', async () => {
  const db = createTestD1();
  let clock = Date.UTC(2026, 11, 28, 12, 0, 0);
  const engine = new MemoryEngine(db, 'user-conflict', { now: () => clock });

  // Save an old fact FIRST, then 22 newer unrelated facts so it falls outside the recent-20 window.
  const oldFact = await engine.saveItem({ kind: 'fact', text: 'Lives in Guadalajara, Jalisco', salience: 0.8 });
  for (let i = 1; i <= 22; i += 1) {
    clock += 1_000;
    await engine.saveItem({ kind: 'fact', text: `Unrelated hobby note number ${i} about photography`, salience: 0.5 });
  }

  let capturedPrompt = '';
  const mockFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      contents?: Array<{ parts?: Array<{ text?: string }> }>;
    };
    capturedPrompt = body.contents?.[0]?.parts?.[0]?.text ?? '';
    return Response.json({
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  operations: [{ op: 'UPDATE', id: oldFact.id, text: 'Moved from Guadalajara to Monterrey in Dec 2026', kind: 'fact' }],
                  profileSummary: null,
                }),
              },
            ],
          },
        },
      ],
    });
  };

  const res = await engine.ingestSession({
    channel: 'chat',
    turns: [
      { source: 'user', text: 'I finally moved out of Guadalajara and settled in Monterrey today!' },
      { source: 'model', text: 'Congrats on the move to Monterrey!' },
    ],
    apiKey: 'test-key',
    fetchImpl: mockFetch,
  });

  assert.equal(res.applied, 1);
  assert.match(capturedPrompt, /TODAY: 2026-12-28/);
  assert.match(capturedPrompt, /RECENT CHAT CONVERSATION:/);
  assert.ok(capturedPrompt.includes(oldFact.id), 'conflict-aware recall must include older Guadalajara fact in consolidation prompt');

  const active = await engine.listActiveItems({ limit: 50 });
  assert.equal(active.some((m) => m.id === oldFact.id), false, 'old Guadalajara fact should be superseded');
  assert.equal(active.some((m) => m.text.includes('Monterrey')), true);
  db.close();
});

test('MemoryEngine v3: gemini-embedding-001 cosine cone calibration filters unrelated ~0.62 hits and preserves monotonic hybrid boost', async () => {
  const db = createTestD1();
  // Simulate gemini-embedding-001 where unrelated English texts sit around cosine 0.61 while real matches sit >= 0.74.
  const embedFn = async (text: string) => {
    const t = text.toLowerCase();
    if (t.includes('ramen') || t.includes('noodle')) {
      return { model: 'gemini-embedding-001', vector: [0.85, 0.52, 0.05] };
    }
    if (t.includes('passport') || t.includes('travel')) {
      return { model: 'gemini-embedding-001', vector: [0.55, 0.83, 0.05] };
    }
    // Unrelated query (~0.61 cosine with both stored vectors)
    return { model: 'gemini-embedding-001', vector: [0.43, 0.43, 0.79] };
  };

  const engine = new MemoryEngine(db, 'user-gem-cal', { embeddings: { embedFn } });
  const ramen = await engine.saveItem({ kind: 'fact', text: 'Favorite ramen spot is Kazu Kitchen', salience: 0.7 });
  await engine.saveItem({ kind: 'fact', text: 'Passport expires in November 2027', salience: 0.7 });

  const unrelated = await engine.searchItems({ text: 'explain binary search trees', limit: 5 });
  assert.equal(unrelated.length, 0, 'unrelated ~0.61 cosine vectors must be filtered out for gemini-embedding-001');

  const semanticOnly = await engine.searchItems({ text: 'good noodle spot', limit: 5 });
  assert.equal(semanticOnly.length, 1);
  assert.equal(semanticOnly[0]?.item.id, ramen.id);

  const hybrid = await engine.searchItems({ text: 'ramen noodle spot', limit: 5 });
  assert.equal(hybrid.length, 1);
  assert.equal(hybrid[0]?.item.id, ramen.id);
  assert.ok(
    (hybrid[0]?.score ?? 0) >= (semanticOnly[0]?.score ?? 0),
    'hybrid lexical+semantic match must never score below semantic-only match',
  );
  db.close();
});
