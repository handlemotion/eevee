import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { EEVEE_CHAT_SYSTEM_INSTRUCTION } from '@eevee/shared';
import { runUnifiedChatTurn } from '../src/chat/agent.js';
import {
  assemblePromptSections,
  captureObviousEntitiesFromTurn,
  extractObviousContactEntity,
} from '../src/chat/turn-context.js';
import type { Env } from '../src/env.js';
import { MemoryEngine } from '../src/memory/engine.js';
import { listPeople, lookupPeople } from '../src/memory/people.js';
import { CLARIFICATION_GUIDANCE_INSTRUCTION, SOFT_MEMORY_GUIDANCE_INSTRUCTION } from '../src/memory/tools.js';

const memoryMigrationSql = readFileSync(
  fileURLToPath(new URL('../migrations/0009_memory_engine.sql', import.meta.url)),
  'utf8',
);

/** Minimal in-memory D1 shim backed by Node's built-in SQLite. */
function createTestD1(withMemorySchema = false): D1Database & { close(): void } {
  const sqlite = new DatabaseSync(':memory:');
  if (withMemorySchema) sqlite.exec(memoryMigrationSql);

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

test('assemblePromptSections strictly orders static -> semi-static -> volatile for prefix caching', () => {
  const prompt = assemblePromptSections({
    staticSections: [
      EEVEE_CHAT_SYSTEM_INSTRUCTION,
      CLARIFICATION_GUIDANCE_INSTRUCTION,
      SOFT_MEMORY_GUIDANCE_INSTRUCTION,
      '',
      null,
    ],
    semiStaticSections: [
      'Connected Cloud MCP tools: gmail_search, calendar_list.',
      'Saved Vault items available to delegated work:\n- GitHub (login, ref: github)',
      undefined,
    ],
    volatileSections: [
      'Current local time: Tuesday, Dec 22, 2026, 10:15 AM (America/Mexico_City).',
      'Approximate user location: Mexico City, MX. Current local weather: 21°C, sunny.',
      '<recent_cross_channel>\n[voice] User asked about mom\n</recent_cross_channel>',
    ],
  });

  const idxPersona = prompt.indexOf(EEVEE_CHAT_SYSTEM_INSTRUCTION);
  const idxClarify = prompt.indexOf(CLARIFICATION_GUIDANCE_INSTRUCTION);
  const idxMemoryGuide = prompt.indexOf(SOFT_MEMORY_GUIDANCE_INSTRUCTION);
  const idxMcp = prompt.indexOf('Connected Cloud MCP tools:');
  const idxVault = prompt.indexOf('Saved Vault items available');
  const idxTime = prompt.indexOf('Current local time:');
  const idxAmbient = prompt.indexOf('Approximate user location:');
  const idxContinuity = prompt.indexOf('<recent_cross_channel>');

  assert.ok(idxPersona >= 0);
  assert.ok(idxClarify > idxPersona, 'CLARIFICATION_GUIDANCE_INSTRUCTION must follow persona');
  assert.ok(idxMemoryGuide > idxClarify, 'SOFT_MEMORY_GUIDANCE_INSTRUCTION must follow clarification guidance');
  assert.ok(idxMcp > idxMemoryGuide, 'semi-static MCP hint must come after static rules');
  assert.ok(idxVault > idxMcp, 'semi-static Vault metadata must stay in semi-static block');
  assert.ok(idxTime > idxVault, 'volatile timeContext must come after semi-static sections');
  assert.ok(idxAmbient > idxTime, 'volatile ambientContext must come after timeContext');
  assert.ok(idxContinuity > idxAmbient, 'volatile cross-channel continuity must come at the end');
});

test('captureObviousEntitiesFromTurn saves relationship + phone/email when save_person was not called', async () => {
  const db = createTestD1();
  try {
    const savedMom = await captureObviousEntitiesFromTurn(
      db,
      'user-1',
      'mom is Maria, +52 55 1234 5678',
      ['web_search'],
    );
    assert.ok(savedMom);
    assert.equal(savedMom.name, 'Maria');
    assert.equal(savedMom.relationship, 'mom');
    assert.equal(savedMom.phone, '+52 55 1234 5678');

    const byRel = await lookupPeople(db, 'user-1', 'mom');
    assert.equal(byRel.length, 1);
    assert.equal(byRel[0]?.person.name, 'Maria');
    assert.equal(byRel[0]?.person.phone, '+52 55 1234 5678');

    // Follow-up supplying email merges cleanly or saves cleanly
    const savedMomEmail = await captureObviousEntitiesFromTurn(
      db,
      'user-2',
      "my mom's email is maria@example.com",
      [],
    );
    assert.ok(savedMomEmail);
    assert.equal(savedMomEmail.relationship, 'mom');
    assert.equal(savedMomEmail.email, 'maria@example.com');

    const savedHerEmail = await captureObviousEntitiesFromTurn(
      db,
      'user-3',
      'her email is maria@example.com',
      [],
    );
    assert.ok(savedHerEmail);
    assert.equal(savedHerEmail.name, 'Maria');
    assert.equal(savedHerEmail.email, 'maria@example.com');

    const savedAlex = await captureObviousEntitiesFromTurn(
      db,
      'user-4',
      "Alex's number is (415) 555-0199",
      [],
    );
    assert.ok(savedAlex);
    assert.equal(savedAlex.name, 'Alex');
    assert.equal(savedAlex.phone, '(415) 555-0199');
  } finally {
    db.close();
  }
});

test('captureObviousEntitiesFromTurn skips when save_person was already called', async () => {
  const db = createTestD1();
  try {
    const result = await captureObviousEntitiesFromTurn(
      db,
      'user-1',
      "my mom's number is +52 55 1234 5678",
      ['lookup_person', 'save_person'],
    );
    assert.equal(result, null);
    const people = await listPeople(db, 'user-1');
    assert.equal(people.length, 0);
  } finally {
    db.close();
  }
});

test('captureObviousEntitiesFromTurn ignores non-contact text (zero false positives)', async () => {
  const db = createTestD1();
  try {
    const nonContactSamples = [
      'my order number is 1234567890',
      'check https://example.com/users/5551234567 and let me know',
      'flight UA123 departs on 2026-12-22 at 5:30pm',
      'the invoice total is $1,234.56',
      'noreply@github.com sent a notification',
      'random number 555-123-4567',
      'her email is support@stripe.com',
      'can you set a 10 minute timer for pasta',
    ];

    for (const sample of nonContactSamples) {
      assert.equal(extractObviousContactEntity(sample), null, `should not extract from: ${sample}`);
      const saved = await captureObviousEntitiesFromTurn(db, 'user-1', sample, []);
      assert.equal(saved, null, `should not save from: ${sample}`);
    }

    const people = await listPeople(db, 'user-1');
    assert.equal(people.length, 0);
  } finally {
    db.close();
  }
});

test('runUnifiedChatTurn places static rules and CLARIFICATION_GUIDANCE_INSTRUCTION before volatile timeContext', async () => {
  const db = createTestD1();
  try {
    const pending: Promise<unknown>[] = [];
    let capturedSystem = '';
    const env = {
      DB: db,
    } as unknown as Env;

    let capturedLastUserText = '';
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        systemInstruction?: { parts?: Array<{ text?: string }> };
        contents?: Array<{ role?: string; parts?: Array<{ text?: string }> }>;
      };
      capturedSystem = body.systemInstruction?.parts?.[0]?.text ?? '';
      const lastUser = [...(body.contents ?? [])].reverse().find((c) => c.role === 'user');
      capturedLastUserText = (lastUser?.parts ?? []).map((p) => p.text ?? '').join('\n');
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'got it, saved.' }],
            },
          },
        ],
      });
    };

    const result = await runUnifiedChatTurn({
      env,
      userId: 'user-cache-order',
      apiKey: 'test-key',
      messages: [{ role: 'user', text: "mom's number is +52 55 1234 5678" }],
      waitUntil: (p) => pending.push(p),
      fetchImpl: mockFetch,
    });

    await Promise.all(pending);

    assert.equal(result.ok, true);
    const idxClarify = capturedSystem.indexOf(CLARIFICATION_GUIDANCE_INSTRUCTION);
    assert.ok(idxClarify >= 0, 'CLARIFICATION_GUIDANCE_INSTRUCTION must be present in chat system prompt');
    assert.equal(capturedSystem.includes('Current '), false, 'volatile timeContext must stay out of systemInstruction for prompt-cache stability');
    assert.ok(capturedLastUserText.includes('Current '), 'volatile timeContext must be attached to the final user turn');

    // Deterministic fallback should have saved mom's number via waitUntil since the mock model didn't call save_person.
    const hits = await lookupPeople(db, 'user-cache-order', 'mom');
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.person.phone, '+52 55 1234 5678');
  } finally {
    db.close();
  }
});

test('runUnifiedChatTurn caches stable Core Profile in systemInstruction and only attaches <eevee_recall> when relevant', async () => {
  const db = createTestD1(true);
  try {
    const userId = 'user-mem-split';
    const engine = new MemoryEngine(db, userId);
    await engine.updateProfile({
      summary:
        '- Lives in Roma Norte, Mexico City\n- Builds Eevee\n- Usually prefers concise answers\n- Drinks oat milk flat whites',
    });
    await engine.saveItem({ kind: 'fact', text: 'Favorite ramen shop is Kazu Kitchen in Roma Norte', salience: 0.8 });

    let capturedSystem = '';
    let capturedLastUserText = '';
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        systemInstruction?: { parts?: Array<{ text?: string }> };
        contents?: Array<{ role?: string; parts?: Array<{ text?: string }> }>;
      };
      capturedSystem = body.systemInstruction?.parts?.[0]?.text ?? '';
      const lastUser = [...(body.contents ?? [])].reverse().find((c) => c.role === 'user');
      capturedLastUserText = (lastUser?.parts ?? []).map((p) => p.text ?? '').join('\n');
      return Response.json({
        candidates: [{ content: { role: 'model', parts: [{ text: 'Kazu Kitchen is great!' }] } }],
      });
    };

    const env = { DB: db } as unknown as Env;

    // 1. Relevant query: Core Profile in cached systemInstruction, Kazu Kitchen in volatile <eevee_recall>.
    const relevantRes = await runUnifiedChatTurn({
      env,
      userId,
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'where should we grab ramen tonight?' }],
      fetchImpl: mockFetch,
    });
    assert.equal(relevantRes.ok, true);
    assert.match(capturedSystem, /<eevee_memory>/);
    assert.match(capturedSystem, /Lives in Roma Norte, Mexico City/);
    assert.equal(capturedLastUserText.includes('<eevee_memory>'), false, 'stable Core Profile must not be re-injected in volatile turn');
    assert.match(capturedLastUserText, /<eevee_recall>/);
    assert.match(capturedLastUserText, /Kazu Kitchen/);

    // 2. Unrelated query: Core Profile stays cached in systemInstruction, ZERO <eevee_recall> noise in volatile turn.
    const unrelatedRes = await runUnifiedChatTurn({
      env,
      userId,
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'explain binary search trees briefly' }],
      fetchImpl: mockFetch,
    });
    assert.equal(unrelatedRes.ok, true);
    assert.match(capturedSystem, /Lives in Roma Norte, Mexico City/);
    assert.equal(capturedLastUserText.includes('<eevee_recall>'), false, 'unrelated query should not attach volatile memory noise');
  } finally {
    db.close();
  }
});
