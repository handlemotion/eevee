import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { formatRecentCompletedTasksContext } from '../src/chat/turn-context.js';
import type { Env } from '../src/env.js';
import {
  answerInputRequest,
  createPaymentApprovalRequest,
  deleteTaskInputValues,
  openSecureInputsForTask,
} from '../src/inputs/store.js';
import { buildCloudTaskPrompt } from '../src/tasks/cloud-worker.js';
import { reportTaskCompletionToChat } from '../src/tasks/completion-reply.js';
import {
  createVaultItem,
  listVaultCardSummaries,
  listVaultMetadataForTask,
  openNonCardVaultSecretsForTask,
  updateVaultItem,
} from '../src/vault/store.js';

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

test('zero-exposure Vault: cards are locked by default, non-card items resolve blindly, and metadata never leaks raw values', async () => {
  const { db } = createFakeD1();
  const env = makeEnv(db);
  const userId = 'u-pay-1';

  await createVaultItem(env, userId, {
    title: 'Amex Gold',
    kind: 'card',
    values: {
      holder: 'Rodrigo Test',
      number: '3782 822463 10005',
      expiry: '08/29',
      cvc: '8431',
    },
  });
  await createVaultItem(env, userId, {
    title: 'Cinemex Login',
    kind: 'login',
    url: 'https://cinemex.com',
    values: {
      username: 'rodrigo@example.com',
      password: 'super-secret-password-99',
    },
  });

  // 1. Metadata passed to task worker NEVER includes raw card number, CVC, or password.
  const meta = await listVaultMetadataForTask(env, userId);
  // Item ids are random UUIDs, which can contain "3782" or "8431" by chance.
  for (const m of meta) assert.match(m.id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  const serializedMeta = JSON.stringify(meta.map(({ id: _id, ...rest }) => rest));
  assert.equal(serializedMeta.includes('3782'), false);
  assert.equal(serializedMeta.includes('8431'), false);
  assert.equal(serializedMeta.includes('super-secret-password-99'), false);
  const cardMeta = meta.find((m) => m.kind === 'card');
  assert.ok(cardMeta);
  assert.equal(cardMeta.last4, '0005');

  // 2. Non-card Vault secrets are served blindly to the hook; card refs stay in lockedCardRefs.
  const { values, lockedCardRefs } = await openNonCardVaultSecretsForTask(env, userId);
  assert.equal(values.get('cinemex_login_username'), 'rodrigo@example.com');
  assert.equal(values.get('cinemex_login_password'), 'super-secret-password-99');
  assert.equal(values.has('amex_gold_number'), false);
  assert.equal(values.has('amex_gold_cvc'), false);
  assert.ok(lockedCardRefs.includes('amex_gold_number'));
  assert.ok(lockedCardRefs.includes('amex_gold_cvc'));

  // 3. Card summary returns safe last4 only.
  const cards = await listVaultCardSummaries(env, userId);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.name, 'amex_gold');
  assert.equal(cards[0]?.last4, '0005');
});

test('Hark-style Payment Approval unlocks saved Vault card strictly for that task and wipes it on completion', async () => {
  const { db } = createFakeD1();
  const env = makeEnv(db);
  const userId = 'u-pay-2';
  const taskId = 'task-cinemex-1';

  await createVaultItem(env, userId, {
    title: 'Amex Gold',
    kind: 'card',
    values: {
      holder: 'Rodrigo Test',
      number: '4111 1111 1111 4242',
      expiry: '12/28',
      cvc: '999',
    },
  });

  const req = await createPaymentApprovalRequest(env, userId, {
    merchant: 'Cinemex Manacar',
    amount: '$363 MXN',
    description: '3 adult tickets, 9:45 PM Sala 3 (F5, F6, F7)',
    cardName: 'amex_gold',
    taskId,
  });

  assert.equal(req.status, 'pending');
  assert.equal(req.fields.length, 0);
  assert.equal(req.payment?.merchant, 'Cinemex Manacar');
  assert.equal(req.payment?.amount, '$363 MXN');
  assert.equal(req.payment?.availableCards?.[0]?.last4, '4242');

  // Before approval: task has ZERO card values.
  const before = await openSecureInputsForTask(env, userId, taskId);
  assert.equal(before.size, 0);

  // User clicks Approve & pay.
  const approved = await answerInputRequest(env, userId, req.id, {
    approvePayment: true,
    cardName: 'amex_gold',
  });
  assert.equal(approved.status, 'provided');
  assert.equal(approved.approvedCard?.name, 'amex_gold');
  assert.equal(approved.approvedCard?.last4, '4242');
  assert.equal(approved.request.payment?.approvedCardLast4, '4242');

  // After approval: task-scoped hook endpoint sees both card-specific and generic aliases.
  const unlocked = await openSecureInputsForTask(env, userId, taskId);
  assert.equal(unlocked.get('amex_gold_number'), '4111 1111 1111 4242');
  assert.equal(unlocked.get('payment_card_number'), '4111 1111 1111 4242');
  assert.equal(unlocked.get('payment_card_cvc'), '999');

  // Another task MUST NOT see this task's approved card!
  const otherTaskValues = await openSecureInputsForTask(env, userId, 'task-other-999');
  assert.equal(otherTaskValues.has('payment_card_number'), false);

  // On task completion: task-scoped card values are wiped immediately.
  await deleteTaskInputValues(env, userId, taskId);
  const afterWipe = await openSecureInputsForTask(env, userId, taskId);
  assert.equal(afterWipe.size, 0);
});

test('Payment Approval falls back to sealed card input fields when Vault has no saved cards', async () => {
  const { db } = createFakeD1();
  const env = makeEnv(db);
  const req = await createPaymentApprovalRequest(env, 'u-no-card', {
    merchant: 'Cinemex Manacar',
    amount: '$363 MXN',
    taskId: 'task-nocard',
  });

  assert.equal(req.payment?.availableCards?.length, 0);
  assert.deepEqual(
    req.fields.map((f) => f.name),
    ['payment_card_holder', 'payment_card_number', 'payment_card_expiry', 'payment_card_cvc'],
  );
});

test('Task re-wake: recent completed tasks expose id for resume_task, continuation prompt preserves browser, and re-woken completion posts fresh reply', async () => {
  const ctx = formatRecentCompletedTasksContext([
    {
      id: 'task-cinemex-42',
      title: 'Check Cinemex Manacar 10pm seats',
      description: 'Check 10pm Dune tickets at Cinemex Manacar',
      status: 'completed',
      result: '9:45 PM Sala 3 has 69/71 seats free. Best 3: F5, F6, F7 ($363 MXN).',
      error: null,
      finishedAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
    },
  ]);
  assert.match(ctx, /id=task-cinemex-42/);
  assert.match(ctx, /resume_task/);

  const continuationPrompt = buildCloudTaskPrompt({
    description: 'Check 10pm Dune tickets at Cinemex Manacar',
    vaultItems: [
      {
        id: 'card-1',
        name: 'amex_gold',
        title: 'Amex Gold',
        kind: 'card',
        url: null,
        fields: ['holder', 'number', 'expiry', 'cvc'],
        refs: ['amex_gold_holder', 'amex_gold_number', 'amex_gold_expiry', 'amex_gold_cvc'],
        last4: '4242',
      },
    ],
    resume: {
      wasPaused: false,
      userMessage: 'User says yes, buy F5, F6, F7.',
    },
  });
  assert.match(continuationPrompt, /Continuing this task on Eevee's Machine/);
  assert.match(continuationPrompt, /eevee-pay request/);
  assert.match(continuationPrompt, /Leave Chrome open/);

  // Verify re-woken completion (resumeCount: 1) posts a distinct message ID rather than colliding with run 0.
  const { db } = createFakeD1();
  const env = makeEnv(db);
  const postedIds: string[] = [];
  const fakePost = (async (_e, _u, _t, opts) => {
    if (opts?.id) postedIds.push(opts.id);
    return { id: opts?.id ?? 'x', at: Date.now() };
  }) as typeof import('../src/tasks/notify.js').postEeveeChatMessage;

  await reportTaskCompletionToChat({
    env,
    userId: 'u-1',
    taskId: 'task-cinemex-42',
    status: 'completed',
    previousStatus: 'running',
    description: 'Check seats',
    result: 'Found 9:45 pm seats F5-F7.',
    resumeCount: 0,
    postMessageImpl: fakePost,
  });
  await reportTaskCompletionToChat({
    env,
    userId: 'u-1',
    taskId: 'task-cinemex-42',
    status: 'completed',
    previousStatus: 'running',
    description: 'Check seats',
    result: 'Booked 3 tickets (F5, F6, F7).',
    resumeCount: 1,
    postMessageImpl: fakePost,
  });

  assert.deepEqual(postedIds, ['task-complete:task-cinemex-42', 'task-complete:task-cinemex-42:r1']);
});

test('a Vault item sealed with a retired key is kept from tasks until it is saved again', async () => {
  const { db } = createFakeD1();
  const env = makeEnv(db);
  const item = await createVaultItem({ ...env, SECRETS_KEK: btoa('r'.repeat(32)) }, 'u-1', {
    title: 'Cinemex Login',
    kind: 'login',
    values: { username: 'a@example.com', password: 'old' },
  });
  assert.deepEqual(await listVaultMetadataForTask(env, 'u-1'), []);

  await assert.rejects(updateVaultItem(env, 'u-1', item.id, { values: { password: 'new' } }), /is required/);
  await updateVaultItem(env, 'u-1', item.id, { values: { username: 'a@example.com', password: 'new' } });
  assert.equal((await listVaultMetadataForTask(env, 'u-1')).length, 1);
  assert.equal((await openNonCardVaultSecretsForTask(env, 'u-1')).values.get('cinemex_login_password'), 'new');
});
