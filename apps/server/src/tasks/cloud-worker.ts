/**
 * Persistent VPS cloud-worker helpers.
 *
 * Allows a single always-on Linux VPS (registered in `computers` with capability
 * `cloud-worker`) to replace ephemeral per-task Boat.dev sandboxes for `target: 'cloud'`
 * tasks—running Claude Code (priority), Codex, or Antigravity CLI with built-in
 * `cua-driver mcp` computer use, Vault, 1Password, and remote MCP tools.
 */

import {
  CLOUD_WORKER_CAPABILITY,
  isCloudWorkerDevice,
  sortDevicesCloudFirst,
} from '@eevee/shared';
import { buildClaudeMcpConfigJson, CLAUDE_CODE_TOKEN_SECRET } from '../claude/auth.js';
import type { Env } from '../env.js';
import { listAvailableInputNames } from '../inputs/store.js';
import { buildTaskMcpConfig, withSandboxComputerMcp } from '../mcp/store.js';
import { buildCodexMcpConfigToml } from '../openai/codex-helpers.js';
import {
  buildOnePasswordTaskPrompt,
  type OnePasswordCredentials,
} from '../onepassword/helpers.js';
import { getSecret } from '../secrets.js';
import { normalizeAccountSettings, parseSettingsJson, type AccountSettings } from '../settings.js';
import { mintTaskRuntimeToken } from './runtime-auth.js';
import { getTaskRuntimeState } from './runtime-state.js';
import { buildSecureInputsAndPausePromptSection } from './sandbox-helpers.js';
import { listVaultMetadataForTask } from '../vault/store.js';
import { buildVaultPromptSection, type TaskVaultMetadataEntry } from '../vault/types.js';
import type { TaskMcpConfig } from '../mcp/types.js';
import {
  ensureUserFlyMachine,
  flyApiBase,
  getUserMachineRecord,
  isPlatformFlyConfigured,
  upgradeStoppedUserFlyMachineIfNeeded,
} from './fly-machines.js';
import {
  buildHostedTaskModelConfig,
  hasHostedTaskModelConfigured,
  resolveHostedTaskDefaultModel,
  type HostedTaskModelConfig,
} from './llm-proxy.js';

const CODEX_AUTH_SECRET = 'CODEX_AUTH_JSON';
const ANTIGRAVITY_TOKEN = 'ANTIGRAVITY_OAUTH_TOKEN';

type VaultMetadataItems = TaskVaultMetadataEntry[];

export { CLOUD_WORKER_CAPABILITY, isCloudWorkerDevice, sortDevicesCloudFirst };
export const CLOUD_WORKER_ONLINE_WINDOW_MS = 2 * 60_000;
const WORKER_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

export type CloudTaskRunner = 'eevee' | 'claude' | 'codex' | 'agy';

export interface CloudWorkerRecord {
  id: string;
  name: string;
  platform: string;
  capabilities: string[];
  lastSeenAt: number;
  online: boolean;
}

export interface CloudWorkerTaskPayload {
  runner: CloudTaskRunner;
  model: string | null;
  prompt: string;
  mcpConfig: TaskMcpConfig;
  claudeMcpConfigJson: string;
  codexMcpConfigToml: string;
  mcpServerNames: string[];
  /** Metadata-only Vault descriptors (names, kinds, refs, card last4). NEVER carries raw secret values. */
  vaultItems: VaultMetadataItems;
  env: Record<string, string>;
  resumeSessionId?: string;
  taskRuntime?: {
    serverUrl: string;
    taskId: string;
    token: string;
  };
  /** Model routing & budget config for Eevee's native hosted engine (never contains API keys). */
  eeveeConfig?: HostedTaskModelConfig;
  eeveeResume?: {
    wasPaused?: boolean;
    pauseMessage?: string | null;
    checkpoint?: string | null;
    userMessage?: string | null;
  };
  accountEmail?: string | null;
  inputNames?: string[];
  codexAuthJson?: string;
  agyToken?: string;
}

export function parseCapabilitiesList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((c): c is string => typeof c === 'string') : [];
  } catch {
    return [];
  }
}

export async function resolveCloudWorkerForUser(
  db: D1Database,
  userId: string,
  now = Date.now(),
): Promise<CloudWorkerRecord | null> {
  const { results } = await db
    .prepare(
      'select id, name, platform, capabilities, last_seen_at as lastSeenAt from computers where user_id = ? order by last_seen_at desc limit 20',
    )
    .bind(userId)
    .all<{
      id: string;
      name: string;
      platform: string;
      capabilities: string | null;
      lastSeenAt: number;
    }>();

  const workers = (results ?? [])
    .map((r) => {
      const capabilities = parseCapabilitiesList(r.capabilities);
      return {
        id: r.id,
        name: r.name,
        platform: r.platform,
        capabilities,
        lastSeenAt: r.lastSeenAt,
        online: now - r.lastSeenAt <= CLOUD_WORKER_ONLINE_WINDOW_MS,
      };
    })
    .filter((r) => r.capabilities.includes(CLOUD_WORKER_CAPABILITY));

  if (workers.length === 0) return null;
  return workers.find((w) => w.online) ?? workers[0] ?? null;
}

/**
 * Resolves which task runner to use.
 *
 * For a persistent VPS worker (`preferClaude = true`), Claude Code is first priority
 * when `taskEngine === 'auto'` (since the VPS can be signed into Claude directly via
 * `claude login` or via `CLAUDE_CODE_OAUTH_TOKEN`).
 */
export function resolveCloudTaskRunner(
  accountSettings: AccountSettings,
  opts: {
    claudeToken?: string;
    codexAuthJson?: string;
    agyToken?: string;
    preferClaude?: boolean;
    hostedAvailable?: boolean;
  },
): CloudTaskRunner {
  if (accountSettings.taskEngine === 'eevee') return 'eevee';
  if (accountSettings.taskEngine === 'claude') return 'claude';
  if (accountSettings.taskEngine === 'codex') return 'codex';
  if (accountSettings.taskEngine === 'agy') return 'agy';
  if (opts.claudeToken) return 'claude';
  if (opts.codexAuthJson) return 'codex';
  if (opts.agyToken) return 'agy';
  if (opts.hostedAvailable) return 'eevee';
  if (opts.preferClaude) return 'claude';
  return 'agy';
}

const RUNNER_SETUP = {
  eevee: { name: 'Eevee', error: 'eevee_task_model_not_configured' },
  claude: { name: 'Claude Code', error: 'claude_not_configured' },
  codex: { name: 'OpenAI Codex', error: 'codex_not_configured' },
  agy: { name: 'Google Antigravity', error: 'agy_not_configured' },
} as const;

export interface CloudTaskSetup {
  runner: CloudTaskRunner;
  accountSettings: AccountSettings;
  /** Set when the account that runs tasks is not connected, so no cloud task can start. */
  missing: { name: string; error: string; message: string } | null;
}

/** Which account runs this user's cloud tasks, and whether it is connected. Throws when it cannot tell. */
export async function getCloudTaskSetup(env: Env, userId: string): Promise<CloudTaskSetup> {
  const [claudeToken, codexAuthJson, agyToken, settingsRow] = await Promise.all([
    getSecret(env, userId, CLAUDE_CODE_TOKEN_SECRET),
    getSecret(env, userId, CODEX_AUTH_SECRET),
    getSecret(env, userId, ANTIGRAVITY_TOKEN),
    env.DB.prepare('select settings_json from user_settings where user_id = ?')
      .bind(userId)
      .first<{ settings_json: string }>(),
  ]);
  const accountSettings = normalizeAccountSettings(parseSettingsJson(settingsRow?.settings_json));
  const hostedAvailable = hasHostedTaskModelConfigured(env);
  // On "auto", use any connected custom CLI first while migrating, or Eevee's hosted engine with zero setup.
  const runner = resolveCloudTaskRunner(accountSettings, {
    claudeToken,
    codexAuthJson,
    agyToken,
    hostedAvailable,
    preferClaude: !codexAuthJson && !agyToken,
  });
  const connected = {
    eevee: hostedAvailable ? 'hosted' : undefined,
    claude: claudeToken,
    codex: codexAuthJson,
    agy: agyToken,
  }[runner];
  const { name, error } = RUNNER_SETUP[runner];
  return {
    runner,
    accountSettings,
    missing: connected
      ? null
      : runner === 'eevee'
        ? { name, error, message: 'Eevee’s hosted task model is not configured on this server yet.' }
        : { name, error, message: `${name} is not connected, so nothing was started. The user connects it in Settings.` },
  };
}

export function buildCloudTaskPrompt(opts: {
  description: string;
  sessionId?: string | null;
  opCreds?: OnePasswordCredentials;
  vaultItems: VaultMetadataItems;
  inputNames?: string[];
  accountEmail?: string | null;
  resume?: {
    wasPaused?: boolean;
    pauseMessage?: string | null;
    checkpoint?: string | null;
    userMessage?: string | null;
  };
}): string {
  const vaultSection = buildVaultPromptSection(opts.vaultItems);
  const basePrompt = buildOnePasswordTaskPrompt(opts.description, opts.opCreds);
  const interactiveSection = buildSecureInputsAndPausePromptSection(opts.inputNames ?? []);
  const machineHint =
    '\n\nEnvironment (Eevee\'s Machine):\n' +
    '- You are running on a persistent Linux machine (`DISPLAY=:99`) with Google Chrome already open (persistent cookies/profile, CDP on `http://127.0.0.1:9222`), `git`, `gh`, `op`, `rg`, `uv`, `sqlite3`, `node`/`pnpm`, and two local MCP servers:\n' +
    '  - **`browser` (Playwright MCP over CDP — USE THIS FIRST for all web tasks):** navigates, reads DOM/accessibility snapshots, clicks/fills by element ref, and extracts prices/direct product URLs in seconds while driving the exact visible Chrome window on screen. Always prefer `browser` over taking repeated full-screen screenshots. For multi-item searches (e.g. comparing several products or sites), batch lookups with parallel tabs or a single `browser_evaluate` script instead of slow serial clicking.\n' +
    '  - **`computer` (`cua-driver` — fallback only):** use for OS/desktop dialogs, non-browser/canvas apps, CAPTCHAs, or capturing visual screenshots.\n' +
    '- Persistent files and cloned repos live in your working directory (`/data/workspace` or `~/eevee-workspace`). Any user-level tools or packages you install (`npm i -g`, `uv tool install`, `pip install --user`, or binaries in `~/.local/bin`) persist under `/data/local` across sleeps and image updates. Always verify builds/tests pass before finishing code or setup changes.\n' +
    '- The user watches this screen live, and it freezes on its last frame when you finish. Leave Chrome open and in front on the page that shows the outcome, scrolled to it with popups dismissed (do not close the tab/browser), so if the user replies to buy, book, or continue, this exact task can re-wake right on the same page without starting over.' +
    (opts.accountEmail
      ? `\n- The user's own email is ${opts.accountEmail}. Use it for receipts and contact fields without asking.`
      : '');
  const taskProtocolHint =
    '\n\nTask progress & deliverables:\n' +
    '- Start by creating a short 2–6 step checklist using `eevee-todo set \'[{"content":"...","status":"in_progress"},{"content":"...","status":"pending"}]\'`. Update each step with `eevee-todo update <1-based-index> completed` (or `in_progress`) as you work.\n' +
    '- When you produce a reusable deliverable (a screenshot/image, a downloaded ticket/receipt PDF, or a document/table the user asked for), save it with `eevee-artifact save --kind doc|table|image|pdf|file --title "..." --content "..."` (or `--file /path/to/file`). Add `--send` (or run `eevee-send --file /path/to/tickets.pdf --title "Tickets.pdf"`) to push downloaded PDFs, boarding passes, QR images, or receipts directly into Eevee chat immediately.\n' +
    '- Do not save or send your findings as a report, summary, notes or list of links unless the user asked for a document. Your final answer already carries them, and the user does not want to read a file.\n' +
    '- Direct product/listing links: when asked to find products or postings (e.g. Amazon, MercadoLibre, shopping sites), open the actual product pages in Chrome and return the real direct product URLs (with prices/notes in clean Markdown). NEVER return constructed search-result URLs (like `/s?k=...`) as substitutes for real postings.\n' +
    '- Visual screenshots (REQUIRED for seat maps, seat lists, showtime/availability grids, charts, booking confirmations, webpage previews, or UI checks): ALWAYS capture a clean screenshot before finishing. Dismiss any cookie banners or popups first, wait for the content to finish rendering, crop tightly around the relevant subject (skipping empty margins and browser chrome) at crisp legible resolution, and save it with `eevee-artifact save --kind image --title "..." --file /path/to/image.png`. Eevee picks which saved files to send in her chat reply by their titles, so give each one a specific title that says what it shows.\n' +
    '- Payments & purchases: NEVER relay a checkout link back to the user asking them to pay themselves when they asked you to buy/book something. Navigate to checkout, verify the exact merchant, line items, and total, then run `eevee-pay request --merchant "<merchant>" --url "<https://...>" --description "<short subtitle>" --items \'[{"label":"...","value":"..."}]\' --amount "<exact total>" [--verb "Pay|Book"] [--card <vault_card_name>] --checkpoint "<where you stopped>"` and stop immediately. Once the user approves the payment card in chat, you will resume right here with a 10-minute single-checkout grant (`{{secret:payment_card_number}}`, `{{secret:payment_card_expiry}}`, `{{secret:payment_card_cvc}}`, `{{secret:payment_card_holder}}`).\n' +
    '  - Idempotency: before clicking Pay/Submit, verify an order confirmation does not already exist on the page so you never double-charge.\n' +
    '  - Bank 3DS / app approval (Nu, BBVA, Visa Secure, Amex SafeKey): if a bank-app push approval modal appears, immediately run `eevee-pay wait-bank --bank "<Bank>" --message "<short prompt, e.g. Approve the $363 MXN charge in your Nu app>" --timeout 300`, keep Chrome open, and poll the page every 4–5 seconds until it redirects to order confirmation (or call `eevee-input request` with kind `otp` if an SMS/app code is required).\n' +
    '  - Confirmation & revocation: the instant the merchant confirms the order, run `eevee-pay confirm --receipt "<order/confirmation #>" [--amount "<final>"]` (this immediately revokes card secrets and marks the card Paid). If the payment fails or is declined, run `eevee-pay fail --reason "<short reason>"`. Always run one of the two before you finish: until then the user\'s card keeps saying "Paying…". If tickets/receipts/QR codes are downloadable, send them straight to chat with `eevee-send --file /path/to/file --title "..."`.\n\n' +
    interactiveSection;
  const resumeSection = opts.resume
    ? opts.resume.wasPaused
      ? `\n\n[Resuming paused task on Eevee's Machine]\n` +
        `Previous pause reason: ${opts.resume.pauseMessage || 'paused'}\n` +
        (opts.resume.checkpoint ? `Saved checkpoint: ${opts.resume.checkpoint}\n` : '') +
        `User update: ${opts.resume.userMessage || 'Done — please continue from where you paused.'}\n` +
        'Continue from where the task paused without repeating already-finished work (the browser tab/page may still be open on DISPLAY=:99), and end with a clear final summary.'
      : `\n\n[Continuing this task on Eevee's Machine — same session & browser]\n` +
        (opts.resume.checkpoint ? `Previous state: ${opts.resume.checkpoint}\n` : '') +
        `User follow-up: ${opts.resume.userMessage || 'Please continue.'}\n` +
        'Check the open Chrome window on DISPLAY=:99 first — the page from your previous turn is likely still open (or reopen with your persistent Chrome session). Continue directly from here without starting over from scratch, and if you need to charge a card, call `eevee-pay request` so the user can approve the payment inline.'
    : '';
  const outputHint = '\n- End with a clear, well-structured Markdown final answer summarizing the outcome.';
  return `${vaultSection ? `${basePrompt}\n\n${vaultSection}` : basePrompt}${machineHint}${taskProtocolHint}${resumeSection}${outputHint}`;
}

/** The prompt for a task that runs on the user's own computer through the desktop app. */
export function buildDesktopTaskPrompt(opts: {
  description: string;
  computerName?: string | null;
  platform?: string | null;
  resume?: { wasPaused?: boolean; pauseMessage?: string | null; userMessage?: string | null };
}): string {
  const where = [opts.computerName, opts.platform].filter(Boolean).join(', ');
  const environment =
    '\n\nEnvironment:\n' +
    `- You are running directly on the user's own computer${where ? ` (${where})` : ''}, not on a remote or cloud machine. Commands and app control act on it immediately.\n` +
    '- Do the work here yourself. Do not hand the user commands to paste when you can run them.';
  const resume = opts.resume
    ? '\n\n[Continuing this task]\n' +
      (opts.resume.wasPaused ? `Previous pause reason: ${opts.resume.pauseMessage || 'paused'}\n` : '') +
      `User follow-up: ${opts.resume.userMessage || 'Please continue.'}\n` +
      'Continue from where the task stopped without repeating finished work.'
    : '';
  return `${opts.description}${environment}${resume}\n\nEnd with a short, clear Markdown summary of the outcome.`;
}

export async function buildCloudWorkerTaskPayload(
  env: Env,
  userId: string,
  task: {
    id?: string;
    description: string;
    runner?: string | null;
    model?: string | null;
    sessionId?: string | null;
    serverOrigin?: string;
  },
): Promise<CloudWorkerTaskPayload> {
  const [
    claudeToken,
    codexAuthJson,
    agyToken,
    settingsRow,
    opCreds,
    taskMcp,
    vaultItems,
    taskToken,
    availableInputs,
    runtimeState,
    account,
  ] = await Promise.all([
      getSecret(env, userId, CLAUDE_CODE_TOKEN_SECRET).catch(() => undefined),
      getSecret(env, userId, CODEX_AUTH_SECRET).catch(() => undefined),
      getSecret(env, userId, ANTIGRAVITY_TOKEN).catch(() => undefined),
      env.DB.prepare('select settings_json from user_settings where user_id = ?')
        .bind(userId)
        .first<{ settings_json: string }>()
        .catch(() => null),
      import('../onepassword/auth.js')
        .then((m) => m.userOnePasswordCredentials(env, userId))
        .catch(() => undefined),
      buildTaskMcpConfig(env, userId).catch(() => ({
        config: { mcpServers: {} },
        serverNames: [] as string[],
      })),
      listVaultMetadataForTask(env, userId).catch(() => [] as VaultMetadataItems),
      task.id ? mintTaskRuntimeToken(env, userId, task.id).catch(() => null) : Promise.resolve(null),
      task.id ? listAvailableInputNames(env, userId, task.id).catch(() => []) : Promise.resolve([]),
      task.id ? getTaskRuntimeState(env, userId, task.id).catch(() => null) : Promise.resolve(null),
      env.DB.prepare('select email from "user" where id = ?')
        .bind(userId)
        .first<{ email: string | null }>()
        .catch(() => null),
    ]);

  const accountSettings = normalizeAccountSettings(parseSettingsJson(settingsRow?.settings_json));
  const hostedAvailable = hasHostedTaskModelConfigured(env);
  const explicitRunner: CloudTaskRunner | null =
    task.runner === 'eevee' || task.runner === 'claude' || task.runner === 'codex' || task.runner === 'agy'
      ? task.runner
      : null;
  const runner =
    explicitRunner ??
    resolveCloudTaskRunner(accountSettings, {
      claudeToken,
      codexAuthJson,
      agyToken,
      hostedAvailable,
      preferClaude: true,
    });

  const effectiveModel =
    task.model?.trim() ||
    (runner === 'eevee'
      ? resolveHostedTaskDefaultModel(env, accountSettings.eeveeModel)
      : runner === 'claude'
        ? accountSettings.claudeModel || env.CLAUDE_MODEL?.trim() || null
        : runner === 'codex'
          ? accountSettings.codexModel || env.CODEX_MODEL?.trim() || null
          : accountSettings.agyModel || env.AGY_MODEL?.trim() || null);

  const mcpConfig = withSandboxComputerMcp(taskMcp.config);
  const mcpServerNames = [
    ...(taskMcp.serverNames.includes('browser') ? [] : ['browser']),
    ...(taskMcp.serverNames.includes('computer') ? [] : ['computer']),
    ...taskMcp.serverNames,
  ];

  const workerEnv: Record<string, string> = {};
  if (runner === 'claude' && claudeToken) {
    workerEnv.CLAUDE_CODE_OAUTH_TOKEN = claudeToken;
  }
  if (opCreds?.mode === 'service_account') {
    workerEnv.OP_SERVICE_ACCOUNT_TOKEN = opCreds.serviceAccountToken;
  } else if (opCreds?.mode === 'agentic_autofill') {
    workerEnv.ONEPASSWORD_ACCESS_TOKEN = opCreds.accessToken;
    workerEnv.ONEPASSWORD_INTEGRATION_KEY = opCreds.integrationKey;
    workerEnv.ONEPASSWORD_API_ORIGIN = opCreds.apiOrigin;
    if (env.ONEPASSWORD_EXTENSION_ID?.trim()) {
      workerEnv.ONEPASSWORD_EXTENSION_ID = env.ONEPASSWORD_EXTENSION_ID.trim();
    }
  }

  const inputNames = availableInputs.map((i) => i.name).sort();
  const prompt = buildCloudTaskPrompt({
    description: task.description,
    sessionId: task.sessionId,
    opCreds,
    vaultItems,
    inputNames,
    accountEmail: account?.email ?? null,
    ...(runtimeState && runtimeState.resumeCount > 0
      ? {
          resume: {
            wasPaused: Boolean(runtimeState.pauseMessage),
            pauseMessage: runtimeState.pauseMessage,
            checkpoint: runtimeState.checkpoint?.summary ?? null,
            userMessage: runtimeState.lastResumeMessage,
          },
        }
      : {}),
  });

  const serverUrl = (task.serverOrigin || env.BETTER_AUTH_URL || 'https://eevee.work').replace(/\/+$/, '');

  const resumeSessionId =
    runtimeState && runtimeState.resumeCount > 0 && runtimeState.runnerSessionId?.trim()
      ? runtimeState.runnerSessionId.trim()
      : undefined;

  const eeveeResume =
    runtimeState && runtimeState.resumeCount > 0
      ? {
          wasPaused: Boolean(runtimeState.pauseMessage),
          pauseMessage: runtimeState.pauseMessage,
          checkpoint: runtimeState.checkpoint?.summary ?? null,
          userMessage: runtimeState.lastResumeMessage,
        }
      : undefined;

  return {
    runner,
    model: effectiveModel,
    prompt,
    mcpConfig,
    claudeMcpConfigJson: buildClaudeMcpConfigJson(mcpConfig),
    codexMcpConfigToml: buildCodexMcpConfigToml(mcpConfig),
    mcpServerNames,
    vaultItems,
    env: workerEnv,
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(task.id && taskToken
      ? {
          taskRuntime: {
            serverUrl,
            taskId: task.id,
            token: taskToken,
          },
        }
      : {}),
    ...(runner === 'eevee'
      ? {
          eeveeConfig: buildHostedTaskModelConfig(env, effectiveModel),
          ...(eeveeResume ? { eeveeResume } : {}),
          ...(account?.email ? { accountEmail: account.email } : {}),
          ...(inputNames.length > 0 ? { inputNames } : {}),
        }
      : {}),
    ...(runner === 'codex' && codexAuthJson ? { codexAuthJson } : {}),
    ...(runner === 'agy' && agyToken ? { agyToken } : {}),
  };
}

function randomBase64UrlToken(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  let s = '';
  for (const byte of buf) s += String.fromCharCode(byte);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Mints a long-lived (1-year) Better Auth bearer session token for a headless VPS worker.
 * Appears in Settings → Sessions and can be revoked anytime.
 */
export async function createWorkerSessionToken(
  env: Env,
  userId: string,
  label = 'Eevee VPS Worker',
): Promise<{ sessionId: string; token: string; expiresAt: string }> {
  const now = Date.now();
  const sessionId = crypto.randomUUID();
  const token = randomBase64UrlToken(32);
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + WORKER_TOKEN_TTL_MS).toISOString();
  const userAgent = label.trim().slice(0, 120) || 'Eevee VPS Worker';

  await env.DB.prepare(
    'insert into "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userAgent", "userId") values (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(sessionId, expiresIso, token, nowIso, nowIso, userAgent, userId)
    .run();

  return { sessionId, token, expiresAt: expiresIso };
}

export async function isFlyAutoWakeConfigured(env: Env, userId: string): Promise<boolean> {
  if (!isPlatformFlyConfigured(env)) return false;
  const userMachine = await getUserMachineRecord(env.DB, userId).catch(() => null);
  return Boolean(
    userMachine?.machineId ||
      env.FLY_WORKER_IMAGE?.trim() ||
      env.FLY_MACHINE_ID?.trim(),
  );
}

export interface FlyWakeResult {
  configured: boolean;
  woke: boolean;
  provisioned?: boolean;
  machineId?: string;
  status?: number;
  error?: string;
}

/**
 * Wakes the user's SaaS Fly.io Machine (`POST /v1/apps/:app/machines/:id/start`) so
 * their scale-to-zero cloud worker boots in ~6s and claims the queued task.
 *
 * Automatically provisions a dedicated per-user Machine + persistent volume when
 * `FLY_WORKER_IMAGE` (or a discoverable template image) is available, falling back
 * to `env.FLY_MACHINE_ID` when running in single-machine mode.
 */
export async function wakeFlyMachineIfConfigured(
  env: Env,
  userId: string,
  fetchImpl?: typeof fetch,
): Promise<FlyWakeResult> {
  const apiToken = (env.FLY_API_TOKEN || '').trim();
  const defaultAppName = (env.FLY_APP_NAME || '').trim();
  if (!apiToken || !defaultAppName) {
    return { configured: false, woke: false };
  }
  const doFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    fetchImpl && fetchImpl !== globalThis.fetch ? fetchImpl(input, init) : globalThis.fetch(input, init);

  let appName = defaultAppName;
  let machineId = '';
  let provisionedNow = false;

  const existing = await getUserMachineRecord(env.DB, userId).catch(() => null);
  if (existing?.machineId && existing.status !== 'suspended') {
    appName = existing.appName || defaultAppName;
    machineId = existing.machineId;
    const upgraded = await upgradeStoppedUserFlyMachineIfNeeded(env, existing, fetchImpl).catch(
      (): { upgraded: boolean; image?: string } => ({ upgraded: false }),
    );
    if (upgraded.upgraded) {
      console.log(`[fly-wake] upgraded & started ${machineId} -> ${upgraded.image ?? 'latest'}`);
      return {
        configured: true,
        woke: true,
        machineId,
        status: 200,
      };
    }
  } else if (env.FLY_WORKER_IMAGE?.trim()) {
    const prov = await ensureUserFlyMachine(env, userId, {
      createWorkerToken: createWorkerSessionToken,
      fetchImpl,
    }).catch(() => ({ provisioned: false as const, created: false as const, machine: undefined }));
    if (prov.provisioned && prov.machine?.machineId) {
      appName = prov.machine.appName || defaultAppName;
      machineId = prov.machine.machineId;
      provisionedNow = prov.created;
    }
  } else {
    machineId = (env.FLY_MACHINE_ID || '').trim();
    if (!machineId) {
      const prov = await ensureUserFlyMachine(env, userId, {
        createWorkerToken: createWorkerSessionToken,
        fetchImpl,
      }).catch(() => ({ provisioned: false as const, created: false as const, machine: undefined }));
      if (prov.provisioned && prov.machine?.machineId) {
        appName = prov.machine.appName || defaultAppName;
        machineId = prov.machine.machineId;
        provisionedNow = prov.created;
      }
    }
  }

  if (!machineId) {
    return { configured: false, woke: false };
  }

  const startedAt = Date.now();
  try {
    const res = await doFetch(
      `${flyApiBase(env)}/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}/start`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiToken}`,
          'content-type': 'application/json',
        },
      },
    );
    console.log(`[fly-wake] start ${machineId} -> ${res.status} in ${Date.now() - startedAt}ms`);
    if (res.ok && existing?.machineId) {
      await env.DB.prepare('update user_machines set last_woken_at = ?, updated_at = ? where user_id = ?')
        .bind(Date.now(), Date.now(), userId)
        .run()
        .catch(() => {});
    }
    return {
      configured: true,
      woke: res.ok,
      ...(provisionedNow ? { provisioned: true } : {}),
      machineId,
      status: res.status,
      ...(res.ok ? {} : { error: (await res.text().catch(() => '')).slice(0, 200) }),
    };
  } catch (err) {
    return {
      configured: true,
      woke: false,
      machineId,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
