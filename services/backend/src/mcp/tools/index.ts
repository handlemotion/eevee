import type { MachineRunner } from '@granola/shared';
import type { TaskQueue } from '../../jobs/task-queue.js';
import type { ToolRegistration } from '../router.js';
import { createDelegateTaskTool } from './delegate-task.js';
import { createListTasksTool } from './list-tasks.js';
import { createSendEmailTool } from './email.js';
import { createMemoryTools } from './memory.js';
import { createFindPlacesTool } from './places.js';
import { createOrderTools, type PaymentAdapter } from './checkout.js';

/**
 * The full tool surface exposed to the voice loop and to MCP hosts.
 *
 * NON_BLOCKING: save_memory, search_memory, find_places, prepare_order, delegate_task
 * BLOCKING:     place_order, send_email
 */
export function createToolRegistrations(options: {
  tasks: MachineRunner;
  queue: TaskQueue;
  payment?: PaymentAdapter;
}): ToolRegistration[] {
  return [
    ...createMemoryTools(),
    createFindPlacesTool(),
    createDelegateTaskTool(options.queue, options.tasks),
    createListTasksTool(options.tasks),
    ...createOrderTools(options.payment),
    createSendEmailTool(),
  ];
}
