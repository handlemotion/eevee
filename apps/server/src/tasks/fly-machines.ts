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
/** Right-sized per-user `/data` volume (Chrome/CLIs live on rootfs; halves idle storage from ~$1.50 to ~$0.75/mo). */
const DEFAULT_VOLUME_SIZE_GB = 5;
const PROVISION_LOCK_TTL_MS = 2 * 60_000;

export function cloudWorkerDeviceId(userId: string): string {
  return `fly-${userId.trim().replace(/[^a-zA-Z0-9._-]/g, '-')}`;
}

function invokeFetch(
  fetchImpl: typeof fetch | undefined,
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<Response> {
  return fetchImpl && fetchImpl !== globalThis.fetch ? fetchImpl(input, init) : globalThis.fetch(input, init);
}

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

interface FlyMachineListItem {
  id?: string;
  region?: string;
  state?: string;
  updated_at?: string;
  created_at?: string;
  config?: {
    image?: string;
    mounts?: Array<{ volume?: string; path?: string }>;
    metadata?: Record<string, string>;
    [key: string]: unknown;
  };
}

async function listAppMachines(
  env: Env,
  appName: string,
  apiToken: string,
  fetchImpl?: typeof fetch,
): Promise<FlyMachineListItem[]> {
  try {
    const res = await invokeFetch(fetchImpl, `${flyApiBase(env)}/apps/${encodeURIComponent(appName)}/machines`, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiToken}` },
    });
    if (!res.ok) return [];
    const list = (await res.json().catch(() => [])) as unknown;
    return Array.isArray(list) ? (list as FlyMachineListItem[]) : [];
  } catch {
    return [];
  }
}

function findExistingUserMachine(
  machines: readonly FlyMachineListItem[],
  userId: string,
): FlyMachineListItem | null {
  for (const item of machines) {
    if (
      item &&
      typeof item.id === 'string' &&
      item.id.trim() &&
      item.state !== 'destroyed' &&
      item.state !== 'destroying' &&
      item.config?.metadata?.eevee_user_id === userId &&
      item.config?.metadata?.managed_by === 'eevee-saas'
    ) {
      return item;
    }
  }
  return null;
}

export async function resolveWorkerImage(
  env: Env,
  appName: string,
  apiToken: string,
  fetchImpl?: typeof fetch,
  prefetchedMachines?: readonly FlyMachineListItem[],
): Promise<string | null> {
  const explicit = env.FLY_WORKER_IMAGE?.trim();
  if (explicit) return explicit;

  const list = prefetchedMachines ?? (await listAppMachines(env, appName, apiToken, fetchImpl));
  const withImage = list.filter(
    (item) =>
      item &&
      item.state !== 'destroyed' &&
      item.state !== 'destroying' &&
      typeof item.config?.image === 'string' &&
      item.config.image.trim().length > 0,
  );
  if (withImage.length === 0) return null;

  const tsOf = (item: FlyMachineListItem) => {
    const raw = item.updated_at || item.created_at || '';
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  };

  // Prefer the platform app machine updated by `fly deploy` over older per-user or ephemeral sign-in machines.
  const platformMachines = withImage.filter((item) => {
    const meta = item.config?.metadata;
    if (meta?.managed_by === 'eevee-saas') return false;
    if (meta?.purpose === 'codex-sign-in' || meta?.purpose === 'agy-sign-in') return false;
    return true;
  });

  const candidates = (platformMachines.length > 0 ? platformMachines : withImage).sort((a, b) => tsOf(b) - tsOf(a));
  return candidates[0]?.config?.image?.trim() || null;
}

/**
 * Upgrades a stopped per-user Fly Machine to the latest deployed worker image before waking it,
 * preserving its persistent `/data` volume and env. Never touches a `started` machine so active tasks
 * are never interrupted.
 */
export async function upgradeStoppedUserFlyMachineIfNeeded(
  env: Env,
  record: UserMachineRecord,
  fetchImpl?: typeof fetch,
): Promise<{ upgraded: boolean; image?: string }> {
  const apiToken = env.FLY_API_TOKEN?.trim() || '';
  const appName = (record.appName || env.FLY_APP_NAME || '').trim();
  if (!apiToken || !appName || !record.machineId) return { upgraded: false };

  const latestImage = await resolveWorkerImage(env, appName, apiToken, fetchImpl);
  if (!latestImage || latestImage === record.image) return { upgraded: false };

  const base = flyApiBase(env);
  const machineUrl = `${base}/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(record.machineId)}`;

  try {
    const getRes = await invokeFetch(fetchImpl, machineUrl, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiToken}` },
    });
    if (!getRes.ok) return { upgraded: false };
    const machine = (await getRes.json().catch(() => null)) as FlyMachineListItem | null;
    if (!machine?.config) return { upgraded: false };

    // Only upgrade while stopped/created/suspended — never restart a machine that is actively running a task.
    if (machine.state !== 'stopped' && machine.state !== 'created' && machine.state !== 'suspended') {
      return { upgraded: false };
    }
    if (machine.config.image === latestImage) {
      await env.DB.prepare('update user_machines set image = ?, updated_at = ? where user_id = ?')
        .bind(latestImage, Date.now(), record.userId)
        .run()
        .catch(() => {});
      return { upgraded: false, image: latestImage };
    }

    // Fly requires a suspended (RAM-snapshotted) machine to be stopped before updating its image.
    if (machine.state === 'suspended') {
      const stopRes = await invokeFetch(fetchImpl, `${machineUrl}/stop`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiToken}`,
          'content-type': 'application/json',
        },
      });
      if (!stopRes.ok) return { upgraded: false };
      await invokeFetch(fetchImpl, `${machineUrl}/wait?state=stopped&timeout=15`, {
        method: 'GET',
        headers: { authorization: `Bearer ${apiToken}` },
      }).catch(() => {});
    }

    const updateRes = await invokeFetch(fetchImpl, machineUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        config: {
          ...machine.config,
          image: latestImage,
        },
      }),
    });
    if (!updateRes.ok) return { upgraded: false };

    const now = Date.now();
    await env.DB.prepare('update user_machines set image = ?, last_woken_at = ?, updated_at = ? where user_id = ?')
      .bind(latestImage, now, now, record.userId)
      .run()
      .catch(() => {});
    return { upgraded: true, image: latestImage };
  } catch {
    return { upgraded: false };
  }
}

async function releaseProvisionClaim(db: D1Database, userId: string, reason?: string): Promise<void> {
  if (!reason) {
    await db
      .prepare("delete from user_machines where user_id = ? and machine_id = '' and status = 'provisioning'")
      .bind(userId)
      .run()
      .catch(() => {});
    return;
  }
  await db
    .prepare(
      "update user_machines set status = 'error', last_error = ?, updated_at = ? where user_id = ? and machine_id = ''",
    )
    .bind(reason.slice(0, 300), Date.now(), userId)
    .run()
    .catch(() => {});
}

async function claimProvisionSlot(
  db: D1Database,
  userId: string,
  appName: string,
  region: string,
  now: number,
): Promise<{ claimed: true } | { claimed: false; existing: UserMachineRecord | null }> {
  const insertRes = await db
    .prepare(
      `insert or ignore into user_machines (
         user_id, provider, app_name, machine_id, volume_id, region, image,
         worker_session_id, status, last_woken_at, last_error, created_at, updated_at
       ) values (?, 'fly', ?, '', null, ?, null, null, 'provisioning', null, null, ?, ?)`,
    )
    .bind(userId, appName, region, now, now)
    .run();
  if ((insertRes.meta?.changes ?? 0) > 0) {
    return { claimed: true };
  }

  const existing = await getUserMachineRecord(db, userId);
  if (!existing) {
    return { claimed: false, existing: null };
  }
  if (existing.machineId && existing.status !== 'error') {
    return { claimed: false, existing };
  }

  const staleBefore = now - PROVISION_LOCK_TTL_MS;
  const isRetryable =
    existing.status === 'error' ||
    (!existing.machineId && existing.status === 'provisioning' && existing.updatedAt < staleBefore);
  if (!isRetryable) {
    return { claimed: false, existing };
  }

  const stealRes = await db
    .prepare(
      `update user_machines
       set app_name = ?, region = ?, status = 'provisioning', last_error = null, updated_at = ?
       where user_id = ?
         and (status = 'error' or (machine_id = '' and status = 'provisioning' and updated_at < ?))`,
    )
    .bind(appName, region, now, userId, staleBefore)
    .run();
  if ((stealRes.meta?.changes ?? 0) > 0) {
    return { claimed: true };
  }
  return { claimed: false, existing: await getUserMachineRecord(db, userId) };
}

/**
 * Idempotently provisions a dedicated per-user scale-to-zero Fly Machine + 10 GB
 * persistent volume. Safe to call repeatedly or concurrently across webhooks/tasks.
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

  const fetchImpl = deps.fetchImpl;
  const region = env.FLY_REGION?.trim() || DEFAULT_FLY_REGION;
  const now = deps.now ?? Date.now();
  const base = flyApiBase(env);

  const existing = await getUserMachineRecord(env.DB, userId);
  if (existing && existing.machineId && existing.status !== 'error') {
    if (existing.status === 'suspended') {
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

  // Atomically claim provisioning so concurrent Stripe webhooks / task starts never create duplicate Fly machines.
  const claim = await claimProvisionSlot(env.DB, userId, appName, region, now);
  if (!claim.claimed) {
    const current = claim.existing;
    if (current && current.machineId && current.status !== 'error') {
      if (current.status === 'suspended') {
        await env.DB.prepare('update user_machines set status = ?, last_error = null, updated_at = ? where user_id = ?')
          .bind('ready', now, userId)
          .run()
          .catch(() => {});
        return {
          provisioned: true,
          created: false,
          machine: { ...current, status: 'ready', lastError: null, updatedAt: now },
        };
      }
      return { provisioned: true, created: false, machine: current };
    }
    return { provisioned: false, created: false, reason: 'provisioning_in_progress' };
  }

  let createdVolumeId: string | null = null;
  try {
    // Check Fly first so we adopt an already-created machine for this user instead of spawning a duplicate.
    const appMachines = await listAppMachines(env, appName, apiToken, fetchImpl);
    const alreadyOnFly = findExistingUserMachine(appMachines, userId);
    if (alreadyOnFly && alreadyOnFly.id) {
      const adoptedRecord: UserMachineRecord = {
        userId,
        provider: 'fly',
        appName,
        machineId: alreadyOnFly.id,
        volumeId: alreadyOnFly.config?.mounts?.[0]?.volume ?? null,
        region: alreadyOnFly.region || region,
        image: alreadyOnFly.config?.image ?? env.FLY_WORKER_IMAGE?.trim() ?? null,
        workerSessionId: existing?.workerSessionId ?? null,
        status: 'ready',
        lastWokenAt: now,
        lastError: null,
        createdAt: existing?.createdAt ?? now,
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
          adoptedRecord.userId,
          adoptedRecord.appName,
          adoptedRecord.machineId,
          adoptedRecord.volumeId,
          adoptedRecord.region,
          adoptedRecord.image,
          adoptedRecord.workerSessionId,
          adoptedRecord.lastWokenAt,
          adoptedRecord.createdAt,
          adoptedRecord.updatedAt,
        )
        .run();
      return { provisioned: true, created: false, machine: adoptedRecord };
    }

    const image = await resolveWorkerImage(env, appName, apiToken, fetchImpl, appMachines);
    if (!image) {
      await releaseProvisionClaim(env.DB, userId);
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
    const workerId = cloudWorkerDeviceId(userId);

    // 1. Provision persistent 10 GB `/data` volume for this user.
    const volRes = await invokeFetch(fetchImpl, `${base}/apps/${encodeURIComponent(appName)}/volumes`, {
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
      const reason = `fly_volume_failed_${volRes.status}: ${errText}`;
      await releaseProvisionClaim(env.DB, userId, reason);
      return { provisioned: false, created: false, reason };
    }
    const volData = (await volRes.json().catch(() => ({}))) as { id?: string };
    const volumeId = typeof volData.id === 'string' && volData.id ? volData.id : null;
    createdVolumeId = volumeId;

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
          EEVEE_WORKER_ID: workerId,
          EEVEE_WORKER_NAME: "Eevee's Machine",
          EEVEE_WORKSPACE: '/data/workspace',
          EEVEE_WORKER_STATE_DIR: '/data/worker-state',
          EEVEE_SESSIONS_DIR: '/data/task-sessions',
          EEVEE_DISPLAY: ':99',
          EEVEE_WORKER_CONCURRENCY: '2',
          EEVEE_IDLE_SHUTDOWN_SECONDS: '180',
          EEVEE_MAX_UPTIME_SECONDS: '3600',
        },
        metadata: {
          eevee_user_id: userId,
          managed_by: 'eevee-saas',
        },
      },
    };

    const machRes = await invokeFetch(fetchImpl, `${base}/apps/${encodeURIComponent(appName)}/machines`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(machineBody),
    });

    if (!machRes.ok) {
      const errText = (await machRes.text().catch(() => '')).slice(0, 220);
      const reason = `fly_machine_failed_${machRes.status}: ${errText}`;
      if (createdVolumeId) {
        await invokeFetch(
          fetchImpl,
          `${base}/apps/${encodeURIComponent(appName)}/volumes/${encodeURIComponent(createdVolumeId)}`,
          {
            method: 'DELETE',
            headers: { authorization: `Bearer ${apiToken}` },
          },
        ).catch(() => {});
        createdVolumeId = null;
      }
      await releaseProvisionClaim(env.DB, userId, reason);
      return { provisioned: false, created: false, reason };
    }

    const machData = (await machRes.json().catch(() => ({}))) as { id?: string; region?: string };
    const machineId = typeof machData.id === 'string' ? machData.id : '';
    if (!machineId) {
      const reason = 'fly_machine_missing_id';
      await releaseProvisionClaim(env.DB, userId, reason);
      return { provisioned: false, created: false, reason };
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
      createdAt: existing?.createdAt ?? now,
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
  } catch (err) {
    if (createdVolumeId) {
      await invokeFetch(
        fetchImpl,
        `${base}/apps/${encodeURIComponent(appName)}/volumes/${encodeURIComponent(createdVolumeId)}`,
        {
          method: 'DELETE',
          headers: { authorization: `Bearer ${apiToken}` },
        },
      ).catch(() => {});
    }
    await releaseProvisionClaim(env.DB, userId, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/**
 * Suspends an idle user's Fly Machine via Firecracker RAM snapshot (`/suspend`) so compute
 * drops to $0/sec while the next wake resumes in ~300–500ms with X11, Chrome, and warm MCPs
 * already resident in memory.
 */
export async function suspendIdleUserFlyMachine(
  env: Env,
  userId: string,
  fetchImpl?: typeof fetch,
): Promise<{ suspended: boolean; status?: number; error?: string }> {
  const apiToken = env.FLY_API_TOKEN?.trim() || '';
  const record = await getUserMachineRecord(env.DB, userId);
  if (!apiToken || !record || !record.machineId || record.status === 'suspended') {
    return { suspended: false };
  }

  try {
    const res = await invokeFetch(
      fetchImpl,
      `${flyApiBase(env)}/apps/${encodeURIComponent(record.appName)}/machines/${encodeURIComponent(record.machineId)}/suspend`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiToken}`,
          'content-type': 'application/json',
        },
      },
    );
    if (res.ok) {
      await env.DB.prepare('update user_machines set status = ?, updated_at = ? where user_id = ?')
        .bind('stopped', Date.now(), userId)
        .run()
        .catch(() => {});
      return { suspended: true, status: res.status };
    }
    return {
      suspended: false,
      status: res.status,
      error: (await res.text().catch(() => '')).slice(0, 200),
    };
  } catch (err) {
    return {
      suspended: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Stops a user's dedicated Fly Machine when their subscription ends or is canceled
 * (preserving their `/data` volume in case they resubscribe).
 */
export async function suspendUserFlyMachine(
  env: Env,
  userId: string,
  fetchImpl?: typeof fetch,
): Promise<{ stopped: boolean; status?: number; error?: string }> {
  const apiToken = env.FLY_API_TOKEN?.trim() || '';
  const record = await getUserMachineRecord(env.DB, userId);
  if (!apiToken || !record || !record.machineId) {
    return { stopped: false };
  }

  try {
    const res = await invokeFetch(
      fetchImpl,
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

export interface FlyExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function shellQuoteSingle(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Ephemeral Fly.io Machine client for short-lived CLI sign-in flows
 * (Antigravity `agy acp --login` and OpenAI Codex `codex login --device-auth`).
 */
export class FlyEphemeralClient {
  constructor(
    private readonly apiBase: string,
    private readonly apiToken: string,
    private readonly appName: string,
    private readonly region: string,
    private readonly image: string,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.apiToken}`,
      'content-type': 'application/json',
    };
  }

  async createMachine(opts: { namePrefix: string; ttlSeconds?: number; purpose: string }): Promise<{ id: string }> {
    const ttl = Math.max(60, Math.round(opts.ttlSeconds ?? 18 * 60));
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
    const res = await invokeFetch(this.fetchImpl, `${this.apiBase}/apps/${encodeURIComponent(this.appName)}/machines`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        name: `${opts.namePrefix}-${suffix}`,
        region: this.region,
        config: {
          image: this.image,
          auto_destroy: true,
          guest: {
            cpu_kind: 'shared',
            cpus: 1,
            memory_mb: 1024,
          },
          restart: {
            policy: 'no',
          },
          init: {
            entrypoint: ['/bin/sh'],
            cmd: ['-c', `sleep ${ttl}`],
          },
          metadata: {
            app: 'eevee',
            purpose: opts.purpose,
          },
        },
      }),
    });
    if (!res.ok) {
      const errText = (await res.text().catch(() => '')).slice(0, 240);
      throw new Error(`Fly machine create failed (${res.status}): ${errText}`);
    }
    const data = (await res.json().catch(() => ({}))) as { id?: string };
    if (!data.id) {
      throw new Error('Fly machine create returned no machine id.');
    }
    return { id: data.id };
  }

  async waitReady(machineId: string, timeoutMs = 120_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remainingSec = Math.max(1, Math.min(60, Math.ceil((deadline - Date.now()) / 1000)));
      const res = await invokeFetch(
        this.fetchImpl,
        `${this.apiBase}/apps/${encodeURIComponent(this.appName)}/machines/${encodeURIComponent(machineId)}/wait?state=started&timeout=${remainingSec}`,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${this.apiToken}` },
        },
      );
      if (res.ok) return;
      if (res.status !== 408 && res.status !== 504) {
        const errText = (await res.text().catch(() => '')).slice(0, 240);
        throw new Error(`Fly machine wait failed (${res.status}): ${errText}`);
      }
    }
    throw new Error('Timed out waiting for Fly machine to start.');
  }

  async execSync(machineId: string, script: string, timeoutSec = 60): Promise<FlyExecResult> {
    const clamped = Math.max(1, Math.min(60, Math.round(timeoutSec)));
    const res = await invokeFetch(
      this.fetchImpl,
      `${this.apiBase}/apps/${encodeURIComponent(this.appName)}/machines/${encodeURIComponent(machineId)}/exec`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          command: ['/bin/bash', '-lc', script],
          timeout: clamped,
        }),
      },
    );
    if (!res.ok) {
      const errText = (await res.text().catch(() => '')).slice(0, 240);
      throw new Error(`Fly machine exec failed (${res.status}): ${errText}`);
    }
    const data = (await res.json().catch(() => ({}))) as {
      exit_code?: number;
      stdout?: string;
      stderr?: string;
    };
    return {
      exitCode: typeof data.exit_code === 'number' ? data.exit_code : 1,
      stdout: typeof data.stdout === 'string' ? data.stdout : '',
      stderr: typeof data.stderr === 'string' ? data.stderr : '',
    };
  }

  async execDetached(machineId: string, script: string): Promise<{ commandId: string }> {
    const launch = `nohup /bin/bash -lc ${shellQuoteSingle(script)} </dev/null >/dev/null 2>&1 & pid=$!; disown "$pid" 2>/dev/null || true; echo "$pid"`;
    const res = await this.execSync(machineId, launch, 15);
    if (res.exitCode !== 0) {
      throw new Error(`Fly detached exec failed (${res.exitCode}): ${res.stderr.slice(0, 200)}`);
    }
    return { commandId: res.stdout.trim() || 'detached' };
  }

  async deleteMachine(machineId: string): Promise<void> {
    const res = await invokeFetch(
      this.fetchImpl,
      `${this.apiBase}/apps/${encodeURIComponent(this.appName)}/machines/${encodeURIComponent(machineId)}?force=true`,
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${this.apiToken}` },
      },
    );
    if (!res.ok && res.status !== 404) {
      const errText = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`Fly machine delete failed (${res.status}): ${errText}`);
    }
  }
}

export async function createFlyEphemeralClient(
  env: Env,
  fetchImpl?: typeof fetch,
): Promise<FlyEphemeralClient | null> {
  const apiToken = env.FLY_API_TOKEN?.trim() || '';
  const appName = env.FLY_APP_NAME?.trim() || '';
  if (!apiToken || !appName) return null;

  const image = await resolveWorkerImage(env, appName, apiToken, fetchImpl);
  if (!image) return null;

  const region = env.FLY_REGION?.trim() || DEFAULT_FLY_REGION;
  return new FlyEphemeralClient(flyApiBase(env), apiToken, appName, region, image, fetchImpl);
}
