import type { MachineRunner } from '@granola/shared';
import type { TaskQueue } from '../../jobs/task-queue.js';
import type { ToolOutcome, ToolRegistration } from '../router.js';

/**
 * delegate_task: heavy multi-step work runs off the voice loop.
 *
 * The task goes to the runner: one Boat sandbox per task when BOAT_API_KEY is
 * set, the local `agy` otherwise. The supervisor in front of the provider
 * answers busy or deduped immediately when the caps are reached, so the voice
 * loop never waits on a machine.
 *
 * Two rules from the terms (README 1.5), enforced here:
 *
 * 1. No OAuth or session token is ever read, copied, proxied or replayed. A
 *    task runs on a provider key passed through the environment, or on the
 *    sign-in of the machine it runs on, exactly as a human running agy would.
 * 2. The task runner is not a model proxy. It gets a discrete task description
 *    and returns a result. Passing a conversation through for turn-by-turn
 *    inference is rejected, because repurposing the harness as a raw model
 *    proxy for an external agent loop is the usage the terms prohibit.
 */

const MAX_TASK_LENGTH = 8000;
const PROXY_FIELDS = ['messages', 'conversation', 'turns', 'chat_history', 'transcript'] as const;

export interface DelegateTaskInput {
  task: string;
  urgency?: 'routine' | 'urgent';
  timeoutSeconds?: number;
}

export function createDelegateTaskTool(queue: TaskQueue, runner: MachineRunner): ToolRegistration {
  return {
    definition: {
      name: 'delegate_task',
      description:
        'Hand a discrete, self-contained task to a background run. Use for research, scripts, repo edits and ' +
        'other multi-step work that would otherwise stall the conversation. Describe the task as one instruction. ' +
        'Do not pass a conversation for turn-by-turn inference. It returns busy at once when too many tasks are ' +
        'already running, which is the answer to say out loud, not a reason to retry.',
      effect: 'NON_BLOCKING',
      longRunning: true,
      inputSchema: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description: 'One self-contained instruction for the worker.',
            maxLength: MAX_TASK_LENGTH,
          },
          urgency: {
            type: 'string',
            enum: ['routine', 'urgent'],
            description: 'Urgent failures come back with INTERRUPT scheduling.',
          },
          timeoutSeconds: {
            type: 'integer',
            minimum: 30,
            maximum: 3600,
            description: 'Hard timeout for the run.',
          },
        },
        required: ['task'],
        additionalProperties: false,
      },
    },
    execute: async (invocation, ctx): Promise<ToolOutcome> => {
      const raw = invocation.input;
      if (typeof raw === 'object' && raw !== null) {
        const proxyField = PROXY_FIELDS.find((field) => field in (raw as Record<string, unknown>));
        if (proxyField !== undefined) {
          return {
            error: {
              code: 'raw_proxy_not_allowed',
              message:
                `delegate_task takes a task description, not a "${proxyField}" payload. ` +
                'Granola does not wrap a model conversation around a task: repurposing the harness as a raw ' +
                'model proxy is prohibited by the Antigravity terms (README 1.5). Send one discrete instruction.',
            },
            urgency: 'urgent',
          };
        }
      }

      const input = parseInput(raw);
      if (typeof input === 'string') {
        return { error: { code: 'invalid_input', message: input } };
      }

      ctx.log.info('delegating task', {
        tool: 'delegate_task',
        taskChars: input.task.length,
        timeoutSeconds: input.timeoutSeconds,
      });

      // The job goes on the queue, which is what starts the machine. The call
      // returns as soon as the job is accepted: the result arrives on its own,
      // WHEN_IDLE, so nothing is spoken over the user and nothing is lost.
      const sessionId = invocation.sessionId ?? 'default';
      const queued = await queue.enqueue({
        jobId: invocation.callId,
        callId: invocation.callId,
        sessionId,
        task: {
          taskId: invocation.callId,
          description: input.task,
          sessionId,
          ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {}),
        },
        urgency: input.urgency ?? 'routine',
      });

      if (queued.status === 'busy') {
        const running = runner.registry?.running(invocation.sessionId) ?? [];
        return {
          output: {
            status: 'busy',
            jobId: queued.jobId,
            message: queued.message,
            limit: queued.limit,
            scheduling: queued.scheduling,
            running: {
              count: running.length,
              tasks: running.slice(0, 5).map((entry) => ({
                taskId: entry.taskId,
                description: entry.description.slice(0, 120),
                startedAt: entry.startedAt,
                machineId: entry.machineId,
              })),
            },
          },
        };
      }

      return {
        output: {
          status: 'queued',
          jobId: queued.jobId,
          scheduling: queued.scheduling,
          note: 'The task is running. Its result arrives when it finishes, at the next pause.',
        },
      };
    },
  };
}

function parseInput(raw: unknown): DelegateTaskInput | string {
  if (typeof raw !== 'object' || raw === null) return 'delegate_task needs an object with a task.';
  const input = raw as Record<string, unknown>;
  const task = input.task;
  if (typeof task !== 'string' || task.trim() === '') return 'delegate_task needs a non-empty task description.';
  if (task.length > MAX_TASK_LENGTH) {
    return `That task is ${task.length} characters; the limit is ${MAX_TASK_LENGTH}. Split it into smaller tasks.`;
  }
  const urgency = input.urgency;
  if (urgency !== undefined && urgency !== 'routine' && urgency !== 'urgent') {
    return 'urgency must be "routine" or "urgent".';
  }
  const timeoutSeconds = input.timeoutSeconds;
  if (timeoutSeconds !== undefined && typeof timeoutSeconds !== 'number') {
    return 'timeoutSeconds must be a number.';
  }
  return {
    task: task.trim(),
    ...(urgency !== undefined ? { urgency: urgency as 'routine' | 'urgent' } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds: timeoutSeconds as number } : {}),
  };
}
