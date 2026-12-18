import { spawn } from 'node:child_process';
import { redactSecrets } from './redact.js';

/**
 * The local `agy` subprocess, the provider that needs no cloud account.
 *
 * `agy -p "<task>"`, no shell, output capped so a chatty worker cannot flood
 * the voice loop.
 */

const MAX_OUTPUT_CHARS = 8000;

export interface LocalAgyOptions {
  bin: string;
  task: string;
  cwd: string;
  timeoutMs: number;
  /** Extra variables for the child, on top of this process's environment. */
  env?: Record<string, string>;
}

export interface LocalAgyRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
  spawnError?: string;
}

export function runLocalAgy(options: LocalAgyOptions): Promise<LocalAgyRun> {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const child = spawn(options.bin, ['-p', options.task], {
      cwd: options.cwd,
      shell: false,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const append = (current: string, chunk: Buffer): string => {
      if (current.length >= MAX_OUTPUT_CHARS) {
        truncated = true;
        return current;
      }
      return current + chunk.toString('utf8');
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, options.timeoutMs);
    timer.unref();

    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const secrets = Object.values(options.env ?? {});
      resolvePromise({
        exitCode,
        stdout: redactSecrets(stdout.slice(0, MAX_OUTPUT_CHARS), secrets),
        stderr: redactSecrets(stderr.slice(0, MAX_OUTPUT_CHARS), secrets),
        durationMs: Date.now() - startedAt,
        timedOut,
        truncated,
        ...(spawnError !== undefined ? { spawnError } : {}),
      });
    };

    child.on('error', (error) => finish(null, error.message));
    child.on('close', (code) => finish(code));
  });
}
