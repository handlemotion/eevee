#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { loadVpsWorkerConfig } from './config.js';
import { VpsCloudWorker } from './worker.js';

/**
 * Gracefully signals Chrome on Linux before Fly scale-to-zero shutdown so open tabs,
 * cookies, and session state flush cleanly to `/data/chrome-config` without crash popups.
 */
function flushChromeAndExit(code = 0): void {
  if (process.platform === 'linux') {
    execFile('pkill', ['-TERM', '-x', 'chrome'], { timeout: 1_000 }, () => {
      setTimeout(() => process.exit(code), 1_200).unref();
    });
    return;
  }
  process.exit(code);
}

async function main(): Promise<void> {
  const config = loadVpsWorkerConfig();
  const worker = new VpsCloudWorker({
    config,
    onIdleShutdown: () => flushChromeAndExit(0),
  });

  const shutdown = (signal: string) => {
    console.log(`[eevee-vps-worker] Received ${signal}, shutting down...`);
    worker.stop();
    flushChromeAndExit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await worker.start();
}

main().catch((err) => {
  console.error('[eevee-vps-worker] Fatal error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
