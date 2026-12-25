/**
 * Per-user SaaS Fly.io Machine provisioning & lifecycle manager.
 *
 * Each paying Eevee subscriber gets their own isolated scale-to-zero Firecracker
 * microVM (`shared-cpu-2x`, 4 GB RAM, 10 GB persistent `/data` volume) inside the
 * SaaS Fly app (`FLY_APP_NAME`). When idle, it sleeps at $0/sec compute (~$1.50/mo
 * volume storage) and wakes in ~6s when a cloud task starts.
 *
 * If only a legacy single `FLY_MACHINE_ID` is configured without a worker image,
 * falls back cleanly to waking that platform machine.
 */

import type { ManagedMachineSummary } from '@eevee/shared';
import type { Env } from '../env.js';

const DEFAULT_FLY_API_BASE = 'https://api.machines.dev/v1';
const DEFAULT_FLY_REGION = 'iad';
const DEFAULT_VOLUME_SIZE_GB = 10;

export interface UserMachineRecord {
  userId: string;
  provider: 'fly';
  appName: string;
  machineId: string;
  volumeId: string | null;
  region: string;
  image: string | null;
  workerSessionId: string | null;
  status: 'provisioning' | 'ready' | 'stopped' | 'suspended' | 'error';
  lastWokenAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProvisionMachineResult {
  provisioned: boolean;
  created: boolean;
  machine?: UserMachineRecord;
  reason?: string;
}

export function flyApiBase(env: Env): string {
  return (env.FLY_API_BASE_URL?.trim() || DEFAULT_FLY_API_BASE).replace(/\/+$/, '');
}

export function isPlatformFlyConfigured(env: Env): boolean {
  return Boolean(env.FLY_API_TOKEN?.trim() && env.FLY_APP_NAME?.trim());
}

function shortUserSlug(userId: string): string {
  const cleaned = userId.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (cleaned.length >= 10) return cleaned.slice(0, 12);
  let hash = 2166136261;
  for (let i = 0; i < userId.length; i += 1) {
    hash ^= userId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${cleaned || 'u'}${(hash >>> 0).toString(36)}`.slice(0, 14);
}

export async function getUserMachineRecord(
  db: D1Database,
  userId: string,
): Promise<UserMachineRecord | null> {
  try {
    const row = await db
      .prepare(
        `select user_id as userId, provider, app_name as appName, machine_id as machineId,
                volume_id as volumeId, region, image, worker_session_id as workerSessionId,
                status, last_woken_at as lastWokenAt, last_error as lastError,
                created_at as createdAt, updated_at as updatedAt
         from user_machines
         where user_id = ?`,
      )
      .bind(userId)
      .first<UserMachineRecord>();
    return row ?? null;
  } catch {
    return null;
  }
}

export function toManagedMachineSummary(record: UserMachineRecord | null): ManagedMachineSummary {
  if (!record || !record.machineId) {
    return {
      provisioned: false,
      provider: 'fly',
      status: 'unprovisioned',
    };
  }
  return {
    provisioned: true,
    provider: 'fly',
    appName: record.appName,
    machineId: record.machineId,
    ...(record.volumeId ? { volumeId: record.volumeId } : {}),
    region: record.region,
    status: record.status,
    lastWokenAt: record.lastWokenAt,
    lastError: record.lastError,
  };
}

async function resolveWorkerImage(
  env: Env,
  appName: string,
  apiToken: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const explicit = env.FLY_WORKER_IMAGE?.trim();
  if (explicit) return explicit;

  try {
    const res = await fetchImpl(`${flyApiBase(env)}/apps/${encodeURIComponent(appName)}/machines`, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiToken}` },
    });
    if (!res.ok) return null;
    const list = (await res.json().catch(() => [])) as Array<{ config?: { image?: string } }>;
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item?.config?.image === 'string' && item.config.image.trim()) {
        return item.config.image.trim();
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Idempotently provisions a dedicated per-user scale-to-zero Fly Machine + 10 GB
 * persistent volume. Safe to call repeatedly or on every webhook/task start.
 */
export async function ensureUserFlyMachine(
  env: Env,
  userId: string,
  deps: {
    createWorkerToken: (env: Env, userId: string, label?: string) => Promise<{ sessionId: string; token: string }>;
    fetchImpl?: typeof fetch;
    now?: number;
  },
): Promise<ProvisionMachineResult> {
  const apiToken = env.FLY_API_TOKEN?.trim() || '';
  const appName = env.FLY_APP_NAME?.trim() || '';
  if (!apiToken || !appName) {
    return { provisioned: false, created: false, reason: 'fly_not_configured' };
  }

  const existing = await getUserMachineRecord(env.DB, userId);
  if (existing && existing.machineId && existing.status !== 'error') {
    if (existing.status === 'suspended') {
      const now = deps.now ?? Date.now();
      await env.DB.prepare('update user_machines set status = ?, last_error = null, updated_at = ? where user_id = ?')
        .bind('ready', now, userId)
        .run()
        .catch(() => {});
      return {
        provisioned: true,
        created: false,
        machine: { ...existing, status: 'ready', lastError: null, updatedAt: now },
      };
    }
    return { provisioned: true, created: false, machine: existing };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const region = env.FLY_REGION?.trim() || DEFAULT_FLY_REGION;
  const now = deps.now ?? Date.now();
  const base = flyApiBase(env);

  const image = await resolveWorkerImage(env, appName, apiToken, fetchImpl);
  if (!image) {
    // Graceful fallback when the platform is configured with a single shared Fly Machine ID.
    const fallbackMachineId = env.FLY_MACHINE_ID?.trim();
    if (fallbackMachineId) {
      return {
        provisioned: true,
        created: false,
        machine: {
          userId,
          provider: 'fly',
          appName,
          machineId: fallbackMachineId,
          volumeId: null,
          region,
          image: null,
          workerSessionId: null,
          status: 'ready',
          lastWokenAt: null,
          lastError: null,
          createdAt: now,
          updatedAt: now,
        },
        reason: 'shared_machine_fallback',
      };
    }
    return { provisioned: false, created: false, reason: 'worker_image_unavailable' };
  }

  // Mint a dedicated long-lived worker session token for this user's machine.
  const workerAuth = await deps.createWorkerToken(env, userId, "Eevee's Machine");
  const serverUrl = (env.BETTER_AUTH_URL?.trim() || 'https://eevee.work').replace(/\/+$/, '');
  const slug = shortUserSlug(userId);

  // 1. Provision persistent 10 GB `/data` volume for this user.
  const volRes = await fetchImpl(`${base}/apps/${encodeURIComponent(appName)}/volumes`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      name: 'eevee_data',
      region,
      size_gb: DEFAULT_VOLUME_SIZE_GB,
    }),
  });
  if (!volRes.ok) {
    const errText = (await volRes.text().catch(() => '')).slice(0, 220);
    return { provisioned: false, created: false, reason: `fly_volume_failed_${volRes.status}: ${errText}` };
  }
  const volData = (await volRes.json().catch(() => ({}))) as { id?: string };
  const volumeId = typeof volData.id === 'string' && volData.id ? volData.id : null;

  // 2. Create per-user scale-to-zero Firecracker microVM.
  const machineBody = {
    name: `eevee-u-${slug}`,
    region,
    config: {
      image,
      guest: {
        cpu_kind: 'shared',
        cpus: 2,
        memory_mb: 4096,
      },
      ...(volumeId ? { mounts: [{ volume: volumeId, path: '/data' }] } : {}),
      restart: {
        policy: 'on-failure',
        max_retries: 3,
      },
      env: {
        EEVEE_SERVER_URL: serverUrl,
        EEVEE_TOKEN: workerAuth.token,
        EEVEE_WORKER_NAME: "Eevee's Machine",
        EEVEE_WORKSPACE: '/data/workspace',
        EEVEE_WORKER_STATE_DIR: '/data/worker-state',
        EEVEE_SESSIONS_DIR: '/data/task-sessions',
        EEVEE_DISPLAY: ':99',
        EEVEE_WORKER_CONCURRENCY: '2',
        EEVEE_IDLE_SHUTDOWN_SECONDS: '360',
        EEVEE_MAX_UPTIME_SECONDS: '3600',
      },
      metadata: {
        eevee_user_id: userId,
        managed_by: 'eevee-saas',
      },
    },
  };

  const machRes = await fetchImpl(`${base}/apps/${encodeURIComponent(appName)}/machines`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(machineBody),
  });

  if (!machRes.ok) {
    const errText = (await machRes.text().catch(() => '')).slice(0, 220);
    return { provisioned: false, created: false, reason: `fly_machine_failed_${machRes.status}: ${errText}` };
  }

  const machData = (await machRes.json().catch(() => ({}))) as { id?: string; region?: string };
  const machineId = typeof machData.id === 'string' ? machData.id : '';
  if (!machineId) {
    return { provisioned: false, created: false, reason: 'fly_machine_missing_id' };
  }

  const record: UserMachineRecord = {
    userId,
    provider: 'fly',
    appName,
    machineId,
    volumeId,
    region: machData.region || region,
    image,
    workerSessionId: workerAuth.sessionId,
    status: 'ready',
    lastWokenAt: now,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };

  await env.DB.prepare(
    `insert into user_machines (
       user_id, provider, app_name, machine_id, volume_id, region, image,
       worker_session_id, status, last_woken_at, last_error, created_at, updated_at
     ) values (?, 'fly', ?, ?, ?, ?, ?, ?, 'ready', ?, null, ?, ?)
     on conflict(user_id) do update set
       app_name = excluded.app_name,
       machine_id = excluded.machine_id,
       volume_id = excluded.volume_id,
       region = excluded.region,
       image = excluded.image,
       worker_session_id = excluded.worker_session_id,
       status = 'ready',
       last_woken_at = excluded.last_woken_at,
       last_error = null,
       updated_at = excluded.updated_at`,
  )
    .bind(
      record.userId,
      record.appName,
      record.machineId,
      record.volumeId,
      record.region,
      record.image,
      record.workerSessionId,
      record.lastWokenAt,
      record.createdAt,
      record.updatedAt,
    )
    .run();

  return { provisioned: true, created: true, machine: record };
}

/**
 * Stops a user's dedicated Fly Machine when their subscription ends or is canceled
 * (preserving their `/data` volume in case they resubscribe).
 */
export async function suspendUserFlyMachine(
  env: Env,
  userId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ stopped: boolean; status?: number; error?: string }> {
  const apiToken = env.FLY_API_TOKEN?.trim() || '';
  const record = await getUserMachineRecord(env.DB, userId);
  if (!apiToken || !record || !record.machineId) {
    return { stopped: false };
  }

  try {
    const res = await fetchImpl(
      `${flyApiBase(env)}/apps/${encodeURIComponent(record.appName)}/machines/${encodeURIComponent(record.machineId)}/stop`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiToken}`,
          'content-type': 'application/json',
        },
      },
    );
    const now = Date.now();
    await env.DB.prepare('update user_machines set status = ?, updated_at = ? where user_id = ?')
      .bind('suspended', now, userId)
      .run()
      .catch(() => {});
    return {
      stopped: res.ok,
      status: res.status,
      ...(res.ok ? {} : { error: (await res.text().catch(() => '')).slice(0, 200) }),
    };
  } catch (err) {
    return {
      stopped: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
