import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Env } from '../src/env.js';
import { createFlyEphemeralClient } from '../src/tasks/fly-machines.js';

test('createFlyEphemeralClient returns null when Fly is not configured', async () => {
  const client = await createFlyEphemeralClient({} as Env);
  assert.equal(client, null);
});

test('FlyEphemeralClient creates, waits, execs, and deletes a Fly machine', async () => {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });

    if (method === 'POST' && url.endsWith('/apps/eevee-workers/machines')) {
      return new Response(JSON.stringify({ id: 'mach_123' }), { status: 200 });
    }
    if (method === 'GET' && url.includes('/machines/mach_123/wait?state=started')) {
      return new Response('', { status: 200 });
    }
    if (method === 'POST' && url.endsWith('/machines/mach_123/exec')) {
      return new Response(JSON.stringify({ exit_code: 0, stdout: '42\n', stderr: '' }), { status: 200 });
    }
    if (method === 'DELETE' && url.endsWith('/machines/mach_123?force=true')) {
      return new Response('', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const env = {
    FLY_API_TOKEN: 'fly-token',
    FLY_APP_NAME: 'eevee-workers',
    FLY_WORKER_IMAGE: 'registry.fly.io/eevee-workers:latest',
    FLY_REGION: 'iad',
  } as Env;

  const client = await createFlyEphemeralClient(env, mockFetch);
  assert.ok(client);

  const created = await client.createMachine({ namePrefix: 'eevee-codex-signin', ttlSeconds: 600, purpose: 'codex-sign-in' });
  assert.equal(created.id, 'mach_123');

  await client.waitReady('mach_123', 10_000);
  const detached = await client.execDetached('mach_123', 'echo hi');
  assert.equal(detached.commandId, '42');

  const res = await client.execSync('mach_123', 'echo ok', 30);
  assert.equal(res.exitCode, 0);
  assert.equal(res.stdout, '42\n');

  await client.deleteMachine('mach_123');
  assert.equal(calls.length, 5);
  assert.equal(calls[0]!.method, 'POST');
  const createConfig = (calls[0]!.body as {
    config: {
      auto_destroy: boolean;
      init: { entrypoint?: string[]; cmd?: string[] };
    };
  }).config;
  assert.equal(createConfig.auto_destroy, true);
  assert.deepEqual(createConfig.init.entrypoint, ['/bin/sh']);
  assert.deepEqual(createConfig.init.cmd, ['-c', 'sleep 600']);

  const execBody = calls[2]!.body as { command?: string[]; cmd?: unknown; timeout?: number };
  assert.deepEqual(execBody.command?.slice(0, 2), ['/bin/bash', '-lc']);
  assert.equal(execBody.cmd, undefined);
  assert.equal(execBody.timeout, 15);
});

test('FlyEphemeralClient invokes globalThis.fetch with globalThis receiver', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    if (this !== globalThis) {
      throw new TypeError("Illegal invocation: function called with incorrect 'this' reference");
    }
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url.endsWith('/apps/eevee-workers/machines')) {
      return Promise.resolve(
        new Response(JSON.stringify([{ config: { image: 'registry.fly.io/eevee-workers:latest' } }]), {
          status: 200,
        }),
      );
    }
    if (method === 'POST' && url.endsWith('/apps/eevee-workers/machines')) {
      return Promise.resolve(new Response(JSON.stringify({ id: 'mach_global' }), { status: 200 }));
    }
    if (method === 'GET' && url.includes('/machines/mach_global/wait?state=started')) {
      return Promise.resolve(new Response('', { status: 200 }));
    }
    if (method === 'POST' && url.endsWith('/machines/mach_global/exec')) {
      return Promise.resolve(new Response(JSON.stringify({ exit_code: 0, stdout: 'ok', stderr: '' }), { status: 200 }));
    }
    if (method === 'DELETE' && url.endsWith('/machines/mach_global?force=true')) {
      return Promise.resolve(new Response('', { status: 200 }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  } as typeof fetch;

  try {
    const env = {
      FLY_API_TOKEN: 'fly-token',
      FLY_APP_NAME: 'eevee-workers',
      FLY_REGION: 'iad',
    } as Env;

    const client = await createFlyEphemeralClient(env);
    assert.ok(client);
    const created = await client.createMachine({ namePrefix: 'eevee-codex', purpose: 'codex-sign-in' });
    assert.equal(created.id, 'mach_global');
    await client.waitReady('mach_global', 10_000);
    const res = await client.execSync('mach_global', 'echo ok', 10);
    assert.equal(res.exitCode, 0);
    await client.deleteMachine('mach_global');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
