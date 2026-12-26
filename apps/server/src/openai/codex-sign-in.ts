/**
 * Unmodified OpenAI Codex CLI (`@openai/codex`) device-auth sign-in via Fly.io.
 *
 * Mirrors `antigravity/sign-in.ts`:
 * - Runs `codex login --device-auth` inside a short-lived Fly.io machine.
 * - Captures OpenAI's device verification URL (`https://auth.openai.com/codex/device`) and
 *   one-time user code (`XXXX-YYYY`).
 * - When the user approves in their browser, polls for `~/.codex/auth.json`, seals it
 *   per-user in D1 (`CODEX_AUTH_JSON`), and immediately deletes the temporary machine.
 * - Also supports direct import of an existing `~/.codex/auth.json` for users already
 *   signed in locally.
 */

import { waitUntil } from 'cloudflare:workers';
import { shellQuote } from '../boat/client.js';
import type { Env } from '../env.js';
import { deleteSecret, getSecret, setSecret } from '../secrets.js';
import { createFlyEphemeralClient, type FlyEphemeralClient } from '../tasks/fly-machines.js';
import {
  buildCodexMcpConfigToml,
  CodexAuthError,
  parseCodexDeviceAuthOutput,
  validateCodexAuthJson,
} from './codex-helpers.js';

export { buildCodexMcpConfigToml, CodexAuthError, parseCodexDeviceAuthOutput, validateCodexAuthJson };

export const CODEX_AUTH_SECRET = 'CODEX_AUTH_JSON';
export const CODEX_SIGN_IN_TTL_MS = 15 * 60_000;
const START_STALE_MS = 3 * 60_000;

export type CodexSignInState = 'installing' | 'signing_in' | 'failed';

export interface CodexStatusView {
  connected: boolean;
  state: 'signed_out' | 'connected' | CodexSignInState;
  verificationUrl?: string;
  userCode?: string;
  error?: string;
}

interface CodexSignInRow {
  user_id: string;
  attempt: string;
  state: CodexSignInState;
  sandbox_id: string | null;
  command_id: string | null;
  work_dir: string | null;
  verification_url: string | null;
  user_code: string | null;
  error: string | null;
  started_at: number;
}

const rowOf = (env: Env, userId: string) =>
  env.DB.prepare('select * from codex_sign_ins where user_id = ?').bind(userId).first<CodexSignInRow>();

export async function getCodexStatus(env: Env, userId: string): Promise<CodexStatusView> {
  const [authJson, row] = await Promise.all([
    getSecret(env, userId, CODEX_AUTH_SECRET).catch(() => undefined),
    rowOf(env, userId).catch(() => null),
  ]);
  if (authJson) {
    return { connected: true, state: 'connected' };
  }
  if (!row) {
    return { connected: false, state: 'signed_out' };
  }
  if (row.state === 'failed' && Date.now() - row.started_at > CODEX_SIGN_IN_TTL_MS) {
    return { connected: false, state: 'signed_out' };
  }
  if (row.state === 'signing_in' && Date.now() - row.started_at > CODEX_SIGN_IN_TTL_MS) {
    return {
      connected: false,
      state: 'failed',
      error: 'Codex sign-in timed out. Press Sign in again.',
    };
  }
  return {
    connected: false,
    state: row.state,
    ...(row.verification_url && row.state === 'signing_in' ? { verificationUrl: row.verification_url } : {}),
    ...(row.user_code && row.state === 'signing_in' ? { userCode: row.user_code } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}

async function requireFly(env: Env): Promise<FlyEphemeralClient> {
  const fly = await createFlyEphemeralClient(env);
  if (!fly) {
    throw new CodexAuthError(
      503,
      'fly_not_configured',
      'Fly.io cloud machines are not configured on this server yet.',
    );
  }
  return fly;
}

export async function startCodexSignIn(env: Env, userId: string): Promise<CodexStatusView> {
  const existing = await getSecret(env, userId, CODEX_AUTH_SECRET).catch(() => undefined);
  if (existing) return getCodexStatus(env, userId);

  const fly = await requireFly(env);
  const now = Date.now();
  const current = await rowOf(env, userId).catch(() => null);
  if (current?.state === 'signing_in' && now - current.started_at < CODEX_SIGN_IN_TTL_MS - 60_000) {
    return getCodexStatus(env, userId);
  }
  if (current?.state === 'installing' && now - current.started_at < START_STALE_MS) {
    return getCodexStatus(env, userId);
  }

  const attempt = crypto.randomUUID();
  const workDir = `/tmp/eevee-codex-${attempt.slice(0, 8)}`;

  await env.DB.prepare(
    "insert into codex_sign_ins (user_id, attempt, state, work_dir, started_at) values (?, ?, 'installing', ?, ?) " +
      "on conflict (user_id) do update set attempt = excluded.attempt, state = 'installing', sandbox_id = null, command_id = null, work_dir = excluded.work_dir, verification_url = null, user_code = null, error = null, started_at = excluded.started_at",
  )
    .bind(userId, attempt, workDir, now)
    .run();

  if (current?.sandbox_id) {
    await fly.deleteMachine(current.sandbox_id).catch(() => {});
  }

  let sandboxId: string | null = null;
  try {
    const machine = await fly.createMachine({
      namePrefix: 'eevee-codex-signin',
      ttlSeconds: 18 * 60,
      purpose: 'codex-sign-in',
    });
    sandboxId = machine.id;
    await env.DB.prepare('update codex_sign_ins set sandbox_id = ? where user_id = ? and attempt = ?')
      .bind(sandboxId, userId, attempt)
      .run();

    await fly.waitReady(sandboxId, 120_000);

    const detachedScript = [
      'set -euo pipefail',
      `DIR=${shellQuote(workDir)}`,
      'mkdir -p "$DIR/home/.codex"',
      'chmod 700 "$DIR/home" "$DIR/home/.codex"',
      'if ! command -v codex >/dev/null 2>&1; then',
      '  if ! npm install -g @openai/codex >> "$DIR/stderr.log" 2>&1; then',
      '    touch "$DIR/install_failed"',
      '    exit 1',
      '  fi',
      'fi',
      'echo $$ > "$DIR/pid"',
      'exec env HOME="$DIR/home" CODEX_HOME="$DIR/home/.codex" codex login --device-auth > "$DIR/stdout.log" 2> "$DIR/stderr.log"',
    ].join('\n');

    const started = await fly.execDetached(sandboxId, detachedScript);
    await env.DB.prepare('update codex_sign_ins set command_id = ? where user_id = ? and attempt = ?')
      .bind(started.commandId, userId, attempt)
      .run();

    const waitPromptScript = [
      `DIR=${shellQuote(workDir)}`,
      'for i in $(seq 1 95); do',
      '  if [ -f "$DIR/install_failed" ]; then',
      '    cat "$DIR/stderr.log" "$DIR/stdout.log" >&2 || true',
      '    exit 2',
      '  fi',
      '  OUT=$(cat "$DIR/stdout.log" "$DIR/stderr.log" 2>/dev/null || true)',
      '  if printf "%s" "$OUT" | grep -qE "https://auth\\.openai\\.com/"; then',
      '    printf "%s" "$OUT"',
      '    exit 0',
      '  fi',
      '  if [ -f "$DIR/pid" ] && ! kill -0 "$(cat "$DIR/pid")" 2>/dev/null; then',
      '    cat "$DIR/stderr.log" "$DIR/stdout.log" >&2 || true',
      '    exit 2',
      '  fi',
      '  sleep 0.5',
      'done',
      'echo "STILL_WAITING"',
      'exit 3',
    ].join('\n');

    let res = await fly.execSync(sandboxId, waitPromptScript, 55);
    if (res.exitCode === 3) {
      res = await fly.execSync(sandboxId, waitPromptScript, 55);
    }
    const parsed = parseCodexDeviceAuthOutput(`${res.stdout}\n${res.stderr}`);
    if (res.exitCode !== 0 || !parsed.verificationUrl || !parsed.userCode) {
      const detail = (res.stderr || (res.exitCode === 3 ? 'Timed out waiting for codex CLI to print a device code.' : '')).slice(0, 240);
      throw new CodexAuthError(
        502,
        'failed',
        `Codex CLI did not return a device sign-in code.${detail ? ` (${detail})` : ''}`,
      );
    }

    await env.DB.prepare(
      "update codex_sign_ins set state = 'signing_in', verification_url = ?, user_code = ? where user_id = ? and attempt = ?",
    )
      .bind(parsed.verificationUrl, parsed.userCode, userId, attempt)
      .run();

    return getCodexStatus(env, userId);
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : String(error);
    await env.DB.prepare(
      "update codex_sign_ins set state = 'failed', error = ?, verification_url = null, user_code = null where user_id = ? and attempt = ?",
    )
      .bind(message, userId, attempt)
      .run();
    if (sandboxId) await fly.deleteMachine(sandboxId).catch(() => {});
    if (error instanceof CodexAuthError) throw error;
    throw new CodexAuthError(502, 'failed', message);
  }
}

export async function pollCodexSignIn(env: Env, userId: string): Promise<CodexStatusView> {
  const existing = await getSecret(env, userId, CODEX_AUTH_SECRET).catch(() => undefined);
  if (existing) return getCodexStatus(env, userId);

  const row = await rowOf(env, userId).catch(() => null);
  if (!row || row.state !== 'signing_in' || !row.sandbox_id || !row.work_dir) {
    return getCodexStatus(env, userId);
  }
  if (Date.now() - row.started_at > CODEX_SIGN_IN_TTL_MS) {
    const fly = await createFlyEphemeralClient(env).catch(() => null);
    if (fly) waitUntil(fly.deleteMachine(row.sandbox_id).catch(() => {}));
    return getCodexStatus(env, userId);
  }

  const fly = await requireFly(env);
  const checkScript = [
    `DIR=${shellQuote(row.work_dir)}`,
    'AUTH_FILE="$DIR/home/.codex/auth.json"',
    'if [ -s "$AUTH_FILE" ]; then',
    '  echo "===EEVEE_CODEX_AUTH_START==="',
    '  cat "$AUTH_FILE"',
    '  echo ""',
    '  echo "===EEVEE_CODEX_AUTH_END==="',
    '  exit 0',
    'fi',
    'if [ -f "$DIR/pid" ] && ! kill -0 "$(cat "$DIR/pid")" 2>/dev/null; then',
    '  echo "===EEVEE_CODEX_EXITED==="',
    '  cat "$DIR/stderr.log" "$DIR/stdout.log" 2>/dev/null || true',
    '  exit 0',
    'fi',
    'echo "===EEVEE_CODEX_PENDING==="',
  ].join('\n');

  let res;
  try {
    res = await fly.execSync(row.sandbox_id, checkScript, 20);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/\b404\b|not found|destroyed|stopped/i.test(message)) {
      await env.DB.prepare(
        "update codex_sign_ins set state = 'failed', error = ?, verification_url = null, user_code = null where user_id = ? and attempt = ?",
      )
        .bind('Codex sign-in session expired. Press Sign in again.', userId, row.attempt)
        .run();
      return getCodexStatus(env, userId);
    }
    throw error;
  }
  const authMatch = /===EEVEE_CODEX_AUTH_START===\s*([\s\S]*?)\s*===EEVEE_CODEX_AUTH_END===/.exec(res.stdout);
  if (authMatch?.[1]) {
    const validated = validateCodexAuthJson(authMatch[1]);
    await setSecret(env, userId, CODEX_AUTH_SECRET, validated);
    await env.DB.prepare('delete from codex_sign_ins where user_id = ?').bind(userId).run();
    waitUntil(fly.deleteMachine(row.sandbox_id).catch(() => {}));
    return getCodexStatus(env, userId);
  }

  if (res.stdout.includes('===EEVEE_CODEX_EXITED===')) {
    const detail = res.stdout.split('===EEVEE_CODEX_EXITED===')[1]?.trim().slice(0, 240) ?? '';
    const errMsg = detail ? `Codex sign-in exited: ${detail}` : 'Codex sign-in exited before completing.';
    await env.DB.prepare(
      "update codex_sign_ins set state = 'failed', error = ?, verification_url = null, user_code = null where user_id = ? and attempt = ?",
    )
      .bind(errMsg, userId, row.attempt)
      .run();
    waitUntil(fly.deleteMachine(row.sandbox_id).catch(() => {}));
    return getCodexStatus(env, userId);
  }

  return getCodexStatus(env, userId);
}

export async function importCodexAuthJson(env: Env, userId: string, rawJson: string): Promise<CodexStatusView> {
  const validated = validateCodexAuthJson(rawJson);
  const row = await rowOf(env, userId).catch(() => null);
  if (row?.sandbox_id) {
    const fly = await createFlyEphemeralClient(env).catch(() => null);
    if (fly) waitUntil(fly.deleteMachine(row.sandbox_id).catch(() => {}));
  }
  await setSecret(env, userId, CODEX_AUTH_SECRET, validated);
  await env.DB.prepare('delete from codex_sign_ins where user_id = ?').bind(userId).run();
  return getCodexStatus(env, userId);
}

export async function disconnectCodex(env: Env, userId: string): Promise<void> {
  const row = await rowOf(env, userId).catch(() => null);
  if (row?.sandbox_id) {
    const fly = await createFlyEphemeralClient(env).catch(() => null);
    if (fly) await fly.deleteMachine(row.sandbox_id).catch(() => {});
  }
  await deleteSecret(env, userId, CODEX_AUTH_SECRET);
  await env.DB.prepare('delete from codex_sign_ins where user_id = ?').bind(userId).run();
}
