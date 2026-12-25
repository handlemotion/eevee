/**
 * Runs recurring "keep an eye on it" checks against the live models with made-up inboxes and pages,
 * with and without the light first look. A missed trigger is the failure that matters.
 * Brackets show each verdict: how likely it happened / how likely it looked in the right place.
 *
 *   doppler run -p eevee -c dev -- pnpm eval:watches
 */
import { runProactiveCheck } from '../src/proactive/engine.js';
import { GeminiProactiveAdapter } from '../src/proactive/model.js';
import {
  DEFAULT_PROACTIVE_SETTINGS,
  type ProactiveModelAdapter,
  type ProactiveStorage,
  type ProactiveWatchRecord,
} from '../src/proactive/types.js';

const apiKey = process.env.GEMINI_API_KEY?.trim();
if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
console.info = () => {};

const NOW = Date.parse('2026-12-28T16:00:00Z');
const mail = (from: string, subject: string, snippet: string, date: string) => ({ from, subject, snippet, date });
const ALEX_OLD = mail('me', 'Q4 deck', 'Alex, can you review the deck by Thursday?', '2026-12-28 08:10');
const NOISE = [
  mail('Substack', 'Your weekly digest', '10 posts you missed', '2026-12-28 07:00'),
  mail('Priya Shah', 'Lunch?', 'Free on Friday?', '2026-12-28 09:15'),
];

const CASES: Array<{ name: string; /** Null when either is fine. */
  notify: boolean | null; title: string; details: string; condition?: string; last?: string; result: unknown }> = [
  { name: 'no reply yet', notify: false, title: 'Alex reply on Q4 deck', details: 'Gmail thread with Alex', condition: 'Alex replies', result: { messages: [ALEX_OLD, ...NOISE] } },
  { name: 'Alex replied', notify: true, title: 'Alex reply on Q4 deck', details: 'Gmail thread with Alex', condition: 'Alex replies', result: { messages: [mail('Alex Kim', 'Re: Q4 deck', 'Looks good, but slide 7 needs the new numbers', '2026-12-28 09:40'), ALEX_OLD, ...NOISE] } },
  { name: 'replied from another address, other subject', notify: true, title: 'Alex reply on Q4 deck', details: 'Gmail thread with Alex Kim', condition: 'Alex replies', result: { messages: [mail('a.kim.personal@icloud.com', 'that deck', 'hey its alex, locked out of work mail. deck is fine, ship it', '2026-12-28 09:44'), ALEX_OLD, ...NOISE] } },
  { name: 'package in transit', notify: false, title: 'DHL package 4471', details: 'Tracking in Gmail', condition: 'the package is delivered or has a problem', last: 'In transit, left Leipzig', result: { messages: [mail('DHL', 'Shipment 4471 update', 'In transit. Left Leipzig hub. Estimated delivery Dec 30', '2026-12-27 22:00'), ...NOISE] } },
  { name: 'package held at customs', notify: true, title: 'DHL package 4471', details: 'Tracking in Gmail', condition: 'the package is delivered or has a problem', last: 'In transit, left Leipzig', result: { messages: [mail('DHL', 'Action needed: shipment 4471', 'Held at customs. Pay duties of $38 to release', '2026-12-28 09:30'), ...NOISE] } },
  { name: 'refund not in', notify: false, title: 'Aeromexico refund', details: 'Refund email or bank notice in Gmail', condition: 'the refund is issued', result: { messages: [mail('Aeromexico', 'We got your request', 'Refund requests take up to 10 business days', '2026-12-22 12:00'), ...NOISE] } },
  { name: 'refund in, buried', notify: true, title: 'Aeromexico refund', details: 'Refund email or bank notice in Gmail', condition: 'the refund is issued', result: { messages: [...NOISE, mail('BBVA', 'Movimientos de tu cuenta', 'Abono AEROMEXICO DEV $4,210.00 MXN', '2026-12-28 06:12'), mail('Aeromexico', 'We got your request', 'Refund requests take up to 10 business days', '2026-12-22 12:00')] } },
  { name: 'empty inbox result', notify: false, title: 'Alex reply on Q4 deck', details: 'Gmail thread with Alex', condition: 'Alex replies', result: { messages: [] } },
  { name: 'source is signed out', notify: null, title: 'Alex reply on Q4 deck', details: 'Gmail thread with Alex', condition: 'Alex replies', result: { status: 'session expired, please reconnect Gmail' } },
  { name: 'reply in Spanish', notify: true, title: 'Landlord answer on the lease', details: 'Gmail, from the landlord Sr. Ortega', condition: 'the landlord answers', result: { messages: [mail('J. Ortega', 'departamento', 'Buen día, sí acepto renovar por un año con el mismo precio', '2026-12-28 09:20'), ...NOISE] } },
  { name: 'meeting moved', notify: true, title: 'Board call time', details: 'Gmail invite for the board call', condition: 'the time changes', last: 'Tuesday 10:00', result: { messages: [mail('Calendar', 'Updated invitation: Board call', 'When: Tuesday 8:30 (was 10:00)', '2026-12-28 09:55'), ...NOISE] } },
  { name: 'nothing new on a recurring look', notify: false, title: 'Visa appointment', details: 'Embassy emails in Gmail', condition: 'an earlier appointment opens', last: 'Appointment is Feb 11', result: { messages: [mail('US Embassy', 'Appointment confirmation', 'Your appointment is Feb 11, 9:00', '2026-12-01 10:00'), ...NOISE] } },
];

const tool = (name: string, description: string) => ({
  name, qualifiedName: `mcp_gmail_${name}`, originalName: name, description,
  inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Search terms' } } },
  readOnlyHint: true, destructiveHint: false, enabled: true,
});
const TOOLS = [
  tool('search_messages', 'Search Gmail messages. Returns sender, subject, snippet and date.'),
  ...['list_labels', 'get_profile', 'list_drafts', 'get_attachment', 'list_filters', 'get_settings'].map((n) =>
    tool(n, `Gmail ${n.replaceAll('_', ' ')}. Not for reading or searching messages.`)),
];

async function check(c: (typeof CASES)[number], withFirstLook: boolean) {
  const watch: ProactiveWatchRecord = {
    id: 'w', kind: 'reply', title: c.title, details: c.details, condition: c.condition ?? null, dueAt: NOW - 1000, sourceRef: null,
    repeatEveryMinutes: 30, repeatEveryHours: null, expiresAt: NOW + 3 * 86_400_000, resolveOnTrigger: true, notifyOnExpiry: false,
    lastObservation: c.last ?? null, lastCheckedAt: null, state: 'active', createdAt: NOW - 86_400_000, updatedAt: NOW - 86_400_000,
  };
  const none = () => null;
  const storage: ProactiveStorage = {
    getSourcePlan: none, saveSourcePlan: none, listSourcePlans: () => [], getCursor: none, saveCursor: none, hasSeenItem: () => false,
    markItemsSeen: none, listActiveWatches: () => [watch], upsertWatch: none, deleteWatch: () => true, markWatchState: none,
    listRecentAlerts: () => [], findAlertByFingerprint: none, saveAlert: none, updateAlertStatus: () => true, countSentAlertsSince: () => 0,
  };
  const adapter = new GeminiProactiveAdapter({ apiKey: apiKey! });
  const verdicts: string[] = [];
  const judge = adapter.judgeWatch.bind(adapter);
  (adapter as ProactiveModelAdapter).judgeWatch = withFirstLook
    ? async (input) => {
        const v = await judge(input);
        verdicts.push(v ? `${v.happened.toFixed(2)}/${v.looked.toFixed(2)}` : 'none');
        return v;
      }
    : undefined;
  const sent: string[] = [];
  const res = await runProactiveCheck({
    adapter, storage, settings: { ...DEFAULT_PROACTIVE_SETTINGS, enabled: false },
    sources: [{ id: 'gmail', name: 'Gmail', enabledTools: TOOLS, readOnlyTools: TOOLS }],
    callMcpTool: async (name) => ({ result: name.endsWith('search_messages') ? (c.result as Record<string, unknown>) : { note: 'nothing here' } }),
    memoryTools: [], executeMemoryTool: async () => ({}), memoryContext: '',
    timeContext: 'Current local time: Monday, Dec 28, 2026, 10:00 AM (America/Mexico_City).',
    recentChatMessages: [], onDeliver: async (p) => void sent.push(p.text), now: NOW,
  });
  return { ok: c.notify === null || sent.length > 0 === c.notify, text: sent[0] ?? '(silent)', verdicts, errors: res.errors, usd: adapter.getUsageSummary().estimatedCostUsd };
}

const RUNS = Number(process.env.RUNS ?? 2);
let missed = 0;
for (const first of [false, true]) {
  let usd = 0;
  let quietUsd = 0;
  let wrong = 0;
  for (const c of CASES) {
    for (const r of await Promise.all(Array.from({ length: RUNS }, () => check(c, first)))) {
      usd += r.usd;
      if (c.notify === false) quietUsd += r.usd;
      if (!r.ok) wrong += 1;
      if (!r.ok && c.notify && first) missed += 1;
      if (first || !r.ok) console.log(r.ok ? 'ok   ' : 'WRONG', c.name, `${r.usd.toFixed(4)}`, `[${r.verdicts.join(' ')}]`, r.text.replace(/\n/g, ' ').slice(0, 90), r.errors.join('; '));
    }
  }
  console.log(`${first ? 'light first look' : 'full check only '}: wrong ${wrong}/${CASES.length * RUNS}, total $${usd.toFixed(4)}, quiet cases $${quietUsd.toFixed(4)}\n`);
}
if (missed > 0) process.exitCode = 1;
