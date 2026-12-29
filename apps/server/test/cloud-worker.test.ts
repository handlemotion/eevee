import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_ACCOUNT_SETTINGS } from '../src/settings.js';
import {
  buildCloudTaskPrompt,
  CLOUD_WORKER_CAPABILITY,
  createWorkerSessionToken,
  getCloudTaskSetup,
  isCloudWorkerDevice,
  resolveCloudTaskRunner,
  resolveCloudWorkerForUser,
  sortDevicesCloudFirst,
  wakeFlyMachineIfConfigured,
} from '../src/tasks/cloud-worker.js';
import type { Env } from '../src/env.js';
import { encryptForUser } from '../src/secrets.js';

function makeMockDb(rows: Array<Record<string, unknown>>, onInsert?: (sql: string, args: unknown[]) => void): D1Database {
  return {
    prepare(sql: string) {
      let boundArgs: unknown[] = [];
      return {
        bind(...args: unknown[]) {
          boundArgs = args;
          return this;
        },
        async all() {
          return { results: rows, success: true, meta: {} };
        },
        async run() {
          onInsert?.(sql, boundArgs);
          return { success: true, meta: { changes: 1 } };
        },
        async first() {
          return rows[0] ?? null;
        },
      };
    },
  } as unknown as D1Database;
}

test('resolveCloudWorkerForUser prefers online cloud-worker and ignores regular desktop computers', async () => {
  const now = 1_700_000_000_000;
  const db = makeMockDb([
    {
      id: 'mac-1',
      name: 'MacBook Pro',
      platform: 'darwin',
      capabilities: JSON.stringify(['voice', 'cua', 'computer-tasks']),
      lastSeenAt: now - 5_000,
    },
    {
      id: 'vps-offline',
      name: 'Old VPS',
      platform: 'linux-vps',
      capabilities: JSON.stringify([CLOUD_WORKER_CAPABILITY, 'claude', 'cua']),
      lastSeenAt: now - 10 * 60_000,
    },
    {
      id: 'vps-online',
      name: 'Hetzner VPS',
      platform: 'linux-vps',
      capabilities: JSON.stringify([CLOUD_WORKER_CAPABILITY, 'claude', 'cua']),
      lastSeenAt: now - 10_000,
    },
  ]);

  const worker = await resolveCloudWorkerForUser(db, 'user-1', now);
  assert.ok(worker);
  assert.equal(worker.id, 'vps-online');
  assert.equal(worker.online, true);
});

test('resolveCloudWorkerForUser returns null when no cloud-worker is registered', async () => {
  const now = 1_700_000_000_000;
  const db = makeMockDb([
    {
      id: 'mac-1',
      name: 'MacBook Pro',
      platform: 'darwin',
      capabilities: JSON.stringify(['voice', 'cua']),
      lastSeenAt: now - 1_000,
    },
  ]);

  const worker = await resolveCloudWorkerForUser(db, 'user-1', now);
  assert.equal(worker, null);
});

test('resolveCloudTaskRunner always resolves to hosted eevee engine', () => {
  assert.equal(resolveCloudTaskRunner(DEFAULT_ACCOUNT_SETTINGS), 'eevee');
  assert.equal(
    resolveCloudTaskRunner({ ...DEFAULT_ACCOUNT_SETTINGS, taskEngine: 'eevee' }, { hostedAvailable: true }),
    'eevee',
  );
});

test('buildCloudTaskPrompt includes eevee-todo/artifact protocol and Markdown output rules', () => {
  const webPrompt = buildCloudTaskPrompt({
    description: 'Check my GitHub notifications',
    sessionId: 'browser',
    vaultItems: [],
  });
  assert.match(webPrompt, /eevee-todo/);
  assert.match(webPrompt, /eevee-artifact/);
  assert.match(webPrompt, /Markdown final answer/);
});

test('createWorkerSessionToken inserts a long-lived session token into D1', async () => {
  const inserts: Array<{ sql: string; args: unknown[] }> = [];
  const env = {
    DB: makeMockDb([], (sql, args) => inserts.push({ sql, args })),
  } as unknown as Env;

  const minted = await createWorkerSessionToken(env, 'user-42', 'Hetzner VPS');
  assert.ok(minted.sessionId);
  assert.ok(minted.token.length >= 32);
  assert.ok(Date.parse(minted.expiresAt) > Date.now() + 300 * 24 * 60 * 60 * 1000);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0]!.args[5], 'Hetzner VPS');
  assert.equal(inserts[0]!.args[6], 'user-42');
});

test('wakeFlyMachineIfConfigured calls Fly Machines start API when env is configured', async () => {
  const calls: Array<{ url: string; method?: string; auth?: string }> = [];
  const env = {
    DB: makeMockDb([]),
    FLY_API_TOKEN: 'fly-secret-tok',
    FLY_APP_NAME: 'eevee-worker',
    FLY_MACHINE_ID: 'mach_123',
  } as unknown as Env;

  const res = await wakeFlyMachineIfConfigured(env, 'user-1', (async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method,
      auth: (init?.headers as Record<string, string>)?.authorization,
    });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch);

  assert.equal(res.configured, true);
  assert.equal(res.woke, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.machines.dev/v1/apps/eevee-worker/machines/mach_123/start');
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.auth, 'Bearer fly-secret-tok');
});

test('sortDevicesCloudFirst always places Eevee cloud machine first even when sleeping', () => {
  const now = 1_700_000_000_000;
  const devices = [
    {
      id: 'mac-1',
      name: 'MacBook Pro',
      platform: 'darwin-arm64',
      capabilities: ['voice', 'cua', 'computer-tasks'],
      lastSeenAt: now - 5_000,
    },
    {
      id: 'tv-1',
      name: 'Living Room TV',
      platform: 'webos',
      capabilities: ['tv', 'apps'],
      lastSeenAt: now - 30_000,
    },
    {
      id: 'cloud-1',
      name: "Eevee's Machine",
      platform: 'linux-vps',
      capabilities: [CLOUD_WORKER_CAPABILITY, 'claude', 'cua'],
      lastSeenAt: now - 3 * 60 * 60_000,
    },
  ];

  const sorted = sortDevicesCloudFirst(devices);
  assert.deepEqual(
    sorted.map((d) => d.id),
    ['cloud-1', 'mac-1', 'tv-1'],
  );
  assert.equal(isCloudWorkerDevice(sorted[0]!), true);
  assert.equal(isCloudWorkerDevice(sorted[1]!), false);
});

const OLD_KEK = btoa('o'.repeat(32));
const NEW_KEK = btoa('n'.repeat(32));

/** An account whose sign-ins were each sealed with the given key, on a server that runs with NEW_KEK. */
async function envWithSignIns(signIns: Record<string, string>, opts: { kek?: string; savedAt?: number } = {}) {
  const sealed = new Map<string, string>();
  for (const [name, sealedWith] of Object.entries(signIns)) {
    const sealEnv = { SECRETS_KEK: sealedWith } as Env;
    sealed.set(name, await encryptForUser(sealEnv, 'u-1', `user-secret|u-1|${name}`, `${name}-value`));
  }
  const DB = {
    prepare: (sql: string) => ({
      bind: (_userId: string, name?: string, enc?: string, before?: number) => ({
        first: async () =>
          sql.includes('from user_secrets') && name && sealed.has(name) ? { value_enc: sealed.get(name) } : null,
        run: async () => {
          assert.match(sql, /^delete from user_secrets/);
          if (sealed.get(name!) === enc && (opts.savedAt ?? 0) < before!) sealed.delete(name!);
          return { meta: { changes: 1 } };
        },
      }),
    }),
  };
  return { env: { DB, SECRETS_KEK: opts.kek ?? NEW_KEK } as unknown as Env, saved: sealed };
}

test('getCloudTaskSetup requires hosted model API key and succeeds with zero CLI sign-ins', async () => {
  const { env: noKeyEnv } = await envWithSignIns({});
  const missing = await getCloudTaskSetup(noKeyEnv, 'u-1');
  assert.equal(missing.runner, 'eevee');
  assert.equal(missing.missing?.error, 'eevee_task_model_not_configured');

  const { env: baseEnv } = await envWithSignIns({});
  const hostedEnv = { ...baseEnv, OPENAI_API_KEY: 'sk-test' } as unknown as Env;
  const ready = await getCloudTaskSetup(hostedEnv, 'u-1');
  assert.equal(ready.runner, 'eevee');
  assert.equal(ready.missing, null);
});
