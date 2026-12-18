/**
 * Worker bindings.
 *
 * GEMINI_API_KEY arrives as a secret binding and never leaves this Worker:
 * the client only ever receives a short-lived token.
 */
export interface Env {
  /** Secret. Set with `wrangler secret put GEMINI_API_KEY`. */
  GEMINI_API_KEY?: string;
  GRANOLA_LIVE_MODEL?: string;
  GRANOLA_TOKEN_TTL_SECONDS?: string;
  GRANOLA_SESSION_IDLE_TIMEOUT_SECONDS?: string;
  GRANOLA_EMBEDDING_DIMENSIONS?: string;
  GRANOLA_CONFIRMATION_TTL_SECONDS?: string;
  GRANOLA_ALLOWED_ORIGIN?: string;
  /** Secret. Set with `wrangler secret put BETTER_AUTH_SECRET`. */
  BETTER_AUTH_SECRET?: string;
  /** Public URL of this Worker, used by Better Auth for cookies and links. */
  BETTER_AUTH_URL?: string;
  DB: D1Database;
  /** The task job queue. Optional so the Worker still runs without it. */
  TASK_JOBS?: Queue<TaskQueueMessageRef>;
  /** Where the consumer forwards a job: the backend that owns the Boat template. */
  TASK_WORKER_URL?: string;
  TASK_WORKER_TOKEN?: string;
  CONFIRMATIONS: DurableObjectNamespace;
}

/** Structural type, so this file does not import the queue module. */
export interface TaskQueueMessageRef {
  kind: 'task';
  job: {
    jobId: string;
    callId: string;
    sessionId: string;
    taskId: string;
    description: string;
    timeoutSeconds?: number;
    urgency: 'routine' | 'urgent' | 'context_only';
  };
}

export function intVar(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}
