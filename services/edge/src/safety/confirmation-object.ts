import type { ConfirmationDecision, NewConfirmationRequest } from '@granola/shared';
import { intVar, type Env } from '../env.js';
import { ConfirmationState, GateError, type StorageLike } from './confirmation-state.js';

/**
 * ConfirmationStoreObject: the Durable Object behind the cloud gate.
 *
 * One named instance (`global`) holds every pending confirmation and every
 * idempotency record. A Durable Object runs single-threaded per instance, and
 * ConfirmationState adds its own promise chain on top, so two approvals that
 * arrive at the same moment are applied one after the other and the second is
 * refused. The local file-backed gate in services/backend stays as the
 * fallback when there is no Worker.
 */

export type GateOp =
  | { op: 'prompt'; input: NewConfirmationRequest }
  | { op: 'get'; id: string }
  | { op: 'decide'; decision: ConfirmationDecision }
  | { op: 'consume'; id: string }
  | { op: 'fail'; id: string; reason: string }
  | { op: 'listPending' }
  | { op: 'prune' }
  | { op: 'idemClaim'; key: string; toolName: string }
  | { op: 'idemComplete'; key: string; result: unknown }
  | { op: 'idemFail'; key: string; reason: string }
  | { op: 'idemGet'; key: string };

export class ConfirmationStoreObject {
  private state: ConfirmationState | undefined;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {}

  private store(): ConfirmationState {
    if (this.state === undefined) {
      this.state = new ConfirmationState(
        storageOf(this.ctx.storage),
        intVar(this.env.GRANOLA_CONFIRMATION_TTL_SECONDS, 120),
      );
    }
    return this.state;
  }

  async fetch(request: Request): Promise<Response> {
    let op: GateOp;
    try {
      op = (await request.json()) as GateOp;
    } catch {
      return json({ error: 'invalid_json' }, 400);
    }

    const state = this.store();
    try {
      switch (op.op) {
        case 'prompt':
          return json({ prompt: await state.prompt(op.input) });
        case 'get':
          return json({ record: (await state.get(op.id)) ?? null });
        case 'decide':
          return json({ record: await state.decide(op.decision) });
        case 'consume':
          return json({ consumed: await state.consume(op.id) });
        case 'fail':
          return json({ failed: await state.fail(op.id, op.reason) });
        case 'listPending':
          return json({ records: await state.listPending() });
        case 'prune':
          return json({ removed: await state.prune() });
        case 'idemClaim':
          return json({ claim: await state.claim(op.key, op.toolName) });
        case 'idemComplete':
          await state.complete(op.key, op.result);
          return json({ ok: true });
        case 'idemFail':
          await state.failRecord(op.key, op.reason);
          return json({ ok: true });
        case 'idemGet':
          return json({ record: (await state.getRecord(op.key)) ?? null });
        default:
          return json({ error: 'unknown_op' }, 400);
      }
    } catch (error) {
      if (error instanceof GateError) {
        return json({ error: error.code, message: error.message }, error.code === 'not_found' ? 404 : 409);
      }
      return json({ error: 'gate_failure', message: error instanceof Error ? error.message : String(error) }, 500);
    }
  }
}

function storageOf(storage: DurableObjectStorage): StorageLike {
  return {
    get: <T>(key: string) => storage.get<T>(key),
    put: async <T>(key: string, value: T) => {
      await storage.put(key, value);
    },
    delete: (key: string) => storage.delete(key),
    list: async <T>(options?: { prefix?: string }) => storage.list<T>(options ?? {}),
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
