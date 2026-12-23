import type { D1Database } from '@cloudflare/workers-types';
import type { InputField, McpConnectRequestView } from '@eevee/shared';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type SeedMessage = {
  role: 'user' | 'assistant';
  text: string;
  source?: 'text' | 'voice' | 'proactive';
  meta?: Record<string, unknown>;
  ago: number;
};

const LINEAR_MCP_REQUEST: Omit<McpConnectRequestView, 'createdAt'> = {
  id: 'dev-mcp-req-linear',
  presetId: 'linear',
  connectionId: 'dev-mcp-linear',
  name: 'Linear',
  url: 'https://mcp.linear.app/mcp',
  faviconUrl: 'https://linear.app',
  description: 'Issues, projects, and cycles',
  authMode: 'auto',
};

const CLOUDFLARE_MCP_REQUEST: Omit<McpConnectRequestView, 'createdAt'> = {
  id: 'dev-mcp-req-cloudflare',
  presetId: 'cloudflare',
  name: 'Cloudflare',
  url: 'https://mcp.cloudflare.com/mcp',
  faviconUrl: 'https://cloudflare.com',
  description: 'Workers, D1, KV, R2, and DNS',
  authMode: 'auto',
};

/** A few days of believable history so the dev UI renders like a real account. */
const MESSAGES: SeedMessage[] = [
  { role: 'user', text: 'Can you find a time with Ana for the quarterly review? Anything Thursday afternoon works.', ago: 2 * DAY + 3 * HOUR },
  {
    role: 'assistant',
    text: "Thursday 3:00–3:45 PM is open for both of you. I sent Ana the invite and added the Q4 deck from Drive to the event.",
    ago: 2 * DAY + 3 * HOUR - 2 * MIN,
  },
  { role: 'user', text: 'Perfect. Also remind me to renew the domain before Friday', ago: 2 * DAY + 2 * HOUR },
  { role: 'assistant', text: "Done. I'll ping you Thursday morning about the eevee.work renewal.", ago: 2 * DAY + 2 * HOUR - MIN },
  {
    role: 'assistant',
    source: 'proactive',
    text: 'Heads up: your flight to Mexico City tomorrow moved from 8:10 to 9:25 AM. Check-in is open, and the gate is still B14.',
    ago: DAY + 5 * HOUR,
  },
  { role: 'user', text: 'Ugh ok. Can you push my 11am with the design team to 2pm?', ago: DAY + 4 * HOUR },
  {
    role: 'assistant',
    text: 'Moved "Design sync" to 2:00 PM and let the four attendees know. Nobody has a conflict.',
    ago: DAY + 4 * HOUR - 2 * MIN,
  },
  {
    role: 'user',
    text: "Look through last month's Stripe payouts and tell me if anything looks off",
    ago: 6 * HOUR,
  },
  {
    role: 'assistant',
    text:
      'I started a task for that. It will compare November payouts against invoices and flag anything unusual.',
    ago: 6 * HOUR - MIN,
  },
  {
    role: 'assistant',
    text:
      "Payout review is done. 41 payouts, $18,240 total. Two things stand out:\n\n- **Nov 14**: a $1,200 refund with no matching invoice note.\n- **Nov 27**: a payout landed 3 days later than usual.\n\nEverything else matches. Want me to draft a note to the customer behind the refund?",
    ago: 5 * HOUR,
  },
  { role: 'user', text: "Yes draft it, but don't send", ago: 4 * HOUR },
  {
    role: 'assistant',
    text: 'Draft is saved in Gmail as "Refund on Nov 14". It\'s short and asks them to confirm the reason so we can close it out.',
    ago: 4 * HOUR - MIN,
  },
  { role: 'user', text: 'Can you pull open blockers from Linear for this sprint?', ago: 35 * MIN },
  {
    role: 'assistant',
    text: 'Connect Linear and I can pull your sprint issues directly:',
    ago: 34 * MIN,
  },
  {
    role: 'assistant',
    text: '',
    meta: { mcpRequest: LINEAR_MCP_REQUEST },
    ago: 34 * MIN - 10_000,
  },
  {
    role: 'assistant',
    text: "Two blockers in the current cycle: **ENG-412** (OAuth token rotation) and **ENG-419** (desktop updater signing).",
    ago: 32 * MIN,
  },
  { role: 'user', text: 'Nice. Also check if there are any old secrets on the eevee Cloudflare Worker and renew eevee.work', ago: 12 * MIN },
  {
    role: 'assistant',
    text: 'To check your Workers and clean up old secrets, connect Cloudflare first:',
    ago: 11 * MIN,
  },
  {
    role: 'assistant',
    text: '',
    meta: { mcpRequest: CLOUDFLARE_MCP_REQUEST },
    ago: 11 * MIN - 10_000,
  },
  {
    role: 'assistant',
    text: 'And for renewing eevee.work, drop your registrar login below so the background task can sign in without me ever seeing your password:',
    ago: 10 * MIN,
  },
];

type SeedInputRequest = {
  id: string;
  title: string;
  description: string;
  fields: InputField[];
  link?: { label: string; url: string };
  status: 'pending' | 'provided';
  providedNames?: string[];
  savedVaultName?: string;
  ago: number;
};

const INPUT_REQUESTS: SeedInputRequest[] = [
  {
    id: 'dev-input-stripe',
    title: 'Stripe dashboard',
    description: 'Read-only API key to reconcile November payouts.',
    fields: [{ name: 'stripe_key', label: 'API key', kind: 'secret', description: 'rk_live_…' }],
    link: { label: 'API keys', url: 'https://dashboard.stripe.com/apikeys' },
    status: 'provided',
    providedNames: ['stripe_key'],
    savedVaultName: 'stripe_dashboard',
    ago: 6 * HOUR - 30_000,
  },
  {
    id: 'dev-input-registrar',
    title: 'Domain registrar login',
    description: 'Sign in to renew eevee.work for another year.',
    fields: [
      { name: 'registrar_email', label: 'Email', kind: 'email', description: 'you@example.com' },
      { name: 'registrar_password', label: 'Password', kind: 'secret', description: 'Account password' },
    ],
    link: { label: 'Open dashboard', url: 'https://dash.cloudflare.com' },
    status: 'pending',
    ago: 10 * MIN - 10_000,
  },
];

type SeedTask = {
  title: string;
  description: string;
  status: 'running' | 'completed' | 'failed';
  result?: string;
  error?: string;
  steps?: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>;
  ago: number;
  durationMs?: number;
};

const TASKS: SeedTask[] = [
  {
    title: 'Review November Stripe payouts',
    description: "Look through last month's Stripe payouts and flag anything that looks off.",
    status: 'completed',
    steps: [
      { content: 'Export November Stripe payouts', status: 'completed' },
      { content: 'Cross-check payouts against invoices', status: 'completed' },
      { content: 'Summarize discrepancies', status: 'completed' },
    ],
    result:
      '## November payouts\n\n41 payouts, **$18,240** total.\n\n| Date | Amount | Note |\n| --- | --- | --- |\n| Nov 14 | -$1,200 | Refund with no invoice note |\n| Nov 27 | $640 | Arrived 3 days late |\n\nEverything else matches invoices.',
    ago: 6 * HOUR - 30_000,
    durationMs: 4 * MIN + 12_000,
  },
  {
    title: 'Comparing flights to Mexico City',
    description: 'Find nonstop flights SFO → MEX next Thursday, morning departure, under $500.',
    status: 'running',
    steps: [
      { content: 'Open Google Flights for SFO → MEX', status: 'completed' },
      { content: 'Filter nonstop morning departures under $500', status: 'in_progress' },
      { content: 'Compare carry-on fees and arrival times', status: 'pending' },
    ],
    ago: 2 * MIN,
  },
  {
    title: 'Renew eevee.work domain',
    description: 'Renew the eevee.work domain for one year.',
    status: 'failed',
    error: 'The registrar asked for a 2FA code. Waiting for you to approve it.',
    ago: DAY + 2 * HOUR,
    durationMs: 52_000,
  },
];

type SeedComputer = {
  id: string;
  name: string;
  platform: string;
  capabilities: string[];
  settingsJson?: string;
  ago: number;
};

const COMPUTERS: SeedComputer[] = [
  {
    id: 'dev-computer-mac',
    name: 'MacBook Pro',
    platform: 'darwin-arm64',
    capabilities: ['voice', 'cua', 'computer-tasks'],
    ago: 15_000,
  },
  {
    id: 'dev-computer-cloud',
    name: "Eevee's Machine",
    platform: 'linux-vps',
    capabilities: ['cloud-worker', 'claude', 'codex', 'agy', 'cua', 'computer-tasks'],
    ago: 2 * HOUR,
  },
  {
    id: 'dev-computer-tv',
    name: 'Living Room TV',
    platform: 'webos',
    capabilities: ['tv', 'apps', 'wol', 'media'],
    settingsJson: JSON.stringify({ tvIp: '192.168.1.245', tvPaired: true }),
    ago: 30 * MIN,
  },
];

/** Inserts seed rows for `userId` unless they already have chat history or tasks. */
export async function seedDevData(db: D1Database, userId: string): Promise<void> {
  const existing = await db
    .prepare('select (select count(*) from chat_messages where user_id = ?1) + (select count(*) from tasks where user_id = ?1) as n')
    .bind(userId)
    .first<{ n: number }>();
  if ((existing?.n ?? 0) > 0) return;

  const now = Date.now();
  const statements = [
    ...MESSAGES.map((m, i) => {
      const createdAt = now - m.ago;
      const meta = m.meta?.mcpRequest
        ? {
            ...m.meta,
            mcpRequest: {
              ...(m.meta.mcpRequest as Omit<McpConnectRequestView, 'createdAt'>),
              createdAt,
            },
          }
        : m.meta;
      return db
        .prepare('insert or ignore into chat_messages (id, user_id, role, text, source, meta_json, created_at) values (?, ?, ?, ?, ?, ?, ?)')
        .bind(`${userId.slice(0, 12)}-dev-msg-${i}`, userId, m.role, m.text, m.source ?? 'text', meta ? JSON.stringify(meta) : null, createdAt);
    }),
    ...INPUT_REQUESTS.map((r) => {
      const createdAt = now - r.ago;
      const decidedAt = r.status === 'provided' ? createdAt + 45_000 : null;
      return db
        .prepare(
          `insert or ignore into input_requests
            (id, user_id, task_id, session_id, title, description, fields_json, link_json, status, provided_names_json, saved_vault_name, expires_at, created_at, decided_at)
           values (?, ?, null, 'web-chat', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          `${userId.slice(0, 12)}-${r.id}`,
          userId,
          r.title,
          r.description,
          JSON.stringify(r.fields),
          r.link ? JSON.stringify(r.link) : null,
          r.status,
          JSON.stringify(r.providedNames ?? []),
          r.savedVaultName ?? null,
          now + 24 * HOUR,
          createdAt,
          decidedAt,
        );
    }),
    db
      .prepare(
        `insert or ignore into mcp_connections
          (id, user_id, name, url, transport, auth_mode, enabled, state, tools_json, disabled_tools_json, last_connected_at, created_at, updated_at)
         values (?, ?, 'Linear', 'https://mcp.linear.app/mcp', 'http', 'auto', 1, 'connected', ?, '[]', ?, ?, ?)`,
      )
      .bind(
        'dev-mcp-linear',
        userId,
        JSON.stringify([
          { name: 'list_issues', description: 'List Linear issues' },
          { name: 'create_issue', description: 'Create a Linear issue' },
          { name: 'list_cycles', description: 'List active cycles' },
        ]),
        now - 30 * MIN,
        now - 34 * MIN,
        now - 30 * MIN,
      ),
    ...TASKS.map((t, i) => {
      const createdAt = now - t.ago;
      const finishedAt = t.status === 'running' ? null : createdAt + (t.durationMs ?? 0);
      return db
        .prepare(
          'insert or ignore into tasks (id, user_id, title, description, status, target, runner, result, error, steps_json, duration_ms, created_at, started_at, finished_at, updated_at) ' +
            "values (?, ?, ?, ?, ?, 'boat', 'claude', ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          `${userId.slice(0, 12)}-dev-task-${i}`,
          userId,
          t.title,
          t.description,
          t.status,
          t.result ?? '',
          t.error ?? null,
          t.steps ? JSON.stringify(t.steps) : null,
          t.durationMs ?? null,
          createdAt,
          createdAt,
          finishedAt,
          finishedAt ?? createdAt,
        );
    }),
    ...COMPUTERS.map((c) => {
      const seenAt = now - c.ago;
      return db
        .prepare(
          'insert or ignore into computers (id, user_id, name, platform, capabilities, settings_json, last_seen_at, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          c.id,
          userId,
          c.name,
          c.platform,
          JSON.stringify(c.capabilities),
          c.settingsJson ?? '{}',
          seenAt,
          seenAt,
        );
    }),
  ];
  await db.batch(statements);
}
