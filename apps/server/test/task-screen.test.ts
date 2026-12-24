import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Env } from '../src/env.js';
import { mintScreenTicket, mintTaskRuntimeToken, verifyScreenTicket } from '../src/tasks/runtime-auth.js';

const env = { SECRETS_KEK: 'test-secret' } as Env;

test('a screen ticket opens its own task for one minute', async () => {
  const ticket = (await mintScreenTicket(env, 'user-1', 'task-1', 1_000))!;
  assert.deepEqual(await verifyScreenTicket(env, ticket, 60_000), { userId: 'user-1', taskId: 'task-1' });
  assert.equal(await verifyScreenTicket(env, ticket, 61_000), null);
});

test('a screen ticket cannot be changed, extended or replaced by another token', async () => {
  const ticket = (await mintScreenTicket(env, 'user-1', 'task-1', 1_000))!;
  assert.equal(await verifyScreenTicket(env, ticket.replace('task-1', 'task-2'), 2_000), null);
  assert.equal(await verifyScreenTicket(env, ticket.replace('61000', '99000'), 2_000), null);
  assert.equal(await verifyScreenTicket({ SECRETS_KEK: 'other' } as Env, ticket, 2_000), null);
  assert.equal(await verifyScreenTicket(env, (await mintTaskRuntimeToken(env, 'user-1', 'task-1'))!, 2_000), null);
  assert.equal(await verifyScreenTicket(env, '', 2_000), null);
});
