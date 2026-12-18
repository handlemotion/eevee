/**
 * A thin client for the Boat HTTP API (https://boat.dev/api/v1).
 *
 * Only what a task runner needs, and no SDK dependency: create, inspect,
 * resume, stop, and run a command detached with a poll loop, which is how the
 * docs say to handle a command that outlives a request
 * (docs.boat.dev/long-running-tasks/background-commands.md).
 */

export const DEFAULT_BOAT_BASE_URL = 'https://boat.dev/api/v1';

/** States in which a sandbox can run a command (docs.boat.dev/api/v1.md). */
export const BOAT_READY_STATES = ['ready', 'idle', 'running'] as const;
/** The API calls a stopped sandbox `archived`; the CLI calls it `stopped`. */
export const BOAT_STOPPED_STATES = ['archiving', 'archived'] as const;

export interface BoatSandbox {
  id: string;
  state: string;
  archiveAfter?: string | null;
  url?: string | null;
  ip?: string | null;
}

export interface BoatCommandStatus {
  running: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  stdoutNextOffset: number;
  stderrNextOffset: number;
  more: boolean;
}

export interface BoatCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  commandId?: string;
}

export class BoatApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'BoatApiError';
  }
}

export interface BoatClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface CreateSandboxInput {
  ttlSeconds: number | null;
  type?: string;
  labels?: Record<string, string>;
  /**
   * Per-sandbox environment variables. This is how a provider key reaches the
   * agent: injected into the sandbox's environment, never written into the
   * command (docs.boat.dev/api/reference/sandboxes/create-sandbox.md).
   */
  env?: Record<string, string>;
  /** Derived from the task id, so a retry never creates a second billable sandbox. */
  idempotencyKey?: string;
}

export interface RunCommandOptions {
  timeoutMs: number;
  pollMs?: number;
}

export class BoatClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly options: BoatClientOptions) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BOAT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  private async request<T>(
    path: string,
    init: { method?: string; body?: unknown; idempotencyKey?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.options.apiKey}`,
      'content-type': 'application/json',
    };
    if (init.idempotencyKey !== undefined) headers['idempotency-key'] = init.idempotencyKey;

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });

    const text = await response.text();
    let payload: unknown = {};
    if (text.trim() !== '') {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { message: text.slice(0, 300) };
      }
    }

    if (!response.ok) {
      const body = payload as {
        code?: string;
        message?: string;
        error?: { code?: string; message?: string; details?: { retryable?: boolean } };
      };
      throw new BoatApiError(
        response.status,
        body.error?.code ?? body.code ?? `http_${response.status}`,
        body.error?.message ?? body.message ?? `Boat request failed (${response.status})`,
        body.error?.details?.retryable ?? false,
      );
    }

    return payload as T;
  }

  async createSandbox(input: CreateSandboxInput): Promise<BoatSandbox> {
    const payload = await this.request<{ sandbox?: BoatSandbox }>('/sandboxes', {
      method: 'POST',
      body: {
        ttlSeconds: input.ttlSeconds,
        ...(input.type !== undefined ? { type: input.type } : {}),
        ...(input.labels !== undefined ? { labels: input.labels } : {}),
        ...(input.env !== undefined && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
      },
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
    });
    if (payload.sandbox === undefined) throw new BoatApiError(502, 'no_sandbox', 'Create returned no sandbox');
    return payload.sandbox;
  }

  async getSandbox(sandboxId: string): Promise<BoatSandbox> {
    const payload = await this.request<{ sandbox?: BoatSandbox }>(`/sandboxes/${encodeURIComponent(sandboxId)}`);
    if (payload.sandbox === undefined) throw new BoatApiError(404, 'not_found', `No sandbox ${sandboxId}`);
    return payload.sandbox;
  }

  async listSandboxes(label?: string): Promise<BoatSandbox[]> {
    const query = label === undefined ? '' : `?label=${encodeURIComponent(label)}`;
    const payload = await this.request<{ sandboxes?: BoatSandbox[] }>(`/sandboxes${query}`);
    return payload.sandboxes ?? [];
  }

  async resumeSandbox(sandboxId: string, input: { ttlSeconds?: number | null; type?: string } = {}): Promise<BoatSandbox> {
    const payload = await this.request<{ sandbox?: BoatSandbox }>(
      `/sandboxes/${encodeURIComponent(sandboxId)}/resume`,
      {
        method: 'POST',
        body: {
          ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
          ...(input.type !== undefined ? { type: input.type } : {}),
        },
      },
    );
    return payload.sandbox ?? { id: sandboxId, state: 'provisioning' };
  }

  /**
   * Copies a sandbox into a new one from its newest snapshot
   * (docs.boat.dev/snapshots/resume-and-fork.md). The source keeps running.
   *
   * A fork of a running sandbox uses its last background snapshot, which Boat
   * takes each minute, so the newest minute of writes can be missing. That is
   * the trade for not stopping the template on every task.
   */
  async forkSandbox(
    sandboxId: string,
    input: { ttlSeconds?: number | null; type?: string; env?: Record<string, string> } = {},
  ): Promise<BoatSandbox> {
    const payload = await this.request<{ sandbox?: BoatSandbox }>(
      `/sandboxes/${encodeURIComponent(sandboxId)}/fork`,
      {
        method: 'POST',
        body: {
          ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
          ...(input.type !== undefined ? { type: input.type } : {}),
          ...(input.env !== undefined && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
        },
      },
    );
    if (payload.sandbox === undefined) {
      throw new BoatApiError(502, 'no_sandbox', 'Fork returned no sandbox');
    }
    return payload.sandbox;
  }

  async stopSandbox(sandboxId: string, input: { exact?: boolean; force?: boolean } = {}): Promise<void> {
    await this.request(`/sandboxes/${encodeURIComponent(sandboxId)}/stop`, {
      method: 'POST',
      body: { ...(input.exact === true ? { exact: true } : {}), ...(input.force === true ? { force: true } : {}) },
    });
  }

  /** Polls GET /sandboxes/{id} until it reports one of `states`. */
  async waitForState(
    sandboxId: string,
    states: readonly string[],
    options: { timeoutMs: number; pollMs?: number } = { timeoutMs: 120_000 },
  ): Promise<BoatSandbox> {
    const pollMs = options.pollMs ?? 1_000;
    const deadline = this.now() + options.timeoutMs;
    for (;;) {
      const sandbox = await this.getSandbox(sandboxId);
      if (states.includes(sandbox.state)) return sandbox;
      if (this.now() >= deadline) {
        throw new BoatApiError(504, 'sandbox_not_ready', `Sandbox ${sandboxId} stayed ${sandbox.state} past the deadline`);
      }
      await this.sleep(pollMs);
    }
  }

  /**
   * Starts a command detached, then polls its status until it finishes.
   *
   * A synchronous command is capped at 600 s and dies at the timeout, so
   * anything that might outlive a request is started detached and polled
   * (docs.boat.dev/long-running-tasks/background-commands.md).
   */
  async runCommand(sandboxId: string, command: string, options: RunCommandOptions): Promise<BoatCommandResult> {
    const started = await this.request<{ processId?: number; commandId?: string }>(
      `/sandboxes/${encodeURIComponent(sandboxId)}/commands`,
      { method: 'POST', body: { command, detached: true } },
    );
    const processId = started.processId;
    if (typeof processId !== 'number') {
      throw new BoatApiError(502, 'no_process', 'A detached command did not return a processId');
    }

    const pollMs = options.pollMs ?? 1_000;
    const deadline = this.now() + options.timeoutMs;
    let stdout = '';
    let stderr = '';
    let stdoutOffset = 0;
    let stderrOffset = 0;

    for (;;) {
      const status = await this.commandStatus(sandboxId, processId, stdoutOffset, stderrOffset);
      stdout += status.stdout;
      stderr += status.stderr;
      stdoutOffset = status.stdoutNextOffset;
      stderrOffset = status.stderrNextOffset;

      if (!status.running && !status.more) {
        return {
          exitCode: status.exitCode,
          stdout,
          stderr,
          timedOut: false,
          ...(started.commandId !== undefined ? { commandId: started.commandId } : {}),
        };
      }

      if (this.now() >= deadline) {
        // Leave the process running: the caller stops the sandbox, which ends it.
        return {
          exitCode: null,
          stdout,
          stderr,
          timedOut: true,
          ...(started.commandId !== undefined ? { commandId: started.commandId } : {}),
        };
      }
      if (!status.more) await this.sleep(pollMs);
    }
  }

  async commandStatus(
    sandboxId: string,
    processId: number,
    stdoutOffset = 0,
    stderrOffset = 0,
  ): Promise<BoatCommandStatus> {
    const query = `?stdoutOffset=${stdoutOffset}&stderrOffset=${stderrOffset}`;
    const payload = await this.request<{
      running?: boolean;
      exitCode?: number | null;
      stdout?: string;
      stderr?: string;
      stdoutNextOffset?: number;
      stderrNextOffset?: number;
      more?: boolean;
    }>(`/sandboxes/${encodeURIComponent(sandboxId)}/commands/${processId}${query}`);

    return {
      running: payload.running ?? false,
      exitCode: payload.exitCode ?? null,
      stdout: payload.stdout ?? '',
      stderr: payload.stderr ?? '',
      stdoutNextOffset: payload.stdoutNextOffset ?? stdoutOffset,
      stderrNextOffset: payload.stderrNextOffset ?? stderrOffset,
      more: payload.more ?? false,
    };
  }
}

/** A shell-safe single-quoted argument. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The command a Boat sandbox runs for a task, from a template with `{task}`. */
export function buildTaskCommand(template: string, task: string): string {
  if (template.includes('{task}')) return template.replace(/\{task\}/g, shellQuote(task));
  return `${template} ${shellQuote(task)}`;
}

/**
 * The Idempotency-Key for a task's sandbox.
 *
 * Deterministic, so a retried run after a lost response resolves to the same
 * sandbox instead of a second billable one. The API keeps keys for 24 hours
 * and caps them at 255 characters.
 */
export function idempotencyKeyForTask(taskId: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < taskId.length; i += 1) {
    hash ^= BigInt(taskId.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `granola-task-${hash.toString(16).padStart(16, '0')}`;
}
