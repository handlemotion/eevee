import { createInterface } from 'node:readline';
import type { HomeMcpServer, JsonRpcRequest } from '../mcp-server.js';

/**
 * Runs the MCP server over newline-delimited JSON-RPC on stdin/stdout.
 * Used directly by Eevee Desktop's `McpManager` on both macOS and Windows.
 */
export function startStdioTransport(server: HomeMcpServer): void {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    void (async () => {
      let req: JsonRpcRequest;
      try {
        req = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          })}\n`,
        );
        return;
      }

      const response = await server.handleRequest(req);
      if (response !== null) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    })();
  });
}
