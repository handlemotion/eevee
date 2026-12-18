import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHttpServer } from './http/server.js';
import { createLogger } from './log.js';
import { createToolRegistrations } from './mcp/tools/index.js';
import { ToolRouter } from './mcp/router.js';
import { createTaskRunner } from './delegation/index.js';
import { InProcessTaskQueue } from './jobs/task-queue.js';
import { createTemplateMaintenance } from './delegation/index.js';
import { createMemoryStore } from './memory/index.js';
import { ConfirmationGate } from './safety/confirmation-gate.js';
import { FileIdempotencyStore } from './safety/idempotency.js';
import { ResultScheduler } from './scheduling/scheduler.js';
import { SessionHub } from './live/sessions.js';
import { describeConfig, loadConfig } from './config.js';

/**
 * Granola backend.
 *
 * Owns the four layers duplex 1 cannot: memory and context seeding, the async
 * tool router, sub-agent delegation, and the safety gate for irreversible
 * actions.
 */
async function main(): Promise<void> {
  const log = createLogger('backend');
  const config = loadConfig();

  const stateDir = resolve(config.safety.stateDir);
  await mkdir(stateDir, { recursive: true });

  const { store: memory, warnings } = await createMemoryStore(config);
  for (const warning of warnings) log.warn(warning);

  const confirmations = new ConfirmationGate(stateDir, config.safety.confirmationTtlSeconds);
  const idempotency = new FileIdempotencyStore(stateDir);
  const sessions = new SessionHub();

  const scheduler = new ResultScheduler((result) => {
    sessions.deliver(result.sessionId, result);
  }, log);

  const tasks = createTaskRunner(config, log);
  // Task lifecycle is queue-driven: delegate_task enqueues, the queue starts the
  // machine, and the result goes out WHEN_IDLE through the scheduler.
  const queue = new InProcessTaskQueue(tasks, scheduler, log);
  // The only maintenance the task path needs: refresh the base sandbox's
  // automatic snapshot well before Boat's 14 day retention window closes.
  const templateMaintenance = createTemplateMaintenance(tasks, config, log);
  const router = new ToolRouter(log).registerAll(createToolRegistrations({ tasks, queue }));

  const server = createHttpServer({
    config,
    memory,
    router,
    confirmations,
    idempotency,
    scheduler,
    sessions,
    log,
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(config.port, config.host, () => resolveListen());
  });

  log.info('backend listening', {
    url: `http://${config.host}:${config.port}`,
    ...describeConfig(config),
    tools: router.list().map((tool) => tool.name),
  });

  const templateSweep = setInterval(
    () => {
      void templateMaintenance?.maybeRefresh();
    },
    6 * 60 * 60 * 1000,
  );

  const sweep = setInterval(() => {
    void confirmations.prune().catch((error: unknown) => {
      log.error('confirmation sweep failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }, 60_000);
  sweep.unref();

  const shutdown = async (signal: string): Promise<void> => {
    log.info('shutting down', { signal });
    clearInterval(sweep);
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await memory.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({
      level: 'error',
      scope: 'backend',
      message: 'failed to start',
      error: error instanceof Error ? error.message : String(error),
    })}\n`,
  );
  process.exit(1);
});
