#!/usr/bin/env node
import { loadVpsWorkerConfig } from './config.js';
import { VpsCloudWorker } from './worker.js';

async function main(): Promise<void> {
  const config = loadVpsWorkerConfig();
  const worker = new VpsCloudWorker({
    config,
    onIdleShutdown: () => process.exit(0),
  });

  const shutdown = (signal: string) => {
    console.log(`[eevee-vps-worker] Received ${signal}, shutting down...`);
    worker.stop();
    setTimeout(() => process.exit(0), 2_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await worker.start();
}

main().catch((err) => {
  console.error('[eevee-vps-worker] Fatal error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
