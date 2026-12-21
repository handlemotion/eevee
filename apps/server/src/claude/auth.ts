/**
 * Claude Code CLI (`@anthropic-ai/claude-code`) subscription auth & MCP helpers.
 *
 * Uses `CLAUDE_CODE_OAUTH_TOKEN` (generated via `claude setup-token` on the user's
 * Claude Pro/Max subscription) so unmodified `claude -p` runs inside the user's
 * isolated Boat.dev task sandboxes with zero API keys.
 */

import type { Env } from '../env.js';
import { deleteSecret, getSecret, setSecret } from '../secrets.js';

export const CLAUDE_CODE_TOKEN_SECRET = 'CLAUDE_CODE_OAUTH_TOKEN';

export interface ClaudeStatusView {
  connected: boolean;
}

export class ClaudeAuthError extends Error {
  readonly status: 400 | 401 | 403 | 409 | 502;
  readonly code: string;

  constructor(status: 400 | 401 | 403 | 409 | 502, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function validateClaudeOAuthToken(raw: string): string {
  const token = raw.trim();
  if (!token || token.length < 16 || token.length > 4096 || /\s/.test(token)) {
    throw new ClaudeAuthError(
      400,
      'invalid_token',
      'Paste the OAuth token from `claude setup-token` (starts with sk-ant-oat01-).',
    );
  }
  if (token.startsWith('sk-ant-api')) {
    throw new ClaudeAuthError(
      400,
      'api_key_not_allowed',
      'That looks like an Anthropic API key. Run `claude setup-token` to use your Claude subscription instead.',
    );
  }
  return token;
}

export function buildClaudeMcpConfigJson(mcpConfig: {
  mcpServers?: Record<
    string,
    {
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      serverUrl?: string;
      headers?: Record<string, string>;
    }
  >;
}): string {
  const out: Record<string, Record<string, unknown>> = {};
  const servers = mcpConfig.mcpServers ?? {};
  for (const [name, cfg] of Object.entries(servers)) {
    if (!name || !cfg) continue;
    const url = cfg.url || cfg.serverUrl;
    if (url) {
      out[name] = {
        type: 'http',
        url,
        ...(cfg.headers && Object.keys(cfg.headers).length > 0 ? { headers: cfg.headers } : {}),
      };
    } else if (cfg.command) {
      out[name] = {
        command: cfg.command,
        ...(Array.isArray(cfg.args) ? { args: cfg.args } : {}),
        ...(cfg.env && Object.keys(cfg.env).length > 0 ? { env: cfg.env } : {}),
      };
    }
  }
  return JSON.stringify({ mcpServers: out }, null, 2);
}

export async function getClaudeStatus(env: Env, userId: string): Promise<ClaudeStatusView> {
  const token = await getSecret(env, userId, CLAUDE_CODE_TOKEN_SECRET).catch(() => undefined);
  return { connected: Boolean(token) };
}

export async function connectClaudeToken(env: Env, userId: string, rawToken: string): Promise<ClaudeStatusView> {
  const token = validateClaudeOAuthToken(rawToken);
  await setSecret(env, userId, CLAUDE_CODE_TOKEN_SECRET, token);
  return { connected: true };
}

export async function disconnectClaude(env: Env, userId: string): Promise<void> {
  await deleteSecret(env, userId, CLAUDE_CODE_TOKEN_SECRET);
}
