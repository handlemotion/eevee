/**
 * Persistent per-user TaskCoordinator Durable Object (SQLite-backed).
 *
 * Acts as Granola's stateful task server:
 * - Enforces concurrency & hourly rate caps (matching Granola's TaskSupervisor: 3 live tasks, 60/hour).
 * - Delegates each task 1:1 to either:
 *   - Boat.dev sandbox: creates 1 isolated sandbox per task (from BOAT_SNAPSHOT if configured),
 *     injects ONLY that user's sealed ANTIGRAVITY_OAUTH_TOKEN so unmodified `agy -p` runs on
 *     their Google AI subscription (or falls back to GEMINI_API_KEY if no subscription token exists),
 *     runs detached, and polls via Durable Object Alarms until completion, stopping/deleting the
 *     sandbox cleanly when done.
 *   - Connected local computer: queues the task for a registered Mac/Linux machine to claim and
 *     execute locally on `agy`.
 */

import { DurableObject } from 'cloudflare:workers';
import { ANTIGRAVITY_TOKEN } from '../antigravity/sign-in.js';
import { userBoatKey } from '../boat/auth.js';
import { BoatClient, shellQuote } from '../boat/client.js';
import type { Env } from '../env.js';
import { userOnePasswordCredentials } from '../onepassword/auth.js';
import { buildOnePasswordTaskPrompt } from '../onepassword/helpers.js';
import { buildTaskMcpConfig, withSandboxComputerMcp } from '../mcp/store.js';
import { getSecret } from '../secrets.js';
import { openVaultForTask } from '../vault/store.js';
import { buildVaultPromptSection } from '../vault/types.js';

const EEVEE_VAULT_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const file = path.join(process.env.HOME || '/root', '.eevee', 'vault.json');
let data = { items: [] };
try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
const [cmd, name, field] = process.argv.slice(2);
if (cmd === 'list') {
  console.log(JSON.stringify(data.items.map((i) => ({ name: i.name, title: i.title, kind: i.kind, url: i.url, fields: Object.keys(i.values || {}) })), null, 2));
  process.exit(0);
}
const item = data.items.find((i) => i.name === name);
if (!item) { console.error('Vault item not found: ' + (name || '')); process.exit(1); }
if (cmd === 'get') {
  console.log(JSON.stringify({ name: item.name, title: item.title, kind: item.kind, url: item.url, values: item.values }, null, 2));
  process.exit(0);
}
if (cmd === 'field' && field) {
  if (!(field in (item.values || {}))) { console.error('Field not found: ' + field); process.exit(1); }
  process.stdout.write(String(item.values[field]));
  process.exit(0);
}
console.error('Usage: eevee-vault list | get <name> | field <name> <field>');
process.exit(2);
`;

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const MAX_LIVE_TASKS = 3;
const MAX_STARTS_PER_HOUR = 60;
const POLL_INTERVAL_MS = 3_000;
const MAX_OUTPUT_CHARS = 120_000;

type ActiveBoatTask = {
  [key: string]: SqlStorageValue;
  taskId: string;
  userId: string;
  sandboxId: string;
  commandId: string;
  stdoutOffset: number;
  stderrOffset: number;
  deadlineMs: number;
};

export interface CreateTaskInput {
  userId: string;
  description: string;
  target: 'cloud' | 'computer' | 'boat';
  computerId?: string;
  model?: string;
  sessionId?: string;
  timeoutSeconds?: number;
  urgency?: 'routine' | 'urgent' | 'context_only';
}

export class TaskCoordinator extends DurableObject<Env> {
  private initialized = false;

  private ensureSchema(): void {
    if (this.initialized) return;
    this.ctx.storage.sql.exec(`
      create table if not exists active_boat_tasks (
        task_id text primary key,
        user_id text not null,
        sandbox_id text not null,
        command_id text not null,
        stdout_offset integer not null default 0,
        stderr_offset integer not null default 0,
        deadline_ms integer not null
      );
      create table if not exists start_timestamps (
        ts integer not null
      );
    `);
    this.initialized = true;
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const url = new URL(request.url);
    try {
      if (request.method === 'POST' && url.pathname === '/tasks') {
        const input = (await request.json()) as CreateTaskInput;
        const result = await this.createTask(input);
        return Response.json(result.body, { status: result.status });
      }
      if (request.method === 'POST' && url.pathname === '/cancel') {
        const body = (await request.json()) as { userId: string; taskId: string };
        const result = await this.cancelTask(body.userId, body.taskId);
        return Response.json(result.body, { status: result.status });
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    } catch (error) {
      return Response.json(
        { error: 'coordinator_error', message: error instanceof Error ? error.message : String(error) },
        { status: 500 },
      );
    }
  }

  private async createTask(input: CreateTaskInput): Promise<{ status: number; body: Record<string, unknown> }> {
    const now = Date.now();
    const oneHourAgo = now - 3_600_000;

    // Prune old start timestamps & check caps.
    this.ctx.storage.sql.exec('delete from start_timestamps where ts < ?', oneHourAgo);
    const startsLastHour =
      this.ctx.storage.sql.exec<{ c: number }>('select count(*) as c from start_timestamps').one().c ?? 0;
    const liveCount =
      this.ctx.storage.sql.exec<{ c: number }>('select count(*) as c from active_boat_tasks').one().c ?? 0;

    const target: 'cloud' | 'computer' = input.target === 'computer' ? 'computer' : 'cloud';

    if (target === 'cloud' && liveCount >= MAX_LIVE_TASKS) {
      return {
        status: 429,
        body: {
          error: 'busy_max_live',
          message: `Already running ${liveCount} live task sandboxes (max ${MAX_LIVE_TASKS}). Wait for one to finish or cancel it.`,
        },
      };
    }
    if (startsLastHour >= MAX_STARTS_PER_HOUR) {
      return {
        status: 429,
        body: {
          error: 'busy_rate_limit',
          message: `Hourly task start limit reached (${MAX_STARTS_PER_HOUR}/hour).`,
        },
      };
    }

    const taskId = crypto.randomUUID();
    const sessionId = input.sessionId?.trim() || 'browser';
    const urgency = input.urgency ?? 'routine';
    const model = input.model?.trim() || null;

    await this.env.DB.prepare(
      'insert into tasks (id, user_id, session_id, description, status, target, computer_id, runner, model, urgency, created_at, updated_at) ' +
        'values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(
        taskId,
        input.userId,
        sessionId,
        input.description.trim(),
        target === 'computer' ? 'queued' : 'provisioning',
        target,
        input.computerId ?? null,
        'agy',
        model,
        urgency,
        now,
        now,
      )
      .run();

    this.ctx.storage.sql.exec('insert into start_timestamps (ts) values (?)', now);

    if (target === 'computer') {
      return {
        status: 202,
        body: {
          taskId,
          status: 'queued',
          target: 'computer',
          scheduling: urgency === 'urgent' ? 'INTERRUPT' : 'WHEN_IDLE',
        },
      };
    }

    // Target === 'cloud': launch 1 isolated Boat.dev cloud sandbox for this task.
    const [boatKey, snapshot, agyToken, userGeminiKey, opCreds, taskMcp, vaultItems] = await Promise.all([
      userBoatKey(this.env, input.userId),
      getSecret(this.env, input.userId, 'BOAT_SNAPSHOT'),
      getSecret(this.env, input.userId, ANTIGRAVITY_TOKEN),
      getSecret(this.env, input.userId, 'GEMINI_API_KEY'),
      userOnePasswordCredentials(this.env, input.userId).catch(() => undefined),
      buildTaskMcpConfig(this.env, input.userId).catch(() => ({ config: { mcpServers: {} }, serverNames: [] as string[] })),
      openVaultForTask(this.env, input.userId).catch(() => []),
    ]);

    if (!boatKey) {
      await this.failTask(taskId, 'Boat.dev is not connected. Click Connect Boat first.');
      return {
        status: 400,
        body: {
          error: 'boat_not_configured',
          taskId,
          message: 'Connect your Boat.dev account via OAuth before delegating cloud tasks.',
        },
      };
    }

    const timeoutSeconds = Math.min(Math.max(input.timeoutSeconds ?? 600, 30), 1800);
    const boat = new BoatClient(boatKey);
    let sandboxId: string | null = null;

    try {
      // Subscription-first: only inject GEMINI_API_KEY if the user has no Google AI subscription token.
      const sandboxEnv: Record<string, string> = {};
      if (!agyToken && userGeminiKey) {
        sandboxEnv.GEMINI_API_KEY = userGeminiKey;
      }
      if (opCreds?.mode === 'service_account') {
        sandboxEnv.OP_SERVICE_ACCOUNT_TOKEN = opCreds.serviceAccountToken;
      } else if (opCreds?.mode === 'agentic_autofill') {
        sandboxEnv.ONEPASSWORD_ACCESS_TOKEN = opCreds.accessToken;
        sandboxEnv.ONEPASSWORD_INTEGRATION_KEY = opCreds.integrationKey;
        sandboxEnv.ONEPASSWORD_API_ORIGIN = opCreds.apiOrigin;
        if (this.env.ONEPASSWORD_EXTENSION_ID?.trim()) {
          sandboxEnv.ONEPASSWORD_EXTENSION_ID = this.env.ONEPASSWORD_EXTENSION_ID.trim();
        }
      }

      const sb = await boat.createSandbox({
        ...(snapshot ? { snapshot } : {}),
        ttlSeconds: timeoutSeconds + 180,
        labels: { app: 'eevee', role: 'task', taskId },
        env: sandboxEnv,
        idempotencyKey: `eevee-task-${taskId}`,
      });
      sandboxId = sb.id;

      await this.env.DB.prepare('update tasks set sandbox_id = ?, updated_at = ? where id = ?')
        .bind(sandboxId, Date.now(), taskId)
        .run();

      await boat.waitReady(sandboxId, 120_000);

      // Write user's own sealed agy OAuth token file (0600) so unmodified `agy -p` uses their subscription.
      const setupLines = [
        'set -euo pipefail',
        'if ! command -v agy >/dev/null 2>&1; then',
        '  curl -fsSL https://antigravity.google/cli/install.sh | bash >/dev/null 2>&1',
        '  export PATH="$HOME/.local/bin:$PATH"',
        'fi',
      ];
      if (agyToken) {
        const b64Token = utf8ToBase64(agyToken);
        setupLines.push(
          'mkdir -p "$HOME/.gemini/antigravity-cli"',
          'chmod 700 "$HOME/.gemini/antigravity-cli"',
          `printf '%s' ${shellQuote(b64Token)} | base64 -d > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"`,
          'chmod 600 "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"',
        );
      }

      const sandboxMcpConfig = withSandboxComputerMcp(taskMcp.config);
      const sandboxMcpNames = taskMcp.serverNames.includes('computer')
        ? taskMcp.serverNames
        : ['computer', ...taskMcp.serverNames];
      const b64Mcp = utf8ToBase64(JSON.stringify(sandboxMcpConfig, null, 2));
      setupLines.push(
        'mkdir -p "$HOME/.gemini/config"',
        'chmod 700 "$HOME/.gemini/config"',
        `printf '%s' ${shellQuote(b64Mcp)} | base64 -d > "$HOME/.gemini/config/mcp_config.json"`,
        'chmod 600 "$HOME/.gemini/config/mcp_config.json"',
      );
      if (opCreds?.mode === 'service_account') {
        setupLines.push(
          'if ! command -v op >/dev/null 2>&1; then',
          '  mkdir -p "$HOME/.local/bin"',
          '  _op_tmp="$(mktemp -d)"',
          '  curl -fsSL -o "$_op_tmp/op.zip" "https://cache.agilebits.com/dist/1P/op2/pkg/v2.31.1/op_linux_amd64_v2.31.1.zip"',
          '  python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extract(\'op\', sys.argv[2])" "$_op_tmp/op.zip" "$_op_tmp"',
          '  install -m 0755 "$_op_tmp/op" "$HOME/.local/bin/op"',
          '  rm -rf "$_op_tmp"',
          '  export PATH="$HOME/.local/bin:$PATH"',
          'fi',
        );
      }
      if (vaultItems.length > 0) {
        const b64Vault = utf8ToBase64(JSON.stringify({ items: vaultItems }));
        const b64Cli = utf8ToBase64(EEVEE_VAULT_CLI);
        setupLines.push(
          'mkdir -p "$HOME/.eevee" "$HOME/.local/bin"',
          'chmod 700 "$HOME/.eevee"',
          `printf '%s' ${shellQuote(b64Vault)} | base64 -d > "$HOME/.eevee/vault.json"`,
          'chmod 600 "$HOME/.eevee/vault.json"',
          `printf '%s' ${shellQuote(b64Cli)} | base64 -d > "$HOME/.local/bin/eevee-vault"`,
          'chmod 700 "$HOME/.local/bin/eevee-vault"',
          'export PATH="$HOME/.local/bin:$PATH"',
        );
      }

      const vaultSection = buildVaultPromptSection(vaultItems);
      const basePrompt = buildOnePasswordTaskPrompt(input.description.trim(), opCreds);
      const imessageHint = input.sessionId?.startsWith('imessage:')
        ? '\n\nOutput rules: Print a brief plain-text final answer directly to stdout (1 to 3 concise sentences, no markdown walls). Never mention tasks, background tasks, sandboxes, or internal execution details.'
        : '';
      const taskPrompt = `${vaultSection ? `${basePrompt}\n\n${vaultSection}` : basePrompt}${imessageHint}`;
      const modelFlag = model ? ` --model ${shellQuote(model)}` : '';
      const taskCmd = [
        ...setupLines,
        `DBUS_SESSION_BUS_ADDRESS="unix:path=/nonexistent/no-keyring" agy -p ${shellQuote(taskPrompt)}${modelFlag}`,
      ].join('\n');

      const started = await boat.execDetached(sandboxId, taskCmd);
      const startedAt = Date.now();

      await this.env.DB.prepare(
        'update tasks set status = \'running\', command_id = ?, started_at = ?, updated_at = ? where id = ?',
      )
        .bind(started.commandId, startedAt, startedAt, taskId)
        .run();

      this.ctx.storage.sql.exec(
        'insert into active_boat_tasks (task_id, user_id, sandbox_id, command_id, stdout_offset, stderr_offset, deadline_ms) values (?, ?, ?, ?, 0, 0, ?)',
        taskId,
        input.userId,
        sandboxId,
        started.commandId,
        startedAt + timeoutSeconds * 1000,
      );

      await this.ctx.storage.setAlarm(Date.now() + POLL_INTERVAL_MS);

      return {
        status: 202,
        body: {
          taskId,
          status: 'running',
          target: 'cloud',
          sandboxId,
          commandId: started.commandId,
          authMode: agyToken ? 'subscription' : userGeminiKey ? 'api-key' : 'unauthenticated',
          onePasswordMode: opCreds?.mode ?? null,
          vaultItemCount: vaultItems.length,
          mcpServers: sandboxMcpNames,
          scheduling: urgency === 'urgent' ? 'INTERRUPT' : 'WHEN_IDLE',
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : String(error);
      await this.failTask(taskId, message);
      if (sandboxId) await boat.stopSandbox(sandboxId);
      return {
        status: 502,
        body: { error: 'task_start_failed', taskId, message },
      };
    }
  }

  private async cancelTask(userId: string, taskId: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const active = this.ctx.storage.sql
      .exec<ActiveBoatTask>(
        'select task_id as taskId, user_id as userId, sandbox_id as sandboxId, command_id as commandId, stdout_offset as stdoutOffset, stderr_offset as stderrOffset, deadline_ms as deadlineMs from active_boat_tasks where task_id = ? and user_id = ?',
        taskId,
        userId,
      )
      .toArray()[0];

    if (active) {
      this.ctx.storage.sql.exec('delete from active_boat_tasks where task_id = ?', taskId);
      const boatKey = await userBoatKey(this.env, userId).catch(() => undefined);
      if (boatKey) {
        await new BoatClient(boatKey).stopSandbox(active.sandboxId);
      }
    }

    const now = Date.now();
    await this.env.DB.prepare(
      'update tasks set status = \'cancelled\', finished_at = ?, updated_at = ? where id = ? and user_id = ? and status in (\'queued\', \'provisioning\', \'running\')',
    )
      .bind(now, now, taskId, userId)
      .run();

    return { status: 200, body: { taskId, status: 'cancelled' } };
  }

  private async notifyTextSessionIfNeeded(
    userId: string,
    taskId: string,
    status: 'completed' | 'failed',
    error: string | null,
  ): Promise<void> {
    if (!this.env.TEXT_SESSIONS) return;
    const row = await this.env.DB.prepare(
      'select session_id as sessionId, description, stdout, stderr from tasks where id = ? and user_id = ?',
    )
      .bind(taskId, userId)
      .first<{ sessionId: string; description: string; stdout: string; stderr: string }>()
      .catch(() => null);
    if (!row || !row.sessionId.startsWith('imessage:')) return;
    const stub = this.env.TEXT_SESSIONS.get(this.env.TEXT_SESSIONS.idFromName(`user:${userId}`));
    await stub
      .fetch('https://text-session/task-completed', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          userId,
          taskId,
          description: row.description,
          status,
          stdout: row.stdout,
          stderr: row.stderr,
          error,
        }),
      })
      .catch(() => {});
  }

  private async failTask(taskId: string, message: string): Promise<void> {
    const now = Date.now();
    await this.env.DB.prepare(
      'update tasks set status = \'failed\', error = ?, finished_at = ?, updated_at = ? where id = ?',
    )
      .bind(message, now, now, taskId)
      .run();
  }

  async alarm(): Promise<void> {
    this.ensureSchema();
    const actives = this.ctx.storage.sql
      .exec<ActiveBoatTask>(
        'select task_id as taskId, user_id as userId, sandbox_id as sandboxId, command_id as commandId, stdout_offset as stdoutOffset, stderr_offset as stderrOffset, deadline_ms as deadlineMs from active_boat_tasks',
      )
      .toArray();

    if (actives.length === 0) return;

    for (const active of actives) {
      const boatKey = await userBoatKey(this.env, active.userId).catch(() => undefined);
      if (!boatKey) {
        this.ctx.storage.sql.exec('delete from active_boat_tasks where task_id = ?', active.taskId);
        await this.failTask(active.taskId, 'Boat.dev connection was revoked while task was running.');
        continue;
      }

      const boat = new BoatClient(boatKey);
      const now = Date.now();

      try {
        const poll = await boat.pollCommand(active.sandboxId, active.commandId, active.stdoutOffset, active.stderrOffset);

        if (poll.stdout || poll.stderr) {
          const existing = await this.env.DB.prepare('select stdout, stderr from tasks where id = ?')
            .bind(active.taskId)
            .first<{ stdout: string; stderr: string }>();
          const nextStdout = ((existing?.stdout ?? '') + poll.stdout).slice(-MAX_OUTPUT_CHARS);
          const nextStderr = ((existing?.stderr ?? '') + poll.stderr).slice(-MAX_OUTPUT_CHARS);
          await this.env.DB.prepare('update tasks set stdout = ?, stderr = ?, updated_at = ? where id = ?')
            .bind(nextStdout, nextStderr, now, active.taskId)
            .run();
        }

        if (!poll.running && !poll.more) {
          this.ctx.storage.sql.exec('delete from active_boat_tasks where task_id = ?', active.taskId);
          const status = poll.exitCode === 0 ? 'completed' : 'failed';
          const error = poll.exitCode === 0 ? null : `Command exited with code ${poll.exitCode ?? 'unknown'}`;
          await this.env.DB.prepare(
            'update tasks set status = ?, exit_code = ?, error = ?, finished_at = ?, updated_at = ? where id = ?',
          )
            .bind(status, poll.exitCode, error, now, now, active.taskId)
            .run();
          await boat.stopSandbox(active.sandboxId);
          await this.notifyTextSessionIfNeeded(active.userId, active.taskId, status, error);
        } else if (now > active.deadlineMs) {
          this.ctx.storage.sql.exec('delete from active_boat_tasks where task_id = ?', active.taskId);
          await this.failTask(active.taskId, 'Task timed out.');
          await boat.stopSandbox(active.sandboxId);
          await this.notifyTextSessionIfNeeded(active.userId, active.taskId, 'failed', 'Task timed out.');
        } else {
          this.ctx.storage.sql.exec(
            'update active_boat_tasks set stdout_offset = ?, stderr_offset = ? where task_id = ?',
            poll.stdoutNextOffset,
            poll.stderrNextOffset,
            active.taskId,
          );
        }
      } catch (error) {
        if (now > active.deadlineMs) {
          this.ctx.storage.sql.exec('delete from active_boat_tasks where task_id = ?', active.taskId);
          await this.failTask(active.taskId, error instanceof Error ? error.message : String(error));
          await boat.stopSandbox(active.sandboxId);
        }
      }
    }

    const remaining =
      this.ctx.storage.sql.exec<{ c: number }>('select count(*) as c from active_boat_tasks').one().c ?? 0;
    if (remaining > 0) {
      await this.ctx.storage.setAlarm(Date.now() + POLL_INTERVAL_MS);
    }
  }
}
