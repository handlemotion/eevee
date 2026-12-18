import type { MachineRunner } from '@granola/shared';
import type { ToolOutcome, ToolRegistration } from '../router.js';

/**
 * list_tasks: the task registry, readable mid-conversation.
 *
 * The point is that the assistant can answer "what is going on?" without
 * guessing, and can say "two are going, adding a third" before it delegates.
 * Read-only, so it never blocks the voice loop.
 */
export function createListTasksTool(runner: MachineRunner): ToolRegistration {
  return {
    definition: {
      name: 'list_tasks',
      description:
        'List the delegated tasks that are running, and the ones that just finished. Read-only. Use it to ' +
        'tell the user what is in flight before starting more work.',
      effect: 'NON_BLOCKING',
      inputSchema: {
        type: 'object',
        properties: {
          includeFinished: {
            type: 'boolean',
            description: 'Also list tasks that already finished or answered busy.',
          },
          limit: { type: 'integer', minimum: 1, maximum: 20 },
        },
        additionalProperties: false,
      },
    },
    execute: async (invocation): Promise<ToolOutcome> => {
      const raw = (invocation.input ?? {}) as Record<string, unknown>;
      const limit = typeof raw.limit === 'number' ? raw.limit : 10;
      const registry = runner.registry;

      if (registry === undefined) {
        return { output: { running: [], recent: [], note: 'This runner keeps no task registry.' } };
      }

      const running = registry.running(invocation.sessionId);
      const recent =
        raw.includeFinished === true
          ? registry
              .list(invocation.sessionId)
              .filter((entry) => entry.state !== 'busy')
              .slice(0, limit)
          : [];

      return {
        output: {
          running: running.map((entry) => ({
            taskId: entry.taskId,
            description: entry.description.slice(0, 200),
            state: entry.state,
            provider: entry.provider,
            machineId: entry.machineId,
            startedAt: entry.startedAt,
          })),
          recent: recent.map((entry) => ({
            taskId: entry.taskId,
            description: entry.description.slice(0, 200),
            state: entry.state,
            exitCode: entry.exitCode,
            finishedAt: entry.finishedAt,
            machineId: entry.machineId,
          })),
        },
      };
    },
  };
}
