import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildEffectiveSystemInstruction, DEFAULT_LIVE_TOOLS } from '../src/live/interactions.js';
import {
  buildAuthHeaders,
  buildQualifiedToolName,
  normalizeMcpToolResult,
  parseMcpHttpBody,
  sanitizeSchemaForGemini,
} from '../src/mcp/client.js';
import { McpManager } from '../src/mcp/manager.js';
import type { SecretCipher } from '../src/secrets.js';

function mockKeychainCipher(): SecretCipher {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('hex')}`, 'utf8'),
    decryptString: (buf) => {
      const str = buf.toString('utf8');
      assert.ok(str.startsWith('enc:'));
      return Buffer.from(str.slice(4), 'hex').toString('utf8');
    },
  };
}

test('buildAuthHeaders prefixes Bearer for Authorization and preserves custom headers', () => {
  assert.deepEqual(buildAuthHeaders(undefined, 'secret123'), { Authorization: 'Bearer secret123' });
  assert.deepEqual(buildAuthHeaders('Authorization', 'Bearer already'), { Authorization: 'Bearer already' });
  assert.deepEqual(buildAuthHeaders('Authorization', 'Basic abc=='), { Authorization: 'Basic abc==' });
  assert.deepEqual(buildAuthHeaders('x-api-key', 'my-key'), { 'x-api-key': 'my-key' });
  assert.deepEqual(buildAuthHeaders('Authorization', '   '), {});
});

test('parseMcpHttpBody parses both plain JSON and SSE text/event-stream payloads', () => {
  const json = parseMcpHttpBody('application/json', '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', 1);
  assert.deepEqual(json?.result, { ok: true });

  const sse = [
    ': keep-alive',
    'event: message',
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"list_emails"}]}}',
    '',
  ].join('\n');
  const parsedSse = parseMcpHttpBody('text/event-stream; charset=utf-8', sse, 2);
  assert.deepEqual(parsedSse?.result, { tools: [{ name: 'list_emails' }] });
});

test('normalizeMcpToolResult unwraps single JSON text, omits images, and handles errors', () => {
  const emailList = normalizeMcpToolResult({
    content: [{ type: 'text', text: '[{"from":"sam@example.com","subject":"Lunch"}]' }],
  });
  assert.equal(emailList.isError, false);
  assert.deepEqual(emailList.result, [{ from: 'sam@example.com', subject: 'Lunch' }]);

  const withImage = normalizeMcpToolResult({
    content: [
      { type: 'text', text: 'Attached receipt' },
      { type: 'image', mimeType: 'image/png', data: 'base64stuff' },
    ],
  });
  assert.equal(withImage.isError, false);
  assert.match(JSON.stringify(withImage.result), /omitted for voice/);
  assert.ok(!JSON.stringify(withImage.result).includes('base64stuff'));

  const err = normalizeMcpToolResult({
    isError: true,
    content: [{ type: 'text', text: 'Mailbox offline' }],
  });
  assert.equal(err.isError, true);
  assert.deepEqual(err.result, { error: 'Mailbox offline' });
});

test('sanitizeSchemaForGemini strips unsupported keywords and normalizes nullable arrays', () => {
  const clean = sanitizeSchemaForGemini({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: ['string', 'null'], description: 'Search query' },
      limit: { type: 'integer', minimum: 1 },
    },
    required: ['query'],
  });
  assert.equal('$schema' in clean, false);
  assert.equal('additionalProperties' in clean, false);
  assert.equal(clean.type, 'object');
  assert.deepEqual((clean.properties as Record<string, unknown>).query, {
    type: 'string',
    nullable: true,
    description: 'Search query',
  });
});

test('buildQualifiedToolName produces unique Gemini-safe names capped at 64 chars', () => {
  const used = new Set<string>(['end_call']);
  const a = buildQualifiedToolName('My Email Client!', 'list-emails', used);
  const b = buildQualifiedToolName('My Email Client!', 'list_emails', used);
  const long = buildQualifiedToolName(
    'A Very Long Enterprise Server Name That Exceeds Limits',
    'perform_an_extremely_verbose_email_search_action_name',
    used,
  );
  assert.equal(a, 'mcp_my_email_client_list_emails');
  assert.equal(b, 'mcp_my_email_client_list_emails_2');
  assert.ok(long.length <= 64);
  assert.match(a, /^[a-zA-Z_][a-zA-Z0-9_]*$/);
  assert.match(long, /^[a-zA-Z_][a-zA-Z0-9_]*$/);
});

test('McpManager connects HTTP email MCP server, encrypts secrets, toggles tools, and routes calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'granola-mcp-http-test-'));
  const observedHeaders: Array<Record<string, string>> = [];
  const calledTools: Array<{ name: string; args: unknown }> = [];

  const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    observedHeaders.push(headers);
    const body = JSON.parse(String(init?.body)) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: unknown };
    };

    if (body.method === 'initialize') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'my-email-mcp', version: '1.0.0' },
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess_email_1' },
        },
      );
    }
    if (body.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (body.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'list_emails',
                description: 'List recent emails from inbox',
                inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } },
                annotations: { readOnlyHint: true },
              },
              {
                name: 'send_email',
                description: 'Send an email message',
                inputSchema: {
                  type: 'object',
                  properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } },
                  required: ['to', 'subject', 'body'],
                },
                annotations: { readOnlyHint: false, destructiveHint: true },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (body.method === 'tools/call') {
      calledTools.push({ name: body.params?.name ?? '', args: body.params?.arguments });
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify([{ from: 'alice@example.com', subject: 'Flight confirmed' }]),
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;

  try {
    const manager = new McpManager({
      userDataDir: dir,
      cipher: mockKeychainCipher(),
      fetchImpl: fakeFetch,
    });

    const saved = await manager.upsertServer({
      name: 'My Email',
      transport: 'http',
      url: 'http://127.0.0.1:3100/mcp',
      authToken: 'mail_secret_token_9988',
    });

    assert.equal(saved.state, 'connected');
    assert.equal(saved.secretConfigured, true);
    assert.equal(saved.maskedSecret, 'mail••••••9988');
    assert.equal(saved.tools.length, 2);
    assert.ok(!JSON.stringify(saved).includes('mail_secret_token_9988'));

    // Verify encrypted secret on disk with 0600 mode and zero plaintext leak.
    const rawSecrets = readFileSync(join(dir, 'mcp-secrets.enc.json'), 'utf8');
    assert.ok(!rawSecrets.includes('mail_secret_token_9988'));
    assert.equal(statSync(join(dir, 'mcp-secrets.enc.json')).mode & 0o777, 0o600);

    // Bearer header and session ID must be attached on subsequent requests.
    assert.equal(observedHeaders[0]?.Authorization, 'Bearer mail_secret_token_9988');
    assert.equal(observedHeaders[2]?.['mcp-session-id'], 'sess_email_1');

    // Disable destructive send_email tool while keeping list_emails active.
    manager.toggleTool(saved.config.id, 'send_email', false);
    const toolset = manager.getGeminiFunctionTools();
    assert.equal(toolset.enabledToolCount, 1);
    assert.equal(toolset.declarations[0]?.name, 'mcp_my_email_list_emails');
    assert.match(toolset.contextHint, /My Email/);

    const effectivePrompt = buildEffectiveSystemInstruction(
      'You are Granola.',
      [...DEFAULT_LIVE_TOOLS, ...toolset.declarations],
      toolset.contextHint,
    );
    assert.match(effectivePrompt, /mcp_my_email_list_emails/);

    // Execute the qualified tool call directly through McpManager.
    const callOutcome = await manager.callQualifiedTool('mcp_my_email_list_emails', { limit: 3 });
    assert.equal(callOutcome.isError, false);
    assert.deepEqual(callOutcome.result, [{ from: 'alice@example.com', subject: 'Flight confirmed' }]);
    assert.deepEqual(calledTools, [{ name: 'list_emails', args: { limit: 3 } }]);

    // Disabled tool must not execute.
    assert.equal(manager.hasQualifiedTool('mcp_my_email_send_email'), false);

    // Reload from disk to confirm config + secret persistence.
    await manager.dispose();
    const reloaded = new McpManager({
      userDataDir: dir,
      cipher: mockKeychainCipher(),
      fetchImpl: fakeFetch,
    });
    const list = reloaded.listStatuses();
    assert.equal(list.length, 1);
    assert.equal(list[0]?.config.name, 'My Email');
    assert.equal(list[0]?.secretConfigured, true);
    assert.deepEqual(list[0]?.config.disabledTools, ['send_email']);
    await reloaded.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('McpManager connects local stdio MCP server subprocess with encrypted env vars', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'granola-mcp-stdio-test-'));
  const script = `
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2025-03-26', serverInfo: { name: 'local-mail', version: '0.1.0' } },
        }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [{
              name: 'read_latest',
              description: 'Read latest email',
              inputSchema: { type: 'object', properties: {} },
              annotations: { readOnlyHint: true },
            }],
          },
        }) + '\\n');
      } else if (msg.method === 'tools/call') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ subject: 'Hello', account: process.env.MAIL_ACCOUNT }) }],
          },
        }) + '\\n');
      }
    });
  `;

  try {
    const manager = new McpManager({
      userDataDir: dir,
      cipher: mockKeychainCipher(),
    });

    const status = await manager.upsertServer({
      name: 'Local Mail',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', script],
      env: { MAIL_ACCOUNT: 'rodrigo@example.com' },
    });

    assert.equal(status.state, 'connected');
    assert.equal(status.tools.length, 1);
    assert.deepEqual(status.envKeys, ['MAIL_ACCOUNT']);
    assert.ok(!JSON.stringify(status).includes('rodrigo@example.com'));

    const res = await manager.callQualifiedTool('mcp_local_mail_read_latest', {});
    assert.equal(res.isError, false);
    assert.deepEqual(res.result, { subject: 'Hello', account: 'rodrigo@example.com' });

    await manager.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
