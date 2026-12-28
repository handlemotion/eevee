import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isOpenAiGptLiveModel,
  isOpenAiLiveModel,
  parseTaskStream,
  TASK_ARTIFACT_MARKER,
  TASK_TITLE_MARKER,
  TASK_TODO_MARKER,
} from '@eevee/shared';
import { runUnifiedChatTurn } from '../src/chat/agent.js';
import {
  buildClaudeMcpConfigJson,
  ClaudeAuthError,
  validateClaudeOAuthToken,
} from '../src/claude/auth.js';
import type { Env } from '../src/env.js';
import { createCloudLiveInteraction } from '../src/live/interactions.js';
import { ChatGptAuthError, parseChatGptCallbackInput } from '../src/openai/chatgpt-auth.js';
import {
  buildCodexMcpConfigToml,
  CodexAuthError,
  parseCodexDeviceAuthOutput,
  validateCodexAuthJson,
} from '../src/openai/codex-helpers.js';
import { parseResponsesSseStream, runChatGptResponsesTurn } from '../src/openai/responses-chat.js';
import { normalizeAccountSettings } from '../src/settings.js';

function makeStubEnv(): Env {
  const emptyAll = async () => ({ results: [] });
  const emptyFirst = async () => null;
  const emptyRun = async () => ({ success: true, meta: {} });
  const makeStmt = () => ({
    bind: () => ({ all: emptyAll, first: emptyFirst, run: emptyRun }),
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
          fetch: async () => Response.json({ taskId: 'task-codex-1', status: 'running' }, { status: 202 }),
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

test('parseChatGptCallbackInput extracts code, state, and dynamically issued client_id', () => {
  const parsed = parseChatGptCallbackInput(
    'http://127.0.0.1:1455/callback?code=abc123&state=st_99&client_id=oaiapp_dyn42',
  );
  assert.deepEqual(parsed, {
    code: 'abc123',
    state: 'st_99',
    clientId: 'oaiapp_dyn42',
  });

  assert.throws(
    () => parseChatGptCallbackInput('http://127.0.0.1:1455/callback?error=access_denied'),
    (err: unknown) => err instanceof ChatGptAuthError && err.code === 'oauth_denied',
  );
  assert.throws(
    () => parseChatGptCallbackInput('http://127.0.0.1:1455/callback?state=only_state'),
    (err: unknown) => err instanceof ChatGptAuthError && err.code === 'invalid_callback',
  );
});

test('parseResponsesSseStream collects text deltas, function calls, and web search queries', () => {
  const sse = [
    'data: {"type":"response.output_text.delta","delta":"Hello "}',
    'data: {"type":"response.output_text.delta","delta":"world!"}',
    'data: {"type":"response.output_item.done","item":{"type":"web_search_call","action":{"query":"eevee weather"}}}',
    'data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"call_1","name":"list_tasks","arguments":"{\\"limit\\":5}"}}',
    'data: [DONE]',
  ].join('\n\n');

  const parsed = parseResponsesSseStream(sse);
  assert.equal(parsed.text, 'Hello world!');
  assert.deepEqual(parsed.searchQueries, ['eevee weather']);
  assert.equal(parsed.functionCalls.length, 1);
  assert.equal(parsed.functionCalls[0]!.name, 'list_tasks');
  assert.equal(parsed.functionCalls[0]!.call_id, 'call_1');
});

test('runChatGptResponsesTurn executes multi-round tool calls using Bearer OAuth token with store=false and stream=true', async () => {
  const requests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  let round = 0;

  const fakeFetch: typeof fetch = async (input, init) => {
    round += 1;
    const url = typeof input === 'string' ? input : input.toString();
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    requests.push({ url, auth: headers.get('authorization'), body });

    if (round === 1) {
      const sse = [
        'data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"call_42","name":"list_tasks","arguments":"{\\"limit\\":3}"}}',
        'data: [DONE]',
      ].join('\n\n');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }

    const sse = [
      'data: {"type":"response.output_text.delta","delta":"You have 0 active tasks."}',
      'data: [DONE]',
    ].join('\n\n');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const result = await runChatGptResponsesTurn({
    accessToken: 'cgpt-oauth-access-token',
    model: 'gpt-5.4',
    thinkingLevel: 'medium',
    systemInstruction: 'You are Eevee.',
    contents: [{ role: 'user', parts: [{ text: 'Check my tasks' }] }],
    functionDeclarations: [
      { name: 'web_search', description: 'Web search', parameters: { type: 'object', properties: {} } },
      { name: 'list_tasks', description: 'List tasks', parameters: { type: 'object', properties: {} } },
    ],
    executeTool: async (name) => {
      assert.equal(name, 'list_tasks');
      return { items: [] };
    },
    fetchImpl: fakeFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.reply, 'You have 0 active tasks.');
  assert.equal(result.roundsUsed, 2);
  assert.equal(result.toolCallsUsed, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.url, 'https://api.openai.com/v1/responses');
  assert.equal(requests[0]!.auth, 'Bearer cgpt-oauth-access-token');
  assert.equal(requests[0]!.body.store, false);
  assert.equal(requests[0]!.body.stream, true);
  assert.deepEqual(requests[0]!.body.reasoning, { effort: 'medium' });
  // web_search should be converted to OpenAI native web_search tool
  const tools = requests[0]!.body.tools as Array<{ type: string; name?: string }>;
  assert.equal(tools.some((t) => t.type === 'web_search'), true);
  assert.equal(tools.some((t) => t.type === 'function' && t.name === 'list_tasks'), true);
});

test('runUnifiedChatTurn runs completely without any Gemini API key when chatgptAccessToken is supplied', async () => {
  const fakeFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString();
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const sse = [
      'data: {"type":"response.output_text.delta","delta":"Running 100% on your ChatGPT sub!"}',
      'data: [DONE]',
    ].join('\n\n');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const result = await runUnifiedChatTurn({
    env: makeStubEnv(),
    userId: 'user-1',
    chatgptAccessToken: 'oauth-token-no-api-key',
    messages: [{ role: 'user', text: 'Hey Eevee!' }],
    fetchImpl: fakeFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.reply, 'Running 100% on your ChatGPT sub!');
  assert.equal(result.modelUsed, 'gpt-5.4');
});

test('Codex device-auth parser, auth.json validator, and MCP config.toml generator work', () => {
  const parsed = parseCodexDeviceAuthOutput(
    'Open https://auth.openai.com/codex/device in your browser and enter code ABCD-1234 to continue.',
  );
  assert.equal(parsed.verificationUrl, 'https://auth.openai.com/codex/device');
  assert.equal(parsed.userCode, 'ABCD-1234');

  const validAuth = validateCodexAuthJson(
    JSON.stringify({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: { access_token: 'eyJ...', refresh_token: 'rrt_...' },
    }),
  );
  assert.match(validAuth, /"auth_mode":"chatgpt"/);

  assert.throws(
    () => validateCodexAuthJson('{"OPENAI_API_KEY":"sk-123"}'),
    (err: unknown) => err instanceof CodexAuthError && err.code === 'invalid_auth_json',
  );

  const toml = buildCodexMcpConfigToml({
    mcpServers: {
      computer: { command: 'node', args: ['/usr/local/bin/computer-mcp.js'] },
      linear: { url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer tok' } },
    },
  });
  assert.match(toml, /\[mcp_servers\.computer\]/);
  assert.match(toml, /command = "node"/);
  assert.match(toml, /\[mcp_servers\.linear\]/);
  assert.match(toml, /url = "https:\/\/mcp\.linear\.app\/mcp"/);
});

test('parseTaskStream parses codex exec --json JSONL events including todos, artifacts, tools, and usage', () => {
  const todoLine = `${TASK_TODO_MARKER}${JSON.stringify([
    { content: 'Inspect repo', status: 'completed' },
    { content: 'Write report', status: 'completed' },
  ])}`;
  const titleLine = `${TASK_TITLE_MARKER}${JSON.stringify('Codex Repo Audit')}`;
  const artLine = `${TASK_ARTIFACT_MARKER}${JSON.stringify({
    kind: 'doc',
    title: 'Audit Report',
    content: '# Summary\nAll checks passed.',
  })}`;

  const ndjson = [
    JSON.stringify({ type: 'thread.started', thread_id: 'th_1' }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'item_1',
        type: 'command_execution',
        command: 'eevee-todo set ...',
        aggregated_output: `${todoLine}\n${titleLine}\n${artLine}`,
      },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'item_2', type: 'mcp_tool_call', server: 'computer', tool: 'screenshot' },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'item_3', type: 'agent_message', text: 'Done auditing the repo.' },
    }),
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 1200, cached_input_tokens: 400, output_tokens: 300 },
    }),
  ].join('\n');

  const parsed = parseTaskStream(ndjson);
  assert.equal(parsed.isStreamJson, true);
  assert.equal(parsed.title, 'Codex Repo Audit');
  assert.equal(parsed.result, 'Done auditing the repo.');
  assert.equal(parsed.steps.length, 2);
  assert.equal(parsed.artifacts.length, 1);
  assert.deepEqual(parsed.toolsUsed, ['computer']);
  assert.equal(parsed.streamStatus, 'SUCCESS');
  assert.equal(parsed.usage?.inputTokens, 1200);
  assert.equal(parsed.usage?.cacheReadTokens, 400);
  assert.equal(parsed.usage?.outputTokens, 300);
});

test('normalizeAccountSettings preserves chatEngine and taskEngine defaults and overrides', () => {
  const defaults = normalizeAccountSettings({});
  assert.equal(defaults.chatEngine, 'auto');
  assert.equal(defaults.taskEngine, 'auto');

  const custom = normalizeAccountSettings({
    model: 'gpt-live-1.2',
    voice: 'marin',
    chatEngine: 'chatgpt',
    taskEngine: 'claude',
    chatgptModel: 'gpt-5.4',
    codexModel: 'gpt-5.3-codex',
    claudeModel: 'claude-sonnet-4-6',
  });
  assert.equal(custom.model, 'gpt-live-1.2');
  assert.equal(custom.voice, 'marin');
  assert.equal(isOpenAiLiveModel(custom.model), true);
  assert.equal(isOpenAiLiveModel('gemini-live-duplex-1'), false);
  assert.equal(custom.chatEngine, 'chatgpt');
  assert.equal(custom.taskEngine, 'claude');
  assert.equal(custom.chatgptModel, 'gpt-5.4');
  assert.equal(custom.codexModel, 'gpt-5.3-codex');
  assert.equal(custom.claudeModel, 'claude-sonnet-4-6');
});

test('Claude Code OAuth validator, MCP config builder, and stream-json parser work', () => {
  assert.equal(validateClaudeOAuthToken('  sk-ant-oat01-valid-token-value  '), 'sk-ant-oat01-valid-token-value');
  assert.throws(
    () => validateClaudeOAuthToken('sk-ant-api03-raw-api-key-value'),
    (err: unknown) => err instanceof ClaudeAuthError && err.code === 'api_key_not_allowed',
  );

  const mcpJson = JSON.parse(
    buildClaudeMcpConfigJson({
      mcpServers: {
        computer: { command: 'node', args: ['/usr/local/bin/computer-mcp.js'] },
        linear: { serverUrl: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer tok' } },
      },
    }),
  ) as { mcpServers: Record<string, Record<string, unknown>> };
  assert.equal(mcpJson.mcpServers.computer!.command, 'node');
  assert.equal(mcpJson.mcpServers.linear!.type, 'http');
  assert.equal(mcpJson.mcpServers.linear!.url, 'https://mcp.linear.app/mcp');

  const artLine = `${TASK_ARTIFACT_MARKER}${JSON.stringify({
    kind: 'doc',
    title: 'Claude Report',
    content: 'Everything shipped cleanly.',
  })}`;
  const ndjson = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'TodoWrite',
            input: { todos: [{ content: 'Check PR', status: 'completed' }] },
          },
          {
            type: 'tool_use',
            name: 'Bash',
            input: { command: 'gh pr status' },
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', content: artLine }],
      },
    }),
    JSON.stringify({
      type: 'result',
      result: 'Checked PR and saved report.',
      duration_ms: 4200,
      is_error: false,
      usage: { input_tokens: 900, output_tokens: 250, cache_read_input_tokens: 300 },
    }),
  ].join('\n');

  const parsed = parseTaskStream(ndjson);
  assert.equal(parsed.isStreamJson, true);
  assert.equal(parsed.result, 'Checked PR and saved report.');
  assert.equal(parsed.steps.length, 1);
  assert.equal(parsed.artifacts.length, 1);
  assert.deepEqual(parsed.toolsUsed, ['Shell']);
  assert.equal(parsed.durationMs, 4200);
  assert.equal(parsed.streamStatus, 'SUCCESS');
  assert.equal(parsed.usage?.inputTokens, 900);
  assert.equal(parsed.usage?.cacheReadTokens, 300);
});

test('createCloudLiveInteraction routes gpt-live-1.2 to POST /v1/live/sessions with SDP exchange', async () => {
  assert.equal(isOpenAiGptLiveModel('gpt-live-1.2'), true);
  assert.equal(isOpenAiGptLiveModel('gpt-live-1'), true);
  assert.equal(isOpenAiGptLiveModel('gpt-realtime'), false);
  assert.equal(isOpenAiLiveModel('gpt-realtime'), true);

  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url, body });
    return Response.json(
      {
        session: { id: 'live_sess_42' },
        transport: { type: 'webrtc', sdp: 'v=0\r\ns=answer\r\n' },
      },
      { status: 201 },
    );
  };

  const env = { ...makeStubEnv(), OPENAI_API_KEY: 'sk-test-openai' } as Env;

  await assert.rejects(
    () =>
      createCloudLiveInteraction(env, 'user-1', {
        model: 'gpt-live-1.2',
        voice: 'marin',
        fetchImpl: fakeFetch,
      }),
    /SDP offer/i,
  );

  const grant = await createCloudLiveInteraction(env, 'user-1', {
    model: 'gpt-live-1.2',
    voice: 'marin',
    sdpOffer: 'v=0\r\ns=offer\r\n',
    memoryContext: 'User prefers concise spoken answers.',
    tools: [
      {
        type: 'function',
        name: 'mcp_wok_list_items',
        description: `[wok] List items ${'x'.repeat(400)}`,
        parameters: {
          type: 'object',
          properties: {
            filter: { type: 'string', nullable: true },
            tags: { type: 'array' },
          },
        },
      },
    ],
    fetchImpl: fakeFetch,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.openai.com/v1/live/sessions');
  const session = calls[0]!.body.session as Record<string, unknown>;
  const transport = calls[0]!.body.transport as Record<string, unknown>;
  assert.equal(session.model, 'gpt-live-1.2');
  assert.deepEqual(session.audio, { output: { voice: 'marin' } });
  assert.deepEqual(session.wake_policy, { type: 'speech' });
  assert.equal(session.idle_timeout_s, 5);
  // Events that echo the session config carry every tool schema and overflow the data channel.
  const { data_channel: dataChannel } = session.client as {
    data_channel: { allowed_server_events: Array<{ type: string; response_event?: string }> };
  };
  assert.deepEqual(
    dataChannel.allowed_server_events.map((e) => e.response_event ?? e.type).sort(),
    [
      'error',
      'response.output_item.done',
      'session.closed',
      'session.input_transcript.delta',
      'session.output_transcript.delta',
    ],
  );
  const delegation = session.delegation as {
    type: string;
    responses: {
      model: string;
      instructions: string;
      reasoning?: { effort: string };
      text?: { verbosity?: string };
      prompt_cache_key?: string;
      prompt_cache_options?: { ttl?: string };
      max_output_tokens?: number;
      tools: Array<Record<string, unknown>>;
    };
  };
  assert.equal(delegation.type, 'responses');
  assert.equal(delegation.responses.model, 'gpt-6-luna');
  assert.deepEqual(delegation.responses.reasoning, { effort: 'none' });
  assert.deepEqual(delegation.responses.text, { verbosity: 'low' });
  assert.equal(delegation.responses.prompt_cache_key, 'user:user-1:voice');
  assert.deepEqual(delegation.responses.prompt_cache_options, { ttl: '30m' });
  assert.equal(delegation.responses.max_output_tokens, 1024);
  // Semi-static memory must appear before volatile Current local time so prompt caching stays warm.
  const memIdx = delegation.responses.instructions.indexOf('User prefers concise spoken answers.');
  const timeIdx = delegation.responses.instructions.indexOf('Current local time:');
  assert.ok(memIdx >= 0 && timeIdx > memIdx, 'memory context should precede volatile time context');
  const webSearchTool = delegation.responses.tools.find((t) => t.type === 'web_search');
  assert.deepEqual(webSearchTool, { type: 'web_search', search_context_size: 'low' });
  const fnTools = delegation.responses.tools.filter((t) => t.type === 'function');
  assert.equal(fnTools.length >= 2, true);
  for (const fnTool of fnTools) {
    assert.equal(fnTool.strict, false);
    assert.ok(typeof fnTool.description === 'string' && fnTool.description.length <= 240);
  }
  const wokTool = fnTools.find((t) => t.name === 'mcp_wok_list_items');
  assert.ok(wokTool);
  assert.deepEqual(wokTool.parameters, {
    type: 'object',
    properties: {
      filter: { type: 'string' },
      tags: { type: 'array', items: {} },
    },
  });
  assert.deepEqual(transport, { type: 'webrtc', sdp: 'v=0\r\ns=offer\r\n' });

  assert.equal(grant.provider, 'openai');
  assert.equal(grant.protocol, 'openai-live');
  assert.equal(grant.interactionId, 'live_sess_42');
  assert.equal(grant.sdpAnswer, 'v=0\r\ns=answer\r\n');
  assert.equal(grant.voice, 'marin');
});

test('createCloudLiveInteraction routes gpt-realtime to /v1/realtime/client_secrets and guards Gemini voice fallback', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url, body });
    if (url.includes('/v1/realtime/client_secrets')) {
      return Response.json({ value: 'ek_test_123', session: { id: 'rt_1' } });
    }
    if (url.endsWith('/interactions')) {
      return Response.json({ id: 'gem_int_1' });
    }
    return Response.json({ auth_token: 'auth_tokens/gem_tok' });
  };

  const env = {
    ...makeStubEnv(),
    OPENAI_API_KEY: 'sk-test-openai',
    GEMINI_API_KEY: 'AIza-test-gemini',
  } as Env;

  const rtGrant = await createCloudLiveInteraction(env, 'user-1', {
    model: 'gpt-realtime',
    voice: 'marin',
    fetchImpl: fakeFetch,
  });
  assert.equal(rtGrant.protocol, 'openai-realtime');
  assert.equal(rtGrant.authToken, 'ek_test_123');
  assert.equal(calls[0]!.url, 'https://api.openai.com/v1/realtime/client_secrets');

  // If a stale desktop client sends an OpenAI voice ("marin") with a Gemini model, fall back to Fola.
  const gemGrant = await createCloudLiveInteraction(env, 'user-1', {
    model: 'gemini-live-duplex-1',
    voice: 'marin',
    fetchImpl: fakeFetch,
  });
  assert.equal(gemGrant.provider, 'gemini');
  assert.equal(gemGrant.voice, 'Fola');
  const gemBody = calls[1]!.body.generation_config as { speech_config: Array<{ voice: string }> };
  assert.equal(gemBody.speech_config[0]!.voice, 'Fola');
});

test('createCloudLiveInteraction routes voice web_search through backend function tool when EXA_API_KEY is set', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url, body });
    return Response.json({
      session: { id: 'live_sess_exa' },
      transport: { type: 'webrtc', sdp: 'v=0\r\ns=answer\r\n' },
    });
  };

  const env = {
    ...makeStubEnv(),
    OPENAI_API_KEY: 'sk-test-openai',
    EXA_API_KEY: 'exa-test-key',
  } as Env;

  await createCloudLiveInteraction(env, 'user-1', {
    model: 'gpt-live-1.2',
    sdpOffer: 'v=0\r\ns=offer\r\n',
    fetchImpl: fakeFetch,
  });

  const session = calls[0]!.body.session as {
    delegation: { responses: { tools: Array<Record<string, unknown>> } };
  };
  const tools = session.delegation.responses.tools;
  assert.equal(tools.some((t) => t.type === 'web_search'), false, 'must drop expensive OpenAI built-in web_search');
  assert.equal(tools.some((t) => t.type === 'function' && t.name === 'web_search'), true);
});
