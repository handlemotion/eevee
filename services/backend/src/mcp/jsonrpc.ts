import type { ToolInvocation, ToolResult } from '@granola/shared';
import type { ToolContext, ToolRouter } from './router.js';

/**
 * Minimal MCP server over HTTP (JSON-RPC 2.0).
 *
 * Enough for a desktop client or another MCP host to list and call tools.
 * TODO: add the stdio transport and SSE streaming once the tool set grows.
 */

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const PROTOCOL_VERSION = '2024-11-05';

export async function handleJsonRpc(
  request: JsonRpcRequest,
  router: ToolRouter,
  ctx: ToolContext,
): Promise<JsonRpcResponse> {
  const id = request.id ?? null;

  switch (request.method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'granola-backend', version: '0.1.0' },
        },
      };

    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: router.list() } };

    case 'tools/call': {
      const params = request.params as
        | { name?: string; arguments?: unknown; _meta?: { idempotencyKey?: string; confirmationId?: string } }
        | undefined;
      if (params?.name === undefined) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call requires params.name' } };
      }
      const invocation: ToolInvocation = {
        callId: `mcp_${id ?? Date.now()}`,
        toolName: params.name,
        input: params.arguments ?? {},
        ...(params._meta?.idempotencyKey !== undefined
          ? { idempotencyKey: params._meta.idempotencyKey }
          : {}),
        ...(params._meta?.confirmationId !== undefined
          ? { confirmationId: params._meta.confirmationId }
          : {}),
      };
      const result = await router.call(invocation, ctx);
      return { jsonrpc: '2.0', id, result: toMcpResult(result) };
    }

    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };

    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method ${request.method}` } };
  }
}

/**
 * MCP wants content blocks plus isError. A pending confirmation is not an
 * error: it is a normal result the host must surface to the human.
 */
function toMcpResult(result: ToolResult): unknown {
  const text = JSON.stringify(
    {
      status: result.status,
      scheduling: result.scheduling,
      confirmationId: result.confirmationId,
      idempotencyKey: result.idempotencyKey,
      output: result.output,
      error: result.error,
    },
    null,
    2,
  );
  return {
    content: [{ type: 'text', text }],
    isError: result.status === 'error',
    _meta: { scheduling: result.scheduling, status: result.status },
  };
}
