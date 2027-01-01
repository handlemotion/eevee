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
import {
  handleInboundEmail,
  isZeroLlmBulkDrop,
  parseIcsCalendarText,
  parseRawEmailMime,
  type InboundAutoWatchSpec,
} from '../src/email/inbound.js';
import { executeSendEeveeEmail } from '../src/email/outbound.js';
import { listUserWorldStakes, upsertUserWorldStake } from '../src/world/store.js';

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

    // 1. Self-forwarded flight email with conscious Eevee reply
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
      analyzeInboundEmail: async () => ({
        shouldMessage: true,
        replyText: 'saved UA 849 out of SFO at 8:05 am, i will keep an eye on it',
      }),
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
    assert.doesNotMatch(userDeliveries[0]!.text, /got "Fwd:|emailed your Eevee address/i);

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

test('reserved handles only block actual system routes (world, sign-in)', () => {
  assert.equal(validateEmailHandle('world').ok, false);
  assert.equal(validateEmailHandle('sign-in').ok, false);
  assert.equal(validateEmailHandle('hello').ok, true);
  assert.equal(validateEmailHandle('team').ok, true);
});

test('zero-LLM bulk header filter drops marketing newsletters while keeping transactional receipts', () => {
  const newsletter = parseRawEmailMime({
    raw: [
      'From: Weekly Digest <news@blog.example>',
      'To: rodrigo@eevee.work',
      'Subject: Top 10 productivity tips this week',
      'List-Unsubscribe: <mailto:unsub@blog.example>',
      'Precedence: bulk',
      'Content-Type: text/plain',
      '',
      'Here are this week top articles...',
    ].join('\r\n'),
  });
  assert.equal(newsletter.hasBulkHeaders, true);
  assert.equal(isZeroLlmBulkDrop(newsletter), true);

  const receipt = parseRawEmailMime({
    raw: [
      'From: Stripe <receipts@stripe.com>',
      'To: rodrigo@eevee.work',
      'Subject: Your receipt and invoice #1042',
      'List-Unsubscribe: <mailto:unsub@stripe.com>',
      'Precedence: bulk',
      'Content-Type: text/plain',
      '',
      'Payment confirmation for $29.00.',
    ].join('\r\n'),
  });
  assert.equal(isZeroLlmBulkDrop(receipt), false);
});

test('parses PDF attachments + .ics invites, persists to chat_attachments, auto-creates watches and trip stakes', async () => {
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

    const pdfB64 = btoa('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF');
    const tinyPixelB64 = btoa('PNG1234'); // < 2KB inline tracking pixel -> skipped!
    const icsText = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'SUMMARY:Flight UA 849 to Austin',
      'DTSTART:20270110T150000Z',
      'DTEND:20270110T180000Z',
      'LOCATION:SFO Terminal 3',
      'ORGANIZER:mailto:trips@united.com',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    assert.equal(parseIcsCalendarText(icsText)[0]?.summary, 'Flight UA 849 to Austin');

    const raw = [
      'From: Rodrigo <rodrigo@handlemotion.com>',
      'To: rodrigo@eevee.work',
      'Subject: Fwd: Flying to Austin next week',
      'Message-ID: <trip-pdf-1@handlemotion.com>',
      'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass',
      'Content-Type: multipart/mixed; boundary="mix1"',
      '',
      '--mix1',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'Boarding pass attached for flying to Austin next Sunday.',
      '--mix1',
      'Content-Type: application/pdf; name="BoardingPass.pdf"',
      'Content-Disposition: attachment; filename="BoardingPass.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      pdfB64,
      '--mix1',
      'Content-Type: image/png',
      'Content-Disposition: inline; filename="pixel.png"',
      'Content-Transfer-Encoding: base64',
      '',
      tinyPixelB64,
      '--mix1',
      'Content-Type: text/calendar; method=REQUEST; name="invite.ics"',
      '',
      icsText,
      '--mix1--',
    ].join('\r\n');

    const watches: InboundAutoWatchSpec[] = [];
    let deliveredFilesCount = 0;
    let deliveredFileUrl = '';
    let deliveredText = '';

    const res = await handleInboundEmail({
      db,
      raw,
      envelopeFrom: 'rodrigo@handlemotion.com',
      envelopeTo: 'rodrigo@eevee.work',
      analyzeInboundEmail: async () => ({
        shouldMessage: true,
        replyText: 'kept your austin boarding pass here and set a reminder for UA 849 next sunday',
      }),
      deliverWorldPush: async () => ({ ok: true }),
      deliverUserEmailAlert: async (payload) => {
        deliveredFilesCount = payload.files?.length ?? 0;
        deliveredFileUrl = payload.files?.[0]?.url ?? '';
        deliveredText = payload.text;
        return { ok: true, alertId: 'em-alert-1' };
      },
      createUserWatch: async (_uid, watch) => {
        watches.push(watch);
        return true;
      },
      nowMs: now,
    });

    assert.equal(res.ok, true);
    assert.equal(res.action, 'delivered');
    assert.equal(res.attachmentsSaved, 1); // PDF saved, 7-byte pixel skipped!
    assert.equal(deliveredFilesCount, 1);
    assert.match(deliveredFileUrl, /^\/v1\/chat\/attachments\/.*\/raw$/);
    assert.doesNotMatch(deliveredText, /got "Fwd:|emailed your Eevee address/i);
    assert.equal(res.watchCreated, true);
    assert.equal(watches.length, 1);
    assert.match(watches[0]!.title, /Flight UA 849 to Austin/);
    assert.ok((res.stakesUpserted ?? 0) >= 1);

    const stakes = await listUserWorldStakes(db, 'u_rodrigo', { nowMs: now });
    assert.ok(stakes.some((s) => s.entityType === 'place' && s.canonicalKey === 'austin' && s.tier === 1));
  } finally {
    db.close();
  }
});

test('never posts dummy webhook fallbacks: files quietly when no model key or shouldMessage=false, and uses Gemini fallback with recent chat context', async () => {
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
    db.sqlite
      .prepare('insert into chat_messages (id, user_id, role, text, created_at) values (?, ?, ?, ?, ?)')
      .run('m1', 'u_rodrigo', 'user', 'oye voy a Austin el domingo', now - 60_000);

    const delivered: Array<{ text: string }> = [];

    // 1. No model key configured -> files quietly (zero dummy "got ..." spam!), still saves email + trip stake
    const noKeyRaw = [
      'From: Rodrigo <rodrigo@handlemotion.com>',
      'To: rodrigo@eevee.work',
      'Subject: Fwd: Flying to Tokyo receipt',
      'Message-ID: <nokey-1@handlemotion.com>',
      'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'Receipt for flying to Tokyo next month.',
    ].join('\r\n');

    const quietRes = await handleInboundEmail({
      db,
      raw: noKeyRaw,
      envelopeFrom: 'rodrigo@handlemotion.com',
      envelopeTo: 'rodrigo@eevee.work',
      deliverWorldPush: async () => ({ ok: true }),
      deliverUserEmailAlert: async (p) => {
        delivered.push({ text: p.text });
        return { ok: true, alertId: 'should-not-happen' };
      },
      nowMs: now,
    });
    assert.equal(quietRes.ok, true);
    assert.equal(quietRes.action, 'filed_quietly');
    assert.equal(quietRes.text, null);
    assert.equal(delivered.length, 0);
    assert.ok((quietRes.stakesUpserted ?? 0) >= 1);

    const recentAfterQuiet = await listRecentInboundEmails(db, 'u_rodrigo');
    assert.equal(recentAfterQuiet.length, 1);
    assert.match(formatRecentInboundEmailsContext(recentAfterQuiet), /filed quietly/);

    // 2. Gemini fallback receives recent chat context and can consciously choose silence (shouldMessage: false)
    let capturedPrompt = '';
    const geminiQuietFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedPrompt = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ shouldMessage: false, replyText: null, watch: null, worldStakes: [] }) }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const silentReceiptRaw = [
      'From: Rodrigo <rodrigo@handlemotion.com>',
      'To: rodrigo@eevee.work',
      'Subject: Fwd: Coffee receipt $5.50',
      'Message-ID: <coffee-1@handlemotion.com>',
      'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'Thanks for your order at Blue Bottle.',
    ].join('\r\n');

    const silentRes = await handleInboundEmail({
      db,
      raw: silentReceiptRaw,
      envelopeFrom: 'rodrigo@handlemotion.com',
      envelopeTo: 'rodrigo@eevee.work',
      modelConfig: { geminiApiKey: 'test-gemini-key', fetchImpl: geminiQuietFetch },
      deliverWorldPush: async () => ({ ok: true }),
      deliverUserEmailAlert: async (p) => {
        delivered.push({ text: p.text });
        return { ok: true, alertId: 'nope' };
      },
      nowMs: now + 1_000,
    });
    assert.equal(silentRes.action, 'filed_quietly');
    assert.equal(delivered.length, 0);
    assert.match(capturedPrompt, /oye voy a Austin el domingo/);

    // 3. Gemini fallback chooses shouldMessage: true -> delivers natural Eevee reply
    const geminiSpeakFetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      shouldMessage: true,
                      replyText: 'te guardé el pase de abordar a austin, te aviso si cambia la puerta',
                      watch: null,
                      worldStakes: [],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    const speakRaw = [
      'From: Rodrigo <rodrigo@handlemotion.com>',
      'To: rodrigo@eevee.work',
      'Subject: Fwd: Boarding pass',
      'Message-ID: <speak-1@handlemotion.com>',
      'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'United UA 849 to Austin, seat 12A.',
    ].join('\r\n');

    const speakRes = await handleInboundEmail({
      db,
      raw: speakRaw,
      envelopeFrom: 'rodrigo@handlemotion.com',
      envelopeTo: 'rodrigo@eevee.work',
      modelConfig: { geminiApiKey: 'test-gemini-key', fetchImpl: geminiSpeakFetch },
      deliverWorldPush: async () => ({ ok: true }),
      deliverUserEmailAlert: async (p) => {
        delivered.push({ text: p.text });
        return { ok: true, alertId: 'em-real-1' };
      },
      nowMs: now + 2_000,
    });
    assert.equal(speakRes.action, 'delivered');
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]!.text, 'te guardé el pase de abordar a austin, te aviso si cambia la puerta');
  } finally {
    db.close();
  }
});

test('executeSendEeveeEmail enforces confirmation for external recipients and threads In-Reply-To/References', async () => {
  const db = createTestD1();
  try {
    const now = Date.parse('2027-01-01T19:00:00Z');
    const user = { id: 'u_rodrigo', email: 'rodrigo@handlemotion.com', name: 'Rodrigo' };
    db.sqlite.prepare('insert into "user" ("id", "name", "email", "createdAt", "updatedAt") values (?, ?, ?, ?, ?)').run(
      user.id,
      user.name,
      user.email,
      '2026-01-01T00:00:00Z',
      '2026-01-01T00:00:00Z',
    );
    await ensureUserEmailHandle(db, user, now);

    // Seed an inbound email from Alex
    db.sqlite
      .prepare(
        `insert into inbound_emails (id, user_id, recipient_handle, recipient_address, sender_email, sender_name, subject, text_body, message_id, route_kind, received_at)
         values ('em_alex_1', 'u_rodrigo', 'rodrigo', 'rodrigo@eevee.work', 'alex@acme.com', 'Alex', 'Thursday sync', 'Does 3pm work?', '<msg-alex-1@acme.com>', 'user_external', ?)`,
      )
      .run(now);

    const sentPayloads: Array<Record<string, unknown>> = [];
    const env = {
      DB: db,
      EMAIL: {
        async send(msg: Record<string, unknown>) {
          sentPayloads.push(msg);
        },
      },
    };

    // 1. Self-recipient sends immediately without confirmation
    const selfRes = await executeSendEeveeEmail(env, user, {
      to: 'rodrigo@handlemotion.com',
      subject: 'Notes',
      body: 'Here is the summary.',
    });
    assert.equal(selfRes.ok, true);
    assert.equal(selfRes.sent, true);
    assert.equal(sentPayloads.length, 1);

    // 2. External reply without confirmed: true returns preview and does NOT send
    const unconfirmed = await executeSendEeveeEmail(env, user, {
      replyToEmailId: 'em_alex_1',
      body: '3pm works great, see you then!',
    });
    assert.equal(unconfirmed.ok, true);
    assert.equal(unconfirmed.sent, false);
    assert.equal(unconfirmed.needsConfirmation, true);
    assert.equal(unconfirmed.preview?.to, 'alex@acme.com');
    assert.equal(unconfirmed.preview?.subject, 'Re: Thursday sync');
    assert.equal(sentPayloads.length, 1);

    // 3. External reply with confirmed: true sends with threading headers from rodrigo@eevee.work
    const confirmedRes = await executeSendEeveeEmail(env, user, {
      replyToEmailId: 'em_alex_1',
      body: '3pm works great, see you then!',
      confirmed: true,
    });
    assert.equal(confirmedRes.ok, true);
    assert.equal(confirmedRes.sent, true);
    assert.equal(sentPayloads.length, 2);
    const second = sentPayloads[1] as {
      from: { email: string };
      to: string;
      subject: string;
      headers?: Record<string, string>;
    };
    assert.equal(second.from.email, 'rodrigo@eevee.work');
    assert.equal(second.to, 'alex@acme.com');
    assert.equal(second.subject, 'Re: Thursday sync');
    assert.equal(second.headers?.['In-Reply-To'], '<msg-alex-1@acme.com>');
    assert.equal(second.headers?.References, '<msg-alex-1@acme.com>');
  } finally {
    db.close();
  }
});
