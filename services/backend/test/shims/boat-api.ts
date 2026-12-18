/**
 * A fake Boat HTTP API, at the fetch boundary.
 *
 * It behaves like the documented API where the runner depends on it: create
 * with an Idempotency-Key returns the same sandbox, a sandbox is provisioning
 * then ready, a detached command is polled to completion, a stop archives it
 * and a resume brings it back.
 */

export interface FakeSandbox {
  id: string;
  state: string;
  labels: Record<string, string>;
  archiveAfter: string | null;
}

export interface FakeCommandSpec {
  exitCode: number | null;
  stdout?: string;
  stderr?: string;
  /** Status calls that report running before the command finishes. */
  pollsBeforeFinish?: number;
  /** Never finishes, for the timeout path. */
  neverFinishes?: boolean;
}

export interface FakeBoatOptions {
  command?: FakeCommandSpec;
  /** Answer commands with 504 sandbox_unresponsive. */
  unresponsive?: boolean;
  /** A resume comes back as a fresh boot with a new id, as Boat may answer. */
  resumeGivesFreshMachine?: boolean;
  initial?: FakeSandbox[];
}

interface FakeProcess {
  sandboxId: string;
  polls: number;
  spec: FakeCommandSpec;
}

export class FakeBoatApi {
  readonly sandboxes = new Map<string, FakeSandbox>();
  readonly created: string[] = [];
  readonly stopped: string[] = [];
  readonly resumed: string[] = [];
  readonly idempotencyKeys: string[] = [];
  readonly calls: string[] = [];
  readonly stoppedWith: Array<{ id: string; body: unknown }> = [];
  /** The body of each POST /sandboxes, for asserting what a sandbox received. */
  readonly createdBodies: Array<Record<string, unknown>> = [];
  /** Every command string sent to a sandbox. */
  readonly commands: string[] = [];
  /** The body of each POST /sandboxes/{id}/resume, for guard assertions. */
  readonly resumeBodies: Array<Record<string, unknown>> = [];
  /** Source sandbox id of each fork, in order. */
  readonly forks: string[] = [];
  /** The body of each fork request. */
  readonly forkBodies: Array<Record<string, unknown>> = [];

  private readonly byKey = new Map<string, string>();
  private readonly processes = new Map<number, FakeProcess>();
  private nextSandbox = 1;
  private nextProcess = 1000;

  constructor(private readonly options: FakeBoatOptions = {}) {
    for (const sandbox of options.initial ?? []) this.sandboxes.set(sandbox.id, { ...sandbox });
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  private error(status: number, code: string, message: string): Response {
    return this.json(
      { ok: false, type: 'sandbox.error', status, code, message, error: { code, message, status } },
      status,
    );
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const method = init?.method ?? 'GET';
    this.calls.push(`${method} ${path}${url.search}`);

    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const headers = (init?.headers ?? {}) as Record<string, string>;

    if (method === 'POST' && path === '/sandboxes') {
      const key = headers['idempotency-key'];
      if (key !== undefined) {
        this.idempotencyKeys.push(key);
        const existing = this.byKey.get(key);
        if (existing !== undefined) {
          return this.json({ ok: true, type: 'sandbox.created', sandbox: this.sandboxes.get(existing) }, 202);
        }
      }
      this.createdBodies.push(body ?? {});
      const id = `bx_${this.nextSandbox++}`;
      const sandbox: FakeSandbox = {
        id,
        state: 'ready',
        labels: (body?.labels as Record<string, string> | undefined) ?? {},
        archiveAfter: null,
      };
      this.sandboxes.set(id, sandbox);
      this.created.push(id);
      if (key !== undefined) this.byKey.set(key, id);
      return this.json({ ok: true, type: 'sandbox.created', sandbox }, 202);
    }

    const sandboxMatch = /^\/sandboxes\/([^/]+)$/.exec(path);
    if (method === 'GET' && sandboxMatch !== null) {
      const sandbox = this.sandboxes.get(sandboxMatch[1] ?? '');
      if (sandbox === undefined) return this.error(404, 'not_found', 'No such sandbox');
      return this.json({ ok: true, type: 'sandbox.get', sandbox });
    }

    if (method === 'GET' && path === '/sandboxes') {
      const label = url.searchParams.get('label');
      const all = [...this.sandboxes.values()].filter((sandbox) => {
        if (label === null) return true;
        const [key, value] = label.split('=');
        return key !== undefined && sandbox.labels[key] === value;
      });
      return this.json({ ok: true, type: 'sandbox.list', sandboxes: all });
    }

    const forkMatch = /^\/sandboxes\/([^/]+)\/fork$/.exec(path);
    if (method === 'POST' && forkMatch !== null) {
      const source = this.sandboxes.get(forkMatch[1] ?? '');
      if (source === undefined) return this.error(404, 'not_found', 'No such sandbox');
      this.forks.push(source.id);
      this.forkBodies.push(body ?? {});
      const fork: FakeSandbox = {
        id: `bx_${this.nextSandbox++}`,
        state: 'ready',
        labels: { ...source.labels, granola: 'task' },
        archiveAfter: null,
      };
      this.sandboxes.set(fork.id, fork);
      this.created.push(fork.id);
      return this.json({ ok: true, type: 'sandbox.forked', sandbox: fork }, 202);
    }

    const resumeMatch = /^\/sandboxes\/([^/]+)\/resume$/.exec(path);
    if (method === 'POST' && resumeMatch !== null) {
      const sandbox = this.sandboxes.get(resumeMatch[1] ?? '');
      if (sandbox === undefined) return this.error(404, 'not_found', 'No such sandbox');
      this.resumed.push(sandbox.id);
      this.resumeBodies.push(body ?? {});
      if (this.options.resumeGivesFreshMachine === true) {
        // The disk came back on a new machine, which is a documented outcome.
        const fresh: FakeSandbox = {
          id: `bx_${this.nextSandbox++}`,
          state: 'ready',
          labels: sandbox.labels,
          archiveAfter: null,
        };
        this.sandboxes.set(fresh.id, fresh);
        this.created.push(fresh.id);
        return this.json({ ok: true, type: 'sandbox.resumed', sandbox: fresh }, 202);
      }
      sandbox.state = 'ready';
      return this.json({ ok: true, type: 'sandbox.resumed', sandbox }, 202);
    }

    const stopMatch = /^\/sandboxes\/([^/]+)\/stop$/.exec(path);
    if (method === 'POST' && stopMatch !== null) {
      const sandbox = this.sandboxes.get(stopMatch[1] ?? '');
      if (sandbox === undefined) return this.error(404, 'not_found', 'No such sandbox');
      sandbox.state = 'archived';
      this.stopped.push(sandbox.id);
      this.stoppedWith.push({ id: sandbox.id, body });
      return this.json({ ok: true, type: 'sandbox.stopping' }, 202);
    }

    const commandMatch = /^\/sandboxes\/([^/]+)\/commands$/.exec(path);
    if (method === 'POST' && commandMatch !== null) {
      if (this.options.unresponsive === true) {
        return this.error(504, 'sandbox_unresponsive', 'The sandbox did not answer');
      }
      this.commands.push(String((body?.command as string | undefined) ?? ''));
      const processId = this.nextProcess++;
      this.processes.set(processId, {
        sandboxId: commandMatch[1] ?? '',
        polls: 0,
        spec: this.options.command ?? { exitCode: 0, stdout: 'done', pollsBeforeFinish: 0 },
      });
      return this.json({ ok: true, type: 'command.started', processId, pid: processId }, 202);
    }

    const statusMatch = /^\/sandboxes\/([^/]+)\/commands\/(\d+)$/.exec(path);
    if (method === 'GET' && statusMatch !== null) {
      const processId = Number(statusMatch[2]);
      const process = this.processes.get(processId);
      if (process === undefined) return this.error(404, 'not_found', 'No such process');

      const stdoutOffset = Number(url.searchParams.get('stdoutOffset') ?? '0');
      const stderrOffset = Number(url.searchParams.get('stderrOffset') ?? '0');
      const stdout = process.spec.stdout ?? '';
      const stderr = process.spec.stderr ?? '';

      const pollsBeforeFinish = process.spec.pollsBeforeFinish ?? 0;
      const running = process.spec.neverFinishes === true || process.polls < pollsBeforeFinish;
      process.polls += 1;

      return this.json({
        ok: true,
        type: 'command.status',
        running,
        exitCode: running ? null : (process.spec.exitCode ?? 0),
        stdout: stdout.slice(stdoutOffset),
        stderr: stderr.slice(stderrOffset),
        stdoutNextOffset: stdout.length,
        stderrNextOffset: stderr.length,
        more: false,
      });
    }

    return this.error(404, 'not_found', `No route for ${method} ${path}`);
  };
}
