/**
 * Serialized BLOCKING confirmation gate & idempotency Durable Object (SQLite-backed).
 * Ported from services/edge/src/safety/confirmation-object.ts.
 */

import { DurableObject } from 'cloudflare:workers';
import type { ConfirmationDecision, ConfirmationRequest, ConfirmationStatus, NewConfirmationRequest } from '@granola/shared';
import { intVar, type Env } from '../env.js';

type StoredConfirmation = ConfirmationRequest & {
  status: ConfirmationStatus | 'approved';
};

interface IdempotencyRecord {
  key: string;
  toolName: string;
  status: 'in_flight' | 'completed' | 'failed';
  result?: unknown;
  updatedAt: string;
}

export class ConfirmationStoreObject extends DurableObject<Env> {
  private chain: Promise<unknown> = Promise.resolve();

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }

  async fetch(request: Request): Promise<Response> {
    const op = (await request.json()) as
      | { op: 'prompt'; input: NewConfirmationRequest }
      | { op: 'listPending' }
      | { op: 'get'; id: string }
      | { op: 'decide'; decision: ConfirmationDecision }
      | { op: 'consume'; id: string }
      | { op: 'fail'; id: string; reason: string }
      | { op: 'idemClaim'; key: string; toolName: string }
      | { op: 'idemComplete'; key: string; result: unknown };

    return this.serialize(async () => {
      switch (op.op) {
        case 'prompt': {
          const ttlSeconds = intVar(this.env.CONFIRMATION_TTL_SECONDS, 120);
          const now = Date.now();
          const record: StoredConfirmation = {
            id: crypto.randomUUID(),
            toolName: op.input.toolName,
            actionKind: op.input.actionKind ?? 'other',
            summary: op.input.summary,
            details: op.input.details ?? op.input.summary,
            idempotencyKey: op.input.idempotencyKey,
            ...(op.input.amount ? { amount: op.input.amount } : {}),
            ...(op.input.target ? { target: op.input.target } : {}),
            createdAt: new Date(now).toISOString(),
            expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
            status: 'pending',
          };
          await this.ctx.storage.put(`conf:${record.id}`, record);
          return Response.json(record, { status: 201 });
        }

        case 'listPending': {
          const entries = await this.ctx.storage.list<StoredConfirmation>({ prefix: 'conf:' });
          const now = Date.now();
          const pending: StoredConfirmation[] = [];
          for (const [, record] of entries) {
            if (record.status === 'pending' && Date.parse(record.expiresAt) > now) {
              pending.push(record);
            }
          }
          return Response.json({ confirmations: pending });
        }

        case 'get': {
          const record = await this.ctx.storage.get<StoredConfirmation>(`conf:${op.id}`);
          if (!record) return Response.json({ error: 'not_found' }, { status: 404 });
          return Response.json(record);
        }

        case 'decide': {
          const record = await this.ctx.storage.get<StoredConfirmation>(`conf:${op.decision.confirmationId}`);
          if (!record) return Response.json({ error: 'not_found' }, { status: 404 });
          if (record.status !== 'pending') {
            return Response.json({ error: 'already_decided', status: record.status }, { status: 409 });
          }
          if (Date.parse(record.expiresAt) <= Date.now()) {
            record.status = 'expired';
            await this.ctx.storage.put(`conf:${record.id}`, record);
            return Response.json({ error: 'expired' }, { status: 410 });
          }
          const updated: StoredConfirmation = {
            ...record,
            status: op.decision.status,
          };
          await this.ctx.storage.put(`conf:${record.id}`, updated);
          return Response.json(updated);
        }

        case 'consume': {
          const record = await this.ctx.storage.get<StoredConfirmation>(`conf:${op.id}`);
          if (!record) return Response.json({ error: 'not_found' }, { status: 404 });
          if (record.status !== 'approved') {
            return Response.json({ error: 'not_approved', status: record.status }, { status: 409 });
          }
          record.status = 'consumed';
          await this.ctx.storage.put(`conf:${record.id}`, record);
          return Response.json(record);
        }

        case 'fail': {
          const record = await this.ctx.storage.get<StoredConfirmation>(`conf:${op.id}`);
          if (!record) return Response.json({ error: 'not_found' }, { status: 404 });
          record.status = 'failed';
          await this.ctx.storage.put(`conf:${record.id}`, record);
          return Response.json(record);
        }

        case 'idemClaim': {
          const existing = await this.ctx.storage.get<IdempotencyRecord>(`idem:${op.key}`);
          if (existing?.status === 'completed') {
            return Response.json({ outcome: 'replay', result: existing.result });
          }
          if (existing?.status === 'in_flight') {
            return Response.json({ outcome: 'in_flight' }, { status: 409 });
          }
          const rec: IdempotencyRecord = {
            key: op.key,
            toolName: op.toolName,
            status: 'in_flight',
            updatedAt: new Date().toISOString(),
          };
          await this.ctx.storage.put(`idem:${op.key}`, rec);
          return Response.json({ outcome: 'claimed' });
        }

        case 'idemComplete': {
          const existing = await this.ctx.storage.get<IdempotencyRecord>(`idem:${op.key}`);
          const rec: IdempotencyRecord = {
            key: op.key,
            toolName: existing?.toolName ?? 'unknown',
            status: 'completed',
            result: op.result,
            updatedAt: new Date().toISOString(),
          };
          await this.ctx.storage.put(`idem:${op.key}`, rec);
          return Response.json(rec);
        }
      }
    });
  }
}
