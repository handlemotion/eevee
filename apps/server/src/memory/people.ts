/**
 * Lightweight People / Contact Resolver for Eevee (stored in D1 `memory_people`).
 *
 * Lets Eevee resolve "email Alex", "text my mom", or "call the dentist" in 1 shot
 * without asking for emails or phone numbers repeatedly. Lazily creates its D1 table.
 */

export interface PersonRecord {
  id: string;
  userId: string;
  name: string;
  aliases: string[];
  relationship: string;
  email: string | null;
  phone: string | null;
  handle: string | null;
  notes: string;
  mentionCount: number;
  lastMentionedAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertPersonInput {
  name: string;
  aliases?: string[];
  relationship?: string;
  email?: string | null;
  phone?: string | null;
  handle?: string | null;
  notes?: string;
}

interface RawPersonRow {
  id: string;
  user_id: string;
  name: string;
  aliases_json: string;
  relationship: string;
  email: string | null;
  phone: string | null;
  handle: string | null;
  notes: string;
  mention_count: number;
  last_mentioned_at: number;
  created_at: number;
  updated_at: number;
}

const ensuredPeopleDbs = new WeakSet<D1Database>();

export async function ensureMemoryPeopleTable(db: D1Database): Promise<void> {
  if (ensuredPeopleDbs.has(db)) return;
  await db
    .prepare(
      `create table if not exists memory_people (
        id text primary key,
        user_id text not null,
        name text not null,
        aliases_json text not null default '[]',
        relationship text not null default '',
        email text,
        phone text,
        handle text,
        notes text not null default '',
        mention_count integer not null default 1,
        last_mentioned_at integer not null,
        created_at integer not null,
        updated_at integer not null
      )`,
    )
    .run();
  await db
    .prepare(
      'create index if not exists idx_memory_people_user_recent on memory_people (user_id, last_mentioned_at desc)',
    )
    .run();
  ensuredPeopleDbs.add(db);
}

function normText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s@.+_-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normPhoneDigits(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.replace(/\D/g, '');
}

function parseAliases(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      : [];
  } catch {
    return [];
  }
}

function rowToPerson(row: RawPersonRow): PersonRecord {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    aliases: parseAliases(row.aliases_json),
    relationship: row.relationship ?? '',
    email: row.email ?? null,
    phone: row.phone ?? null,
    handle: row.handle ?? null,
    notes: row.notes ?? '',
    mentionCount: row.mention_count ?? 1,
    lastMentionedAt: row.last_mentioned_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listPeople(db: D1Database, userId: string, limit = 50): Promise<PersonRecord[]> {
  await ensureMemoryPeopleTable(db);
  const clamped = Math.min(Math.max(limit, 1), 100);
  const { results } = await db
    .prepare(
      'select * from memory_people where user_id = ? order by mention_count desc, last_mentioned_at desc limit ?',
    )
    .bind(userId, clamped)
    .all<RawPersonRow>();
  return (results ?? []).map(rowToPerson);
}

export async function upsertPerson(
  db: D1Database,
  userId: string,
  input: UpsertPersonInput,
  nowMs = Date.now(),
): Promise<PersonRecord> {
  const name = input.name.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!name) throw new Error('Person name is required.');

  await ensureMemoryPeopleTable(db);
  const existing = await listPeople(db, userId, 100);

  const normName = normText(name);
  const normEmail = input.email?.trim().toLowerCase() || null;
  const normPhone = normPhoneDigits(input.phone);
  const incomingAliases = (input.aliases ?? [])
    .map((a) => a.replace(/\s+/g, ' ').trim().slice(0, 80))
    .filter(Boolean);

  // Match existing contact by email, phone digits, or normalized name/alias.
  const match = existing.find((p) => {
    if (normEmail && p.email && p.email.toLowerCase() === normEmail) return true;
    if (normPhone.length >= 7 && normPhoneDigits(p.phone) === normPhone) return true;
    if (normText(p.name) === normName) return true;
    if (p.aliases.some((a) => normText(a) === normName)) return true;
    if (incomingAliases.some((a) => normText(a) === normText(p.name))) return true;
    return false;
  });

  if (match) {
    const mergedAliasesMap = new Map<string, string>();
    for (const a of [...match.aliases, ...incomingAliases]) {
      const k = normText(a);
      if (k && k !== normText(match.name) && !mergedAliasesMap.has(k)) {
        mergedAliasesMap.set(k, a);
      }
    }
    const nextAliases = [...mergedAliasesMap.values()].slice(0, 10);
    const nextRelationship = input.relationship?.trim().slice(0, 80) || match.relationship;
    const nextEmail = normEmail || match.email;
    const nextPhone = input.phone?.trim().slice(0, 40) || match.phone;
    const nextHandle = input.handle?.trim().slice(0, 80) || match.handle;
    const nextNotes = input.notes?.trim()
      ? input.notes.replace(/\s+/g, ' ').trim().slice(0, 240)
      : match.notes;
    const nextCount = match.mentionCount + 1;

    await db
      .prepare(
        'update memory_people set aliases_json = ?, relationship = ?, email = ?, phone = ?, handle = ?, notes = ?, mention_count = ?, last_mentioned_at = ?, updated_at = ? where id = ? and user_id = ?',
      )
      .bind(
        JSON.stringify(nextAliases),
        nextRelationship,
        nextEmail,
        nextPhone,
        nextHandle,
        nextNotes,
        nextCount,
        nowMs,
        nowMs,
        match.id,
        userId,
      )
      .run();

    return {
      ...match,
      aliases: nextAliases,
      relationship: nextRelationship,
      email: nextEmail,
      phone: nextPhone,
      handle: nextHandle,
      notes: nextNotes,
      mentionCount: nextCount,
      lastMentionedAt: nowMs,
      updatedAt: nowMs,
    };
  }

  const id = crypto.randomUUID();
  const relationship = input.relationship?.trim().slice(0, 80) ?? '';
  const phone = input.phone?.trim().slice(0, 40) || null;
  const handle = input.handle?.trim().slice(0, 80) || null;
  const notes = input.notes?.replace(/\s+/g, ' ').trim().slice(0, 240) ?? '';
  const dedupedAliases = [...new Set(incomingAliases.filter((a) => normText(a) !== normName))].slice(0, 10);

  await db
    .prepare(
      'insert into memory_people (id, user_id, name, aliases_json, relationship, email, phone, handle, notes, mention_count, last_mentioned_at, created_at, updated_at) ' +
        'values (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)',
    )
    .bind(
      id,
      userId,
      name,
      JSON.stringify(dedupedAliases),
      relationship,
      normEmail,
      phone,
      handle,
      notes,
      nowMs,
      nowMs,
      nowMs,
    )
    .run();

  return {
    id,
    userId,
    name,
    aliases: dedupedAliases,
    relationship,
    email: normEmail,
    phone,
    handle,
    notes,
    mentionCount: 1,
    lastMentionedAt: nowMs,
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

export async function lookupPeople(
  db: D1Database,
  userId: string,
  query: string,
  limit = 5,
): Promise<Array<{ person: PersonRecord; score: number }>> {
  const q = normText(query);
  if (!q) return [];
  const all = await listPeople(db, userId, 100);
  const tokens = q.split(/\s+/).filter((t) => t.length >= 2);
  const scored: Array<{ person: PersonRecord; score: number }> = [];

  for (const person of all) {
    const nameN = normText(person.name);
    const relN = normText(person.relationship);
    const aliasesN = person.aliases.map(normText);
    const emailN = normText(person.email ?? '');
    const handleN = normText(person.handle ?? '');
    const notesN = normText(person.notes);

    let score = 0;
    if (nameN === q || aliasesN.includes(q) || relN === q || emailN === q || handleN === q) {
      score = 1.0;
    } else if (
      nameN.includes(q) ||
      aliasesN.some((a) => a.includes(q)) ||
      relN.includes(q) ||
      emailN.includes(q) ||
      handleN.includes(q)
    ) {
      score = 0.85;
    } else if (tokens.length > 0) {
      const haystack = [nameN, relN, ...aliasesN, emailN, handleN, notesN].join(' ');
      const matched = tokens.filter((t) => haystack.includes(t)).length;
      if (matched > 0) {
        score = 0.4 + 0.4 * (matched / tokens.length);
      }
    }

    if (score > 0) {
      const boost = Math.min(0.15, Math.log2(Math.max(1, person.mentionCount)) * 0.04);
      scored.push({ person, score: Number((score + boost).toFixed(4)) });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.min(Math.max(limit, 1), 15));
}

export function formatPersonLine(p: PersonRecord): string {
  const role = p.relationship ? ` (${p.relationship})` : '';
  const contact = [p.email, p.phone, p.handle].filter(Boolean).join(', ');
  const aliasStr = p.aliases.length > 0 ? ` [aka ${p.aliases.slice(0, 3).join(', ')}]` : '';
  return `- ${p.name}${role}${aliasStr}${contact ? `: ${contact}` : ''}${p.notes ? ` — ${p.notes}` : ''}`;
}

export interface PeopleContextSplit {
  /** Compact core contacts (explicit relationships or frequent collaborators) suitable for cached background context. */
  stableLines: string[];
  /** Additional contacts specifically mentioned in `queryText` that were not already in `stableLines`. */
  relevantLines: string[];
}

export async function buildPeopleContextSplit(
  db: D1Database,
  userId: string,
  opts?: { maxCorePeople?: number; queryText?: string; maxRelevantPeople?: number },
): Promise<PeopleContextSplit> {
  try {
    const maxCore = Math.min(Math.max(opts?.maxCorePeople ?? 6, 0), 12);
    const maxRelevant = Math.min(Math.max(opts?.maxRelevantPeople ?? 3, 0), 6);
    const all = await listPeople(db, userId, 60);
    if (all.length === 0) return { stableLines: [], relevantLines: [] };

    // Prioritize people with explicit relationships (mom, co-founder, dentist) and higher mention counts
    // over one-off passively harvested email addresses.
    const rankedCore = [...all].sort((a, b) => {
      const aRel = a.relationship ? 1 : 0;
      const bRel = b.relationship ? 1 : 0;
      if (aRel !== bRel) return bRel - aRel;
      if (a.mentionCount !== b.mentionCount) return b.mentionCount - a.mentionCount;
      return b.lastMentionedAt - a.lastMentionedAt;
    });

    const core = rankedCore.slice(0, maxCore);
    const coreIds = new Set(core.map((p) => p.id));
    const stableLines = core.map(formatPersonLine);

    const relevantLines: string[] = [];
    const q = opts?.queryText ? normText(opts.queryText) : '';
    if (q && maxRelevant > 0) {
      const queryTokens = new Set(q.split(/\s+/).filter((t) => t.length >= 3));
      const matched: Array<{ person: PersonRecord; score: number }> = [];
      for (const person of all) {
        if (coreIds.has(person.id)) continue;
        const nameN = normText(person.name);
        const relN = normText(person.relationship);
        const aliasesN = person.aliases.map(normText);
        const firstName = nameN.split(' ')[0] ?? '';
        let score = 0;
        if (
          (nameN.length >= 3 && q.includes(nameN)) ||
          (relN.length >= 3 && q.includes(relN)) ||
          aliasesN.some((a) => a.length >= 3 && q.includes(a))
        ) {
          score = 1.0;
        } else if (firstName.length >= 3 && queryTokens.has(firstName)) {
          score = 0.85;
        }
        if (score > 0) matched.push({ person, score });
      }
      matched.sort((a, b) => b.score - a.score || b.person.mentionCount - a.person.mentionCount);
      for (const { person } of matched.slice(0, maxRelevant)) {
        relevantLines.push(formatPersonLine(person));
      }
    }

    return { stableLines, relevantLines };
  } catch {
    return { stableLines: [], relevantLines: [] };
  }
}

export async function buildPeopleContextSection(
  db: D1Database,
  userId: string,
  maxPeople = 6,
): Promise<string> {
  const { stableLines } = await buildPeopleContextSplit(db, userId, { maxCorePeople: maxPeople });
  if (stableLines.length === 0) return '';
  return `People you know:\n${stableLines.join('\n')}`;
}
