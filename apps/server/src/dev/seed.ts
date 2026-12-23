import type { D1Database } from '@cloudflare/workers-types';
import type { InputField, McpConnectRequestView, PaymentApprovalMeta } from '@eevee/shared';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type SeedMessage = {
  id?: string;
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

const SEED_TICKET_QR_SVG =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 240 240">` +
      `<rect width="240" height="240" rx="20" fill="#ffffff"/>` +
      `<rect x="24" y="24" width="60" height="60" rx="6" fill="#111111"/>` +
      `<rect x="34" y="34" width="40" height="40" rx="3" fill="#ffffff"/>` +
      `<rect x="44" y="44" width="20" height="20" fill="#111111"/>` +
      `<rect x="156" y="24" width="60" height="60" rx="6" fill="#111111"/>` +
      `<rect x="166" y="34" width="40" height="40" rx="3" fill="#ffffff"/>` +
      `<rect x="176" y="44" width="20" height="20" fill="#111111"/>` +
      `<rect x="24" y="156" width="60" height="60" rx="6" fill="#111111"/>` +
      `<rect x="34" y="166" width="40" height="40" rx="3" fill="#ffffff"/>` +
      `<rect x="44" y="176" width="20" height="20" fill="#111111"/>` +
      `<rect x="102" y="44" width="16" height="16" fill="#111111"/>` +
      `<rect x="122" y="64" width="16" height="16" fill="#111111"/>` +
      `<rect x="102" y="102" width="36" height="36" rx="4" fill="#111111"/>` +
      `<rect x="156" y="102" width="20" height="20" fill="#111111"/>` +
      `<rect x="184" y="130" width="28" height="28" fill="#111111"/>` +
      `<rect x="108" y="160" width="24" height="24" fill="#111111"/>` +
      `<rect x="148" y="172" width="40" height="20" fill="#111111"/>` +
      `<text x="120" y="226" font-family="system-ui,sans-serif" font-size="11" font-weight="600" text-anchor="middle" fill="#666666">UNITED · SFO to EWR · UA-849201</text>` +
      `</svg>`,
  );

// Minimal valid 1-page PDF for dev preview downloads.
const SEED_TICKET_PDF_DATA_URL =
  'data:application/pdf;base64,' +
  btoa(
    '%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n' +
      '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n' +
      '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 180] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj\n' +
      '4 0 obj<< /Length 75 >>stream\nBT /F1 14 Tf 24 120 Td (United Airlines - SFO to EWR) Tj 0 -24 Td (Confirmation #UA-849201 - Gate B14) Tj ET\nendstream\nendobj\n' +
      '5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n' +
      'xref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000241 00000 n \n0000000366 00000 n \n' +
      'trailer<< /Size 6 /Root 1 0 R >>\nstartxref\n436\n%%EOF\n',
  );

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
    id: 'payout-review',
    role: 'assistant',
    text:
      "Payout review is done. 41 payouts, $18,240 total. Two things stand out:\n\n- **Nov 14**: a $1,200 refund with no matching invoice note.\n- **Nov 27**: a payout landed 3 days later than usual.\n\nEverything else matches. Want me to draft a note to the customer behind the refund?",
    ago: 5 * HOUR,
  },
  {
    role: 'user',
    text: "Yes draft it, but don't send",
    meta: {
      replyTo: {
        id: 'payout-review',
        role: 'assistant',
        text: 'Payout review is done. 41 payouts, $18,240 total. Two things stand out: Nov 14: a $1,200 refund with no matching invoice note.',
      },
    },
    ago: 4 * HOUR,
  },
  {
    role: 'assistant',
    text: 'Draft is saved in Gmail as "Refund on Nov 14". It\'s short and asks them to confirm the reason so we can close it out.',
    meta: {
      replyTo: {
        id: 'payout-review',
        role: 'assistant',
        text: 'Payout review is done. 41 payouts, $18,240 total. Two things stand out: Nov 14: a $1,200 refund with no matching invoice note.',
      },
    },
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
  {
    role: 'user',
    text: 'yes grab f5, f6, f7 for the 9:45 pm show at cinemex manacar',
    ago: 4 * MIN,
  },
  {
    role: 'assistant',
    text: "ready to pay $363 MXN at Cinemex Manacar (3 adult tickets, 9:45 PM Sala 3, seats F5-F7). approve the card below and i'll finish checkout.",
    ago: 3 * MIN,
  },
  {
    id: 'booking-confirmation',
    role: 'assistant',
    text: 'booked! confirmation #UA-849201 for SFO → EWR is all set. here are your boarding pass PDF and QR code:',
    meta: {
      images: [
        {
          id: 'seed-qr-img',
          title: 'Boarding Pass QR.svg',
          mimeType: 'image/svg+xml',
          url: SEED_TICKET_QR_SVG,
        },
      ],
      files: [
        {
          id: 'seed-ticket-pdf',
          title: 'United Boarding Pass.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 248_320,
          taskId: '__SEED_TASK_0__',
          artifactId: '__SEED_TASK_0__-art-pdf',
        },
      ],
    },
    ago: 4 * MIN + 30_000,
  },
];

type SeedInputRequest = {
  id: string;
  title: string;
  description: string;
  fields: InputField[];
  link?: { label: string; url: string };
  payment?: PaymentApprovalMeta;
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
  {
    id: 'dev-payment-united-paid',
    title: 'United Airlines',
    description: 'SFO 8:05 AM → 4:41 PM EWR',
    fields: [],
    payment: {
      merchant: 'United Airlines',
      merchantUrl: 'https://united.com',
      amount: '$321.00',
      description: 'SFO 8:05 AM → 4:41 PM EWR',
      metaLabel: 'Thu Nov 12',
      metaSublabel: 'Nonstop',
      ctaVerb: 'Book',
      cardName: 'amex_gold',
      approvedCardName: 'amex_gold',
      approvedCardTitle: 'Amex Gold',
      approvedCardLast4: '4242',
      paymentStatus: 'paid',
      receiptNumber: 'UA-849201',
    },
    status: 'provided',
    providedNames: ['amex_gold_number', 'payment_card_number'],
    ago: 5 * MIN,
  },
  {
    id: 'dev-payment-cinemex',
    title: 'Cinemex Manacar',
    description: 'Sala 3 · 9:45 PM',
    fields: [],
    payment: {
      merchant: 'Cinemex Manacar',
      merchantUrl: 'https://cinemex.com',
      amount: '$363 MXN',
      description: 'Sala 3 · 9:45 PM',
      metaLabel: 'Tonight',
      metaSublabel: 'Premium',
      items: [
        { label: 'Movie', value: 'Dune: Part Two (Sub)' },
        { label: '3 × Adult ticket', value: '$363.00' },
        { label: 'Seats', value: 'F5, F6, F7' },
      ],
      ctaVerb: 'Pay',
      cardName: 'amex_gold',
      paymentStatus: 'pending',
      allowedHosts: ['cinemex.com'],
      availableCards: [
        { id: 'dev-card-amex', name: 'amex_gold', title: 'Amex Gold', last4: '4242' },
        { id: 'dev-card-visa', name: 'nu_visa', title: 'Nu Visa', last4: '8819' },
      ],
    },
    status: 'pending',
    ago: 3 * MIN - 10_000,
  },
];

type SeedArtifact = {
  kind: 'doc' | 'table' | 'image' | 'file';
  title: string;
  summary: string;
  mimeType?: string;
  content: string;
};

type SeedTask = {
  title: string;
  description: string;
  status: 'running' | 'completed' | 'failed';
  result?: string;
  error?: string;
  steps?: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>;
  artifacts?: SeedArtifact[];
  ago: number;
  durationMs?: number;
};

const FLIGHT_SCREENSHOT_SVG = `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">
    <rect width="640" height="400" fill="#f8fafc"/>
    <rect x="0" y="0" width="640" height="48" fill="#ffffff"/>
    <line x1="0" y1="48" x2="640" y2="48" stroke="#e2e8f0"/>
    <circle cx="24" cy="24" r="6" fill="#3b82f6"/>
    <text x="40" y="29" font-family="system-ui,sans-serif" font-size="14" font-weight="600" fill="#0f172a">Google Flights · SFO → MEX</text>
    <rect x="28" y="72" width="584" height="68" rx="10" fill="#ffffff" stroke="#e2e8f0"/>
    <text x="48" y="102" font-family="system-ui,sans-serif" font-size="15" font-weight="600" fill="#0f172a">8:15 AM – 2:35 PM · Aeromexico</text>
    <text x="48" y="124" font-family="system-ui,sans-serif" font-size="12" fill="#64748b">Nonstop · 4h 20m · Carry-on included</text>
    <text x="540" y="112" font-family="system-ui,sans-serif" font-size="16" font-weight="700" fill="#16a34a">$348</text>
    <rect x="28" y="156" width="584" height="68" rx="10" fill="#ffffff" stroke="#e2e8f0"/>
    <text x="48" y="186" font-family="system-ui,sans-serif" font-size="15" font-weight="600" fill="#0f172a">9:40 AM – 4:05 PM · United</text>
    <text x="48" y="208" font-family="system-ui,sans-serif" font-size="12" fill="#64748b">Nonstop · 4h 25m · Basic economy</text>
    <text x="540" y="196" font-family="system-ui,sans-serif" font-size="16" font-weight="700" fill="#0f172a">$389</text>
    <rect x="28" y="240" width="584" height="68" rx="10" fill="#ffffff" stroke="#e2e8f0"/>
    <text x="48" y="270" font-family="system-ui,sans-serif" font-size="15" font-weight="600" fill="#0f172a">10:55 AM – 5:15 PM · Volaris</text>
    <text x="48" y="292" font-family="system-ui,sans-serif" font-size="12" fill="#64748b">Nonstop · 4h 20m · Personal item only</text>
    <text x="540" y="280" font-family="system-ui,sans-serif" font-size="16" font-weight="700" fill="#0f172a">$412</text>
  </svg>`,
)}`;

const PAYOUT_CHART_SVG = `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">
    <rect width="640" height="400" fill="#ffffff"/>
    <text x="36" y="48" font-family="system-ui,sans-serif" font-size="16" font-weight="600" fill="#0f172a">November Stripe Payouts</text>
    <text x="36" y="70" font-family="system-ui,sans-serif" font-size="12" fill="#64748b">41 payouts · $18,240 total</text>
    <line x1="36" y1="330" x2="604" y2="330" stroke="#e2e8f0"/>
    <rect x="64" y="210" width="44" height="120" rx="6" fill="#22c55e" fill-opacity="0.85"/>
    <rect x="136" y="160" width="44" height="170" rx="6" fill="#22c55e" fill-opacity="0.85"/>
    <rect x="208" y="250" width="44" height="80" rx="6" fill="#ef4444" fill-opacity="0.85"/>
    <rect x="280" y="140" width="44" height="190" rx="6" fill="#22c55e" fill-opacity="0.85"/>
    <rect x="352" y="185" width="44" height="145" rx="6" fill="#22c55e" fill-opacity="0.85"/>
    <rect x="424" y="125" width="44" height="205" rx="6" fill="#22c55e" fill-opacity="0.85"/>
    <rect x="496" y="220" width="44" height="110" rx="6" fill="#f59e0b" fill-opacity="0.85"/>
    <text x="72" y="352" font-family="system-ui,sans-serif" font-size="11" fill="#64748b">Nov 3</text>
    <text x="142" y="352" font-family="system-ui,sans-serif" font-size="11" fill="#64748b">Nov 8</text>
    <text x="210" y="352" font-family="system-ui,sans-serif" font-size="11" fill="#ef4444">Nov 14</text>
    <text x="282" y="352" font-family="system-ui,sans-serif" font-size="11" fill="#64748b">Nov 19</text>
    <text x="354" y="352" font-family="system-ui,sans-serif" font-size="11" fill="#64748b">Nov 23</text>
    <text x="426" y="352" font-family="system-ui,sans-serif" font-size="11" fill="#64748b">Nov 25</text>
    <text x="496" y="352" font-family="system-ui,sans-serif" font-size="11" fill="#d97706">Nov 27</text>
  </svg>`,
)}`;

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
    artifacts: [
      {
        kind: 'doc',
        title: 'Payout Summary.md',
        summary: 'Key findings and refund follow-up',
        mimeType: 'text/markdown',
        content:
          '# November Payout Audit\n\nReconciled 41 Stripe payouts totaling **$18,240** against Q4 invoices.\n\n## Flagged items\n- Nov 14: -$1,200 refund missing invoice memo\n- Nov 27: $640 payout settled 3 business days late\n\n## Recommended next step\n- Send short confirmation email to customer on Nov 14 refund',
      },
      {
        kind: 'table',
        title: 'discrepancies.csv',
        summary: 'Flagged payouts table',
        mimeType: 'text/csv',
        content:
          '| Date | Amount | Status | Note |\n| --- | --- | --- | --- |\n| Nov 14 | -$1,200 | Refund | No invoice note |\n| Nov 27 | $640 | Delayed | Settled 3d late |\n| Nov 29 | $1,480 | Matched | Invoice #1084 |',
      },
      {
        kind: 'image',
        title: 'payouts-chart.png',
        summary: 'Weekly payout breakdown',
        mimeType: 'image/svg+xml',
        content: PAYOUT_CHART_SVG,
      },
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
    artifacts: [
      {
        kind: 'image',
        title: 'google-flights.png',
        summary: 'Morning nonstop results',
        mimeType: 'image/svg+xml',
        content: FLIGHT_SCREENSHOT_SVG,
      },
      {
        kind: 'table',
        title: 'flight-options.csv',
        summary: 'Top 3 nonstop fares',
        mimeType: 'text/csv',
        content:
          '| Airline | Depart | Arrive | Price |\n| --- | --- | --- | --- |\n| Aeromexico | 8:15 AM | 2:35 PM | $348 |\n| United | 9:40 AM | 4:05 PM | $389 |\n| Volaris | 10:55 AM | 5:15 PM | $412 |',
      },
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
    id: 'dev-computer-iphone',
    name: 'iPhone',
    platform: 'ios-pwa',
    capabilities: ['voice', 'mobile'],
    ago: 4 * MIN,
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

  await db.prepare('alter table input_requests add column payment_json text').run().catch(() => {});
  await db.prepare('alter table task_artifacts add column size_bytes integer').run().catch(() => {});
  await db.prepare('alter table task_artifacts add column r2_key text').run().catch(() => {});

  const now = Date.now();
  const seedTask0Id = `${userId.slice(0, 12)}-dev-task-0`;
  const statements = [
    ...MESSAGES.map((m, i) => {
      const createdAt = now - m.ago;
      const prefix = `${userId.slice(0, 12)}-dev-`;
      const msgId = m.id ? `${prefix}${m.id}` : `${prefix}msg-${i}`;
      let meta = m.meta;
      if (meta?.mcpRequest) {
        meta = {
          ...meta,
          mcpRequest: {
            ...(meta.mcpRequest as Omit<McpConnectRequestView, 'createdAt'>),
            createdAt,
          },
        };
      }
      if (meta?.replyTo && typeof meta.replyTo === 'object') {
        const reply = meta.replyTo as { id: string; role: string; text: string };
        meta = { ...meta, replyTo: { ...reply, id: `${prefix}${reply.id}` } };
      }
      if (Array.isArray(meta?.files)) {
        meta = {
          ...meta,
          files: (meta.files as Array<Record<string, unknown>>).map((f) => ({
            ...f,
            taskId: f.taskId === '__SEED_TASK_0__' ? seedTask0Id : f.taskId,
            artifactId: f.artifactId === '__SEED_TASK_0__-art-pdf' ? `${seedTask0Id}-art-pdf` : f.artifactId,
          })),
        };
      }
      return db
        .prepare('insert or ignore into chat_messages (id, user_id, role, text, source, meta_json, created_at) values (?, ?, ?, ?, ?, ?, ?)')
        .bind(msgId, userId, m.role, m.text, m.source ?? 'text', meta ? JSON.stringify(meta) : null, createdAt);
    }),
    ...INPUT_REQUESTS.map((r) => {
      const createdAt = now - r.ago;
      const decidedAt = r.status === 'provided' ? createdAt + 45_000 : null;
      return db
        .prepare(
          `insert or ignore into input_requests
            (id, user_id, task_id, session_id, title, description, fields_json, link_json, payment_json, status, provided_names_json, saved_vault_name, expires_at, created_at, decided_at)
           values (?, ?, null, 'web-chat', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          `${userId.slice(0, 12)}-${r.id}`,
          userId,
          r.title,
          r.description,
          JSON.stringify(r.fields),
          r.link ? JSON.stringify(r.link) : null,
          r.payment ? JSON.stringify(r.payment) : null,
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
    ...TASKS.flatMap((t, i) => {
      const createdAt = now - t.ago;
      const finishedAt = t.status === 'running' ? null : createdAt + (t.durationMs ?? 0);
      const taskId = `${userId.slice(0, 12)}-dev-task-${i}`;
      const taskStmt = db
        .prepare(
          'insert or ignore into tasks (id, user_id, title, description, status, target, runner, result, error, steps_json, duration_ms, created_at, started_at, finished_at, updated_at) ' +
            "values (?, ?, ?, ?, ?, 'boat', 'claude', ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          taskId,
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
      const artifactStmts = (t.artifacts ?? []).map((art, j) =>
        db
          .prepare(
            'insert or ignore into task_artifacts (id, task_id, user_id, call_key, kind, title, summary, mime_type, content, created_at) ' +
              'values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(
            `${taskId}-art-${j}`,
            taskId,
            userId,
            `seed-${j}`,
            art.kind,
            art.title,
            art.summary,
            art.mimeType ?? null,
            art.content,
            createdAt + (j + 1) * 1000,
          ),
      );
      return [taskStmt, ...artifactStmts];
    }),
    db
      .prepare(
        'insert or ignore into task_artifacts (id, task_id, user_id, call_key, kind, title, summary, mime_type, size_bytes, content, created_at) ' +
          'values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        `${seedTask0Id}-art-pdf`,
        seedTask0Id,
        userId,
        'seed-pdf',
        'file',
        'United Boarding Pass.pdf',
        'PDF document',
        'application/pdf',
        248_320,
        SEED_TICKET_PDF_DATA_URL,
        now - 4 * MIN - 30_000,
      ),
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
