import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  EEVEE_CHAT_SYSTEM_INSTRUCTION,
  EEVEE_VOICE_SYSTEM_INSTRUCTION,
  stripChatMarkdown,
} from '@eevee/shared';
import { runUnifiedChatTurn } from '../src/chat/agent.js';
import {
  evaluateInlineDelegationRedirect,
  selectAdaptiveThinkingLevel,
  StreamingMarkdownCleaner,
} from '../src/chat/routing.js';
import {
  assemblePromptSections,
  captureObviousEntitiesFromTurn,
} from '../src/chat/turn-context.js';
import type { Env } from '../src/env.js';
import {
  runEdgeChatTurn,
  truncateToolResult,
  type GeminiContent,
  type GeminiContentPart,
} from '../src/chat/edge-chat.js';
import {
  buildCrossChannelContinuityContext,
  recordVoiceSessionTurns,
} from '../src/memory/continuity.js';
import { listPeople, lookupPeople } from '../src/memory/people.js';
import {
  CLARIFICATION_GUIDANCE_INSTRUCTION,
  SOFT_MEMORY_GUIDANCE_INSTRUCTION,
} from '../src/memory/tools.js';
import { PROACTIVE_FOLLOW_THROUGH_GUIDANCE } from '../src/proactive/tools.js';

const memoryMigrationSql = readFileSync(
  fileURLToPath(new URL('../migrations/0009_memory_engine.sql', import.meta.url)),
  'utf8',
);

/** Minimal in-memory D1 shim backed by Node's built-in SQLite (with MemoryEngine schema). */
function createTestD1(): D1Database & { close(): void } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(memoryMigrationSql);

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

function makeGeminiResponse(parts: GeminiContentPart[]): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { role: 'model', parts } }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function makeEvalEnv(
  db: D1Database,
  opts?: {
    onTaskCreate?: (payload: Record<string, unknown>) => { status: number; body: Record<string, unknown> };
    onWatchCreate?: (payload: Record<string, unknown>) => Record<string, unknown>;
  },
): Env {
  return {
    DB: db,
    TASKS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async (_url: string, init?: RequestInit) => {
            const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            const res = opts?.onTaskCreate
              ? opts.onTaskCreate(payload)
              : { status: 202, body: { taskId: 'task-eval-1', status: 'queued' } };
            return Response.json(res.body, { status: res.status });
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
              return Response.json({ watches: [], recentAlerts: [] });
            }
            const payload = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
            return Response.json(
              opts?.onWatchCreate
                ? opts.onWatchCreate(payload)
                : { ok: true, watch: { id: 'watch-eval-1', ...payload } },
            );
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  } as unknown as Env;
}

// =============================================================================
// 1. Clarify-Once & People Resolution
// =============================================================================

test('eval[clarify-once]: prompt includes CLARIFICATION_GUIDANCE_INSTRUCTION and lookup_person/save_person declarations', async () => {
  const db = createTestD1();
  try {
    let capturedSystem = '';
    let declaredToolNames: string[] = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        systemInstruction?: { parts?: Array<{ text?: string }> };
        tools?: Array<{ functionDeclarations?: Array<{ name?: string }> }>;
      };
      capturedSystem = body.systemInstruction?.parts?.[0]?.text ?? '';
      declaredToolNames = (body.tools ?? [])
        .flatMap((t) => t.functionDeclarations ?? [])
        .map((d) => d.name ?? '')
        .filter(Boolean);
      return makeGeminiResponse([{ text: 'hey, what can i help with?' }]);
    };

    const result = await runUnifiedChatTurn({
      env: makeEvalEnv(db),
      userId: 'eval-clarify-1',
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'hey eevee' }],
      location: null,
      fetchImpl: mockFetch,
    });

    assert.equal(result.ok, true);
    assert.ok(
      capturedSystem.includes(CLARIFICATION_GUIDANCE_INSTRUCTION),
      'System prompt must include CLARIFICATION_GUIDANCE_INSTRUCTION',
    );
    assert.match(CLARIFICATION_GUIDANCE_INSTRUCTION, /resolve first/i);
    assert.match(CLARIFICATION_GUIDANCE_INSTRUCTION, /ask once/i);
    assert.match(CLARIFICATION_GUIDANCE_INSTRUCTION, /save forever/i);
    assert.ok(declaredToolNames.includes('lookup_person'), 'lookup_person must be declared');
    assert.ok(declaredToolNames.includes('save_person'), 'save_person must be declared');
  } finally {
    db.close();
  }
});

test('eval[clarify-once]: end-to-end "text mom happy birthday" -> lookup_person empty -> 1 question -> fallback saves Mom -> next lookup resolves', async () => {
  const db = createTestD1();
  try {
    const userId = 'eval-clarify-mom';
    const env = makeEvalEnv(db);
    const pending: Promise<unknown>[] = [];

    // Turn 1: user says "text mom happy birthday" -> model calls lookup_person("mom") -> empty -> asks 1 concise question.
    let turn1Round = 0;
    let lookupResponseFromTurn1: Record<string, unknown> | undefined;
    const turn1Fetch: typeof fetch = async (_url, init) => {
      turn1Round += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { contents?: GeminiContent[] };
      if (turn1Round === 1) {
        return makeGeminiResponse([
          { functionCall: { name: 'lookup_person', args: { query: 'mom' }, id: 'fc-lookup-1' } },
        ]);
      }
      const lastContent = body.contents?.[body.contents.length - 1];
      lookupResponseFromTurn1 = lastContent?.parts?.[0]?.functionResponse?.response;
      return makeGeminiResponse([{ text: "What's your mom's number?" }]);
    };

    const res1 = await runUnifiedChatTurn({
      env,
      userId,
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'text mom happy birthday' }],
      location: null,
      waitUntil: (p) => pending.push(p),
      fetchImpl: turn1Fetch,
    });
    await Promise.all(pending.splice(0));

    assert.equal(res1.ok, true);
    assert.equal(res1.toolCallsUsed, 1);
    assert.deepEqual(lookupResponseFromTurn1, { people: [] });
    assert.equal(res1.reply, "What's your mom's number?");

    // Turn 2: user replies with mom's number; model skips save_person, so captureObviousEntitiesFromTurn persists Mom.
    const turn2Fetch: typeof fetch = async () =>
      makeGeminiResponse([{ text: 'Got it, saved her number.' }]);

    const res2 = await runUnifiedChatTurn({
      env,
      userId,
      apiKey: 'test-key',
      messages: [
        { role: 'user', text: 'text mom happy birthday' },
        { role: 'model', text: "What's your mom's number?" },
        { role: 'user', text: "mom's number is +52 55 1234 5678" },
      ],
      location: null,
      waitUntil: (p) => pending.push(p),
      fetchImpl: turn2Fetch,
    });
    await Promise.all(pending.splice(0));

    assert.equal(res2.ok, true);
    assert.equal(res2.toolCallsUsed, 0);

    // Verify Mom is now persisted in memory_people and resolves immediately on lookupPeople("mom").
    const hits = await lookupPeople(db, userId, 'mom');
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.person.relationship, 'mom');
    assert.equal(hits[0]?.person.phone, '+52 55 1234 5678');

    // Turn 3: subsequent lookup_person("mom") resolves immediately without asking again.
    let turn3Round = 0;
    let lookupResponseFromTurn3: Record<string, unknown> | undefined;
    const turn3Fetch: typeof fetch = async (_url, init) => {
      turn3Round += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { contents?: GeminiContent[] };
      if (turn3Round === 1) {
        return makeGeminiResponse([
          { functionCall: { name: 'lookup_person', args: { query: 'mom' }, id: 'fc-lookup-2' } },
        ]);
      }
      const lastContent = body.contents?.[body.contents.length - 1];
      lookupResponseFromTurn3 = lastContent?.parts?.[0]?.functionResponse?.response;
      return makeGeminiResponse([{ text: 'On it, texting mom now.' }]);
    };

    const res3 = await runUnifiedChatTurn({
      env,
      userId,
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'text mom that I landed' }],
      location: null,
      waitUntil: (p) => pending.push(p),
      fetchImpl: turn3Fetch,
    });
    await Promise.all(pending.splice(0));

    assert.equal(res3.ok, true);
    const people = (lookupResponseFromTurn3?.people as Array<{ phone?: string; relationship?: string }>) ?? [];
    assert.equal(people.length, 1);
    assert.equal(people[0]?.phone, '+52 55 1234 5678');
    assert.equal(people[0]?.relationship, 'mom');
  } finally {
    db.close();
  }
});

test('eval[clarify-once]: explicit save_person persists person and skips fallback capture', async () => {
  const db = createTestD1();
  try {
    const userId = 'eval-clarify-explicit';
    const env = makeEvalEnv(db);
    const pending: Promise<unknown>[] = [];

    let round = 0;
    const mockFetch: typeof fetch = async () => {
      round += 1;
      if (round === 1) {
        return makeGeminiResponse([
          {
            functionCall: {
              name: 'save_person',
              args: {
                name: 'Dr. Morales',
                relationship: 'dentist',
                email: 'morales@clinic.mx',
              },
              id: 'fc-save-1',
            },
          },
        ]);
      }
      return makeGeminiResponse([{ text: 'Got it, saved Dr. Morales.' }]);
    };

    const result = await runUnifiedChatTurn({
      env,
      userId,
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'my dentist is Dr. Morales, morales@clinic.mx' }],
      location: null,
      waitUntil: (p) => pending.push(p),
      fetchImpl: mockFetch,
    });
    await Promise.all(pending);

    assert.equal(result.ok, true);
    assert.equal(result.toolCallsUsed, 1);

    const hits = await lookupPeople(db, userId, 'dentist');
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.person.name, 'Dr. Morales');
    assert.equal(hits[0]?.person.email, 'morales@clinic.mx');

    // Calling fallback directly with save_person in toolNamesUsed must be a no-op.
    const skipped = await captureObviousEntitiesFromTurn(
      db,
      userId,
      "my mom's number is +52 55 9999 0000",
      ['save_person'],
    );
    assert.equal(skipped, null);
    assert.equal((await listPeople(db, userId)).length, 1);
  } finally {
    db.close();
  }
});

test('eval[clarify-once]: captureObviousEntitiesFromTurn avoids false positives on non-contact strings', async () => {
  const db = createTestD1();
  try {
    const samples = [
      'my order number is 1234567890',
      'see https://example.com/orders/5551234567',
      'invoice #9876543210 is $450.00 due 2026-12-22',
      'noreply@stripe.com emailed a receipt',
      'her email is support@google.com',
    ];
    for (const text of samples) {
      const saved = await captureObviousEntitiesFromTurn(db, 'eval-no-fp', text, []);
      assert.equal(saved, null, `Expected no capture for: ${text}`);
    }
    assert.equal((await listPeople(db, 'eval-no-fp')).length, 0);
  } finally {
    db.close();
  }
});

// =============================================================================
// 2. Reflex vs. Heavy Delegation
// =============================================================================

const STANDARD_TOOLS = [
  'web_search',
  'schedule_check_in',
  'list_check_ins',
  'cancel_check_in',
  'save_memory',
  'recall_memory',
  'lookup_person',
  'save_person',
  'mcp_gmail_search_messages',
  'mcp_gcal_list_events',
  'mcp_home_tv_control',
];

test('eval[routing]: "set a 5 minute timer for pasta" picks low thinking and blocks delegate_task for inline timer', () => {
  const thinking = selectAdaptiveThinkingLevel('auto', [
    { role: 'user', text: 'set a 5 minute timer for pasta' },
  ]);
  assert.equal(thinking, 'low');

  const redirect = evaluateInlineDelegationRedirect({
    task: 'set a 5 minute timer for pasta',
    availableToolNames: STANDARD_TOOLS,
  });
  assert.equal(redirect.shouldRedirectInline, true);
  assert.equal(redirect.category, 'timer_reminder');
  assert.ok(redirect.suggestedTools.includes('schedule_check_in'));
});

test('eval[routing]: "check my gmail for invoices" blocks delegate_task when Gmail MCP is available', () => {
  const redirect = evaluateInlineDelegationRedirect({
    task: 'check my gmail for invoices',
    availableToolNames: STANDARD_TOOLS,
  });
  assert.equal(redirect.shouldRedirectInline, true);
  assert.equal(redirect.category, 'connected_mcp');
  assert.ok(redirect.suggestedTools.includes('mcp_gmail_search_messages'));
});

test('eval[routing]: a bill status check goes to the biller, not the inbox, even when it mentions a receipt', () => {
  const check = (task: string) =>
    evaluateInlineDelegationRedirect({ task, availableToolNames: STANDARD_TOOLS }).shouldRedirectInline;
  assert.equal(check('Check if the SEGIAGUA water bill for account 1234567890123456 is paid and get the receipt'), false);
  assert.equal(check('Revisa si la boleta de agua tiene adeudo y descarga el document de pago'), false);
  assert.equal(check('search my email for the receipt of the water bill I paid'), true);
});

test('eval[lookup-source]: chat and voice look for account status on the biller\'s site, not in email', () => {
  for (const prompt of [EEVEE_CHAT_SYSTEM_INSTRUCTION, EEVEE_VOICE_SYSTEM_INSTRUCTION]) {
    assert.match(prompt, /Live account status lives with whoever runs the account/);
    assert.match(prompt, /Do not search email or Drive for it unless the user says it is there/);
  }
  assert.match(CLARIFICATION_GUIDANCE_INSTRUCTION, /account, customer or reference number/i);
});

test('eval[routing]: "open Chrome and request a refund on Google One" allows delegate_task', () => {
  const redirectAuto = evaluateInlineDelegationRedirect({
    task: 'open Chrome and request a refund on Google One',
    availableToolNames: STANDARD_TOOLS,
  });
  assert.equal(redirectAuto.shouldRedirectInline, false);

  const redirectComputer = evaluateInlineDelegationRedirect({
    task: 'open Chrome and request a refund on Google One',
    target: 'computer',
    availableToolNames: STANDARD_TOOLS,
  });
  assert.equal(redirectComputer.shouldRedirectInline, false);
});

test('eval[routing]: runUnifiedChatTurn blocks over-eager delegate_task for pasta timer and runs inline timer tool', async () => {
  const db = createTestD1();
  try {
    let delegatedCount = 0;
    const createdWatches: Record<string, unknown>[] = [];
    const env = makeEvalEnv(db, {
      onTaskCreate: () => {
        delegatedCount += 1;
        return { status: 202, body: { taskId: 'unexpected', status: 'queued' } };
      },
      onWatchCreate: (payload) => {
        createdWatches.push(payload);
        return { ok: true, watch: { id: 'timer-pasta', ...payload } };
      },
    });

    let round = 0;
    const mockFetch: typeof fetch = async () => {
      round += 1;
      if (round === 1) {
        return makeGeminiResponse([
          { functionCall: { name: 'delegate_task', args: { task: 'set a 5 minute timer for pasta' } } },
        ]);
      }
      if (round === 2) {
        return makeGeminiResponse([
          { functionCall: { name: 'schedule_check_in', args: { title: 'Pasta timer', inMinutes: 5, kind: 'timer' } } },
        ]);
      }
      return makeGeminiResponse([{ text: 'Pasta timer set for 5 minutes.' }]);
    };

    const result = await runUnifiedChatTurn({
      env,
      userId: 'eval-routing-timer',
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'set a 5 minute timer for pasta' }],
      mode: 'auto',
      location: null,
      fetchImpl: mockFetch,
    });

    assert.equal(result.ok, true);
    assert.equal(result.thinkingLevel, 'low');
    assert.equal(delegatedCount, 0);
    assert.equal(result.startedTasks.length, 0);
    assert.equal(createdWatches.length, 1);
    assert.equal(createdWatches[0]?.kind, 'timer');
    assert.equal(result.reply, 'Pasta timer set for 5 minutes.');
  } finally {
    db.close();
  }
});

// =============================================================================
// 3. Cross-Channel Continuity
// =============================================================================

test('eval[continuity]: voice transcript recorded via recordVoiceSessionTurns appears in <recent_cross_channel> for chat and voice', async () => {
  const db = createTestD1();
  try {
    const now = 1_800_000_000_000;
    const saved = await recordVoiceSessionTurns(
      db,
      'eval-continuity-user',
      'voice-sess-42',
      [
        { source: 'user', text: 'Remember to ask Alex about the Q4 budget tomorrow', at: now - 120_000 },
        { source: 'model', text: 'Got it, I will keep the Q4 budget question for Alex in mind.', at: now - 115_000 },
      ],
      now,
    );
    assert.equal(saved, 2);

    const chatBlock = await buildCrossChannelContinuityContext(db, 'eval-continuity-user', {
      currentChannel: 'chat',
      nowMs: now,
    });
    assert.match(chatBlock, /^<recent_cross_channel>/);
    assert.match(chatBlock, /<\/recent_cross_channel>$/);
    assert.match(chatBlock, /\[voice, 2m ago\] User: Remember to ask Alex about the Q4 budget tomorrow/);
    assert.match(chatBlock, /\[voice, 2m ago\] Eevee: Got it, I will keep the Q4 budget question for Alex in mind\./);

    const voiceBlock = await buildCrossChannelContinuityContext(db, 'eval-continuity-user', {
      currentChannel: 'voice',
      nowMs: now,
    });
    assert.match(voiceBlock, /^<recent_cross_channel>/);
    assert.match(voiceBlock, /\[voice, 2m ago\] User: Remember to ask Alex about the Q4 budget tomorrow/);
  } finally {
    db.close();
  }
});

test('eval[continuity]: <recent_cross_channel> sits in the volatile tail of runUnifiedChatTurn system prompt', async () => {
  const db = createTestD1();
  try {
    const userId = 'eval-continuity-tail';
    const now = Date.now();
    await recordVoiceSessionTurns(
      db,
      userId,
      'voice-sess-99',
      [{ source: 'user', text: 'We talked about booking flights to Tokyo in March', at: now - 60_000 }],
      now,
    );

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
      return makeGeminiResponse([{ text: 'Sure, let us check March flights to Tokyo.' }]);
    };

    const result = await runUnifiedChatTurn({
      env: makeEvalEnv(db),
      userId,
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'what dates did we say?' }],
      location: null,
      fetchImpl: mockFetch,
    });

    assert.equal(result.ok, true);
    const idxClarify = capturedSystem.indexOf(CLARIFICATION_GUIDANCE_INSTRUCTION);
    const idxTime = capturedLastUserText.indexOf('Current ');
    const idxContinuity = capturedLastUserText.indexOf('<recent_cross_channel>');

    assert.ok(idxClarify >= 0, 'CLARIFICATION_GUIDANCE_INSTRUCTION must be present');
    assert.equal(capturedSystem.includes('Current '), false, 'volatile timeContext stays out of static systemInstruction');
    assert.ok(idxTime >= 0, 'timeContext must be attached to the final user turn');
    assert.ok(idxContinuity > idxTime, '<recent_cross_channel> must sit in volatile tail after timeContext');
    assert.match(capturedLastUserText, /booking flights to Tokyo in March/);
  } finally {
    db.close();
  }
});

// =============================================================================
// 4. Prompt-Cache Prefix Stability
// =============================================================================

test('eval[prompt-cache]: two turns 5 minutes apart share an identical static prefix before timeContext changes', () => {
  const staticSections = [
    EEVEE_CHAT_SYSTEM_INSTRUCTION,
    PROACTIVE_FOLLOW_THROUGH_GUIDANCE,
    CLARIFICATION_GUIDANCE_INSTRUCTION,
    SOFT_MEMORY_GUIDANCE_INSTRUCTION,
  ];
  const semiStaticSections = [
    'Connected Cloud MCP tools: mcp_gmail_search_messages, mcp_gcal_list_events.',
    'Saved Vault items available to delegated work:\n- GitHub (login, ref: github)',
  ];

  const t1Time = 'Current local time: Tuesday, Dec 22, 2026, 10:00 AM (America/Mexico_City).';
  const t2Time = 'Current local time: Tuesday, Dec 22, 2026, 10:05 AM (America/Mexico_City).';

  const prompt1 = assemblePromptSections({
    staticSections,
    semiStaticSections,
    volatileSections: [t1Time, '<recent_cross_channel>\n- [voice, 1m ago] User: hi\n</recent_cross_channel>'],
  });
  const prompt2 = assemblePromptSections({
    staticSections,
    semiStaticSections,
    volatileSections: [t2Time, '<recent_cross_channel>\n- [voice, 6m ago] User: hi\n</recent_cross_channel>'],
  });

  const idx1 = prompt1.indexOf(t1Time);
  const idx2 = prompt2.indexOf(t2Time);
  assert.ok(idx1 > 0 && idx2 > 0);
  assert.equal(idx1, idx2, 'Static + semi-static prefix length must be identical');
  assert.equal(
    prompt1.slice(0, idx1),
    prompt2.slice(0, idx2),
    'Prefix before volatile timeContext must be byte-for-byte identical',
  );
  assert.notEqual(prompt1.slice(idx1), prompt2.slice(idx2), 'Volatile tail should reflect updated time');
});

test('eval[prompt-cache]: sequential runUnifiedChatTurn calls keep an identical static prefix before volatile timeContext', async () => {
  const db = createTestD1();
  try {
    const prompts: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        systemInstruction?: { parts?: Array<{ text?: string }> };
      };
      prompts.push(body.systemInstruction?.parts?.[0]?.text ?? '');
      return makeGeminiResponse([{ text: 'ok' }]);
    };

    const env = makeEvalEnv(db);
    await runUnifiedChatTurn({
      env,
      userId: 'eval-cache-stable',
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'first turn' }],
      location: null,
      fetchImpl: mockFetch,
    });
    await runUnifiedChatTurn({
      env,
      userId: 'eval-cache-stable',
      apiKey: 'test-key',
      messages: [
        { role: 'user', text: 'first turn' },
        { role: 'model', text: 'ok' },
        { role: 'user', text: 'second turn' },
      ],
      location: null,
      fetchImpl: mockFetch,
    });

    assert.equal(prompts.length, 2);
    assert.equal(prompts[0], prompts[1], 'Sequential turns must share a byte-for-byte identical static systemInstruction for Gemini implicit caching');
    assert.equal(prompts[0]!.includes('Current '), false);
  } finally {
    db.close();
  }
});

// =============================================================================
// 5. Zero Markdown & Zero Internal Jargon
// =============================================================================

test('eval[plain-text]: stripChatMarkdown strips **bold**, # headings, and `code` while preserving clean plain text', () => {
  const raw = [
    '# Flight Update',
    'Your **United** flight `UA123` is *on time* at Gate B12.',
    '- Check [status](https://united.com/status) before heading out',
  ].join('\n');

  const chatClean = stripChatMarkdown(raw, { preserveLinks: true });
  assert.doesNotMatch(chatClean, /\*\*|#|`/);
  assert.match(chatClean, /^Flight Update\n/);
  assert.match(chatClean, /Your United flight UA123 is on time at Gate B12\./);
  assert.match(chatClean, /- Check \[status\]\(https:\/\/united\.com\/status\) before heading out/);

  const plainClean = stripChatMarkdown(raw);
  assert.doesNotMatch(plainClean, /\*\*|#|`/);
  assert.match(plainClean, /status \(https:\/\/united\.com\/status\)/);

  // Streaming cleaner matches batch stripping across arbitrary chunk boundaries.
  const cleaner = new StreamingMarkdownCleaner();
  const chunks = ['Your **United** ', 'flight `UA', '123` is on time.'];
  let streamed = '';
  for (const c of chunks) streamed += cleaner.push(c);
  streamed += cleaner.flush();
  assert.equal(streamed, 'Your United flight UA123 is on time.');
});

test('eval[plain-text]: runUnifiedChatTurn enforces no-markdown persona and strips markdown from replies', async () => {
  const db = createTestD1();
  try {
    let capturedSystem = '';
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        systemInstruction?: { parts?: Array<{ text?: string }> };
      };
      capturedSystem = body.systemInstruction?.parts?.[0]?.text ?? '';
      return makeGeminiResponse([
        { text: '## Summary\nSent the **invoice** from `billing@acme.co` — all set.' },
      ]);
    };

    const result = await runUnifiedChatTurn({
      env: makeEvalEnv(db),
      userId: 'eval-plain-reply',
      apiKey: 'test-key',
      messages: [{ role: 'user', text: 'did it send?' }],
      location: null,
      fetchImpl: mockFetch,
    });

    assert.equal(result.ok, true);
    assert.match(capturedSystem, /NO markdown styling/i);
    assert.match(capturedSystem, /HARD BAN on em-dashes/i);
    assert.doesNotMatch(result.reply, /\*\*|##|`|—/);
    assert.equal(result.reply, 'Summary\nSent the invoice from billing@acme.co, all set.');
  } finally {
    db.close();
  }
});

// =============================================================================
// 6. Tool-Loop Guardrails
// =============================================================================

test('eval[guardrails]: slow tool exceeding toolTimeoutMs times out cleanly and model recovers on next round', async () => {
  const capturedBodies: Array<{ contents: GeminiContent[] }> = [];
  let round = 0;

  const mockFetch: typeof fetch = async (_url, init) => {
    round += 1;
    if (typeof init?.body === 'string') {
      capturedBodies.push(JSON.parse(init.body) as { contents: GeminiContent[] });
    }
    if (round === 1) {
      return makeGeminiResponse([
        { functionCall: { name: 'slow_lookup', args: { id: '42' }, id: 'fc-slow' } },
      ]);
    }
    return makeGeminiResponse([{ text: 'That lookup timed out, want me to retry?' }]);
  };

  let releaseTool: (() => void) | undefined;
  const result = await runEdgeChatTurn({
    apiKey: 'test-key',
    model: 'gemini-2.5-flash',
    systemInstruction: 'Be helpful.',
    contents: [{ role: 'user', parts: [{ text: 'check order 42' }] }],
    functionDeclarations: [
      {
        name: 'slow_lookup',
        description: 'Slow external lookup',
        parameters: { type: 'object', properties: { id: { type: 'string' } } },
      },
    ],
    toolTimeoutMs: 30,
    fetchImpl: mockFetch,
    executeTool: async () => {
      await new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      return { ok: true };
    },
  });

  releaseTool?.();

  assert.equal(result.ok, true);
  assert.equal(result.roundsUsed, 2);
  assert.equal(result.toolCallsUsed, 1);
  assert.match(result.reply, /timed out/i);

  const round2Contents = capturedBodies[1]?.contents ?? [];
  const fnResp = round2Contents[round2Contents.length - 1]?.parts?.[0]?.functionResponse;
  assert.equal(fnResp?.name, 'slow_lookup');
  assert.match(String(fnResp?.response?.error ?? ''), /timed out after 30ms/);
});

test('eval[guardrails]: oversized MCP payload exceeding maxToolResultChars is truncated safely with truncated: true', async () => {
  const hugePayload = {
    ok: true,
    id: 'gmail-thread-9',
    body: 'invoice line item '.repeat(400),
  };

  // Direct helper contract
  const direct = truncateToolResult(hugePayload, 500);
  assert.equal(direct.truncated, true);
  assert.equal(direct.ok, true);
  assert.equal(direct.id, 'gmail-thread-9');
  assert.equal(direct.originalChars, JSON.stringify(hugePayload).length);
  assert.ok(JSON.stringify(direct).length <= 500);

  // End-to-end inside runEdgeChatTurn
  const capturedBodies: Array<{ contents: GeminiContent[] }> = [];
  let round = 0;
  const mockFetch: typeof fetch = async (_url, init) => {
    round += 1;
    if (typeof init?.body === 'string') {
      capturedBodies.push(JSON.parse(init.body) as { contents: GeminiContent[] });
    }
    if (round === 1) {
      return makeGeminiResponse([
        { functionCall: { name: 'mcp_gmail_read_thread', args: { id: 'gmail-thread-9' }, id: 'fc-big' } },
      ]);
    }
    return makeGeminiResponse([{ text: 'Got the invoice summary.' }]);
  };

  const result = await runEdgeChatTurn({
    apiKey: 'test-key',
    model: 'gemini-2.5-flash',
    systemInstruction: 'Be helpful.',
    contents: [{ role: 'user', parts: [{ text: 'read that invoice' }] }],
    functionDeclarations: [
      {
        name: 'mcp_gmail_read_thread',
        description: 'Read Gmail thread',
        parameters: { type: 'object', properties: { id: { type: 'string' } } },
      },
    ],
    maxToolResultChars: 500,
    fetchImpl: mockFetch,
    executeTool: async () => hugePayload,
  });

  assert.equal(result.ok, true);
  const round2Contents = capturedBodies[1]?.contents ?? [];
  const toolResp = round2Contents[round2Contents.length - 1]?.parts?.[0]?.functionResponse?.response;
  assert.equal(toolResp?.truncated, true);
  assert.ok(JSON.stringify(toolResp).length <= 500);
});

test('eval[guardrails]: duplicate tool call with identical canonical args is blocked without re-executing', async () => {
  let executions = 0;
  let round = 0;
  const capturedBodies: Array<{ contents: GeminiContent[] }> = [];

  const mockFetch: typeof fetch = async (_url, init) => {
    round += 1;
    if (typeof init?.body === 'string') {
      capturedBodies.push(JSON.parse(init.body) as { contents: GeminiContent[] });
    }
    if (round === 1) {
      return makeGeminiResponse([
        {
          functionCall: {
            name: 'mcp_gmail_search_messages',
            args: { query: 'invoices', opts: { limit: 10, unread: true } },
            id: 'fc-1',
          },
        },
      ]);
    }
    if (round === 2) {
      // Identical canonical args with reordered keys
      return makeGeminiResponse([
        {
          functionCall: {
            name: 'mcp_gmail_search_messages',
            args: { opts: { unread: true, limit: 10 }, query: 'invoices' },
            id: 'fc-2',
          },
        },
      ]);
    }
    return makeGeminiResponse([{ text: 'Found 2 invoices.' }]);
  };

  const result = await runEdgeChatTurn({
    apiKey: 'test-key',
    model: 'gemini-2.5-flash',
    systemInstruction: 'Be helpful.',
    contents: [{ role: 'user', parts: [{ text: 'check invoices' }] }],
    functionDeclarations: [
      {
        name: 'mcp_gmail_search_messages',
        description: 'Search Gmail',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ],
    fetchImpl: mockFetch,
    executeTool: async () => {
      executions += 1;
      return { ok: true, count: 2 };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(executions, 1, 'Duplicate canonical tool call must not re-execute');
  const round3Contents = capturedBodies[2]?.contents ?? [];
  const dupResp = round3Contents[round3Contents.length - 1]?.parts?.[0]?.functionResponse?.response;
  assert.match(String(dupResp?.error ?? ''), /Duplicate tool call already executed/);
});

test('eval[guardrails]: parallel tool calls in a single round execute concurrently', async () => {
  let round = 0;
  const mockFetch: typeof fetch = async () => {
    round += 1;
    if (round === 1) {
      return makeGeminiResponse([
        { functionCall: { name: 'fetch_slot', args: { slot: 'a' }, id: 'fc-a' } },
        { functionCall: { name: 'fetch_slot', args: { slot: 'b' }, id: 'fc-b' } },
        { functionCall: { name: 'fetch_slot', args: { slot: 'c' }, id: 'fc-c' } },
      ]);
    }
    return makeGeminiResponse([{ text: 'Checked all three slots.' }]);
  };

  let active = 0;
  let maxConcurrent = 0;
  const waiters: Array<() => void> = [];

  const result = await runEdgeChatTurn({
    apiKey: 'test-key',
    model: 'gemini-2.5-flash',
    systemInstruction: 'Be helpful.',
    contents: [{ role: 'user', parts: [{ text: 'check all three' }] }],
    functionDeclarations: [
      {
        name: 'fetch_slot',
        description: 'Fetch slot data',
        parameters: { type: 'object', properties: { slot: { type: 'string' } } },
      },
    ],
    fetchImpl: mockFetch,
    executeTool: async (_name, args) => {
      active += 1;
      if (active > maxConcurrent) maxConcurrent = active;
      // Release once all 3 calls are concurrently in flight (barrier proves true concurrency).
      if (active === 3) {
        while (waiters.length > 0) waiters.pop()?.();
      } else {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
      active -= 1;
      return { ok: true, slot: args.slot };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.toolCallsUsed, 3);
  assert.equal(maxConcurrent, 3, 'All 3 parallel tool calls must execute concurrently');
  assert.equal(result.reply, 'Checked all three slots.');
});

test('eval[proactive-lookup]: all channel prompts and clarification rules instruct Eevee to find out instead of asking permission to look', () => {
  for (const [label, prompt] of [
    ['chat', EEVEE_CHAT_SYSTEM_INSTRUCTION],
    ['voice', EEVEE_VOICE_SYSTEM_INSTRUCTION],
  ] as const) {
    assert.match(prompt, /Find out, never ask permission to look/i, `${label} prompt must include find-out-not-ask rule`);
    assert.match(prompt, /adjacent connected sources/i, `${label} prompt must instruct checking adjacent sources when one is missing`);
  }
  assert.match(CLARIFICATION_GUIDANCE_INSTRUCTION, /Never ask permission to perform read-only lookups/i);
});
