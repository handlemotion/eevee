import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  formatEeveeEmailAddress,
  normalizeEmailHandleInput,
  suggestHandleFromUser,
  validateEmailHandle,
} from '@eevee/shared';
import {
  ensureUserEmailHandle,
  formatRecentInboundEmailsContext,
  listRecentInboundEmails,
  resolveUserByEmailHandle,
  setUserEmailHandle,
} from '../src/email/handles.js';
import { handleInboundEmail, parseRawEmailMime } from '../src/email/inbound.js';
import { upsertUserWorldStake } from '../src/world/store.js';

const emailMigrationSql = readFileSync(
  fileURLToPath(new URL('../migrations/0033_user_email_handles.sql', import.meta.url)),
  'utf8',
);
const worldMigrationSql = readFileSync(
  fileURLToPath(new URL('../migrations/0031_world_awareness.sql', import.meta.url)),
  'utf8',
);

function createTestD1(): D1Database & { sqlite: DatabaseSync; close(): void } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    create table "user" ("id" text primary key, "name" text not null, "email" text not null unique, "createdAt" text, "updatedAt" text);
    create table chat_messages (id text primary key, user_id text not null, role text not null, text text not null, created_at integer not null);
    create table user_settings (user_id text primary key, settings_json text not null default '{}');
  `);
  sqlite.exec(emailMigrationSql);
  sqlite.exec(worldMigrationSql);

  const makeStmt = (sql: string, params: unknown[] = []): D1PreparedStatement =>
    ({
      bind: (...values: unknown[]) => makeStmt(sql, values),
      first: async (col?: string) => {
        const row = sqlite.prepare(sql).get(...(params as Array<string | number | null>)) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        return col ? (row[col] ?? null) : row;
      },
      all: async () => ({
        results: sqlite.prepare(sql).all(...(params as Array<string | number | null>)),
        success: true,
        meta: {},
      }),
      run: async () => {
        const info = sqlite.prepare(sql).run(...(params as Array<string | number | null>));
        return { results: [], success: true, meta: { changes: Number(info.changes ?? 0) } };
      },
    }) as unknown as D1PreparedStatement;

  return {
    sqlite,
    prepare: (sql: string) => makeStmt(sql),
    close: () => sqlite.close(),
  } as unknown as D1Database & { sqlite: DatabaseSync; close(): void };
}

test('validateEmailHandle enforces format, normalization, and reserved names', () => {
  assert.equal(normalizeEmailHandleInput('  @Rodrigo@eevee.work '), 'rodrigo');
  assert.equal(formatEeveeEmailAddress('rodrigo'), 'rodrigo@eevee.work');
  assert.equal(suggestHandleFromUser('rodrigo@handlemotion.com', 'Rodrigo'), 'rodrigo');

  const ok = validateEmailHandle('rodrigo@eevee.work');
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.handle, 'rodrigo');
    assert.equal(ok.address, 'rodrigo@eevee.work');
  }

  assert.equal(validateEmailHandle('world').ok, false);
  assert.equal(validateEmailHandle('sign-in').ok, false);
  assert.equal(validateEmailHandle('a').ok, false);
  assert.equal(validateEmailHandle('bad..dot').ok, false);
  assert.equal(validateEmailHandle('bad space').ok, false);
});

test('ensureUserEmailHandle auto-assigns rodrigo@eevee.work and prevents collisions on custom updates', async () => {
  const db = createTestD1();
  try {
    const now = Date.parse('2027-01-01T19:00:00Z');
    db.sqlite.prepare('insert into "user" ("id", "name", "email", "createdAt", "updatedAt") values (?, ?, ?, ?, ?)').run(
      'u_rodrigo',
      'Rodrigo',
      'rodrigo@handlemotion.com',
      '2026-01-01T00:00:00Z',
      '2026-01-01T00:00:00Z',
    );
    db.sqlite.prepare('insert into "user" ("id", "name", "email", "createdAt", "updatedAt") values (?, ?, ?, ?, ?)').run(
      'u_other',
      'Rodrigo Two',
      'rodrigo@other.com',
      '2026-06-01T00:00:00Z',
      '2026-06-01T00:00:00Z',
    );

    // Lazy resolution claims rodrigo@eevee.work for the earliest matching user (rodrigo@handlemotion.com)
    const resolved = await resolveUserByEmailHandle(db, 'rodrigo+receipts@eevee.work', now);
    assert.equal(resolved?.userId, 'u_rodrigo');
    assert.equal(resolved?.handle, 'rodrigo');

    // Second user with same local-part gets disambiguated automatically
    const second = await ensureUserEmailHandle(
      db,
      { id: 'u_other', email: 'rodrigo@other.com', name: 'Rodrigo Two' },
      now,
    );
    assert.equal(second.handle, 'rodrigo2');
    assert.equal(second.address, 'rodrigo2@eevee.work');

    // Second user cannot steal `rodrigo`
    const conflict = await setUserEmailHandle(db, 'u_other', 'rodrigo', now);
    assert.equal(conflict.ok, false);
    if (!conflict.ok) assert.equal(conflict.status, 409);

    // Second user can claim a free handle
    const updated = await setUserEmailHandle(db, 'u_other', 'rod-dev', now);
    assert.equal(updated.ok, true);
    if (updated.ok) assert.equal(updated.emailHandle.address, 'rod-dev@eevee.work');
  } finally {
    db.close();
  }
});

test('parseRawEmailMime decodes RFC 2047 subjects, multipart bodies, and SPF/DKIM headers', () => {
  const raw = [
    'From: "United Airlines" <receipts@united.com>',
    'To: rodrigo+flights@eevee.work',
    'Subject: =?UTF-8?Q?Flight_UA_849_confirmed_=E2=9C=88?=',
    'Message-ID: <ua-849@united.com>',
    'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass',
    'Content-Type: multipart/alternative; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Confirmation UA-849201 =E2=80=94 SFO to EWR at 8:05 AM.',
    '--b1',
    'Content-Type: text/html; charset=UTF-8',
    '',
    '<p>HTML version</p>',
    '--b1--',
  ].join('\r\n');

  const parsed = parseRawEmailMime({ raw, envelopeTo: 'rodrigo+flights@eevee.work' });
  assert.equal(parsed.fromEmail, 'receipts@united.com');
  assert.equal(parsed.fromName, 'United Airlines');
  assert.equal(parsed.recipientHandle, 'rodrigo');
  assert.match(parsed.subject, /Flight UA 849 confirmed/);
  assert.match(parsed.textBody, /Confirmation UA-849201/);
  assert.equal(parsed.authSpf, 'pass');
  assert.equal(parsed.authDkim, 'pass');
});

test('handleInboundEmail routes self-forwarded emails, drops external spam, deduplicates, and feeds world@eevee.work', async () => {
  const db = createTestD1();
  try {
    const now = Date.parse('2027-01-01T19:00:00Z');
    db.sqlite.prepare('insert into "user" ("id", "name", "email", "createdAt", "updatedAt") values (?, ?, ?, ?, ?)').run(
      'u_rodrigo',
      'Rodrigo',
      'rodrigo@handlemotion.com',
      '2026-01-01T00:00:00Z',
      '2026-01-01T00:00:00Z',
    );
    await ensureUserEmailHandle(db, { id: 'u_rodrigo', email: 'rodrigo@handlemotion.com', name: 'Rodrigo' }, now);
    await upsertUserWorldStake(db, {
      userId: 'u_rodrigo',
      entityType: 'org',
      canonicalKey: 'anthropic',
      label: 'Anthropic',
      tier: 1,
      source: 'vault',
      reason: 'Saved Anthropic account in Vault',
      nowMs: now,
    });

    const userDeliveries: Array<{ userId: string; text: string }> = [];
    const worldDeliveries: Array<{ userId: string; text: string }> = [];

    // 1. Self-forwarded flight email to rodrigo@eevee.work
    const selfRaw = [
      'From: Rodrigo <rodrigo@handlemotion.com>',
      'To: rodrigo@eevee.work',
      'Subject: Fwd: United UA 849',
      'Message-ID: <fwd-1@handlemotion.com>',
      'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'United UA 849 departs SFO at 8:05 AM.',
    ].join('\r\n');

    const res1 = await handleInboundEmail({
      db,
      raw: selfRaw,
      envelopeFrom: 'rodrigo@handlemotion.com',
      envelopeTo: 'rodrigo@eevee.work',
      deliverWorldPush: async (p) => {
        worldDeliveries.push({ userId: p.userId, text: p.text });
        return { ok: true, alertId: 'w-1' };
      },
      deliverUserEmailAlert: async (p) => {
        userDeliveries.push({ userId: p.userId, text: p.text });
        return { ok: true, alertId: 'e-1' };
      },
      nowMs: now,
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.action, 'delivered');
    assert.equal(userDeliveries.length, 1);

    // 2. Duplicate Message-ID is ignored
    const dup = await handleInboundEmail({
      db,
      raw: selfRaw,
      envelopeFrom: 'rodrigo@handlemotion.com',
      envelopeTo: 'rodrigo@eevee.work',
      deliverWorldPush: async () => ({ ok: true }),
      deliverUserEmailAlert: async () => ({ ok: true }),
      nowMs: now + 1000,
    });
    assert.equal(dup.action, 'duplicate');

    // 3. External bulk promo spam is dropped silently
    const spamRaw = [
      'From: Sales Bot <promo@coldmail.example>',
      'To: rodrigo@eevee.work',
      'Subject: Limited time offer! 50% off webinar invite',
      'Message-ID: <spam-1@coldmail.example>',
      'Content-Type: text/plain',
      '',
      'Book a demo today! Click unsubscribe to opt out.',
    ].join('\r\n');
    const spamRes = await handleInboundEmail({
      db,
      raw: spamRaw,
      envelopeFrom: 'promo@coldmail.example',
      envelopeTo: 'rodrigo@eevee.work',
      deliverWorldPush: async () => ({ ok: true }),
      deliverUserEmailAlert: async () => ({ ok: true }),
      nowMs: now + 2000,
    });
    assert.equal(spamRes.action, 'dropped_spam');
    assert.equal(userDeliveries.length, 1);

    // 4. Recent inbound context excludes spam and formats forwarded email cleanly
    const recent = await listRecentInboundEmails(db, 'u_rodrigo');
    assert.equal(recent.length, 1);
    assert.match(formatRecentInboundEmailsContext(recent), /forwarded by user/);

    // 5. Shared world@eevee.work statuspage email pushes directly into World Awareness fan-out!
    const worldRaw = [
      'From: Anthropic Status <noreply@status.anthropic.com>',
      'To: world@eevee.work',
      'Subject: Anthropic major outage on Claude API',
      'Message-ID: <status-anth-1@status.anthropic.com>',
      'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass',
      'Content-Type: text/plain',
      '',
      'Investigating elevated 5xx error rates across Claude API.',
    ].join('\r\n');
    const worldRes = await handleInboundEmail({
      db,
      raw: worldRaw,
      envelopeFrom: 'noreply@status.anthropic.com',
      envelopeTo: 'world@eevee.work',
      deliverWorldPush: async (p) => {
        worldDeliveries.push({ userId: p.userId, text: p.text });
        return { ok: true, alertId: 'w-2' };
      },
      deliverUserEmailAlert: async () => ({ ok: true }),
      nowMs: now + 3000,
    });
    assert.equal(worldRes.action, 'world_ingested');
    assert.equal(worldDeliveries.length, 1);
    assert.equal(worldDeliveries[0]!.userId, 'u_rodrigo');

    // 6. Unknown recipient handle is rejected cleanly
    const unknownRes = await handleInboundEmail({
      db,
      raw: 'From: a@b.com\r\nTo: nobody@eevee.work\r\nSubject: Hi\r\n\r\nHello',
      envelopeFrom: 'a@b.com',
      envelopeTo: 'nobody@eevee.work',
      deliverWorldPush: async () => ({ ok: true }),
      deliverUserEmailAlert: async () => ({ ok: true }),
      nowMs: now + 4000,
    });
    assert.equal(unknownRes.ok, false);
    assert.equal(unknownRes.action, 'rejected');
  } finally {
    db.close();
  }
});
