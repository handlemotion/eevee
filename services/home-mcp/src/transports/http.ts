import { randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { HttpTransportConfig } from '../config.js';
import type { HomeMcpServer, JsonRpcRequest } from '../mcp-server.js';

function isAuthorized(req: http.IncomingMessage, expectedToken: string | undefined): boolean {
  if (!expectedToken) return true;
  const header = req.headers.authorization;
  if (!header) return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const provided = match?.[1]?.trim() ?? '';
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function readBody(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface RunningHttpServer {
  server: http.Server;
  url: string;
  close: () => Promise<void>;
}

/**
 * Runs a Streamable HTTP MCP endpoint at `POST /mcp` plus `GET /health`.
 * Lets Mac Eevee talk to Windows Eevee's home-mcp over LAN, and lets Eevee Cloud /
 * iMessage reach your home over a Cloudflare Tunnel with Bearer token auth.
 */
export async function startHttpTransport(
  mcpServer: HomeMcpServer,
  config: HttpTransportConfig,
): Promise<RunningHttpServer> {
  const sessions = new Set<string>();

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

      // CORS preflight support for local tooling
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id');
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            server: 'eevee-home-mcp',
            authRequired: Boolean(config.authToken),
            endpoint: '/mcp',
          }),
        );
        return;
      }

      if (url.pathname !== '/mcp') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found. Use POST /mcp or GET /health.' }));
        return;
      }

      if (!isAuthorized(req, config.authToken)) {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': 'Bearer realm="eevee-home-mcp"',
        });
        res.end(JSON.stringify({ error: 'Unauthorized. Provide Authorization: Bearer <HOME_MCP_AUTH_TOKEN>.' }));
        return;
      }

      if (req.method === 'DELETE') {
        const sessionId = req.headers['mcp-session-id'];
        if (typeof sessionId === 'string') {
          sessions.delete(sessionId);
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Method not allowed. Use POST /mcp.' }));
        return;
      }

      let rpc: JsonRpcRequest;
      try {
        const raw = await readBody(req);
        rpc = JSON.parse(raw) as JsonRpcRequest;
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32700,
              message: err instanceof Error ? err.message : 'Invalid JSON',
            },
          }),
        );
        return;
      }

      const response = await mcpServer.handleRequest(rpc);
      if (response === null) {
        res.writeHead(202);
        res.end();
        return;
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (rpc.method === 'initialize') {
        const sid = randomUUID();
        sessions.add(sid);
        headers['Mcp-Session-Id'] = sid;
      }

      res.writeHead(200, headers);
      res.end(JSON.stringify(response));
    })();
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, config.host, () => resolve());
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
  const boundUrl = `http://${config.host}:${actualPort}/mcp`;

  return {
    server: httpServer,
    url: boundUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
