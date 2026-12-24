import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanTaskTitle,
  deriveTaskTitle,
  taskHasScreen,
  parseTaskStream,
  summaryOfArtifact,
  TASK_ARTIFACT_MARKER,
  TASK_TITLE_MARKER,
  TASK_TODO_MARKER,
} from '@eevee/shared';
import { buildDesktopTaskPrompt } from '../src/tasks/cloud-worker.js';
import { generateTaskTitle } from '../src/tasks/title.js';
import { renderChatMarkdown } from '../src/client/lib/chat-markdown.js';

test('parseTaskStream folds eevee-todo, eevee-artifact, tools, and final markdown result', () => {
  const lines = [
    JSON.stringify({ event: 'init', conversation_id: 'c1', init: { tools: ['run_command', 'call_mcp_tool'] } }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'eevee-todo title "Wee Trust contract summary"' },
          output: `${TASK_TITLE_MARKER}${JSON.stringify({ title: 'Wee Trust contract summary' })}\n`,
        },
      },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'eevee-todo set ...' },
          output: `${TASK_TODO_MARKER}${JSON.stringify([
            { content: 'Search chow mein email thread', status: 'completed' },
            { content: 'Extract final contract terms', status: 'completed' },
            { content: 'Save summary table artifact', status: 'in_progress' },
          ])}\n`,
        },
      },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'call_mcp_tool',
        tool_info: {
          name: 'call_mcp_tool',
          parameters: { ServerName: 'gmail', ToolName: 'search_messages' },
          output: 'Found 4 messages',
        },
      },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 4,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'eevee-artifact save --kind table --title "Contract terms"' },
          output: `${TASK_ARTIFACT_MARKER}${JSON.stringify({
            id: 'art-1',
            kind: 'table',
            title: 'Contract terms',
            content: '| Term | Value |\n| --- | --- |\n| Amount | $45,000 |\n| Status | Signed |',
          })}\n`,
        },
      },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 5,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'eevee-todo update 3 completed' },
          output: `${TASK_TODO_MARKER}${JSON.stringify([
            { content: 'Search chow mein email thread', status: 'completed' },
            { content: 'Extract final contract terms', status: 'completed' },
            { content: 'Save summary table artifact', status: 'completed' },
          ])}\n`,
        },
      },
    }),
    JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: '## Final Terms\n\nSigned for **$45,000** with Universidad Panamericana.',
        duration_seconds: 18.4,
        usage: { input_tokens: 12000, output_tokens: 450, total_tokens: 12450 },
      },
    }),
  ].join('\n');

  const parsed = parseTaskStream(lines);
  assert.equal(parsed.isStreamJson, true);
  assert.equal(parsed.title, 'Wee Trust contract summary');
  assert.equal(parsed.steps.length, 3);
  assert.equal(parsed.steps.every((s) => s.status === 'completed'), true);
  assert.deepEqual(parsed.toolsUsed, ['gmail']);
  assert.equal(parsed.artifacts.length, 1);
  assert.equal(parsed.artifacts[0]!.kind, 'table');
  assert.equal(parsed.artifacts[0]!.title, 'Contract terms');
  assert.equal(parsed.result, '## Final Terms\n\nSigned for **$45,000** with Universidad Panamericana.');
  assert.equal(parsed.durationMs, 18400);
  assert.equal(parsed.usage?.totalTokens, 12450);
  assert.equal(parsed.streamStatus, 'SUCCESS');
});

test('parseTaskStream folds dorks-style TaskCreate/TaskUpdate and update_steps', () => {
  const lines = [
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'TaskCreate',
        tool_info: { name: 'TaskCreate', parameters: { subject: 'Fetch invoice' }, output: 'Task #1 created successfully' },
      },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'TaskCreate',
        tool_info: { name: 'TaskCreate', parameters: { subject: 'Verify totals' }, output: 'Task #2 created successfully' },
      },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'TaskUpdate',
        tool_info: { name: 'TaskUpdate', parameters: { taskId: '1', status: 'completed' } },
      },
    }),
  ].join('\n');

  const parsed = parseTaskStream(lines);
  assert.deepEqual(parsed.steps, [
    { content: 'Fetch invoice', status: 'completed' },
    { content: 'Verify totals', status: 'pending' },
  ]);
});

test('parseTaskStream falls back gracefully for plain-text legacy stdout', () => {
  const parsed = parseTaskStream('Plain text result from an older task.');
  assert.equal(parsed.isStreamJson, false);
  assert.equal(parsed.result, 'Plain text result from an older task.');
  assert.deepEqual(parsed.steps, []);
});

test('deriveTaskTitle and summaryOfArtifact produce concise labels', () => {
  assert.equal(
    deriveTaskTitle(
      'Search the user\'s "chow mein" email account for the email thread about the "wee trust" contract with Universidad Panamericana.',
    ),
    'Search the user\'s "chow mein" email account for the email…',
  );
  assert.equal(deriveTaskTitle('Long prompt here', 'Wee Trust contract'), 'Wee Trust contract');
  assert.equal(summaryOfArtifact('# Heading\n\n**Signed** on May 12 for $45,000.', 'doc'), 'Signed on May 12 for $45,000.');
  assert.equal(summaryOfArtifact('data:image/png;base64,abc', 'image'), 'Image attachment');
});

test('renderChatMarkdown renders markdown tables safely', () => {
  const html = renderChatMarkdown('| Key | Value |\n| --- | --- |\n| Status | **Signed** |');
  assert.match(html, /<div class="md-table-wrap"><table>/);
  assert.match(html, /<th>Key<\/th><th>Value<\/th>/);
  assert.match(html, /<td><strong>Signed<\/strong><\/td>/);
});

test('task names are never the prompt', async () => {
  const prompt = 'The user wants to hide the macOS 27.3 menu bar accessibility indicator. Find the exact commands.';
  assert.equal(cleanTaskTitle('"Hiding macOS accessibility indicators."', prompt), 'Hiding macOS accessibility indicators');
  assert.equal(cleanTaskTitle(undefined, prompt), undefined);
  assert.equal(cleanTaskTitle('The user wants to hide it', prompt), undefined);
  assert.equal(cleanTaskTitle(prompt, prompt), undefined);
  assert.equal(cleanTaskTitle('Book a table', 'Book a table'), 'Book a table');
  const adapter = (title: unknown) => ({ generateJson: async <T>() => ({ title }) as T });
  assert.equal(await generateTaskTitle(adapter('Hiding macOS indicators'), prompt), 'Hiding macOS indicators');
  assert.equal(await generateTaskTitle(adapter(prompt), prompt), undefined);
});

test('only tasks with a stream or a last picture have a screen', () => {
  assert.equal(taskHasScreen({ status: 'running', target: 'computer' }), false);
  assert.equal(taskHasScreen({ status: 'running', target: 'cloud' }), true);
  assert.equal(taskHasScreen({ status: 'completed', target: 'cloud' }), false);
  assert.equal(taskHasScreen({ status: 'completed', target: 'cloud', artifacts: [{}] }), false);
  assert.equal(taskHasScreen({ status: 'completed', target: 'cloud', artifacts: [{ screen: true }] }), true);
});

test('desktop prompts say the work runs on the user computer and carry the follow-up', () => {
  const prompt = buildDesktopTaskPrompt({
    description: 'Hide the indicator',
    computerName: 'MacBook Pro',
    platform: 'darwin-arm64',
    resume: { userMessage: 'Try again' },
  });
  assert.match(prompt, /user's own computer \(MacBook Pro, darwin-arm64\)/);
  assert.match(prompt, /User follow-up: Try again/);
  assert.doesNotMatch(prompt, /Linux/);
});
