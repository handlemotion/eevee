import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { McpRawTool, McpServerConfig, McpServerSecret, McpToolExecutionResult } from './types.js';

const PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const MAX_TOOL_PAGES = 20;
const MAX_RESULT_CHARS = 24_000;

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface McpHandshakeResult {
  serverInfo: { name?: string; version?: string };
  tools: McpRawTool[];
}

export interface McpClientOptions {
  config: McpServerConfig;
  secret?: McpServerSecret;
  fetchImpl?: typeof fetch;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
}

/** Normalizes an Authorization/API key header without duplicating Bearer prefixes. */
export function buildAuthHeaders(
  headerName: string | undefined,
  authToken: string | undefined,
): Record<string, string> {
  const token = authToken?.trim() ?? '';
  if (token === '') return {};
  const name = headerName?.trim() || 'Authorization';
  if (name.toLowerCase() === 'authorization') {
    const hasScheme = /^(bearer|basic|token|digest)\s+/i.test(token);
    return { [name]: hasScheme ? token : `Bearer ${token}` };
  }
  return { [name]: token };
}

/**
 * Parses either a plain JSON response or an SSE `text/event-stream` response
 * from a Streamable HTTP MCP endpoint.
 */
export function parseMcpHttpBody(
  contentType: string,
  rawText: string,
  expectedId: number,
): JsonRpcResponse | null {
  const trimmed = rawText.trim();
  if (trimmed === '') return null;

  if (contentType.toLowerCase().includes('text/event-stream')) {
    const lines = rawText.split(/\r?\n/);
    let dataBuffer: string[] = [];
    const parsedEvents: JsonRpcResponse[] = [];

    const flush = (): void => {
      if (dataBuffer.length === 0) return;
      const chunk = dataBuffer.join('\n').trim();
      dataBuffer = [];
      if (chunk === '' || chunk === '[DONE]') return;
      try {
        const msg = JSON.parse(chunk) as JsonRpcResponse;
        if (msg && typeof msg === 'object') {
          parsedEvents.push(msg);
        }
      } catch {
        // Ignore non-JSON SSE control frames.
      }
    };

    for (const line of lines) {
      if (line.trim() === '') {
        flush();
      } else if (line.startsWith('data:')) {
        dataBuffer.push(line.slice(5).trimStart());
      }
    }
    flush();

    return (
      parsedEvents.find((msg) => msg.id === expectedId) ??
      parsedEvents.find((msg) => msg.result !== undefined || msg.error !== undefined) ??
      null
    );
  }

  return JSON.parse(trimmed) as JsonRpcResponse;
}

/** Truncates oversized text so tool outputs stay crisp for live voice context. */
function truncateText(text: string): string {
  if (text.length <= MAX_RESULT_CHARS) return text;
  return `${text.slice(0, MAX_RESULT_CHARS)}\n…[truncated ${text.length - MAX_RESULT_CHARS} chars]`;
}

/**
 * Normalizes MCP `tools/call` output into a clean payload for Gemini Live
 * `function_result`, omitting raw binary/base64 blobs.
 */
export function normalizeMcpToolResult(raw: Record<string, unknown> | undefined): McpToolExecutionResult {
  if (raw === undefined) {
    return { isError: false, result: { ok: true } };
  }
  const isError = raw.isError === true;
  if (raw.structuredContent !== undefined && raw.structuredContent !== null) {
    const serialized = JSON.stringify(raw.structuredContent);
    return {
      isError,
      result:
        serialized.length <= MAX_RESULT_CHARS
          ? raw.structuredContent
          : { output: truncateText(serialized) },
    };
  }

  const content = Array.isArray(raw.content) ? raw.content : [];
  if (content.length === 0) {
    return { isError, result: raw };
  }

  const parts: string[] = [];
  for (const item of content) {
    if (typeof item !== 'object' || item === null) continue;
    const block = item as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'resource' && typeof block.resource === 'object' && block.resource !== null) {
      const resource = block.resource as Record<string, unknown>;
      if (typeof resource.text === 'string') {
        parts.push(resource.text);
      } else if (typeof resource.uri === 'string') {
        parts.push(`[Resource: ${resource.uri}]`);
      }
    } else if (block.type === 'image') {
      const mime = typeof block.mimeType === 'string' ? block.mimeType : 'image';
      parts.push(`[Image content (${mime}) omitted for voice]`);
    } else if (typeof block.type === 'string') {
      parts.push(`[${block.type} content]`);
    }
  }

  const combined = truncateText(parts.join('\n').trim());
  if (combined === '') {
    return { isError, result: { ok: !isError } };
  }

  // If the server returned a single JSON document as text, pass structured JSON
  // so Gemini can reason over fields (e.g. email subjects, senders, IDs) cleanly.
  if (parts.length === 1 && (combined.startsWith('{') || combined.startsWith('['))) {
    try {
      const parsed: unknown = JSON.parse(combined);
      return { isError, result: parsed };
    } catch {
      // Plain text fallback below.
    }
  }

  return isError
    ? { isError: true, result: { error: combined } }
    : { isError: false, result: { output: combined } };
}

const ALLOWED_SCHEMA_KEYS = new Set([
  'type',
  'description',
  'properties',
  'required',
  'enum',
  'items',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'default',
  'nullable',
  'anyOf',
  'oneOf',
]);

function sanitizeSchemaNode(node: unknown): Record<string, unknown> {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) {
    return { type: 'object', properties: {} };
  }
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(src)) {
    if (!ALLOWED_SCHEMA_KEYS.has(key)) continue;
    if (key === 'properties' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const cleanProps: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(value as Record<string, unknown>)) {
        cleanProps[propKey] = sanitizeSchemaNode(propVal);
      }
      out.properties = cleanProps;
    } else if (key === 'items') {
      out.items = sanitizeSchemaNode(value);
    } else if ((key === 'anyOf' || key === 'oneOf') && Array.isArray(value)) {
      out[key] = value.map((item) => sanitizeSchemaNode(item));
    } else if (key === 'required' && Array.isArray(value)) {
      out.required = value.filter((item): item is string => typeof item === 'string');
    } else if (key === 'type' && Array.isArray(value)) {
      // JSON Schema Draft-2020 nullable arrays like ["string", "null"]
      const nonNull = value.filter((t): t is string => typeof t === 'string' && t !== 'null');
      if (nonNull.length > 0) out.type = nonNull[0];
      if (value.includes('null')) out.nullable = true;
    } else {
      out[key] = value;
    }
  }

  return out;
}

/**
 * Converts an MCP tool `inputSchema` into a Gemini-compatible JSON Schema object.
 */
export function sanitizeSchemaForGemini(inputSchema: Record<string, unknown> | undefined): Record<string, unknown> {
  const clean = sanitizeSchemaNode(inputSchema ?? { type: 'object', properties: {} });
  if (clean.type !== 'object') {
    clean.type = 'object';
  }
  if (typeof clean.properties !== 'object' || clean.properties === null || Array.isArray(clean.properties)) {
    clean.properties = {};
  }
  return clean;
}

function slugPart(raw: string, maxLen: number): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const safe = slug === '' ? 'tool' : slug;
  return safe.slice(0, maxLen).replace(/_+$/, '') || 'tool';
}

/**
 * Produces a unique Gemini-safe function name (`^[a-zA-Z_][a-zA-Z0-9_]*$`, <= 64 chars).
 */
export function buildQualifiedToolName(
  serverName: string,
  toolName: string,
  usedNames: Set<string>,
): string {
  const serverSlug = slugPart(serverName, 20);
  const toolSlug = slugPart(toolName, 36);
  const base = `mcp_${serverSlug}_${toolSlug}`.slice(0, 64).replace(/_+$/, '');

  let candidate = base;
  let counter = 2;
  while (usedNames.has(candidate)) {
    const suffix = `_${counter}`;
    candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    counter += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

function buildSubprocessEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const extraPaths = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const currentPath = process.env.PATH ?? '';
  const merged = new Set(
    [...currentPath.split(':'), ...extraPaths].map((p) => p.trim()).filter((p) => p !== ''),
  );
  return {
    ...process.env,
    PATH: [...merged].join(':'),
    ...(extraEnv ?? {}),
  };
}

interface PendingRpc {
  resolve: (msg: JsonRpcResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Zero-dependency MCP client supporting both Streamable HTTP (`http`) and
 * local subprocess (`stdio`) transports.
 */
export class McpClient {
  private nextId = 1;
  private sessionId: string | undefined;
  private proc: ChildProcessWithoutNullStreams | undefined;
  private stdoutBuffer = '';
  private stderrTail = '';
  private pending = new Map<number, PendingRpc>();
  private closed = false;

  private readonly fetchImpl: typeof fetch;
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;

  constructor(private readonly options: McpClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  }

  async connectAndListTools(): Promise<McpHandshakeResult> {
    this.closed = false;

    if (this.options.config.transport === 'stdio') {
      this.spawnStdioProcess();
    } else {
      const url = this.options.config.url?.trim() ?? '';
      if (!/^https?:\/\//i.test(url)) {
        throw new Error('MCP server URL must start with http:// or https://');
      }
    }

    const initResult = await this.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'granola-desktop', version: '0.1.0' },
      },
      this.connectTimeoutMs,
    );

    const serverInfoRaw = initResult.serverInfo;
    const serverInfo =
      typeof serverInfoRaw === 'object' && serverInfoRaw !== null
        ? {
            ...(typeof (serverInfoRaw as Record<string, unknown>).name === 'string'
              ? { name: (serverInfoRaw as Record<string, unknown>).name as string }
              : {}),
            ...(typeof (serverInfoRaw as Record<string, unknown>).version === 'string'
              ? { version: (serverInfoRaw as Record<string, unknown>).version as string }
              : {}),
          }
        : {};

    await this.notify('notifications/initialized');

    const tools: McpRawTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const listResult = await this.request(
        'tools/list',
        cursor !== undefined ? { cursor } : {},
        this.connectTimeoutMs,
      );
      if (Array.isArray(listResult.tools)) {
        for (const item of listResult.tools) {
          if (typeof item === 'object' && item !== null && typeof (item as { name?: unknown }).name === 'string') {
            tools.push(item as McpRawTool);
          }
        }
      }
      if (typeof listResult.nextCursor === 'string' && listResult.nextCursor !== '') {
        cursor = listResult.nextCursor;
      } else {
        break;
      }
    }

    return { serverInfo, tools };
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolExecutionResult> {
    if (this.closed) {
      return { isError: true, result: { error: `MCP server "${this.options.config.name}" is disconnected.` } };
    }
    const raw = await this.request(
      'tools/call',
      { name, arguments: args },
      this.callTimeoutMs,
    );
    return normalizeMcpToolResult(raw);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('MCP client closed.'));
      this.pending.delete(id);
    }

    if (this.options.config.transport === 'stdio' && this.proc !== undefined) {
      const proc = this.proc;
      this.proc = undefined;
      try {
        proc.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      proc.kill('SIGTERM');
      const forceTimer = setTimeout(() => {
        if (!proc.killed) proc.kill('SIGKILL');
      }, 1500);
      forceTimer.unref();
      return;
    }

    if (this.options.config.transport === 'http' && this.sessionId !== undefined && this.options.config.url) {
      const sessionId = this.sessionId;
      this.sessionId = undefined;
      await this.fetchImpl(this.options.config.url, {
        method: 'DELETE',
        headers: {
          'mcp-session-id': sessionId,
          ...buildAuthHeaders(this.options.config.authHeaderName, this.options.secret?.authToken),
        },
      }).catch(() => undefined);
    }
  }

  private spawnStdioProcess(): void {
    const command = this.options.config.command?.trim() ?? '';
    if (command === '') {
      throw new Error('Local MCP command cannot be empty.');
    }
    const args = this.options.config.args ?? [];
    const cwd = this.options.config.cwd?.trim();
    const resolvedCwd = cwd && existsSync(cwd) ? cwd : undefined;
    const env = buildSubprocessEnv(this.options.secret?.env);

    // Ensure macOS apps can also find sibling node/python binaries when given an absolute command.
    if (command.startsWith('/') && existsSync(command)) {
      const binDir = dirname(command);
      env.PATH = `${binDir}:${env.PATH ?? ''}`;
    }

    const proc = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env,
      ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
    });

    this.proc = proc;
    this.stdoutBuffer = '';
    this.stderrTail = '';

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      this.handleStdioData(chunk);
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-1000);
    });

    proc.on('error', (error) => {
      this.failAllPending(new Error(`Failed to start "${command}": ${error.message}`));
    });

    proc.on('close', (code, signal) => {
      this.proc = undefined;
      if (!this.closed) {
        const stderrNote = this.stderrTail.trim();
        const detail = stderrNote !== '' ? `: ${stderrNote}` : '';
        this.failAllPending(
          new Error(`Process exited (${code ?? signal ?? 'unknown'})${detail}`),
        );
      }
    });
  }

  private handleStdioData(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIdx = this.stdoutBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIdx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
      newlineIdx = this.stdoutBuffer.indexOf('\n');
      if (line === '' || !line.startsWith('{')) continue;
      try {
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (entry !== undefined) {
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            entry.resolve(msg);
          }
        }
      } catch {
        // Ignore stray log output on stdout.
      }
    }
  }

  private failAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  private async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const payload = {
      jsonrpc: '2.0' as const,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    if (this.options.config.transport === 'stdio') {
      if (this.proc === undefined || this.proc.killed) return;
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
      return;
    }

    const url = this.options.config.url?.trim() ?? '';
    await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(this.sessionId !== undefined ? { 'mcp-session-id': this.sessionId } : {}),
        ...buildAuthHeaders(this.options.config.authHeaderName, this.options.secret?.authToken),
      },
      body: JSON.stringify(payload),
    }).catch(() => undefined);
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0' as const, id, method, params };

    if (this.options.config.transport === 'stdio') {
      if (this.proc === undefined || this.proc.killed) {
        throw new Error('Local MCP process is not running.');
      }
      const response = await new Promise<JsonRpcResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`MCP request "${method}" timed out after ${Math.round(timeoutMs / 1000)}s.`));
        }, timeoutMs);
        timer.unref();
        this.pending.set(id, { resolve, reject, timer });
        this.proc!.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
          if (err) {
            this.pending.delete(id);
            clearTimeout(timer);
            reject(err);
          }
        });
      });

      if (response.error !== undefined) {
        throw new Error(response.error.message ?? `MCP error ${response.error.code ?? ''}`);
      }
      return response.result ?? {};
    }

    const url = this.options.config.url?.trim() ?? '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();

    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(this.sessionId !== undefined ? { 'mcp-session-id': this.sessionId } : {}),
          ...buildAuthHeaders(this.options.config.authHeaderName, this.options.secret?.authToken),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const returnedSessionId = res.headers.get('mcp-session-id');
      if (returnedSessionId && returnedSessionId.trim() !== '') {
        this.sessionId = returnedSessionId.trim();
      }

      const rawText = await res.text();
      if (!res.ok) {
        const snippet = rawText.trim().slice(0, 220);
        throw new Error(`HTTP ${res.status}${snippet !== '' ? `: ${snippet}` : ''}`);
      }

      const parsed = parseMcpHttpBody(res.headers.get('content-type') ?? '', rawText, id);
      if (parsed === null) {
        return {};
      }
      if (parsed.error !== undefined) {
        throw new Error(parsed.error.message ?? `MCP error ${parsed.error.code ?? ''}`);
      }
      return parsed.result ?? {};
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(`MCP request "${method}" timed out after ${Math.round(timeoutMs / 1000)}s.`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
