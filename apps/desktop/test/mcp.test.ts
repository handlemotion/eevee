import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildEffectiveSystemInstruction, DEFAULT_LIVE_TOOLS } from '../src/live/interactions.js';
import {
  buildAuthHeaders,
  buildQualifiedToolName,
  McpClient,
  normalizeMcpToolResult,
  parseMcpHttpBody,
  sanitizeSchemaForGemini,
} from '../src/mcp/client.js';
import { McpManager } from '../src/mcp/manager.js';
import {
  discoverOAuthMetadata,
  isAllowedOAuthUrl,
  parseWwwAuthenticate,
} from '../src/mcp/oauth.js';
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

    // Verify encrypted secret on disk with 0600 mode (POSIX) and zero plaintext leak.
    const rawSecrets = readFileSync(join(dir, 'mcp-secrets.enc.json'), 'utf8');
    assert.ok(!rawSecrets.includes('mail_secret_token_9988'));
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(dir, 'mcp-secrets.enc.json')).mode & 0o777, 0o600);
    }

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

test('parseWwwAuthenticate and isAllowedOAuthUrl validate challenges and safe URLs', () => {
  const challenge = parseWwwAuthenticate(
    'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", scope="read write", error="invalid_token", error_description="Token expired"',
  );
  assert.deepEqual(challenge, {
    scheme: 'Bearer',
    resourceMetadata: 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp',
    scope: 'read write',
    error: 'invalid_token',
    errorDescription: 'Token expired',
  });

  assert.equal(isAllowedOAuthUrl('https://auth.example.com/authorize'), true);
  assert.equal(isAllowedOAuthUrl('http://127.0.0.1:8787/oauth'), true);
  assert.equal(isAllowedOAuthUrl('http://localhost:3000/callback'), true);
  assert.equal(isAllowedOAuthUrl('http://evil.example.com/oauth'), false);
  assert.equal(isAllowedOAuthUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedOAuthUrl('file:///etc/passwd'), false);
});

test('discoverOAuthMetadata resolves RFC 9728 PRM and RFC 8414 AS metadata', async () => {
  const seen: string[] = [];
  const fakeFetch = (async (url: RequestInfo | URL) => {
    const u = String(url);
    seen.push(u);
    if (u === 'https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp') {
      return new Response(
        JSON.stringify({
          resource: 'https://mcp.example.com/v1/mcp',
          authorization_servers: ['https://auth.example.com/tenant'],
          scopes_supported: ['mcp:read', 'mcp:write'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u === 'https://auth.example.com/.well-known/oauth-authorization-server/tenant') {
      return new Response(
        JSON.stringify({
          issuer: 'https://auth.example.com/tenant',
          authorization_endpoint: 'https://auth.example.com/tenant/authorize',
          token_endpoint: 'https://auth.example.com/tenant/token',
          registration_endpoint: 'https://auth.example.com/tenant/register',
          code_challenge_methods_supported: ['S256'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;

  const discovered = await discoverOAuthMetadata('https://mcp.example.com/v1/mcp', undefined, fakeFetch);
  assert.equal(discovered.resource, 'https://mcp.example.com/v1/mcp');
  assert.equal(discovered.authServer.authorization_endpoint, 'https://auth.example.com/tenant/authorize');
  assert.equal(discovered.authServer.registration_endpoint, 'https://auth.example.com/tenant/register');
  assert.deepEqual(discovered.scopesSupported, ['mcp:read', 'mcp:write']);
  assert.equal(discovered.usedFallbackEndpoints, false);
  assert.ok(seen.includes('https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp'));
});

test('McpManager runs full OAuth 2.1 DCR + PKCE loopback flow, refreshes on 401, and signs out cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'granola-mcp-oauth-test-'));
  let registeredRedirectUri = '';
  let lastCodeVerifier = '';
  let revokedToken = '';
  let activeAccessToken = 'access_token_v1';
  const expectedState = { value: '' };

  const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;

    if (u === 'https://remote.example.com/.well-known/oauth-protected-resource/mcp') {
      return new Response(
        JSON.stringify({
          resource: 'https://remote.example.com/mcp',
          authorization_servers: ['https://auth.example.com'],
          scopes_supported: ['notes:read'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u === 'https://auth.example.com/.well-known/oauth-authorization-server') {
      return new Response(
        JSON.stringify({
          issuer: 'https://auth.example.com',
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token',
          registration_endpoint: 'https://auth.example.com/register',
          revocation_endpoint: 'https://auth.example.com/revoke',
          code_challenge_methods_supported: ['S256'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u === 'https://auth.example.com/register' && method === 'POST') {
      const reg = JSON.parse(String(init?.body)) as { redirect_uris: string[] };
      registeredRedirectUri = reg.redirect_uris[0]!;
      return new Response(
        JSON.stringify({
          client_id: 'dcr_client_123',
          token_endpoint_auth_method: 'none',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u === 'https://auth.example.com/token' && method === 'POST') {
      const form = new URLSearchParams(String(init?.body));
      if (form.get('grant_type') === 'authorization_code') {
        lastCodeVerifier = form.get('code_verifier') ?? '';
        assert.equal(form.get('client_id'), 'dcr_client_123');
        assert.equal(form.get('redirect_uri'), registeredRedirectUri);
        assert.equal(form.get('resource'), 'https://remote.example.com/mcp');
        return new Response(
          JSON.stringify({
            access_token: 'access_token_v1',
            refresh_token: 'refresh_token_v1',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'notes:read',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (form.get('grant_type') === 'refresh_token') {
        assert.equal(form.get('refresh_token'), 'refresh_token_v1');
        activeAccessToken = 'access_token_v2';
        return new Response(
          JSON.stringify({
            access_token: 'access_token_v2',
            refresh_token: 'refresh_token_v2',
            token_type: 'Bearer',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
    }
    if (u === 'https://auth.example.com/revoke' && method === 'POST') {
      const form = new URLSearchParams(String(init?.body));
      revokedToken = form.get('token') ?? '';
      return new Response(null, { status: 200 });
    }
    if (u === 'https://remote.example.com/mcp' && method === 'POST') {
      if (headers.Authorization !== `Bearer ${activeAccessToken}`) {
        return new Response('Unauthorized', {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer resource_metadata="https://remote.example.com/.well-known/oauth-protected-resource/mcp", scope="notes:read"',
          },
        });
      }
      const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (rpc.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { protocolVersion: '2025-06-18', serverInfo: { name: 'notes-mcp', version: '2.0.0' } },
          }),
          { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess_oauth' } },
        );
      }
      if (rpc.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (rpc.method === 'tools/list') {
        assert.equal(headers['mcp-protocol-version'], '2025-06-18');
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                {
                  name: 'list_notes',
                  description: 'List recent notes',
                  inputSchema: { type: 'object', properties: {} },
                  annotations: { readOnlyHint: true },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (rpc.method === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ count: 2 }) }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;

  try {
    const openedUrls: string[] = [];
    const manager = new McpManager({
      userDataDir: dir,
      cipher: mockKeychainCipher(),
      fetchImpl: fakeFetch,
      openExternal: async (authUrl) => {
        openedUrls.push(authUrl);
        const parsed = new URL(authUrl);
        expectedState.value = parsed.searchParams.get('state') ?? '';
        const redirectUri = parsed.searchParams.get('redirect_uri')!;
        assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
        assert.equal(parsed.searchParams.get('resource'), 'https://remote.example.com/mcp');
        assert.equal(parsed.searchParams.get('scope'), 'notes:read');
        // Complete the loopback browser redirect asynchronously.
        const cbUrl = `${redirectUri}?code=auth_code_xyz&state=${encodeURIComponent(expectedState.value)}`;
        const cbRes = await fetch(cbUrl);
        assert.equal(cbRes.status, 200);
      },
    });

    const initial = await manager.upsertServer({
      name: 'Notes',
      transport: 'http',
      url: 'https://remote.example.com/mcp',
      authMode: 'auto',
    });
    assert.equal(initial.state, 'auth_required');
    assert.equal(initial.oauthStatus?.required, true);

    const connected = await manager.startOAuth(initial.config.id);
    assert.equal(connected?.state, 'connected');
    assert.equal(connected?.oauthStatus?.authenticated, true);
    assert.equal(connected?.oauthStatus?.hasRefreshToken, true);
    assert.ok(lastCodeVerifier.length >= 43);
    assert.equal(openedUrls.length, 1);
    assert.ok(!JSON.stringify(connected).includes('access_token_v1'));
    assert.ok(!JSON.stringify(connected).includes('refresh_token_v1'));

    const rawSecrets = readFileSync(join(dir, 'mcp-secrets.enc.json'), 'utf8');
    assert.ok(!rawSecrets.includes('access_token_v1'));
    assert.ok(!rawSecrets.includes('refresh_token_v1'));

    // Simulate server rotating/invalidating access_token_v1 so the tool call gets a 401 and refreshes transparently.
    activeAccessToken = 'access_token_v2';
    const callRes = await manager.callQualifiedTool('mcp_notes_list_notes', {});
    assert.equal(callRes.isError, false);
    assert.deepEqual(callRes.result, { count: 2 });

    // Sign out should revoke refresh_token_v2 and move back to auth_required.
    const afterSignOut = await manager.signOutOAuth(initial.config.id);
    assert.equal(revokedToken, 'refresh_token_v2');
    assert.equal(afterSignOut[0]?.state, 'auth_required');
    assert.equal(afterSignOut[0]?.oauthStatus?.authenticated, false);

    await manager.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('McpClient recovers from expired Streamable HTTP session (404) by re-initializing once', async () => {
  let sessionCounter = 0;
  let callAttempts = 0;
  const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string };
    if (rpc.method === 'initialize') {
      sessionCounter += 1;
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { protocolVersion: '2025-06-18', serverInfo: { name: 'reinit-mcp' } },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': `sess_${sessionCounter}` },
        },
      );
    }
    if (rpc.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (rpc.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' } }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (rpc.method === 'tools/call') {
      callAttempts += 1;
      if (headers['mcp-session-id'] === 'sess_1') {
        return new Response('Session not found', { status: 404 });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ pong: true, session: headers['mcp-session-id'] }) }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;

  const client = new McpClient({
    config: { id: 'reinit', name: 'Reinit', transport: 'http', enabled: true, url: 'https://reinit.example.com/mcp' },
    fetchImpl: fakeFetch,
  });
  await client.connectAndListTools();
  const res = await client.callTool('ping', {});
  assert.equal(res.isError, false);
  assert.deepEqual(res.result, { pong: true, session: 'sess_2' });
  assert.equal(sessionCounter, 2);
  assert.equal(callAttempts, 2);
  await client.close();
});

test('McpClient falls back from Streamable HTTP to legacy HTTP+SSE on 405', async () => {
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const encoder = new TextEncoder();

  const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';

    if (u === 'https://legacy.example.com/sse' && method === 'POST') {
      return new Response('Method Not Allowed', { status: 405 });
    }
    if (u === 'https://legacy.example.com/sse' && method === 'GET') {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(encoder.encode('event: endpoint\ndata: /messages?sessionId=abc\n\n'));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (u === 'https://legacy.example.com/messages?sessionId=abc' && method === 'POST') {
      const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (rpc.method === 'initialize') {
        streamController?.enqueue(
          encoder.encode(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { protocolVersion: '2024-11-05', serverInfo: { name: 'legacy-sse', version: '0.9.0' } },
            })}\n\n`,
          ),
        );
      } else if (rpc.method === 'tools/list') {
        streamController?.enqueue(
          encoder.encode(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                tools: [{ name: 'legacy_hello', description: 'Say hi', inputSchema: { type: 'object' } }],
              },
            })}\n\n`,
          ),
        );
      } else if (rpc.method === 'tools/call') {
        streamController?.enqueue(
          encoder.encode(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ greeting: 'hola' }) }] },
            })}\n\n`,
          ),
        );
      }
      return new Response('Accepted', { status: 202 });
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;

  const client = new McpClient({
    config: { id: 'legacy', name: 'Legacy', transport: 'http', enabled: true, url: 'https://legacy.example.com/sse' },
    fetchImpl: fakeFetch,
  });
  const handshake = await client.connectAndListTools();
  assert.equal(handshake.resolvedTransport, 'sse');
  assert.equal(handshake.serverInfo.name, 'legacy-sse');
  assert.equal(handshake.tools.length, 1);

  const callRes = await client.callTool('legacy_hello', {});
  assert.equal(callRes.isError, false);
  assert.deepEqual(callRes.result, { greeting: 'hola' });

  await client.close();
});
