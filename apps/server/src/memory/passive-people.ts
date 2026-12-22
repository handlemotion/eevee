/**
 * Passive People Learning from MCP tool results (Email, Calendar, Contacts).
 *
 * Extracts human contacts from tool outputs and persists them into D1
 * `memory_people` via `upsertPerson` so Eevee naturally remembers frequent
 * collaborators without asking for emails repeatedly.
 */

import { upsertPerson } from './people.js';

export interface ExtractedPerson {
  name: string;
  email: string;
  notes?: string;
}

const MAX_EXTRACTED_PEOPLE = 5;
const MAX_TRAVERSE_DEPTH = 8;
const MAX_STRING_SCAN_CHARS = 32_000;

const PEOPLE_SOURCE_TOOL_RE = /(?:mail|gmail|inbox|message|thread|calendar|event|contact|people)/i;
const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const NAME_EMAIL_RE =
  /(?:"([^"\n\r]{2,80})"|([^<>,;\n\r"]{2,80}?))\s*<\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\s*>/g;

const HEADER_LABEL_PREFIX_RE = /^(?:from|to|cc|bcc|sender|organizer|creator|attendees?|reply-to|mailto)\s*:\s*/i;
const HEADER_NAME_RE = /^(?:from|to|cc|bcc|sender|reply-to)$/i;

const AUTOMATED_LOCAL_TOKEN_RE =
  /(?:^|[._+-])(?:noreply|no-reply|donotreply|do-not-reply|notifications?|notify|mailer-daemon|postmaster|daemon|calendar-notification|newsletter|newsletters|bounce|bounces|automated|bot|bots|unsubscribe|autoresponder)(?:$|[._+-])/i;

const AUTOMATED_LOCAL_EXACT = new Set([
  'noreply',
  'no-reply',
  'no_reply',
  'donotreply',
  'do-not-reply',
  'do_not_reply',
  'notification',
  'notifications',
  'notify',
  'mailer-daemon',
  'postmaster',
  'support',
  'info',
  'billing',
  'newsletter',
  'newsletters',
  'alerts',
  'alert',
  'updates',
  'update',
  'bounce',
  'bounces',
  'automated',
  'bot',
  'bots',
  'admin',
  'system',
  'security',
  'privacy',
  'help',
  'helpdesk',
  'feedback',
  'marketing',
  'sales',
  'receipts',
  'invoices',
  'orders',
  'shipping',
  'delivery',
  'digest',
  'news',
  'press',
  'careers',
  'jobs',
  'legal',
  'abuse',
  'spam',
  'status',
  'team',
  'hello',
  'contact',
  'service',
  'services',
  'confirm',
  'confirmation',
  'calendar-notification',
]);

const AUTOMATED_NAME_RE =
  /^(?:no[\s-]?reply|do[\s-]?not[\s-]?reply|notifications?|mailer[\s-]?daemon|postmaster|support|customer support|info|billing|newsletter|alerts?|updates?|automated|bot|github|google calendar|calendar notification|unknown|undisclosed[\s-]?recipients?)$/i;

const STRUCTURED_PEOPLE_KEYS = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'sender',
  'organizer',
  'creator',
  'attendees',
  'recipients',
  'participants',
  'replyto',
  'reply_to',
  'contacts',
  'people',
]);

function isAutomatedEmail(email: string): boolean {
  const lower = email.toLowerCase();
  const atIdx = lower.lastIndexOf('@');
  if (atIdx <= 0) return true;

  const local = lower.slice(0, atIdx);
  const domain = lower.slice(atIdx + 1);

  if (AUTOMATED_LOCAL_EXACT.has(local)) return true;
  if (AUTOMATED_LOCAL_TOKEN_RE.test(local)) return true;

  // Reject hex/UUID-like machine-generated local parts (e.g. reply+a1b2c3d4e5f6@...)
  const baseLocal = local.split('+')[0] ?? local;
  if (/^[0-9a-f]{12,}$/i.test(baseLocal)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(baseLocal)) return true;

  // Reject GitHub automated/system addresses and noreply subdomains
  if (domain === 'github.com' || domain.endsWith('.github.com')) return true;
  if (domain.includes('noreply') || domain.startsWith('bounce.') || domain.startsWith('mailer.')) return true;
  if (domain.startsWith('notifications.') || domain.endsWith('.amazonses.com')) return true;

  // Reject Google system / calendar group & resource addresses
  if (domain === 'google.com' || domain.endsWith('.google.com')) {
    if (
      domain.endsWith('.calendar.google.com') ||
      domain === 'docs.google.com' ||
      domain === 'accounts.google.com' ||
      /(?:noreply|no-reply|notification|calendar|drive-shares|comments|workspace|mail-noreply)/i.test(local)
    ) {
      return true;
    }
  }

  return false;
}

function looksLikeRandomOrId(value: string): boolean {
  const compact = value.replace(/[\s._-]+/g, '');
  if (compact.length === 0) return true;
  // Pure hex or digits (6+ chars)
  if (/^[0-9a-f]{6,}$/i.test(compact)) return true;
  // UUID
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return true;
  // High ratio of digits
  const digits = (compact.match(/\d/g) ?? []).length;
  if (digits > 0 && digits / compact.length >= 0.4) return true;
  return false;
}

function cleanAndValidateName(rawName: string, email: string): string | null {
  let name = rawName.replace(HEADER_LABEL_PREFIX_RE, '').trim();

  // Strip matching outer quotes
  if (
    (name.startsWith('"') && name.endsWith('"')) ||
    (name.startsWith("'") && name.endsWith("'"))
  ) {
    name = name.slice(1, -1).trim();
  }

  name = name.replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 60) return null;
  if (name.includes('@') || name.includes('<') || name.includes('>')) return null;
  if (!/\p{L}/u.test(name)) return null;
  if (AUTOMATED_NAME_RE.test(name)) return null;

  // Reject sentence-like captures (too many words)
  const words = name.split(/\s+/);
  if (words.length > 5) return null;

  // Reject random IDs / hex strings, especially when matching the raw email local-part
  const localPart = email.slice(0, email.lastIndexOf('@')).toLowerCase();
  if (looksLikeRandomOrId(name)) return null;
  if (name.toLowerCase() === localPart && (/[0-9_]/.test(localPart) || localPart.length > 20)) {
    return null;
  }

  return name;
}

function addCandidate(
  out: ExtractedPerson[],
  seenEmails: Set<string>,
  rawName: string,
  rawEmail: string,
  excludeEmail?: string,
): void {
  if (out.length >= MAX_EXTRACTED_PEOPLE) return;
  const email = rawEmail.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return;
  if (excludeEmail && email === excludeEmail) return;
  if (seenEmails.has(email)) return;
  if (isAutomatedEmail(email)) return;

  const name = cleanAndValidateName(rawName, email);
  if (!name) return;

  seenEmails.add(email);
  out.push({ name, email });
}

function extractFromText(
  text: string,
  out: ExtractedPerson[],
  seenEmails: Set<string>,
  excludeEmail?: string,
): void {
  if (out.length >= MAX_EXTRACTED_PEOPLE) return;
  if (!text.includes('@') || !text.includes('<')) return;

  const slice = text.length > MAX_STRING_SCAN_CHARS ? text.slice(0, MAX_STRING_SCAN_CHARS) : text;
  NAME_EMAIL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NAME_EMAIL_RE.exec(slice)) !== null) {
    const rawName = (match[1] ?? match[2] ?? '').trim();
    const rawEmail = match[3] ?? '';
    addCandidate(out, seenEmails, rawName, rawEmail, excludeEmail);
    if (out.length >= MAX_EXTRACTED_PEOPLE) break;
  }
}

function extractFromPersonObject(
  obj: Record<string, unknown>,
  out: ExtractedPerson[],
  seenEmails: Set<string>,
  excludeEmail?: string,
): void {
  if (out.length >= MAX_EXTRACTED_PEOPLE) return;

  const rawEmail =
    typeof obj.email === 'string'
      ? obj.email
      : typeof obj.emailAddress === 'string'
        ? obj.emailAddress
        : typeof obj.address === 'string'
          ? obj.address
          : null;

  if (!rawEmail) return;

  // Sometimes `email` itself holds `"Name <addr@domain.com>"`
  if (rawEmail.includes('<') && rawEmail.includes('>')) {
    extractFromText(rawEmail, out, seenEmails, excludeEmail);
    return;
  }

  const rawName =
    typeof obj.displayName === 'string'
      ? obj.displayName
      : typeof obj.name === 'string'
        ? obj.name
        : typeof obj.fullName === 'string'
          ? obj.fullName
          : null;

  if (rawName) {
    addCandidate(out, seenEmails, rawName, rawEmail, excludeEmail);
  }
}

function walkResult(
  value: unknown,
  out: ExtractedPerson[],
  seenEmails: Set<string>,
  visited: WeakSet<object>,
  depth: number,
  excludeEmail?: string,
): void {
  if (out.length >= MAX_EXTRACTED_PEOPLE || depth > MAX_TRAVERSE_DEPTH || value === null || value === undefined) {
    return;
  }

  if (typeof value === 'string') {
    extractFromText(value, out, seenEmails, excludeEmail);
    return;
  }

  if (typeof value !== 'object') return;
  if (visited.has(value)) return;
  visited.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      walkResult(item, out, seenEmails, visited, depth + 1, excludeEmail);
      if (out.length >= MAX_EXTRACTED_PEOPLE) return;
    }
    return;
  }

  const rec = value as Record<string, unknown>;

  // Gmail API header pair: { name: "From", value: "María López <maria@example.com>" }
  if (
    typeof rec.name === 'string' &&
    typeof rec.value === 'string' &&
    HEADER_NAME_RE.test(rec.name.trim())
  ) {
    extractFromText(rec.value, out, seenEmails, excludeEmail);
  }

  // Direct person-like object: { displayName / name, email / address / emailAddress }
  extractFromPersonObject(rec, out, seenEmails, excludeEmail);
  if (out.length >= MAX_EXTRACTED_PEOPLE) return;

  // Prioritize known people-bearing keys first
  for (const [k, v] of Object.entries(rec)) {
    if (STRUCTURED_PEOPLE_KEYS.has(k.toLowerCase())) {
      walkResult(v, out, seenEmails, visited, depth + 1, excludeEmail);
      if (out.length >= MAX_EXTRACTED_PEOPLE) return;
    }
  }

  // Recurse into remaining fields
  for (const [k, v] of Object.entries(rec)) {
    if (!STRUCTURED_PEOPLE_KEYS.has(k.toLowerCase())) {
      walkResult(v, out, seenEmails, visited, depth + 1, excludeEmail);
      if (out.length >= MAX_EXTRACTED_PEOPLE) return;
    }
  }
}

/**
 * Extracts up to 5 human contacts from email, calendar, or contacts MCP tool results.
 * Filters out automated/system addresses, non-human names, and `opts.excludeEmail`.
 */
export function extractPeopleFromMcpResult(
  toolName: string,
  result: unknown,
  opts?: { excludeEmail?: string },
): ExtractedPerson[] {
  if (!toolName || !PEOPLE_SOURCE_TOOL_RE.test(toolName)) {
    return [];
  }
  if (result === null || result === undefined) {
    return [];
  }

  const excludeEmail = opts?.excludeEmail?.trim().toLowerCase() || undefined;
  const out: ExtractedPerson[] = [];
  const seenEmails = new Set<string>();
  const visited = new WeakSet<object>();

  walkResult(result, out, seenEmails, visited, 0, excludeEmail);
  return out;
}

/**
 * Extracts human contacts from an MCP tool result and upserts them into D1
 * `memory_people`. Non-fatal: catches and ignores errors so it is safe to run
 * fire-and-forget via `waitUntil`.
 */
export async function harvestPeopleFromMcpResult(
  db: D1Database,
  userId: string,
  toolName: string,
  result: unknown,
  opts?: { excludeEmail?: string },
): Promise<number> {
  const people = extractPeopleFromMcpResult(toolName, result, opts);
  if (people.length === 0) return 0;

  let saved = 0;
  for (const person of people) {
    try {
      await upsertPerson(db, userId, {
        name: person.name,
        email: person.email,
        ...(person.notes ? { notes: person.notes } : {}),
      });
      saved += 1;
    } catch {
      // Non-fatal passive learning: never fail or disrupt the turn.
    }
  }
  return saved;
}
