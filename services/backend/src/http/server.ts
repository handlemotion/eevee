import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type {
  ConfirmationDecision,
  ConfirmationRecord,
  DeferredToolResult,
  IdempotencyStore,
  MemoryStore,
  ToolInvocation,
  ToolResult,
} from '@granola/shared';
import type { BackendConfig } from '../config.js';
import type { Logger } from '../log.js';
import { handleJsonRpc, type JsonRpcRequest } from '../mcp/jsonrpc.js';
import type { ToolContext, ToolRouter } from '../mcp/router.js';
import { ConfirmationError, type ConfirmationGate } from '../safety/confirmation-gate.js';
import type { ResultScheduler } from '../scheduling/scheduler.js';
import type { SessionHub } from '../live/sessions.js';
import { TokenNotConfiguredError, mintEphemeralToken } from '../live/token.js';

export interface ServerDeps {
  config: BackendConfig;
  memory: MemoryStore;
  router: ToolRouter;
  confirmations: ConfirmationGate;
  idempotency: IdempotencyStore;
  scheduler: ResultScheduler;
  sessions: SessionHub;
  log: Logger;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function createHttpServer(deps: ServerDeps): Server {
  const ctx: ToolContext = {
    config: deps.config,
    memory: deps.memory,
    idempotency: deps.idempotency,
    confirmations: deps.confirmations,
    scheduler: deps.scheduler,
    log: deps.log,
  };

  /** Invocations parked at the gate, so an approval can resume them. */
  const pendingCalls = new Map<string, ToolInvocation>();
  const startedAt = Date.now();

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.code, message: error.message });
        return;
      }
      deps.log.error('unhandled request error', {
        error: error instanceof Error ? error.message : String(error),
      });
      sendJson(res, 500, { error: 'internal_error', message: 'Internal server error' });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    setCors(res, deps.config.desktopOrigin);
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && path === '/health') {
      sendJson(res, 200, {
        status: 'ok',
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        model: deps.config.gemini.model,
        memoryDriver: deps.memory.driver,
        geminiKeyConfigured: deps.config.gemini.apiKey !== undefined,
        placesKeyConfigured: deps.config.tools.placesApiKey !== undefined,
        tools: deps.router.list().map((tool) => tool.name),
        taskCaps: {
          maxLiveTasks: deps.config.tasks.maxLiveTasks,
          startsPerHour: deps.config.tasks.startsPerHour,
          dedupeSeconds: deps.config.tasks.dedupeWindowSeconds,
        },
        taskProvider: deps.config.template.provider,
        tasksOnBoat: deps.config.boat.apiKey !== undefined,
        sessions: deps.sessions.size,
        pendingConfirmations: (await deps.confirmations.listPending()).length,
      });
      return;
    }

    if (method === 'POST' && path === '/v1/live/token') {
      try {
        const token = await mintEphemeralToken(deps.config);
        sendJson(res, 200, token);
      } catch (error) {
        if (error instanceof TokenNotConfiguredError) {
          sendJson(res, 503, { error: error.code, message: error.message });
          return;
        }
        throw error;
      }
      return;
    }

    if (method === 'POST' && path === '/v1/sessions') {
      const body = await readJson<{ sessionId?: string; seedQuery?: string }>(req);
      const context = await deps.memory.buildSessionContext(body?.seedQuery ?? 'recent preferences and active tasks');
      const session = deps.sessions.register({
        ...(body?.sessionId !== undefined ? { sessionId: body.sessionId } : {}),
        inputMode: 'silent',
        context,
      });
      deps.log.info('session registered', { sessionId: session.id, contextChars: context.length });
      sendJson(res, 201, {
        sessionId: session.id,
        inputMode: session.inputMode,
        // Fed to the live session with input_mode: "silent".
        context: session.context,
      });
      return;
    }

    const sessionMatch = /^\/v1\/sessions\/([^/]+)\/(results|idle|close)$/.exec(path);
    if (sessionMatch !== null) {
      const [, sessionId = '', action = ''] = sessionMatch;
      if (method === 'GET' && action === 'results') {
        sendJson(res, 200, { results: deps.sessions.drain(sessionId) });
        return;
      }
      if (method === 'POST' && action === 'idle') {
        await deps.scheduler.markIdle(sessionId);
        sendJson(res, 200, { sessionId, delivered: true });
        return;
      }
      if (method === 'POST' && action === 'close') {
        const closed = deps.sessions.close(sessionId);
        deps.scheduler.forget(sessionId);
        sendJson(res, closed ? 200 : 404, { sessionId, closed });
        return;
      }
    }

    if (method === 'POST' && path === '/v1/tools/call') {
      const body = await readJson<{
        callId?: string;
        toolName?: string;
        input?: unknown;
        sessionId?: string;
        idempotencyKey?: string;
        confirmationId?: string;
        wait?: boolean;
      }>(req);

      if (body?.toolName === undefined) throw new HttpError(400, 'invalid_request', 'toolName is required');

      const invocation: ToolInvocation = {
        callId: body.callId ?? `call_${Date.now()}`,
        toolName: body.toolName,
        input: body.input ?? {},
        ...(body.sessionId !== undefined ? { sessionId: body.sessionId } : {}),
        ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
        ...(body.confirmationId !== undefined ? { confirmationId: body.confirmationId } : {}),
      };

      const longRunning = deps.router.isLongRunning(body.toolName) && body.wait !== true;
      if (longRunning) {
        // Accept immediately and deliver the result later, so the voice loop
        // is never blocked by a worker that runs for minutes.
        sendJson(res, 202, { callId: invocation.callId, status: 'accepted', toolName: invocation.toolName });
        void deps.router
          .call(invocation, ctx)
          .then((result) => publishResult(invocation, result))
          .catch((error: unknown) => {
            deps.log.error('background tool failed', {
              tool: invocation.toolName,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        return;
      }

      const result = await deps.router.call(invocation, ctx);
      if (result.status === 'pending_confirmation' && result.confirmationId !== undefined) {
        pendingCalls.set(result.confirmationId, invocation);
      }
      sendJson(res, 200, result);
      return;
    }

    if (method === 'GET' && path === '/v1/confirmations') {
      const status = url.searchParams.get('status') ?? 'pending';
      const pending = await deps.confirmations.listPending();
      const records = status === 'pending' ? pending : [];
      sendJson(res, 200, { confirmations: records.map((record) => record.request) });
      return;
    }

    const decisionMatch = /^\/v1\/confirmations\/([^/]+)\/decision$/.exec(path);
    if (method === 'POST' && decisionMatch !== null) {
      const confirmationId = decisionMatch[1] ?? '';
      const body = await readJson<{
        decision?: 'approved' | 'denied';
        channel?: ConfirmationDecision['channel'];
        spokenPhrase?: string;
      }>(req);
      if (body?.decision !== 'approved' && body?.decision !== 'denied') {
        throw new HttpError(400, 'invalid_request', 'decision must be "approved" or "denied"');
      }

      let record: ConfirmationRecord;
      try {
        record = await deps.confirmations.decide({
          confirmationId,
          status: body.decision,
          decidedAt: new Date().toISOString(),
          channel: body.channel ?? 'notification',
          ...(body.spokenPhrase !== undefined ? { spokenPhrase: body.spokenPhrase } : {}),
        });
      } catch (error) {
        if (error instanceof ConfirmationError) {
          throw new HttpError(error.code === 'not_found' ? 404 : 409, error.code, error.message);
        }
        throw error;
      }

      const parked = pendingCalls.get(confirmationId);
      pendingCalls.delete(confirmationId);

      if (record.decision?.status !== 'approved' || parked === undefined) {
        sendJson(res, 200, { confirmation: record, executed: false });
        return;
      }

      // Resume the parked call with the approval attached.
      const result = await deps.router.call({ ...parked, confirmationId }, ctx);
      publishResult(parked, result);
      sendJson(res, 200, { confirmation: record, executed: result.status === 'ok', result });
      return;
    }

    if (method === 'POST' && path === '/v1/mcp') {
      const body = await readJson<JsonRpcRequest>(req);
      if (body === undefined || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
        throw new HttpError(400, 'invalid_request', 'Expected a JSON-RPC 2.0 request');
      }
      const response = await handleJsonRpc(body, deps.router, ctx);
      sendJson(res, 200, response);
      return;
    }

    throw new HttpError(404, 'not_found', `No route for ${method} ${path}`);
  }

  /**
   * Sends a finished call to its session under its own scheduling mode, or
   * drops it when the call had no session (an MCP host reads it inline).
   */
  function publishResult(invocation: ToolInvocation, result: ToolResult): void {
    if (invocation.sessionId === undefined) return;
    if (result.status === 'pending_confirmation') {
      deps.log.info('result parked at the gate', { callId: result.callId, confirmationId: result.confirmationId });
      return;
    }
    const deferred: DeferredToolResult = {
      callId: result.callId,
      sessionId: invocation.sessionId,
      name: String(result.toolName),
      output: result.error ?? result.output ?? null,
      scheduling: result.scheduling,
      ...(result.confirmationId !== undefined ? { confirmationId: result.confirmationId } : {}),
    };
    void deps.scheduler.enqueue(deferred);
  }

  return server;
}

function setCors(res: ServerResponse, origin: string): void {
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('access-control-allow-headers', 'content-type');
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
  res.setHeader('vary', 'origin');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
}

async function readJson<T>(req: IncomingMessage): Promise<T | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.trim() === '') return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body is not valid JSON');
  }
}
