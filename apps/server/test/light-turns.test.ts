import assert from 'node:assert/strict';
import test from 'node:test';
import { runUnifiedChatTurn } from '../src/chat/agent.js';
import { FAST_AGENT_PRICE_CHANGE_AT, standardAgentModel } from '../src/chat/constants.js';
import { rememberWarmRoute, routeChatTurnWithDecision } from '../src/chat/decision-router.js';
import type { Env } from '../src/env.js';
import { GeminiProactiveAdapter } from '../src/proactive/model.js';

function makeStubEnv(opts?: {
  onTaskCreate?: (payload: Record<string, unknown>) => { status: number; body: Record<string, unknown> };
}): Env {
  const emptyAll = async () => ({ results: [] });
  const emptyFirst = async () => null;
  const emptyRun = async () => ({ success: true, meta: {} });
  const makeStmt = () => ({
    bind: () => ({
      all: emptyAll,
      first: emptyFirst,
      run: emptyRun,
    }),
    all: emptyAll,
    first: emptyFirst,
    run: emptyRun,
  });

  return {
    DB: {
      prepare: () => makeStmt(),
      batch: async () => [],
    } as unknown as D1Database,
    TASKS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async (_url: string, init?: RequestInit) => {
            const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            const res = opts?.onTaskCreate
              ? opts.onTaskCreate(payload)
              : { status: 202, body: { taskId: 'task-agy-1', status: 'provisioning' } };
            return Response.json(res.body, { status: res.status });
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
    CONFIRMATIONS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: async () => Response.json({ ok: true }),
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  } as unknown as Env;
}


type Part = { text?: string; functionCall?: { name: string; args: Record<string, unknown> } };
const SIMPLE = { tier: { choice: 'simple', confidence: 0.95 }, needs_care: { noul: 0.03 }, needs_deep_thinking: { noul: 0.02 } };
const GOOD = { answers_message: { noul: 0.96 }, unbacked_action: { noul: 0.02 } };
const WEAK = { answers_message: { noul: 0.4 }, unbacked_action: { noul: 0.97 } };

/** Runs one chat turn with scripted decisions and model rounds, and records what the user would see. */
async function runTurn(opts: { check?: object | null; light: Part[][]; standard?: Part[][]; lightStatus?: number; onTaskCreate?: () => void }) {
  const models: string[] = [];
  const bodies: Array<{
    contents: Array<{ parts: Part[] }>;
    tools?: Array<{ functionDeclarations: Array<{ name: string }> }>;
  }> = [];
  const deltas: string[] = [];
  const light = [...opts.light];
  const standard = [...(opts.standard ?? [])];
  const fetchImpl: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (String(url).endsWith('/decisions')) {
      if (body.questions.tier) return Response.json({ answers: SIMPLE });
      return opts.check === null ? new Response('', { status: 500 }) : Response.json({ answers: opts.check ?? GOOD });
    }
    const model = /models\/([^:]+):/.exec(String(url))![1]!;
    models.push(model);
    bodies.push(body);
    const isLight = model === 'gemini-3.5-flash-lite';
    if (isLight && opts.lightStatus) return Response.json({ error: { message: 'busy' } }, { status: opts.lightStatus });
    const parts = (isLight ? light : standard).shift();
    assert.ok(parts, `unexpected call to ${model}`);
    return Response.json({
      candidates: [{ content: { role: 'model', parts } }],
      usageMetadata: { promptTokenCount: 1_000, candidatesTokenCount: 10 },
    });
  };
  const result = await runUnifiedChatTurn({
    env: makeStubEnv({
      onTaskCreate: () => {
        opts.onTaskCreate?.();
        return { status: 202, body: { taskId: 't1', status: 'provisioning' } };
      },
    }),
    userId: crypto.randomUUID(),
    apiKey: 'test-key',
    messages: [{ role: 'user', text: 'hey' }],
    enableDecisionRouting: true,
    onTextDelta: (d) => deltas.push(d),
    fetchImpl,
  });
  return { result, models, bodies, shown: deltas.join('') };
}

test('a good light reply is shown and no larger model runs', async () => {
  const { result, models, bodies, shown } = await runTurn({ light: [[{ text: 'hey! whats up' }]] });
  assert.equal(result.ok, true);
  assert.deepEqual(models, ['gemini-3.5-flash-lite']);
  const names = bodies[0]!.tools![0]!.functionDeclarations.map((d) => d.name);
  assert.ok(names.includes('set_timer') && names.includes('attach_links') && names.includes('hand_over'));
  assert.ok(!names.includes('delegate_task'), 'light turns only carry tools they may run');
  assert.equal(shown, 'hey! whats up');
  assert.equal(result.reply, 'hey! whats up');
});

test('a light turn can attach Google Maps links directly and clears them if handed over', async () => {
  const mapUrl = 'https://www.google.com/maps/search/?api=1&query=Chedraui+Selecto+Plaza+Mexico';
  const attachCall: Part = {
    functionCall: {
      name: 'attach_links',
      args: { links: [{ url: mapUrl, title: 'Chedraui Selecto Plaza México', description: 'Av. México 3300, Monraz' }] },
    },
  };
  const { result, models } = await runTurn({
    light: [[attachCall], [{ text: 'Chedraui Selecto Plaza México is closest' }]],
  });
  assert.deepEqual(models, ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite']);
  assert.equal(result.links?.length, 1);
  assert.equal(result.links?.[0]?.title, 'Chedraui Selecto Plaza México');
  assert.equal(result.links?.[0]?.description, 'Av. México 3300, Monraz');

  // If the light turn hands over after attaching a link, the standard model starts with a clean attachment list.
  const retry = await runTurn({
    light: [[attachCall], [{ functionCall: { name: 'hand_over', args: {} } }]],
    standard: [[{ text: 'handled by standard' }]],
  });
  assert.deepEqual(retry.models, ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite', standardAgentModel()]);
  assert.equal(retry.result.links, undefined);
});

test('a weak light reply is redone by the standard model, never shown, and not charged', async () => {
  const { result, models, shown } = await runTurn({
    check: WEAK,
    light: [[{ text: "i can't check that" }]],
    standard: [[{ text: 'sunny, 24 degrees' }]],
  });
  assert.deepEqual(models, ['gemini-3.5-flash-lite', standardAgentModel()]);
  assert.equal(shown, 'sunny, 24 degrees');
  assert.equal(result.reply, 'sunny, 24 degrees');
  assert.equal(result.usage?.inputTokens, 1_000);
});

test('a light reply still goes out when the reply check is down', async () => {
  const { models, shown } = await runTurn({ check: null, light: [[{ text: 'anytime' }]] });
  assert.equal(models.length, 1);
  assert.equal(shown, 'anytime');
});

test('a light turn that asks for a consequential tool hands over before the tool runs', async () => {
  let tasks = 0;
  const call: Part = { functionCall: { name: 'delegate_task', args: { title: 'Book', task: 'Book a table' } } };
  const { result, models } = await runTurn({
    onTaskCreate: () => (tasks += 1),
    light: [[call]],
    standard: [[call], [{ text: 'on it' }]],
  });
  assert.equal(result.reply, '', 'the started task speaks for itself');
  assert.equal(models[1], standardAgentModel());
  assert.equal(tasks, 1);
});

test('handing over reaches the standard model with every tool', async () => {
  const { models, bodies, shown } = await runTurn({
    light: [[{ functionCall: { name: 'hand_over', args: {} } }]],
    standard: [[{ text: 'on it' }]],
  });
  assert.deepEqual(models, ['gemini-3.5-flash-lite', standardAgentModel()]);
  const names = bodies[1]!.tools![0]!.functionDeclarations.map((d) => d.name);
  assert.ok(names.includes('delegate_task') && !names.includes('hand_over'));
  assert.equal(shown, 'on it');
});

test('a turn that keeps searching is told to answer after four searches', async () => {
  const search = (n: number): Part[] => [{ functionCall: { name: 'web_search', args: { query: `capped query ${n}` } } }];
  const { result, models, bodies } = await runTurn({
    // Each search runs on the light model (`gemini-3.5-flash-lite`) instead of the standard one.
    light: [[{ functionCall: { name: 'hand_over', args: {} } }], ...[1, 2, 3, 4].map((n): Part[] => [{ text: `result ${n}` }])],
    standard: [1, 2, 3, 4].map((n) => search(n)).concat([search(5), [{ text: 'final answer' }]]),
  });
  assert.equal(result.reply, 'final answer');
  assert.equal(models.length, 1 + 4 * 2 + 2);
  assert.match(JSON.stringify(bodies.at(-1)), /Search limit reached/);
});

test('tools a light turn already ran are passed on, so they are not run twice', async () => {
  const { bodies } = await runTurn({
    light: [
      [{ functionCall: { name: 'web_search', args: {} } }],
      [{ functionCall: { name: 'delegate_task', args: { title: 'x', task: 'x' } } }],
    ],
    standard: [[{ text: 'done' }]],
  });
  const lastPart = bodies.at(-1)!.contents.at(-1)!.parts.at(-1)!.text ?? '';
  assert.match(lastPart, /Already done for this message/);
  assert.match(lastPart, /web_search\(/);
});

test('a rate-limited light model is replaced without an error', async () => {
  const { result, shown } = await runTurn({ lightStatus: 429, light: [], standard: [[{ text: 'hey' }]] });
  // The fallback inside the turn is Helium, so any larger model may have answered.
  assert.equal(result.ok, true);
  assert.equal(shown, 'hey');
});

const route = (answers: object, extra: Partial<Parameters<typeof routeChatTurnWithDecision>[0]> = {}) =>
  routeChatTurnWithDecision({
    apiKey: 'k',
    fallbackThinkingLevel: 'medium',
    messages: [{ role: 'user', text: 'hi' }],
    fetchImpl: async () => Response.json({ answers }),
    ...extra,
  });

test('any doubt keeps a turn off the light model', async () => {
  for (const doubt of [
    { needs_care: { noul: 0.6 } },
    { needs_care: undefined },
    { needs_deep_thinking: { noul: 0.5 } },
    { tier: { choice: 'simple', confidence: 0.5 } },
  ]) {
    assert.equal((await route({ ...SIMPLE, ...doubt })).tier, 'standard', JSON.stringify(doubt));
  }
  const withImage = await route(SIMPLE, { messages: [{ role: 'user', text: 'hi', attachments: [{}] }] });
  assert.equal(withImage.tier, 'standard');
});

test('standard turns move to Helium the day 3.8 Flash costs the same', async () => {
  const STANDARD = { ...SIMPLE, tier: { choice: 'standard', confidence: 0.9 } };
  assert.equal((await route(STANDARD, { now: FAST_AGENT_PRICE_CHANGE_AT - 1 })).model, 'gemini-3.8-flash');
  assert.equal((await route(STANDARD, { now: FAST_AGENT_PRICE_CHANGE_AT })).model, 'gemini-helium');
});

test('a follow-up stays on the warm Helium cache for five minutes', async () => {
  const STANDARD = { ...SIMPLE, tier: { choice: 'standard', confidence: 0.9 } };
  const now = FAST_AGENT_PRICE_CHANGE_AT;
  rememberWarmRoute('warm-user', 'gemini-helium', 'medium', now);
  assert.equal((await route(STANDARD, { userId: 'warm-user', now: now + 60_000 })).thinkingLevel, 'medium');
  assert.equal((await route(STANDARD, { userId: 'warm-user', now: now + 6 * 60_000 })).thinkingLevel, 'low');
  assert.equal((await route(STANDARD, { userId: 'other-user', now })).thinkingLevel, 'low');
});

test('triage tries the light model first and retries an unusable answer on the standard one', async () => {
  const models: string[] = [];
  const adapter = new GeminiProactiveAdapter({
    apiKey: 'k',
    fetchImpl: async (url) => {
      models.push(/models\/([^:]+):/.exec(String(url))![1]!);
      return Response.json({ candidates: [{ content: { parts: [{ text: models.length === 1 ? 'oops' : '{"decision":"silent"}' }] } }] });
    },
  });
  const out = await adapter.generateJson({ feature: 'proactive_triage', systemInstruction: 's', prompt: 'p', effort: 'low' });
  assert.deepEqual(out, { decision: 'silent' });
  assert.deepEqual(models, ['gemini-3.5-flash-lite', standardAgentModel()]);
});
