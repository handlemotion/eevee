/**
 * Thin HTTP client for the Boat.dev API (https://boat.dev/api/v1).
 * Used by both TaskCoordinator (1 sandbox per task) and Antigravity sign-in.
 */

export const DEFAULT_BOAT_BASE_URL = 'https://boat.dev/api/v1';
export const BOAT_READY_STATES = ['ready', 'idle', 'running'] as const;

export interface BoatSandbox {
  id: string;
  state: string;
  archiveAfter?: string | null;
  url?: string | null;
  ip?: string | null;
}

export interface BoatExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface BoatDetachedStart {
  commandId: string;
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

export interface CreateSandboxInput {
  snapshot?: string;
  type?: string;
  ttlSeconds?: number | null;
  labels?: Record<string, string>;
  env?: Record<string, string>;
  idempotencyKey?: string;
}

export class BoatClient {
  private readonly baseUrl: string;

  constructor(
    private readonly apiKey: string,
    baseUrl = DEFAULT_BOAT_BASE_URL,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async request<T>(
    path: string,
    init: { method?: string; body?: unknown; idempotencyKey?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      'content-type': 'application/json',
    };
    if (init.idempotencyKey) headers['idempotency-key'] = init.idempotencyKey;

    const response = await fetch(`${this.baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });

    const text = await response.text();
    let payload: Record<string, unknown> = {};
    if (text.trim() !== '') {
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        payload = { message: text.slice(0, 300) };
      }
    }

    if (!response.ok) {
      const errObj =
        typeof payload.error === 'object' && payload.error !== null
          ? (payload.error as { code?: string; message?: string; details?: { retryable?: boolean } })
          : null;
      const code =
        typeof errObj?.code === 'string'
          ? errObj.code
          : typeof payload.code === 'string'
            ? payload.code
            : `http_${response.status}`;
      const message =
        typeof errObj?.message === 'string'
          ? errObj.message
          : typeof payload.message === 'string'
            ? payload.message
            : typeof payload.error === 'string'
              ? payload.error
              : `Boat API ${init.method ?? 'GET'} ${path} failed (${response.status})`;
      throw new BoatApiError(
        response.status,
        code,
        message,
        errObj?.details?.retryable ?? (response.status === 429 || response.status >= 500),
      );
    }

    return payload as T;
  }

  async createSandbox(input: CreateSandboxInput): Promise<BoatSandbox> {
    const body: Record<string, unknown> = {
      type: input.type ?? 'default',
      ...(input.snapshot ? { snapshot: input.snapshot } : {}),
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
      ...(input.labels ? { labels: input.labels } : {}),
      ...(input.env && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
    };
    const res = await this.request<{ sandbox?: BoatSandbox; id?: string; state?: string }>('/sandboxes', {
      method: 'POST',
      body,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    });
    const sandbox = res.sandbox ?? (res.id ? { id: res.id, state: res.state ?? 'creating' } : null);
    if (!sandbox?.id) throw new BoatApiError(502, 'invalid_response', 'Boat API did not return a sandbox id');
    return sandbox;
  }

  async getSandbox(sandboxId: string): Promise<BoatSandbox> {
    const res = await this.request<{ sandbox?: BoatSandbox; id?: string; state?: string }>(
      `/sandboxes/${encodeURIComponent(sandboxId)}`,
    );
    const sandbox = res.sandbox ?? (res.id ? { id: res.id, state: res.state ?? 'unknown' } : null);
    if (!sandbox?.id) throw new BoatApiError(502, 'invalid_response', 'Boat API did not return sandbox state');
    return sandbox;
  }

  async waitReady(sandboxId: string, timeoutMs = 120_000): Promise<BoatSandbox> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const sb = await this.getSandbox(sandboxId);
      if ((BOAT_READY_STATES as readonly string[]).includes(sb.state)) return sb;
      if (sb.state === 'failed' || sb.state === 'error' || sb.state === 'deleted') {
        throw new BoatApiError(502, 'sandbox_failed', `Boat sandbox ${sandboxId} entered state ${sb.state}`);
      }
      await new Promise((r) => setTimeout(r, 1_000));
    }
    throw new BoatApiError(504, 'sandbox_timeout', `Boat sandbox ${sandboxId} did not become ready in time`, true);
  }

  async execSync(sandboxId: string, command: string, timeoutSeconds = 60): Promise<BoatExecResult> {
    const res = await this.request<{ exitCode?: number | null; stdout?: string; stderr?: string }>(
      `/sandboxes/${encodeURIComponent(sandboxId)}/commands`,
      {
        method: 'POST',
        body: { command, timeout: timeoutSeconds },
      },
    );
    return {
      exitCode: res.exitCode ?? 0,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
    };
  }

  async execDetached(sandboxId: string, command: string): Promise<BoatDetachedStart> {
    const res = await this.request<{ processId?: number; commandId?: string; id?: string }>(
      `/sandboxes/${encodeURIComponent(sandboxId)}/commands`,
      {
        method: 'POST',
        body: { command, detached: true },
      },
    );
    const commandId = res.processId !== undefined ? String(res.processId) : res.commandId ?? res.id;
    if (!commandId) throw new BoatApiError(502, 'invalid_response', 'Boat API did not return a command processId');
    return { commandId };
  }

  async pollCommand(
    sandboxId: string,
    commandId: string,
    stdoutOffset = 0,
    stderrOffset = 0,
  ): Promise<BoatCommandStatus> {
    const qs = new URLSearchParams({
      stdoutOffset: String(stdoutOffset),
      stderrOffset: String(stderrOffset),
    });
    const res = await this.request<Partial<BoatCommandStatus>>(
      `/sandboxes/${encodeURIComponent(sandboxId)}/commands/${encodeURIComponent(commandId)}?${qs.toString()}`,
    );
    return {
      running: res.running ?? false,
      exitCode: res.exitCode ?? null,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      stdoutNextOffset: res.stdoutNextOffset ?? stdoutOffset + (res.stdout?.length ?? 0),
      stderrNextOffset: res.stderrNextOffset ?? stderrOffset + (res.stderr?.length ?? 0),
      more: res.more ?? false,
    };
  }

  async stopSandbox(sandboxId: string): Promise<void> {
    await this.request(`/sandboxes/${encodeURIComponent(sandboxId)}/stop`, { method: 'POST', body: {} }).catch(() => {});
  }

  async resumeSandbox(sandboxId: string): Promise<BoatSandbox> {
    const res = await this.request<{ sandbox?: BoatSandbox; id?: string; state?: string }>(
      `/sandboxes/${encodeURIComponent(sandboxId)}/resume`,
      { method: 'POST', body: {} },
    );
    const sandbox = res.sandbox ?? (res.id ? { id: res.id, state: res.state ?? 'starting' } : { id: sandboxId, state: 'starting' });
    return sandbox;
  }

  async deleteSandbox(sandboxId: string): Promise<void> {
    await this.request(`/sandboxes/${encodeURIComponent(sandboxId)}`, { method: 'DELETE' }).catch(() => {});
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
