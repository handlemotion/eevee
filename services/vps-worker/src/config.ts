import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface VpsWorkerConfig {
  serverUrl: string;
  token: string;
  workerId: string;
  workerName: string;
  workspaceDir: string;
  stateDir: string;
  sessionsDir: string;
  display: string;
  maxConcurrency: number;
  pollIntervalMs: number;
  progressIntervalMs: number;
  defaultTimeoutSeconds: number;
  /** Exit cleanly with code 0 after this many idle seconds (0 = disabled; use ~180 on Fly.io to scale to zero). */
  idleShutdownSeconds: number;
  /** Hard uptime safety cap in seconds (0 = disabled; use ~3600 on Fly.io to prevent runaway billing). */
  maxUptimeSeconds: number;
  claudeBin: string;
  codexBin: string;
  agyBin: string;
  cuaDriverBin: string;
}

function readPositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function loadOrCreateWorkerId(stateDir: string, explicitId?: string): string {
  if (explicitId?.trim()) return explicitId.trim();
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const idPath = join(stateDir, 'worker-id');
  if (existsSync(idPath)) {
    const existing = readFileSync(idPath, 'utf8').trim();
    if (existing) return existing;
  }
  const id = `vps-${randomUUID()}`;
  writeFileSync(idPath, `${id}\n`, { mode: 0o600 });
  return id;
}

export function loadVpsWorkerConfig(env: NodeJS.ProcessEnv = process.env): VpsWorkerConfig {
  const serverUrl = (env.EEVEE_SERVER_URL || 'https://eevee.work').trim().replace(/\/+$/, '');
  const token = (env.EEVEE_TOKEN || '').trim();
  if (!token) {
    throw new Error(
      'EEVEE_TOKEN is required. Generate a VPS worker token in Eevee Settings (or POST /v1/computers/token).',
    );
  }

  const home = env.HOME || homedir();
  const stateDir = (env.EEVEE_WORKER_STATE_DIR || join(home, '.eevee-worker')).trim();
  const workspaceDir = (env.EEVEE_WORKSPACE || join(home, 'eevee-workspace')).trim();
  const sessionsDir = (env.EEVEE_SESSIONS_DIR || join(stateDir, 'task-sessions')).trim();
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });

  const workerId = loadOrCreateWorkerId(stateDir, env.EEVEE_WORKER_ID);
  const workerName = (env.EEVEE_WORKER_NAME || "Eevee's Machine").trim().slice(0, 80);

  return {
    serverUrl,
    token,
    workerId,
    workerName,
    workspaceDir,
    stateDir,
    sessionsDir,
    display: (env.EEVEE_DISPLAY || env.DISPLAY || ':99').trim(),
    maxConcurrency: readPositiveInt(env.EEVEE_WORKER_CONCURRENCY, 2, 1, 6),
    pollIntervalMs: readPositiveInt(env.EEVEE_POLL_MS, 2_500, 500, 30_000),
    progressIntervalMs: readPositiveInt(env.EEVEE_PROGRESS_MS, 2_000, 500, 15_000),
    defaultTimeoutSeconds: readPositiveInt(env.EEVEE_DEFAULT_TIMEOUT_SECONDS, 900, 30, 3600),
    idleShutdownSeconds: readPositiveInt(env.EEVEE_IDLE_SHUTDOWN_SECONDS, 0, 0, 86_400),
    maxUptimeSeconds: readPositiveInt(env.EEVEE_MAX_UPTIME_SECONDS, 0, 0, 86_400),
    claudeBin: (env.CLAUDE_BIN || 'claude').trim(),
    codexBin: (env.CODEX_BIN || 'codex').trim(),
    agyBin: (env.AGY_BIN || 'agy').trim(),
    cuaDriverBin: (env.CUA_DRIVER_BIN || 'cua-driver').trim(),
  };
}
