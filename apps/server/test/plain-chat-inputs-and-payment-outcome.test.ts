import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { canSaveInputToVault, describePaymentCard, isPaymentUnconfirmed } from '@eevee/shared';
import type { Env } from '../src/env.js';
import {
  answerInputRequest,
  createInputRequest,
  createPaymentApprovalRequest,
  getInputRequest,
} from '../src/inputs/store.js';
import { parsePaymentOutcome, reportTaskCompletionToChat } from '../src/tasks/completion-reply.js';
import { createVaultItem } from '../src/vault/store.js';

function createFakeD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    create table vault_items (
      id text primary key,
      user_id text not null,
      name text not null,
      title text not null,
      kind text not null,
      url text,
      fields text not null,
      value_enc text not null,
      created_at integer not null,
      updated_at integer not null,
      last_used_at integer,
      unique(user_id, name)
    );
    create table chat_messages (
      id text primary key,
      user_id text not null,
      role text not null,
      text text not null default '',
      source text not null default 'text',
      error text,
      meta_json text,
      created_at integer not null
    );
    create table user_settings (
      user_id text primary key,
      settings_json text not null
    );
    create table user_secrets (
      user_id text not null,
      name text not null,
      value_enc text not null,
      updated_at integer not null,
      primary key (user_id, name)
    );
    create table task_artifacts (
      id text primary key,
      task_id text not null,
      user_id text not null,
      call_key text not null,
      kind text not null,
      title text not null,
      summary text not null default '',
      mime_type text,
      size_bytes integer,
      r2_key text,
      content text not null,
      created_at integer not null,
      unique(task_id, call_key)
    );
  `);

  const wrapStatement = (sql: string, binds: unknown[] = []): D1PreparedStatement =>
    ({
      bind(...args: unknown[]) {
        return wrapStatement(sql, args);
      },
      async first<T = unknown>() {
        const stmt = raw.prepare(sql);
        const row = stmt.get(...(binds as never[])) as T | undefined;
        return row ?? null;
      },
      async all<T = unknown>() {
        const stmt = raw.prepare(sql);
        const results = stmt.all(...(binds as never[])) as T[];
        return { results, success: true, meta: {} };
      },
      async run() {
        const stmt = raw.prepare(sql);
        const info = stmt.run(...(binds as never[]));
        return {
          success: true,
          meta: { changes: Number(info.changes ?? 0) },
          results: [],
        };
      },
    }) as unknown as D1PreparedStatement;

  const db = {
    prepare(sql: string) {
      return wrapStatement(sql);
    },
    async batch(stmts: D1PreparedStatement[]) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  } as unknown as D1Database;

  return { db, raw };
}

function makeEnv(db: D1Database): Env {
  return {
    DB: db,
    SECRETS_KEK: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
  } as unknown as Env;
}

test('emails, phones and CAPTCHAs are refused a secure card; logins and codes still get one', async () => {
  const env = makeEnv(createFakeD1().db);
  const ask = (title: string, fields: unknown) => createInputRequest(env, 'u-1', { title, fields });

  await assert.rejects(
    ask('Email and phone', [
      { name: 'email', label: 'Email', kind: 'email' },
      { name: 'phone', label: 'Phone', kind: 'text' },
    ]),
    /normal chat message/,
  );
  await assert.rejects(ask('Type the CAPTCHA letters', [{ name: 'letters', label: 'Letters', kind: 'secret' }]), /Read it yourself/);
  await assert.rejects(
    ask('Account sign-in', [
      { name: 'password', label: 'Password', kind: 'secret', description: 'GitHub or Google password' },
    ]),
    /two services in one secret input/,
  );

  const login = await ask('Google sign-in', [
    { name: 'email', label: 'Email', kind: 'email' },
    { name: 'password', label: 'Password', kind: 'secret' },
  ]);
  assert.equal(canSaveInputToVault(login.fields), true);
  const code = await ask('Bank code', [{ name: 'code', label: 'Code', kind: 'otp' }]);
  assert.equal(canSaveInputToVault(code.fields), false);
});

test('a finished task settles its payment card from the outcome, and never guesses', async () => {
  for (const [line, status, unconfirmed] of [
    ['PAYMENT: paid\n', 'paid', false],
    ['PAYMENT: failed\n', 'failed', false],
    ['PAYMENT: unknown\n', 'approved', true],
    ['', 'approved', true],
  ] as const) {
    const { db, raw } = createFakeD1();
    const env = { ...makeEnv(db), GEMINI_API_KEY: 'test-key' } as Env;
    await createVaultItem(env, 'u-1', { title: 'Revolut', kind: 'card', values: { number: '4111111111113539', expiry: '11/28', cvc: '991' } });
    const req = await createPaymentApprovalRequest(env, 'u-1', { merchant: 'SEGIAGUA', amount: '$134.00 MXN', taskId: 't-1' });
    await answerInputRequest(env, 'u-1', req.id, { approvePayment: true, cardName: 'revolut' });

    const out = await reportTaskCompletionToChat({
      env,
      userId: 'u-1',
      taskId: 't-1',
      status: 'completed',
      previousStatus: 'running',
      description: 'Pay the water bill',
      result: 'Outcome of the payment.',
      fetchImpl: async () => Response.json({ candidates: [{ content: { parts: [{ text: `${line}that is the news.` }] } }] }),
    });
    assert.equal(out.mode, 'gemini');
    const after = await getInputRequest(env, 'u-1', req.id);
    assert.equal(after?.payment?.paymentStatus, status);
    assert.equal(isPaymentUnconfirmed(after?.payment), unconfirmed);
    const { text } = raw.prepare("select text from chat_messages where role = 'assistant'").get() as { text: string };
    assert.equal(text, 'that is the news.');
  }
});

test('an approved payment card keeps its invoice and says what happened to the charge', () => {
  const payment = {
    merchant: 'Cinemex',
    amount: '$363 MXN',
    description: 'Sala 3',
    items: [{ label: 'Seats', value: 'F5, F6' }],
    approvedCardTitle: 'Amex Gold',
    approvedCardLast4: '4242',
  };
  const paid = describePaymentCard('provided', { ...payment, paymentStatus: 'paid' });
  assert.equal(paid.showInvoice, true);
  assert.deepEqual(paid.rows, describePaymentCard('pending', payment).rows);
  assert.deepEqual(paid.status, { label: 'Paid $363 MXN', tone: 'ok' });
  assert.equal(paid.chargedCard, 'Amex Gold 4242');

  const unknown = describePaymentCard('provided', { ...payment, items: [], paymentStatus: 'approved', unconfirmed: true });
  assert.equal(unknown.status?.label, 'Unconfirmed');
  assert.deepEqual(unknown.rows, [{ label: 'Total', value: '$363 MXN' }]);
  assert.equal(describePaymentCard('dismissed', payment).showInvoice, false);
});

test('parsePaymentOutcome only accepts a clear answer', () => {
  assert.equal(parsePaymentOutcome('SEND: none\nPAYMENT: paid\nhi').outcome, 'paid');
  assert.equal(parsePaymentOutcome('PAYMENT: probably paid').outcome, 'unknown');
});
