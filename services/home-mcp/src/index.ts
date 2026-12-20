#!/usr/bin/env node
import { loadConfig } from './config.js';
import { HomeMcpServer } from './mcp-server.js';
import { startHttpTransport } from './transports/http.js';
import { startStdioTransport } from './transports/stdio.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const server = new HomeMcpServer(config);

  if (config.transport === 'http') {
    const running = await startHttpTransport(server, config.http);
    process.stderr.write(
      `[eevee-home-mcp] Streamable HTTP MCP listening on ${running.url}` +
        `${config.http.authToken ? ' (Bearer auth enabled)' : ' (WARNING: no HOME_MCP_AUTH_TOKEN set)'}\n`,
    );
    return;
  }

  startStdioTransport(server);
}

main().catch((err) => {
  process.stderr.write(`[eevee-home-mcp] Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
