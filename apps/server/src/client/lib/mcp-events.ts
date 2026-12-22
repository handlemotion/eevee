import type { McpConnection } from '../api.js';

export const MCP_CONNECTIONS_UPDATED_EVENT = 'eevee:mcp-connections';

let lastMcpVerifyAt = 0;

export function getLastMcpVerifyAt(): number {
  return lastMcpVerifyAt;
}

export function markMcpVerified(at = Date.now()): void {
  lastMcpVerifyAt = at;
}

export function publishMcpConnections(connections: McpConnection[]): void {
  window.dispatchEvent(new CustomEvent<McpConnection[]>(MCP_CONNECTIONS_UPDATED_EVENT, { detail: connections }));
}
