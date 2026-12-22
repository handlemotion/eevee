import type { D1Database } from '@cloudflare/workers-types';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type SeedMessage = { role: 'user' | 'assistant'; text: string; source?: 'text' | 'voice' | 'proactive'; ago: number };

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
    text: 'Look through last month\'s Stripe payouts and tell me if anything looks off',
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
  { role: 'user', text: 'Yes draft it, but don\'t send', ago: 4 * HOUR },
  {
    role: 'assistant',
    text: 'Draft is saved in Gmail as "Refund on Nov 14". It\'s short and asks them to confirm the reason so we can close it out.',
    ago: 4 * HOUR - MIN,
  },
  { role: 'user', text: 'What\'s on my plate today?', ago: 25 * MIN },
  {
    role: 'assistant',
    text:
      "Three things:\n\n1. **10:30** standup (15 min)\n2. **2:00 PM** design sync, moved from 11\n3. Reply to Ana about the review agenda. She asked for it yesterday.\n\nThe rest of the afternoon is free.",
    ago: 24 * MIN,
  },
];

type SeedTask = {
  title: string;
  description: string;
  status: 'running' | 'completed' | 'failed';
  result?: string;
  error?: string;
  ago: number;
  durationMs?: number;
};

const TASKS: SeedTask[] = [
  {
    title: 'Review November Stripe payouts',
    description: "Look through last month's Stripe payouts and flag anything that looks off.",
    status: 'completed',
    result:
      '## November payouts\n\n41 payouts, **$18,240** total.\n\n| Date | Amount | Note |\n| --- | --- | --- |\n| Nov 14 | -$1,200 | Refund with no invoice note |\n| Nov 27 | $640 | Arrived 3 days late |\n\nEverything else matches invoices.',
    ago: 6 * HOUR,
    durationMs: 4 * MIN + 12_000,
  },
  {
    title: 'Compare flights to Mexico City',
    description: 'Find nonstop flights SFO → MEX next Thursday, morning departure, under $500.',
    status: 'running',
    ago: 12 * MIN,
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

type SeedDevice = { id: string; name: string; platform: string; ago: number };

/** The first device stays "online": its last-seen time is refreshed on every dev sign-in. */
const DEVICES: SeedDevice[] = [
  { id: 'dev-device-macbook', name: 'MacBook Pro', platform: 'darwin-arm64', ago: 0 },
  { id: 'dev-device-studio', name: 'Mac Studio', platform: 'darwin-arm64', ago: 3 * HOUR },
];

type SeedServer = { id: string; name: string; url: string; state: 'connected' | 'auth_required'; error?: string };

/** No-auth public servers, so the background health check leaves them connected. */
const SERVERS: SeedServer[] = [
  { id: 'dev-mcp-context7', name: 'Context7', url: 'https://mcp.context7.com/mcp', state: 'connected' },
  { id: 'dev-mcp-cloudflare-docs', name: 'Cloudflare Docs', url: 'https://docs.mcp.cloudflare.com/mcp', state: 'connected' },
  {
    id: 'dev-mcp-linear',
    name: 'Linear',
    url: 'https://mcp.linear.app/mcp',
    state: 'auth_required',
    error: 'Sign in again to keep using Linear.',
  },
];

/** Devices and MCP servers, each seeded only when the account has none of its own. */
async function seedDevicesAndServers(db: D1Database, userId: string, now: number): Promise<void> {
  const counts = await db
    .prepare(
      'select (select count(*) from computers where user_id = ?1) as devices, (select count(*) from mcp_connections where user_id = ?1) as servers',
    )
    .bind(userId)
    .first<{ devices: number; servers: number }>();

  const statements = [];
  if ((counts?.devices ?? 0) === 0) {
    for (const d of DEVICES) {
      statements.push(
        db
          .prepare('insert into computers (id, user_id, name, platform, last_seen_at, created_at) values (?, ?, ?, ?, ?, ?)')
          .bind(`${d.id}-${userId}`, userId, d.name, d.platform, now - d.ago, now - 30 * DAY),
      );
    }
  }
  if ((counts?.servers ?? 0) === 0) {
    for (const s of SERVERS) {
      statements.push(
        db
          .prepare(
            "insert into mcp_connections (id, user_id, name, url, transport, auth_mode, enabled, state, error, last_connected_at, created_at, updated_at) values (?, ?, ?, ?, 'http', 'none', 1, ?, ?, ?, ?, ?)",
          )
          .bind(`${s.id}-${userId}`, userId, s.name, s.url, s.state, s.error ?? null, now, now - 7 * DAY, now),
      );
    }
  }
  // Keep the seeded laptop looking like the machine you're on.
  statements.push(
    db
      .prepare('update computers set last_seen_at = ? where id = ? and user_id = ?')
      .bind(now, `${DEVICES[0].id}-${userId}`, userId),
  );
  await db.batch(statements);
}

/** Inserts seed rows for `userId` unless they already have chat history or tasks. */
export async function seedDevData(db: D1Database, userId: string): Promise<void> {
  await seedDevicesAndServers(db, userId, Date.now());

  const existing = await db
    .prepare('select (select count(*) from chat_messages where user_id = ?1) + (select count(*) from tasks where user_id = ?1) as n')
    .bind(userId)
    .first<{ n: number }>();
  if ((existing?.n ?? 0) > 0) return;

  const now = Date.now();
  const statements = [
    ...MESSAGES.map((m, i) =>
      db
        .prepare('insert into chat_messages (id, user_id, role, text, source, created_at) values (?, ?, ?, ?, ?, ?)')
        .bind(`dev-msg-${i}`, userId, m.role, m.text, m.source ?? 'text', now - m.ago),
    ),
    ...TASKS.map((t, i) => {
      const createdAt = now - t.ago;
      const finishedAt = t.status === 'running' ? null : createdAt + (t.durationMs ?? 0);
      return db
        .prepare(
          'insert into tasks (id, user_id, title, description, status, target, runner, result, error, duration_ms, created_at, started_at, finished_at, updated_at) ' +
            "values (?, ?, ?, ?, ?, 'boat', 'claude', ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          `dev-task-${i}`,
          userId,
          t.title,
          t.description,
          t.status,
          t.result ?? '',
          t.error ?? null,
          t.durationMs ?? null,
          createdAt,
          createdAt,
          finishedAt,
          finishedAt ?? createdAt,
        );
    }),
  ];
  await db.batch(statements);
}
