// Adapted from handlemotion/dorks apps/cloud/src/runtime/antigravity.ts & container/entrypoint.mjs.
// Runs unmodified `agy acp --login` inside a short-lived Fly.io machine,
// captures Google's OAuth consent URL, relays the pasted callback URL/code to agy, reads agy's own
// token file (`~/.gemini/antigravity-cli/antigravity-oauth-token`), seals it per-user in D1, and
// immediately deletes the temporary sign-in machine.
//
// Eevee never handles Google's OAuth directly or calls Google with the token; only unmodified
// `agy` reads it inside isolated task machines.

import { waitUntil } from 'cloudflare:workers';
import { shellQuote } from '../boat/client.js';
import type { Env } from '../env.js';
import { deleteSecret, getSecret, setSecret } from '../secrets.js';
import { createFlyEphemeralClient, type FlyEphemeralClient } from '../tasks/fly-machines.js';
import { AGY_SLUG, AntigravityError, checkCallback, parseAgyModels } from './agy.js';

export const ANTIGRAVITY_TOKEN = 'ANTIGRAVITY_OAUTH_TOKEN';
export const SIGN_IN_TTL_MS = 15 * 60_000;
const START_STALE_MS = 3 * 60_000;

export type SignInState = 'installing' | 'signing_in' | 'failed';

export interface SignInView {
  connected: boolean;
  state: 'signed_out' | 'connected' | SignInState;
  url?: string;
  error?: string;
  models: Array<{ model: string; name: string }>;
}

interface SignInRow {
  user_id: string;
  attempt: string;
  state: SignInState;
  provider: string;
  sandbox_id: string | null;
  command_id: string | null;
  work_dir: string | null;
  url: string | null;
  mode: string;
  error: string | null;
  started_at: number;
}

const rowOf = (env: Env, userId: string) =>
  env.DB.prepare('select * from antigravity_sign_ins where user_id = ?').bind(userId).first<SignInRow>();

export async function listAntigravityModels(env: Env, userId: string): Promise<Array<{ model: string; name: string }>> {
  const row = await env.DB.prepare('select models from antigravity_models where user_id = ?')
    .bind(userId)
    .first<{ models: string }>();
  if (!row) return [];
  try {
    return JSON.parse(row.models) as Array<{ model: string; name: string }>;
  } catch {
    return [];
  }
}

async function rememberModels(env: Env, userId: string, models: Array<{ model: string; name: string }>): Promise<void> {
  const clean = models.filter((m) => AGY_SLUG.test(m.model)).slice(0, 100);
  if (clean.length === 0) return;
  await env.DB.prepare(
    'insert into antigravity_models (user_id, models, updated_at) values (?1, ?2, ?3) ' +
      'on conflict (user_id) do update set models = ?2, updated_at = ?3',
  )
    .bind(userId, JSON.stringify(clean), Date.now())
    .run();
}

export async function getAntigravityStatus(env: Env, userId: string): Promise<SignInView> {
  const [token, row, models] = await Promise.all([
    getSecret(env, userId, ANTIGRAVITY_TOKEN).catch(() => undefined),
    rowOf(env, userId),
    listAntigravityModels(env, userId),
  ]);
  if (token) {
    return { connected: true, state: 'connected', models };
  }
  if (!row) return { connected: false, state: 'signed_out', models };
  if (row.state === 'failed' && Date.now() - row.started_at > SIGN_IN_TTL_MS) {
    return { connected: false, state: 'signed_out', models };
  }
  if (row.state === 'signing_in' && Date.now() - row.started_at > SIGN_IN_TTL_MS) {
    return {
      connected: false,
      state: 'failed',
      error: 'The Google sign-in timed out. Press Sign in again.',
      models,
    };
  }
  return {
    connected: false,
    state: row.state,
    ...(row.url && row.state === 'signing_in' ? { url: row.url } : {}),
    ...(row.error ? { error: row.error } : {}),
    models,
  };
}

async function requireFly(env: Env): Promise<FlyEphemeralClient> {
  const fly = await createFlyEphemeralClient(env);
  if (!fly) {
    throw new AntigravityError(
      503,
      'fly_not_configured',
      'Fly.io cloud machines are not configured on this server yet.',
    );
  }
  return fly;
}

export async function startAntigravitySignIn(env: Env, userId: string): Promise<SignInView> {
  const existingToken = await getSecret(env, userId, ANTIGRAVITY_TOKEN).catch(() => undefined);
  if (existingToken) return getAntigravityStatus(env, userId);

  const fly = await requireFly(env);
  const now = Date.now();
  const current = await rowOf(env, userId);
  if (current?.state === 'signing_in' && now - current.started_at < SIGN_IN_TTL_MS - 60_000) {
    return getAntigravityStatus(env, userId);
  }
  if (current?.state === 'installing' && now - current.started_at < START_STALE_MS) {
    return getAntigravityStatus(env, userId);
  }

  const attempt = crypto.randomUUID();
  const workDir = `/tmp/granola-agy-${attempt.slice(0, 8)}`;

  await env.DB.prepare(
    'insert into antigravity_sign_ins (user_id, attempt, state, provider, work_dir, started_at) values (?, ?, \'installing\', \'fly\', ?, ?) ' +
      'on conflict (user_id) do update set attempt = excluded.attempt, state = \'installing\', provider = \'fly\', sandbox_id = null, command_id = null, work_dir = excluded.work_dir, url = null, error = null, started_at = excluded.started_at',
  )
    .bind(userId, attempt, workDir, now)
    .run();

  if (current?.sandbox_id) {
    await fly.deleteMachine(current.sandbox_id).catch(() => {});
  }

  let sandboxId: string | null = null;
  try {
    const machine = await fly.createMachine({
      namePrefix: 'eevee-agy-signin',
      ttlSeconds: 18 * 60,
      purpose: 'agy-sign-in',
    });
    sandboxId = machine.id;
    await env.DB.prepare('update antigravity_sign_ins set sandbox_id = ? where user_id = ? and attempt = ?')
      .bind(sandboxId, userId, attempt)
      .run();

    await fly.waitReady(sandboxId, 120_000);

    // Start `agy acp --login` as a detached process so the Fly machine keeps it
    // alive while the user completes Google sign-in in their browser.
    const detachedLoginScript = [
      'set -euo pipefail',
      `DIR=${shellQuote(workDir)}`,
      'mkdir -p "$DIR/home" "$DIR/bin"',
      'chmod 700 "$DIR/home"',
      'if ! command -v agy >/dev/null 2>&1; then',
      '  if ! curl -fsSL https://antigravity.google/cli/install.sh | bash >> "$DIR/stderr.log" 2>&1; then',
      '    touch "$DIR/install_failed"',
      '    exit 1',
      '  fi',
      '  export PATH="$HOME/.local/bin:$PATH"',
      'fi',
      'mkfifo "$DIR/stdin.fifo"',
      'cat > "$DIR/bin/open" <<\'EOF\'',
      '#!/bin/sh',
      'for a; do u="$a"; done',
      'printf \'%s\' "$u" > "$GRANOLA_LINK_FILE"',
      'EOF',
      'chmod +x "$DIR/bin/open"',
      'cp "$DIR/bin/open" "$DIR/bin/xdg-open"',
      // Open FIFO read-write on FD 3 so it stays open without blocking until finishScript writes the code.
      'exec 3<>"$DIR/stdin.fifo"',
      'echo $$ > "$DIR/pid"',
      'exec env -u DISPLAY -u WAYLAND_DISPLAY HOME="$DIR/home" PATH="$DIR/bin:$HOME/.local/bin:$PATH" BROWSER="$DIR/bin/open" GRANOLA_LINK_FILE="$DIR/link" DBUS_SESSION_BUS_ADDRESS="unix:path=/nonexistent/granola-no-keyring" agy acp --login <&3 > "$DIR/stdout.log" 2> "$DIR/stderr.log"',
    ].join('\n');

    const started = await fly.execDetached(sandboxId, detachedLoginScript);
    await env.DB.prepare('update antigravity_sign_ins set command_id = ? where user_id = ? and attempt = ?')
      .bind(started.commandId, userId, attempt)
      .run();

    const waitUrlScript = [
      `DIR=${shellQuote(workDir)}`,
      'for i in $(seq 1 95); do',
      '  if [ -f "$DIR/install_failed" ]; then',
      '    cat "$DIR/stderr.log" "$DIR/stdout.log" >&2 || true',
      '    exit 2',
      '  fi',
      '  if [ -s "$DIR/link" ]; then cat "$DIR/link"; exit 0; fi',
      `  URL=$(grep -oE 'https://accounts\\.google\\.com/[^[:space:]"<>]+' "$DIR/stdout.log" "$DIR/stderr.log" 2>/dev/null | head -n 1 || true)`,
      '  if [ -n "$URL" ]; then printf "%s" "$URL"; exit 0; fi',
      '  if [ -f "$DIR/pid" ] && ! kill -0 "$(cat "$DIR/pid")" 2>/dev/null; then',
      '    cat "$DIR/stderr.log" "$DIR/stdout.log" >&2 || true',
      '    exit 2',
      '  fi',
      '  sleep 0.5',
      'done',
      'echo "STILL_WAITING"',
      'exit 3',
    ].join('\n');

    let res = await fly.execSync(sandboxId, waitUrlScript, 55);
    if (res.exitCode === 3) {
      res = await fly.execSync(sandboxId, waitUrlScript, 55);
    }
    const url = res.stdout.trim();
    if (res.exitCode !== 0 || !url.startsWith('https://accounts.google.com/')) {
      const detail = (res.stderr || (res.exitCode === 3 ? 'Timed out waiting for Antigravity CLI to start Google sign-in.' : '')).slice(0, 240);
      throw new AntigravityError(
        502,
        'failed',
        `The Antigravity CLI did not start the Google sign-in.${detail ? ` (${detail})` : ''}`,
      );
    }

    const redirectUri = new URL(url).searchParams.get('redirect_uri') ?? '';
    const mode = /^http:\/\/(localhost|127\.0\.0\.1):\d+\//.test(redirectUri) ? 'localhost' : 'stdin';

    await env.DB.prepare(
      'update antigravity_sign_ins set state = \'signing_in\', url = ?, mode = ? where user_id = ? and attempt = ?',
    )
      .bind(url, mode, userId, attempt)
      .run();

    return getAntigravityStatus(env, userId);
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : String(error);
    await env.DB.prepare(
      'update antigravity_sign_ins set state = \'failed\', error = ?, url = null where user_id = ? and attempt = ?',
    )
      .bind(message, userId, attempt)
      .run();
    if (sandboxId) await fly.deleteMachine(sandboxId).catch(() => {});
    if (error instanceof AntigravityError) throw error;
    throw new AntigravityError(502, 'failed', message);
  }
}

export async function finishAntigravitySignIn(env: Env, userId: string, pasted: unknown): Promise<SignInView> {
  if (typeof pasted !== 'string' || !pasted.trim() || pasted.length > 8192) {
    throw new AntigravityError(400, 'invalid', 'Paste the authorization code or whole address from your browser.');
  }
  const row = await rowOf(env, userId);
  if (!row || row.state !== 'signing_in' || !row.url || !row.sandbox_id || !row.work_dir || Date.now() - row.started_at > SIGN_IN_TTL_MS) {
    throw new AntigravityError(409, 'invalid', 'No Google sign-in is waiting. Press Sign in again.');
  }

  const callback = checkCallback(row.url, pasted);
  const fly = await requireFly(env);

  try {
    const deliver =
      row.mode === 'localhost'
        ? `curl -fsS --max-time 30 ${shellQuote(callback)} >/dev/null 2>&1 || true`
        : `printf '%s\\n' ${shellQuote(callback)} > ${shellQuote(`${row.work_dir}/stdin.fifo`)}`;

    const finishScript = [
      'set -euo pipefail',
      `DIR=${shellQuote(row.work_dir)}`,
      'TOKEN_FILE="$DIR/home/.gemini/antigravity-cli/antigravity-oauth-token"',
      'if [ -f "$DIR/pid" ]; then',
      '  PID=$(cat "$DIR/pid")',
      '  if ! kill -0 "$PID" 2>/dev/null; then',
      '    echo "Sign-in process exited before code was submitted." >&2',
      '    cat "$DIR/stderr.log" "$DIR/stdout.log" >&2 || true',
      '    exit 1',
      '  fi',
      'fi',
      deliver,
      'for i in $(seq 1 100); do',
      '  if [ -s "$TOKEN_FILE" ]; then break; fi',
      '  sleep 0.2',
      'done',
      'if [ ! -s "$TOKEN_FILE" ]; then',
      '  cat "$DIR/stderr.log" "$DIR/stdout.log" >&2 || true',
      '  exit 1',
      'fi',
      'echo "===GRANOLA_TOKEN_START==="',
      'cat "$TOKEN_FILE"',
      'echo ""',
      'echo "===GRANOLA_TOKEN_END==="',
      'echo "===GRANOLA_MODELS_START==="',
      'HOME="$DIR/home" PATH="$HOME/.local/bin:$PATH" DBUS_SESSION_BUS_ADDRESS="unix:path=/nonexistent/granola-no-keyring" agy models 2>/dev/null || true',
      'echo "===GRANOLA_MODELS_END==="',
    ].join('\n');

    const res = await fly.execSync(row.sandbox_id, finishScript, 45);
    const tokenMatch = /===GRANOLA_TOKEN_START===\s*([\s\S]*?)\s*===GRANOLA_TOKEN_END===/.exec(res.stdout);
    const token = tokenMatch?.[1]?.trim() ?? '';
    if (!token) {
      throw new AntigravityError(
        502,
        'failed',
        `The Google sign-in did not finish.${res.stderr ? ` (${res.stderr.slice(0, 200)})` : ''}`,
      );
    }
    try {
      if (!(JSON.parse(token) as { token?: unknown }).token) throw new Error('missing token field');
    } catch {
      throw new AntigravityError(502, 'failed', 'The Antigravity CLI saved a token Granola does not understand.');
    }

    const modelsMatch = /===GRANOLA_MODELS_START===\s*([\s\S]*?)\s*===GRANOLA_MODELS_END===/.exec(res.stdout);
    if (modelsMatch?.[1]) {
      await rememberModels(env, userId, parseAgyModels(modelsMatch[1]));
    }

    await setSecret(env, userId, ANTIGRAVITY_TOKEN, token);
    await env.DB.prepare('delete from antigravity_sign_ins where user_id = ?').bind(userId).run();
    return getAntigravityStatus(env, userId);
  } catch (error) {
    if (error instanceof AntigravityError && error.status === 400) throw error;
    const message = error instanceof Error ? error.message.slice(0, 300) : String(error);
    await env.DB.prepare(
      'update antigravity_sign_ins set state = \'failed\', error = ?, url = null where user_id = ? and attempt = ?',
    )
      .bind(message, userId, row.attempt)
      .run();
    throw error instanceof AntigravityError ? error : new AntigravityError(502, 'failed', message);
  } finally {
    waitUntil(fly.deleteMachine(row.sandbox_id).catch(() => {}));
  }
}

export async function disconnectAntigravity(env: Env, userId: string): Promise<void> {
  const row = await rowOf(env, userId);
  if (row?.sandbox_id) {
    const fly = await createFlyEphemeralClient(env).catch(() => null);
    if (fly) await fly.deleteMachine(row.sandbox_id).catch(() => {});
  }
  await deleteSecret(env, userId, ANTIGRAVITY_TOKEN);
  await env.DB.prepare('delete from antigravity_sign_ins where user_id = ?').bind(userId).run();
  await env.DB.prepare('delete from antigravity_models where user_id = ?').bind(userId).run();
}
