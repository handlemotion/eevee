import type { Env } from '../env.js';

/**
 * The Cloudflare Queue that drives task lifecycle, the way dorks drives
 * RUNTIME_JOBS.
 *
 * One job per batch (max_batch_size 1 in wrangler.toml), so a task's sandbox is
 * created, run and stopped without a second task sharing its lifetime. The
 * Worker does not run agy itself: it hands the job to the backend, which owns
 * the Boat template and the caps, and the result comes back through the same
 * WHEN_IDLE path the local queue uses.
 *
 * Not deployed: this repo creates no Cloudflare resources. `wrangler queues
 * create granola-task-jobs` then `wrangler deploy` wires it.
 */

export interface TaskJobMessage {
  jobId: string;
  callId: string;
  sessionId: string;
  taskId: string;
  description: string;
  timeoutSeconds?: number;
  urgency: 'routine' | 'urgent' | 'context_only';
}

export interface TaskQueueMessage {
  kind: 'task';
  job: TaskJobMessage;
}

/** Produces one job. Called from the Worker, after the session check. */
export async function enqueueTaskJob(env: Env, job: TaskJobMessage): Promise<void> {
  if (env.TASK_JOBS === undefined) {
    throw new Error('TASK_JOBS is not bound. Create the queue and add the binding to wrangler.toml.');
  }
  await env.TASK_JOBS.send({ kind: 'task', job } satisfies TaskQueueMessage);
}

/**
 * Consumes a batch. One job per batch by configuration; a larger batch is
 * processed one at a time anyway, so the invariant holds even if the setting is
 * changed by accident.
 */
export async function consumeTaskBatch(batch: MessageBatch<TaskQueueMessage>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    try {
      await forwardToBackend(env, message.body);
      message.ack();
    } catch (error) {
      // Retry through the queue's own backoff rather than swallowing it.
      message.retry({ delaySeconds: 30 });
      console.error('task job failed', {
        jobId: message.body.job?.jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

async function forwardToBackend(env: Env, message: TaskQueueMessage): Promise<void> {
  if (env.TASK_WORKER_URL === undefined || env.TASK_WORKER_TOKEN === undefined) {
    throw new Error('TASK_WORKER_URL and TASK_WORKER_TOKEN are required to run queued task jobs.');
  }
  const response = await fetch(`${env.TASK_WORKER_URL.replace(/\/+$/, '')}/v1/tasks/jobs`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${env.TASK_WORKER_TOKEN}`,
    },
    body: JSON.stringify(message),
  });
  if (!response.ok) {
    throw new Error(`backend answered ${response.status}`);
  }
}
