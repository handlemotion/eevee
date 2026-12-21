import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Env } from '../src/env.js';
import {
  buildAuthHeaders,
  buildMcpServerSlug,
  buildQualifiedToolName,
  normalizeMcpToolResult,
  parseMcpHttpBody,
  RemoteMcpClient,
  sanitizeSchemaForGemini,
} from '../src/mcp/client.js';
import {
  discoverOAuthMetadata,
  generatePkcePair,
  isAllowedRemoteUrl,
  parseWwwAuthenticate,
} from '../src/mcp/oauth.js';
import {
  buildTaskMcpConfig,
  callCloudMcpTool,
  completeMcpOAuth,
  deleteMcpConnection,
  getCloudMcpLiveToolset,
  listMcpConnections,
  patchMcpConnection,
  signOutMcpOAuth,
  startMcpOAuth,
  upsertMcpConnection,
  verifyMcpConnections,
} from '../src/mcp/store.js';

const here = dirname(fileURLToPath(import.meta.url));

/** Minimal in-memory D1 shim backed by node:sqlite for end-to-end store tests. */
function createMemoryD1(): D1Database {
  const db = new DatabaseSync(':memory:');
  db.exec('pragma foreign_keys = on;');
  db.exec(`
    create table "user" (
      id text primary key,
      email text not null
    );
    insert into "user" (id, email) values ('u1', 'rodrigo@example.com');
  `);
  const migrationSql = readFileSync(join(here, '..', 'migrations', '0010_mcp_connections.sql'), 'utf8');
  db.exec(migrationSql);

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

function createTestEnv(): Env {
  const rawKek = crypto.getRandomValues(new Uint8Array(32));
  const kek = btoa(String.fromCharCode(...rawKek));
  return {
    DB: createMemoryD1(),
    TASKS: {} as DurableObjectNamespace,
    CONFIRMATIONS: {} as DurableObjectNamespace,
    TEXT_SESSIONS: {} as DurableObjectNamespace,
    BETTER_AUTH_URL: 'https://eevee.work',
    SECRETS_KEK: kek,
  };
}

test('parseWwwAuthenticate extracts RFC 9728 resource_metadata, scope, and error', () => {
  const challenge = parseWwwAuthenticate(
    'Bearer realm="mcp", resource_metadata="https://mcp.linear.app/.well-known/oauth-protected-resource", scope="read write", error="invalid_token", error_description="Expired token"',
  );
  assert.deepEqual(challenge, {
    scheme: 'Bearer',
    resourceMetadata: 'https://mcp.linear.app/.well-known/oauth-protected-resource',
    scope: 'read write',
    error: 'invalid_token',
    errorDescription: 'Expired token',
  });
});

test('isAllowedRemoteUrl enforces https and optional loopback http', () => {
  assert.equal(isAllowedRemoteUrl('https://mcp.linear.app/mcp'), true);
  assert.equal(isAllowedRemoteUrl('http://mcp.linear.app/mcp'), false);
  assert.equal(isAllowedRemoteUrl('http://127.0.0.1:8787/mcp', false), false);
  assert.equal(isAllowedRemoteUrl('http://127.0.0.1:8787/mcp', true), true);
  assert.equal(isAllowedRemoteUrl('javascript:alert(1)', true), false);
});

test('generatePkcePair creates a valid S256 verifier and challenge', async () => {
  const pair = await generatePkcePair();
  assert.equal(pair.method, 'S256');
  assert.ok(pair.verifier.length >= 40);
  assert.ok(pair.challenge.length >= 40);
  assert.notEqual(pair.verifier, pair.challenge);
});

test('buildAuthHeaders, parseMcpHttpBody, sanitizeSchemaForGemini, and naming helpers', () => {
  assert.deepEqual(buildAuthHeaders(undefined, 'abc123'), { Authorization: 'Bearer abc123' });
  assert.deepEqual(buildAuthHeaders('Authorization', 'Bearer abc123'), { Authorization: 'Bearer abc123' });
  assert.deepEqual(buildAuthHeaders('X-API-Key', 'secret'), { 'X-API-Key': 'secret' });

  const sseBody = [
    'event: message',
    'data: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}',
    '',
  ].join('\n');
  assert.deepEqual(parseMcpHttpBody('text/event-stream', sseBody, 2), {
    jsonrpc: '2.0',
    id: 2,
    result: { ok: true },
  });

  const clean = sanitizeSchemaForGemini({
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: ['string', 'null'], description: 'Search query' },
    },
    required: ['query'],
  });
  assert.deepEqual(clean, {
    type: 'object',
    properties: {
      query: { type: 'string', nullable: true, description: 'Search query' },
    },
    required: ['query'],
  });

  const used = new Set<string>(['end_call']);
  assert.equal(buildQualifiedToolName('Linear', 'list_issues', used), 'mcp_linear_list_issues');
  assert.equal(buildQualifiedToolName('Linear', 'list_issues', used), 'mcp_linear_list_issues_2');

  const usedSlugs = new Set<string>();
  assert.equal(buildMcpServerSlug('My Linear Workspace', usedSlugs), 'my-linear-workspace');
  assert.equal(buildMcpServerSlug('My Linear Workspace', usedSlugs), 'my-linear-workspace-2');

  assert.deepEqual(
    normalizeMcpToolResult({ content: [{ type: 'text', text: '{"count":3}' }] }),
    { isError: false, result: { count: 3 } },
  );
});

test('discoverOAuthMetadata resolves RFC 9728 PRM and RFC 8414 auth server metadata', async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
      return Response.json({
        resource: 'https://mcp.example.com/mcp',
        authorization_servers: ['https://auth.example.com'],
        scopes_supported: ['issues:read', 'issues:write'],
      });
    }
    if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
      return Response.json({
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        registration_endpoint: 'https://auth.example.com/register',
        code_challenge_methods_supported: ['S256'],
      });
    }
    return new Response('not found', { status: 404 });
  };

  const discovered = await discoverOAuthMetadata('https://mcp.example.com/mcp', { fetchImpl: mockFetch });
  assert.equal(discovered.authServerUrl, 'https://auth.example.com');
  assert.equal(discovered.resource, 'https://mcp.example.com/mcp');
  assert.equal(discovered.authServer.authorization_endpoint, 'https://auth.example.com/authorize');
  assert.equal(discovered.authServer.registration_endpoint, 'https://auth.example.com/register');
  assert.deepEqual(discovered.scopesSupported, ['issues:read', 'issues:write']);
});

test('RemoteMcpClient initializes, lists tools, and calls a tool over Streamable HTTP', async () => {
  const seenMethods: string[] = [];
  const mockFetch: typeof fetch = async (_input, init) => {
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    const body = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: Record<string, unknown> };
    seenMethods.push(body.method);
    if (body.method === 'initialize') {
      return Response.json(
        { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'Linear MCP' } } },
        { headers: { 'mcp-session-id': 'sess-1' } },
      );
    }
    if (body.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (body.method === 'tools/list') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            {
              name: 'search_issues',
              description: 'Search Linear issues',
              inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
              annotations: { readOnlyHint: true },
            },
          ],
        },
      });
    }
    if (body.method === 'tools/call') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ issues: ['EEV-1'] }) }],
        },
      });
    }
    return new Response('unexpected', { status: 400 });
  };

  const client = new RemoteMcpClient({
    url: 'https://mcp.linear.app/mcp',
    transport: 'http',
    getAuthHeaders: async () => ({ Authorization: 'Bearer tok-1' }),
    fetchImpl: mockFetch,
  });
  const handshake = await client.connectAndListTools();
  assert.equal(handshake.serverInfo.name, 'Linear MCP');
  assert.equal(handshake.tools.length, 1);

  const caller = new RemoteMcpClient({
    url: 'https://mcp.linear.app/mcp',
    transport: 'http',
    getAuthHeaders: async () => ({ Authorization: 'Bearer tok-1' }),
    fetchImpl: mockFetch,
  });
  const outcome = await caller.callToolOnce('search_issues', { q: 'voice' });
  assert.equal(outcome.isError, false);
  assert.deepEqual(outcome.result, { issues: ['EEV-1'] });
  assert.ok(seenMethods.includes('tools/list'));
  assert.ok(seenMethods.includes('tools/call'));
});

test('End-to-end cloud MCP OAuth lifecycle serves both Eevee live tools and Task mcp_config.json', async () => {
  const env = createTestEnv();
  let issuedAccessToken = 'access-v1';

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;

    if (url === 'https://mcp.linear.app/.well-known/oauth-protected-resource/mcp') {
      return Response.json({
        resource: 'https://mcp.linear.app/mcp',
        authorization_servers: ['https://auth.linear.app'],
        scopes_supported: ['read', 'write'],
      });
    }
    if (url === 'https://auth.linear.app/.well-known/oauth-authorization-server') {
      return Response.json({
        issuer: 'https://auth.linear.app',
        authorization_endpoint: 'https://auth.linear.app/authorize',
        token_endpoint: 'https://auth.linear.app/token',
        registration_endpoint: 'https://auth.linear.app/register',
        revocation_endpoint: 'https://auth.linear.app/revoke',
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (url === 'https://auth.linear.app/register') {
      return Response.json({ client_id: 'dcr-client-1', token_endpoint_auth_method: 'none' });
    }
    if (url === 'https://auth.linear.app/token') {
      const form = new URLSearchParams(String(init?.body ?? ''));
      if (form.get('grant_type') === 'authorization_code') {
        assert.equal(form.get('code'), 'auth-code-xyz');
        assert.equal(form.get('client_id'), 'dcr-client-1');
        return Response.json({
          access_token: issuedAccessToken,
          refresh_token: 'refresh-v1',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'read write',
        });
      }
      if (form.get('grant_type') === 'refresh_token') {
        issuedAccessToken = 'access-v2';
        return Response.json({
          access_token: issuedAccessToken,
          refresh_token: 'refresh-v2',
          expires_in: 3600,
        });
      }
    }
    if (url === 'https://auth.linear.app/revoke') {
      return new Response(null, { status: 200 });
    }
    if (url === 'https://mcp.linear.app/mcp') {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      if (auth !== `Bearer ${issuedAccessToken}`) {
        return new Response('Unauthorized', {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer resource_metadata="https://mcp.linear.app/.well-known/oauth-protected-resource/mcp", scope="read write"',
          },
        });
      }
      const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { name?: string } };
      if (rpc.method === 'initialize') {
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'Linear' } } });
      }
      if (rpc.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (rpc.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              {
                name: 'list_issues',
                description: 'List open issues',
                inputSchema: { type: 'object', properties: {} },
                annotations: { readOnlyHint: true },
              },
              {
                name: 'delete_issue',
                description: 'Delete an issue',
                inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
                annotations: { destructiveHint: true },
              },
            ],
          },
        });
      }
      if (rpc.method === 'tools/call') {
        return Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ called: rpc.params?.name }) }] },
        });
      }
    }
    return new Response('not found', { status: 404 });
  };

  // 1. Add remote OAuth MCP server -> detects 401 auth_required
  const created = await upsertMcpConnection(
    env,
    'u1',
    { name: 'Linear', url: 'https://mcp.linear.app/mcp', authMode: 'auto' },
    mockFetch,
  );
  assert.equal(created.state, 'auth_required');
  assert.equal(created.oauthStatus.required, true);

  // 2. Start OAuth -> DCR + PKCE URL
  const oauthStart = await startMcpOAuth(env, 'u1', created.id, 'https://eevee.work/v1/mcp/connections', '/', mockFetch);
  const authUrl = new URL(oauthStart.url);
  assert.equal(authUrl.origin, 'https://auth.linear.app');
  assert.equal(authUrl.searchParams.get('client_id'), 'dcr-client-1');
  assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://eevee.work/v1/mcp/oauth/callback');
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  const state = authUrl.searchParams.get('state')!;
  assert.ok(state.length > 16);

  // 3. Complete OAuth callback -> exchanges code, encrypts token, discovers tools
  const completed = await completeMcpOAuth(env, state, 'auth-code-xyz', mockFetch);
  assert.equal(completed.state, 'connected');
  assert.equal(completed.name, 'Linear');

  const list = await listMcpConnections(env, 'u1');
  assert.equal(list.length, 1);
  assert.equal(list[0]!.state, 'connected');
  assert.equal(list[0]!.oauthStatus.authenticated, true);
  assert.equal(list[0]!.tools.length, 2);

  // 4. Disable destructive tool -> Eevee only gets enabled tool
  await patchMcpConnection(env, 'u1', created.id, { disabledTools: ['delete_issue'] }, mockFetch);
  const liveToolset = await getCloudMcpLiveToolset(env, 'u1');
  assert.equal(liveToolset.connectedServerCount, 1);
  assert.equal(liveToolset.enabledToolCount, 1);
  assert.equal(liveToolset.declarations[0]!.name, 'mcp_linear_list_issues');
  assert.ok(liveToolset.contextHint.includes('delegate_task'));

  // 5. Eevee calls tool directly
  const callRes = await callCloudMcpTool(env, 'u1', 'mcp_linear_list_issues', {}, mockFetch);
  assert.deepEqual(callRes, { isError: false, result: { called: 'list_issues' } });

  // Disabled tool is rejected
  const blockedRes = await callCloudMcpTool(env, 'u1', 'mcp_linear_delete_issue', { id: '1' }, mockFetch);
  assert.equal(blockedRes?.isError, true);

  // 6. Task coordinator builds mcp_config.json with fresh Bearer token
  const taskMcp = await buildTaskMcpConfig(env, 'u1', mockFetch);
  assert.deepEqual(taskMcp.serverNames, ['Linear']);
  assert.deepEqual(taskMcp.config, {
    mcpServers: {
      linear: {
        url: 'https://mcp.linear.app/mcp',
        headers: { Authorization: 'Bearer access-v1' },
      },
    },
  });

  // 6b. Proactive verification ignores transient 503s and detects server-side token invalidation
  let serverMode: 'ok' | 'transient_error' | 'revoked' = 'transient_error';
  const verifyFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://auth.linear.app/token') {
      return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'refresh token revoked' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === 'https://mcp.linear.app/mcp') {
      if (serverMode === 'transient_error') {
        return new Response('upstream busy', { status: 503 });
      }
      if (serverMode === 'revoked') {
        return new Response('unauthorized', {
          status: 401,
          headers: {
            'www-authenticate': 'Bearer error="invalid_token", error_description="the access token is invalid or expired"',
          },
        });
      }
    }
    return mockFetch(input, init);
  };

  const transientResult = await verifyMcpConnections(env, 'u1', { force: true, fetchImpl: verifyFetch });
  assert.equal(transientResult.newlyAuthRequired.length, 0);
  assert.equal(transientResult.connections[0]!.state, 'connected');

  serverMode = 'revoked';
  const revokedResult = await verifyMcpConnections(env, 'u1', { force: true, fetchImpl: verifyFetch });
  assert.equal(revokedResult.newlyAuthRequired.length, 1);
  assert.equal(revokedResult.newlyAuthRequired[0]!.id, created.id);
  assert.equal(revokedResult.connections[0]!.state, 'auth_required');
  assert.equal(revokedResult.connections[0]!.error, 'the access token is invalid or expired');

  // 7. Sign out OAuth clears tokens & tools, and Tasks no longer mount it
  const signedOut = await signOutMcpOAuth(env, 'u1', created.id, mockFetch);
  assert.equal(signedOut.state, 'auth_required');
  assert.equal(signedOut.oauthStatus.authenticated, false);
  assert.equal((await buildTaskMcpConfig(env, 'u1', mockFetch)).serverNames.length, 0);

  // 8. Delete removes connection cleanly
  assert.equal(await deleteMcpConnection(env, 'u1', created.id, mockFetch), true);
  assert.equal((await listMcpConnections(env, 'u1')).length, 0);
});

test('RemoteMcpClient and OAuth discovery invoke default globalThis.fetch with globalThis receiver', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    if (this !== globalThis) {
      throw new TypeError('Illegal invocation: function called with incorrect `this` reference.');
    }
    const url = String(input);
    if (url.endsWith('/.well-known/oauth-authorization-server')) {
      return Response.json({
        issuer: 'https://auth.workers.example',
        authorization_endpoint: 'https://auth.workers.example/authorize',
        token_endpoint: 'https://auth.workers.example/token',
      });
    }
    if (url === 'https://mcp.workers.example/mcp') {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (rpc.method === 'initialize') {
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'Wok' } } });
      }
      if (rpc.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (rpc.method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { tools: [] } });
      }
    }
    return new Response('not found', { status: 404 });
  } as typeof fetch;

  try {
    const client = new RemoteMcpClient({
      url: 'https://mcp.workers.example/mcp',
      transport: 'http',
      getAuthHeaders: async () => ({}),
    });
    const handshake = await client.connectAndListTools();
    assert.equal(handshake.serverInfo.name, 'Wok');

    const discovered = await discoverOAuthMetadata('https://auth.workers.example/mcp');
    assert.equal(discovered.authServer.token_endpoint, 'https://auth.workers.example/token');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
