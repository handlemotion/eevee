import { randomUUID } from 'node:crypto';
import type { DeferredToolResult, SessionInputMode } from '@granola/shared';

/**
 * Live session registry.
 *
 * The desktop registers a session, gets its silent context seed, and polls for
 * deferred results. A polling drain keeps the scaffold transport-agnostic:
 * swap it for SSE or a WebSocket when the client grows.
 */

export interface SessionRecord {
  id: string;
  createdAt: string;
  inputMode: SessionInputMode;
  context: string;
  results: DeferredToolResult[];
  closedAt?: string;
}

export class SessionHub {
  private readonly sessions = new Map<string, SessionRecord>();

  register(input: { sessionId?: string; inputMode?: SessionInputMode; context?: string }): SessionRecord {
    const id = input.sessionId ?? `sess_${randomUUID()}`;
    const record: SessionRecord = {
      id,
      createdAt: new Date().toISOString(),
      inputMode: input.inputMode ?? 'silent',
      context: input.context ?? '',
      results: [],
    };
    this.sessions.set(id, record);
    return record;
  }

  get(id: string): SessionRecord | undefined {
    return this.sessions.get(id);
  }

  deliver(sessionId: string, result: DeferredToolResult): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined || session.closedAt !== undefined) return;
    session.results.push(result);
  }

  /** Returns and clears the queued results for a session. */
  drain(sessionId: string): DeferredToolResult[] {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return [];
    const pending = session.results;
    session.results = [];
    return pending;
  }

  close(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return false;
    session.closedAt = new Date().toISOString();
    this.sessions.delete(sessionId);
    return true;
  }

  get size(): number {
    return this.sessions.size;
  }
}
