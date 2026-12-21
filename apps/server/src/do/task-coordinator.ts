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
import {
  deriveTaskTitle,
  parseTaskStream,
  TASK_ARTIFACT_MARKER,
  TASK_TITLE_MARKER,
  TASK_TODO_MARKER,
} from '@eevee/shared';
import { ANTIGRAVITY_TOKEN } from '../antigravity/sign-in.js';
import { userBoatKey } from '../boat/auth.js';
import { BoatClient, shellQuote } from '../boat/client.js';
import { buildClaudeMcpConfigJson, CLAUDE_CODE_TOKEN_SECRET } from '../claude/auth.js';
import type { Env } from '../env.js';
import { buildCodexMcpConfigToml, CODEX_AUTH_SECRET } from '../openai/codex-sign-in.js';
import { userOnePasswordCredentials } from '../onepassword/auth.js';
import { buildOnePasswordTaskPrompt } from '../onepassword/helpers.js';
import { buildTaskMcpConfig, withSandboxComputerMcp } from '../mcp/store.js';
import { getSecret } from '../secrets.js';
import { normalizeAccountSettings, parseSettingsJson } from '../settings.js';
import { upsertTaskArtifacts } from '../tasks/artifacts.js';
import { openVaultForTask } from '../vault/store.js';
import { buildVaultPromptSection } from '../vault/types.js';

const EEVEE_TODO_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(process.env.HOME || '/root', '.eevee');
const file = path.join(dir, 'todos.json');
fs.mkdirSync(dir, { recursive: true });
function load() {
  try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(d) ? d : []; } catch { return []; }
}
function save(steps) {
  fs.writeFileSync(file, JSON.stringify(steps), 'utf8');
  console.log(${JSON.stringify(TASK_TODO_MARKER)} + JSON.stringify(steps));
}
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'set') {
  const raw = rest.join(' ').trim();
  const parsed = JSON.parse(raw || '[]');
  const list = (Array.isArray(parsed) ? parsed : []).map((s) => ({
    content: String(s.content || s.title || '').trim(),
    status: ['pending', 'in_progress', 'completed'].includes(String(s.status || '').toLowerCase()) ? String(s.status).toLowerCase() : 'pending',
  })).filter((s) => s.content);
  save(list);
  process.exit(0);
}
if (cmd === 'add') {
  const steps = load();
  let status = 'pending';
  const parts = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--status' && rest[i + 1]) { status = rest[++i]; } else { parts.push(rest[i]); }
  }
  const content = parts.join(' ').trim();
  if (!content) { console.error('Usage: eevee-todo add "<content>" [--status pending|in_progress|completed]'); process.exit(2); }
  steps.push({ content, status });
  save(steps);
  process.exit(0);
}
if (cmd === 'update') {
  const steps = load();
  const idx = Number(rest[0]) - 1;
  const status = String(rest[1] || '').toLowerCase();
  if (!Number.isInteger(idx) || idx < 0 || idx >= steps.length) { console.error('Invalid step index'); process.exit(2); }
  if (status === 'deleted') { steps.splice(idx, 1); } else {
    if (['pending', 'in_progress', 'completed'].includes(status)) steps[idx].status = status;
    const nextContent = rest.slice(2).join(' ').trim();
    if (nextContent) steps[idx].content = nextContent;
  }
  save(steps);
  process.exit(0);
}
if (cmd === 'title') {
  const title = rest.join(' ').trim();
  if (!title) { console.error('Usage: eevee-todo title "<short title>"'); process.exit(2); }
  console.log(${JSON.stringify(TASK_TITLE_MARKER)} + JSON.stringify({ title }));
  process.exit(0);
}
if (cmd === 'list') {
  console.log(JSON.stringify(load(), null, 2));
  process.exit(0);
}
console.error('Usage: eevee-todo set <json> | add "<text>" | update <1-based-index> <status> | title "<short title>" | list');
process.exit(2);
`;

const EEVEE_ARTIFACT_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const args = process.argv.slice(2);
if (args[0] !== 'save') {
  console.error('Usage: eevee-artifact save --kind doc|table|image|file --title "..." [--summary "..."] [--id "..."] [--file /path | --content "..."]');
  process.exit(2);
}
let kind = 'doc', title = '', summary = '', id = '', filePath = '', content = '', mimeType = '';
for (let i = 1; i < args.length; i++) {
  const flag = args[i];
  const val = args[i + 1] ?? '';
  if (flag === '--kind') { kind = val; i++; }
  else if (flag === '--title') { title = val; i++; }
  else if (flag === '--summary') { summary = val; i++; }
  else if (flag === '--id') { id = val; i++; }
  else if (flag === '--file') { filePath = val; i++; }
  else if (flag === '--content') { content = val; i++; }
  else if (flag === '--mime') { mimeType = val; i++; }
}
if (!title) { console.error('--title is required'); process.exit(2); }
if (filePath) {
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (kind === 'image' || ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)) {
    kind = 'image';
    const mime = mimeType || (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : ext === '.svg' ? 'image/svg+xml' : 'image/png');
    mimeType = mime;
    content = 'data:' + mime + ';base64,' + buf.toString('base64');
  } else {
    content = buf.toString('utf8');
  }
}
if (!content) { console.error('--content or --file is required'); process.exit(2); }
const MAX_LEN = 450000;
if (content.length > MAX_LEN) content = content.slice(0, MAX_LEN);
const payload = {
  id: id || crypto.randomBytes(6).toString('hex'),
  kind,
  title,
  ...(summary ? { summary } : {}),
  ...(mimeType ? { mimeType } : {}),
  content,
};
console.log(${JSON.stringify(TASK_ARTIFACT_MARKER)} + JSON.stringify(payload));
`;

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
  title?: string;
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
    const description = input.description.trim();
    const title = deriveTaskTitle(description, input.title);

    await this.env.DB.prepare(
      'insert into tasks (id, user_id, session_id, title, description, status, target, computer_id, runner, model, urgency, created_at, updated_at) ' +
        'values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(
        taskId,
        input.userId,
        sessionId,
        title,
        description,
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
    const [boatKey, snapshot, claudeToken, codexAuthJson, agyToken, userGeminiKey, settingsRow, opCreds, taskMcp, vaultItems] =
      await Promise.all([
        userBoatKey(this.env, input.userId),
        getSecret(this.env, input.userId, 'BOAT_SNAPSHOT'),
        getSecret(this.env, input.userId, CLAUDE_CODE_TOKEN_SECRET).catch(() => undefined),
        getSecret(this.env, input.userId, CODEX_AUTH_SECRET).catch(() => undefined),
        getSecret(this.env, input.userId, ANTIGRAVITY_TOKEN),
        getSecret(this.env, input.userId, 'GEMINI_API_KEY'),
        this.env.DB.prepare('select settings_json from user_settings where user_id = ?')
          .bind(input.userId)
          .first<{ settings_json: string }>()
          .catch(() => null),
        userOnePasswordCredentials(this.env, input.userId).catch(() => undefined),
        buildTaskMcpConfig(this.env, input.userId).catch(() => ({ config: { mcpServers: {} }, serverNames: [] as string[] })),
        openVaultForTask(this.env, input.userId).catch(() => []),
      ]);

    const accountSettings = normalizeAccountSettings(parseSettingsJson(settingsRow?.settings_json));
    const runner: 'claude' | 'codex' | 'agy' =
      accountSettings.taskEngine === 'claude'
        ? 'claude'
        : accountSettings.taskEngine === 'codex'
          ? 'codex'
          : accountSettings.taskEngine === 'agy'
            ? 'agy'
            : claudeToken
              ? 'claude'
              : codexAuthJson
                ? 'codex'
                : 'agy';

    if (runner !== 'agy') {
      await this.env.DB.prepare('update tasks set runner = ?, updated_at = ? where id = ?')
        .bind(runner, Date.now(), taskId)
        .run();
    }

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

    if (runner === 'claude' && !claudeToken) {
      await this.failTask(taskId, 'Claude Code is not connected. Connect Claude Code in Settings first.');
      return {
        status: 400,
        body: {
          error: 'claude_not_configured',
          taskId,
          message: 'Connect Claude Code (subscription token) in Settings before running Claude tasks.',
        },
      };
    }

    if (runner === 'codex' && !codexAuthJson) {
      await this.failTask(taskId, 'Codex is not connected. Sign in to Codex in Settings first.');
      return {
        status: 400,
        body: {
          error: 'codex_not_configured',
          taskId,
          message: 'Connect your Codex (ChatGPT subscription) in Settings before running Codex tasks.',
        },
      };
    }

    const timeoutSeconds = Math.min(Math.max(input.timeoutSeconds ?? 600, 30), 1800);
    const boat = new BoatClient(boatKey);
    let sandboxId: string | null = null;

    try {
      // Subscription-first: never inject API keys when running on Claude, Codex, or Antigravity subscription.
      const sandboxEnv: Record<string, string> = {};
      if (runner === 'claude' && claudeToken) {
        sandboxEnv.CLAUDE_CODE_OAUTH_TOKEN = claudeToken;
      } else if (runner === 'agy' && !agyToken && userGeminiKey) {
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

      const sandboxMcpConfig = withSandboxComputerMcp(taskMcp.config);
      const sandboxMcpNames = taskMcp.serverNames.includes('computer')
        ? taskMcp.serverNames
        : ['computer', ...taskMcp.serverNames];

      const setupLines = ['set -euo pipefail'];
      if (runner === 'claude') {
        setupLines.push(
          'if ! command -v claude >/dev/null 2>&1; then',
          '  npm install -g @anthropic-ai/claude-code >/dev/null 2>&1',
          'fi',
        );
        const b64ClaudeMcp = utf8ToBase64(buildClaudeMcpConfigJson(sandboxMcpConfig));
        setupLines.push(
          'mkdir -p "$HOME/.eevee"',
          'chmod 700 "$HOME/.eevee"',
          `printf '%s' ${shellQuote(b64ClaudeMcp)} | base64 -d > "$HOME/.eevee/claude-mcp.json"`,
          'chmod 600 "$HOME/.eevee/claude-mcp.json"',
        );
      } else if (runner === 'codex') {
        setupLines.push(
          'if ! command -v codex >/dev/null 2>&1; then',
          '  npm install -g @openai/codex >/dev/null 2>&1',
          'fi',
        );
        if (codexAuthJson) {
          const b64Auth = utf8ToBase64(codexAuthJson);
          setupLines.push(
            'mkdir -p "$HOME/.codex"',
            'chmod 700 "$HOME/.codex"',
            `printf '%s' ${shellQuote(b64Auth)} | base64 -d > "$HOME/.codex/auth.json"`,
            'chmod 600 "$HOME/.codex/auth.json"',
          );
        }
        const b64Toml = utf8ToBase64(buildCodexMcpConfigToml(sandboxMcpConfig));
        setupLines.push(
          'mkdir -p "$HOME/.codex"',
          `printf '%s' ${shellQuote(b64Toml)} | base64 -d > "$HOME/.codex/config.toml"`,
          'chmod 600 "$HOME/.codex/config.toml"',
        );
      } else {
        // Write user's own sealed agy OAuth token file (0600) so unmodified `agy -p` uses their subscription.
        setupLines.push(
          'if ! command -v agy >/dev/null 2>&1; then',
          '  curl -fsSL https://antigravity.google/cli/install.sh | bash >/dev/null 2>&1',
          '  export PATH="$HOME/.local/bin:$PATH"',
          'fi',
        );
        if (agyToken) {
          const b64Token = utf8ToBase64(agyToken);
          setupLines.push(
            'mkdir -p "$HOME/.gemini/antigravity-cli"',
            'chmod 700 "$HOME/.gemini/antigravity-cli"',
            `printf '%s' ${shellQuote(b64Token)} | base64 -d > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"`,
            'chmod 600 "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"',
          );
        }
        const b64Mcp = utf8ToBase64(JSON.stringify(sandboxMcpConfig, null, 2));
        setupLines.push(
          'mkdir -p "$HOME/.gemini/config"',
          'chmod 700 "$HOME/.gemini/config"',
          `printf '%s' ${shellQuote(b64Mcp)} | base64 -d > "$HOME/.gemini/config/mcp_config.json"`,
          'chmod 600 "$HOME/.gemini/config/mcp_config.json"',
        );
      }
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
      const b64TodoCli = utf8ToBase64(EEVEE_TODO_CLI);
      const b64ArtifactCli = utf8ToBase64(EEVEE_ARTIFACT_CLI);
      setupLines.push(
        'mkdir -p "$HOME/.eevee" "$HOME/.local/bin"',
        'chmod 700 "$HOME/.eevee"',
        `printf '%s' ${shellQuote(b64TodoCli)} | base64 -d > "$HOME/.local/bin/eevee-todo"`,
        'chmod 700 "$HOME/.local/bin/eevee-todo"',
        `printf '%s' ${shellQuote(b64ArtifactCli)} | base64 -d > "$HOME/.local/bin/eevee-artifact"`,
        'chmod 700 "$HOME/.local/bin/eevee-artifact"',
        'export PATH="$HOME/.local/bin:$PATH"',
      );
      if (vaultItems.length > 0) {
        const b64Vault = utf8ToBase64(JSON.stringify({ items: vaultItems }));
        const b64Cli = utf8ToBase64(EEVEE_VAULT_CLI);
        setupLines.push(
          `printf '%s' ${shellQuote(b64Vault)} | base64 -d > "$HOME/.eevee/vault.json"`,
          'chmod 600 "$HOME/.eevee/vault.json"',
          `printf '%s' ${shellQuote(b64Cli)} | base64 -d > "$HOME/.local/bin/eevee-vault"`,
          'chmod 700 "$HOME/.local/bin/eevee-vault"',
        );
      }

      const vaultSection = buildVaultPromptSection(vaultItems);
      const basePrompt = buildOnePasswordTaskPrompt(description, opCreds);
      const taskProtocolHint =
        '\n\nTask progress & deliverables:\n' +
        '- Start by creating a short 2–6 step checklist using `eevee-todo set \'[{"content":"...","status":"in_progress"},{"content":"...","status":"pending"}]\'` (and optionally `eevee-todo title "<4-6 word title>"`). Update each step with `eevee-todo update <1-based-index> completed` (or `in_progress`) as you work.\n' +
        '- When you produce a reusable deliverable (a report/summary doc, structured Markdown table, screenshot/image, or generated file), save it with `eevee-artifact save --kind doc|table|image|file --title "..." --content "..."` (or `--file /path/to/file`).';
      const outputHint = input.sessionId?.startsWith('imessage:')
        ? '\n- Output rules: Print a brief plain-text final answer directly to stdout (1 to 3 concise sentences, no markdown walls). Never mention tasks, background tasks, sandboxes, or internal execution details.'
        : '\n- End with a clear, well-structured Markdown final answer summarizing the outcome.';
      const taskPrompt = `${vaultSection ? `${basePrompt}\n\n${vaultSection}` : basePrompt}${taskProtocolHint}${outputHint}`;
      const effectiveModel =
        model ||
        (runner === 'claude'
          ? accountSettings.claudeModel || this.env.CLAUDE_MODEL?.trim() || null
          : runner === 'codex'
            ? accountSettings.codexModel || this.env.CODEX_MODEL?.trim() || null
            : null);
      const modelFlag = effectiveModel ? ` --model ${shellQuote(effectiveModel)}` : '';
      const execLine =
        runner === 'claude'
          ? `claude -p ${shellQuote(taskPrompt)} --output-format stream-json --verbose --dangerously-skip-permissions --mcp-config "$HOME/.eevee/claude-mcp.json"${modelFlag}`
          : runner === 'codex'
            ? `codex exec --json --dangerously-bypass-approvals-and-sandbox${modelFlag} ${shellQuote(taskPrompt)}`
            : `DBUS_SESSION_BUS_ADDRESS="unix:path=/nonexistent/no-keyring" agy -p ${shellQuote(taskPrompt)} --output-format stream-json --dangerously-skip-permissions${modelFlag}`;
      const taskCmd = [...setupLines, execLine].join('\n');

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
          runner,
          authMode:
            runner === 'claude'
              ? claudeToken
                ? 'subscription'
                : 'unauthenticated'
              : runner === 'codex'
                ? codexAuthJson
                  ? 'subscription'
                  : 'unauthenticated'
                : agyToken
                  ? 'subscription'
                  : userGeminiKey
                    ? 'api-key'
                    : 'unauthenticated',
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
      'select session_id as sessionId, description, result, stdout, stderr from tasks where id = ? and user_id = ?',
    )
      .bind(taskId, userId)
      .first<{ sessionId: string; description: string; result: string; stdout: string; stderr: string }>()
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
          stdout: row.result || row.stdout,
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

        let nextStdout = '';
        let nextStderr = '';
        let parsed = parseTaskStream('');

        if (poll.stdout || poll.stderr || (!poll.running && !poll.more)) {
          const existing = await this.env.DB.prepare('select stdout, stderr, title, started_at as startedAt from tasks where id = ?')
            .bind(active.taskId)
            .first<{ stdout: string; stderr: string; title: string | null; startedAt: number | null }>();
          nextStdout = ((existing?.stdout ?? '') + (poll.stdout ?? '')).slice(-MAX_OUTPUT_CHARS);
          nextStderr = ((existing?.stderr ?? '') + (poll.stderr ?? '')).slice(-MAX_OUTPUT_CHARS);
          parsed = parseTaskStream(nextStdout);

          if (poll.stdout || poll.stderr) {
            const nextTitle = parsed.title ? deriveTaskTitle(parsed.title, parsed.title) : existing?.title ?? null;
            const durationMs =
              parsed.durationMs ?? (existing?.startedAt ? Math.max(0, now - existing.startedAt) : null);
            await this.env.DB.prepare(
              'update tasks set title = ?, stdout = ?, stderr = ?, result = ?, steps_json = ?, tools_used_json = ?, duration_ms = ?, usage_json = ?, updated_at = ? where id = ?',
            )
              .bind(
                nextTitle,
                nextStdout,
                nextStderr,
                parsed.result,
                JSON.stringify(parsed.steps),
                JSON.stringify(parsed.toolsUsed),
                durationMs,
                parsed.usage ? JSON.stringify(parsed.usage) : null,
                now,
                active.taskId,
              )
              .run();

            if (parsed.artifacts.length > 0) {
              await upsertTaskArtifacts(this.env, active.userId, active.taskId, parsed.artifacts);
            }
          }
        }

        if (!poll.running && !poll.more) {
          this.ctx.storage.sql.exec('delete from active_boat_tasks where task_id = ?', active.taskId);
          const stderrNoOutput =
            !parsed.result.trim() &&
            /no output produced|auto-denied|permission/i.test(nextStderr);
          const streamFailed =
            Boolean(parsed.streamStatus) && parsed.streamStatus!.toUpperCase() !== 'SUCCESS';
          const failed = poll.exitCode !== 0 || streamFailed || stderrNoOutput;
          const status: 'completed' | 'failed' = failed ? 'failed' : 'completed';
          const error = !failed
            ? null
            : parsed.streamError ||
              (stderrNoOutput ? nextStderr.trim().slice(0, 500) : null) ||
              (streamFailed ? `Task ended with status ${parsed.streamStatus}` : null) ||
              `Command exited with code ${poll.exitCode ?? 'unknown'}`;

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
