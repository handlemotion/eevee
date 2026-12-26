import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  formatChatToolTimeout,
  runUnifiedChatTurn,
  TOOL_TIMEOUT_OVERRIDES_MS,
} from '../src/chat/agent.js';
import { clearLinkPreviewCache, wordsMissingFromPage } from '../src/chat/link-preview.js';
import { isTaskAck } from '../src/chat/task-ack.js';
import { formatTaskSetupContext } from '../src/chat/turn-context.js';
import type { Env } from '../src/env.js';

type Part = { text?: string; functionCall?: { name: string; args: Record<string, unknown> } };
const delegate: Part = { functionCall: { name: 'delegate_task', args: { title: 'Checking Dune seats', task: 'Check Dune seats at Cinemex Manacar tonight' } } };

/** Runs one streamed turn with scripted model rounds, and records what the user sees. */
async function turn(rounds: Part[][], opts: { started?: boolean; ask?: string; page?: string } = {}) {
  const stmt = { all: async () => ({ results: [] }), first: async () => null, run: async () => ({ success: true, meta: {} }) };
  const started = opts.started ?? true;
  const env = {
    DB: { prepare: () => ({ ...stmt, bind: () => stmt }), batch: async () => [] },
    TASKS: {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: async () =>
          started
            ? Response.json({ taskId: 't1', status: 'queued' }, { status: 202 })
            : Response.json({ error: 'claude_not_configured', message: 'Claude Code is not connected.' }, { status: 400 }),
      }),
    },
  } as unknown as Env;
  const left = [...rounds];
  const bodies: string[] = [];
  let shown = '';
  const result = await runUnifiedChatTurn({
    env,
    userId: 'user-1',
    apiKey: 'test-key',
    messages: [{ role: 'user', text: opts.ask ?? 'check seats for dune at manacar cinemex' }],
    onTextDelta: (d) => (shown += d),
    fetchImpl: async (url, init) => {
      if (!/enerateContent/.test(String(url))) {
        return opts.page
          ? new Response(`<head><title>${opts.page}</title></head>`, { headers: { 'content-type': 'text/html' } })
          : new Response(null, { status: 404 });
      }
      bodies.push(String(init?.body));
      return Response.json({ candidates: [{ content: { role: 'model', parts: left.shift() } }] });
    },
  });
  return { result, shown, bodies };
}

test('a started task is the whole answer: no ack before or after it', async () => {
  for (const rounds of [
    [[delegate], [{ text: '[NO_REPLY]' }]],
    [[delegate], [{ text: 'on it, checking Manacar seats now.' }]],
    [[{ text: 'on it' }, delegate], [{ text: '[NO_REPLY]' }]],
  ]) {
    const { result, shown } = await turn(rounds);
    assert.equal(result.ok, true);
    assert.equal(result.startedTasks.length, 1);
    assert.equal(shown, '');
    assert.equal(result.reply, '');
  }
});

test('an answer to something else is kept next to a started task', async () => {
  const text = 'on the hardware: Seeed is backordered until late January.';
  const { result, shown } = await turn([[delegate], [{ text }]]);
  assert.equal(shown, text);
  assert.equal(result.reply, text);
});

test('a short reply with no task is never swallowed', async () => {
  const { shown } = await turn([[{ text: 'checking in at 3 pm works' }]]);
  assert.equal(shown, 'checking in at 3 pm works');
});

test('when work cannot start, the ack goes and the reason stays', async () => {
  const text = 'i need Claude Code connected in Settings to check that.';
  const { result, shown } = await turn([[{ text: 'on it' }, delegate], [{ text }]], { started: false });
  assert.equal(result.startedTasks.length, 0);
  assert.equal(shown, text);
});

test('only a plain ack counts as one', () => {
  assert.equal(isTaskAck('va, checando los asientos'), true);
  assert.equal(isTaskAck('on it. your flight is at 6'), false);
  assert.equal(isTaskAck('which showtime do you want?'), false);
});

test('Eevee is told which account is missing, before she promises anything', async () => {
  assert.equal(formatTaskSetupContext(undefined), '');
  const { bodies } = await turn([[{ text: 'i need Claude Code connected in Settings first.' }]]);
  assert.match(bodies[0]!, /Claude Code is not connected/);
});

test('a link to another branch than the one asked for is not attached', async () => {
  const attach: Part = {
    functionCall: { name: 'attach_links', args: { links: [{ url: 'https://cinemex.com/cine/99/x', title: 'Cinemex Manacar showtimes' }] } },
  };
  const wrong = await turn([[attach], [{ text: 'could not find the page' }]], { page: 'Cinemex Rosario - Cartelera y horarios en Norte' });
  assert.equal(wrong.result.links, undefined);
  assert.match(wrong.bodies[1]!, /Cinemex Rosario/);
  clearLinkPreviewCache();
  const right = await turn([[attach], [{ text: 'here you go' }]], { page: 'Cinemex Manacar - Cartelera' });
  assert.equal(right.result.links?.length, 1);
});

test('accents and words the user never said do not make a page wrong', () => {
  const page = { id: 'l', url: 'https://x.mx/cafe', title: 'Café Avellaneda' };
  assert.deepEqual(wordsMissingFromPage('Cafe Avellaneda menu', page, 'link for café avellaneda'), []);
});

test('task start and resume get a longer timeout and never tell the model to relay manual searches', () => {
  assert.ok(TOOL_TIMEOUT_OVERRIDES_MS.delegate_task! > 10_000);
  assert.ok(TOOL_TIMEOUT_OVERRIDES_MS.resume_task! > 10_000);

  const taskErr = String(formatChatToolTimeout('delegate_task', 25_000).error);
  assert.match(taskErr, /may still be starting/i);
  assert.match(taskErr, /do NOT tell the user it failed/i);
  assert.match(taskErr, /manual search queries/i);
  assert.doesNotMatch(taskErr, /Try another approach/i);
  assert.equal(isTaskAck('starting that now'), true);

  const searchErr = String(formatChatToolTimeout('web_search', 10_000).error);
  assert.match(searchErr, /Try another approach/);
});

test('TaskCoordinator queues tasks without blocking on Fly wake, MCP config, or Vault reads', () => {
  const coordSrc = readFileSync(fileURLToPath(new URL('../src/do/task-coordinator.ts', import.meta.url)), 'utf8');
  assert.doesNotMatch(coordSrc, /buildTaskMcpConfig/);
  assert.doesNotMatch(coordSrc, /openVaultForTask/);
  assert.match(coordSrc, /target === 'cloud' && !cloudWorker\s*\?\s*await wakeFlyMachineIfConfigured/);
  assert.match(coordSrc, /this\.ctx\.waitUntil\(wakeFlyMachineIfConfigured\(this\.env, input\.userId\)/);
  const resumeSection = coordSrc.slice(coordSrc.indexOf('private async resumeTask('), coordSrc.indexOf('private async desktopComputerId('));
  assert.doesNotMatch(resumeSection, /await flyWaking/);
  assert.match(resumeSection, /this\.ctx\.waitUntil\(wakeFlyMachineIfConfigured\(this\.env, input\.userId\)/);
});
