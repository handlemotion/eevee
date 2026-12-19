import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, isAbsolute } from 'node:path';
import { McpAuthError, parseWwwAuthenticate, type WwwAuthenticateChallenge } from './oauth.js';
import type { McpRawTool, McpServerConfig, McpServerSecret, McpToolExecutionResult } from './types.js';

const PROTOCOL_VERSION = '2025-06-18';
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
  protocolVersion?: string;
  resolvedTransport?: 'http' | 'sse' | 'stdio';
}

export interface McpClientOptions {
  config: McpServerConfig;
  secret?: McpServerSecret;
  fetchImpl?: typeof fetch;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  /**
   * Called before remote requests (force=false) or after a 401 (force=true)
   * to supply a fresh access token (e.g. via OAuth refresh_token grant).
   * Return the new token string, or undefined if no refresh is possible.
   */
  resolveAccessToken?: (forceRefresh: boolean) => Promise<string | undefined>;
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

export function buildSubprocessEnv(
  extraEnv?: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (platform === 'win32') {
    return {
      ...baseEnv,
      ...(extraEnv ?? {}),
    };
  }
  const extraPaths = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const currentPath = baseEnv.PATH ?? '';
  const merged = new Set(
    [...currentPath.split(':'), ...extraPaths].map((p) => p.trim()).filter((p) => p !== ''),
  );
  return {
    ...baseEnv,
    PATH: [...merged].join(':'),
    ...(extraEnv ?? {}),
  };
}

interface PendingRpc {
  resolve: (msg: JsonRpcResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class McpSessionExpiredError extends Error {
  constructor() {
    super('MCP session expired');
    this.name = 'McpSessionExpiredError';
  }
}

class McpMethodNotAllowedError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'McpMethodNotAllowedError';
  }
}

function shouldFallbackToSse(serverUrl: string, status: number): boolean {
  if (status === 405) return true;
  if (status === 404) {
    try {
      const path = new URL(serverUrl).pathname.toLowerCase();
      return path === '/sse' || path.endsWith('/sse') || path.endsWith('/sse/');
    } catch {
      return false;
    }
  }
  return false;
}

function isSameOriginUrl(baseUrl: string, targetUrl: string): boolean {
  try {
    return new URL(baseUrl).origin === new URL(targetUrl).origin;
  } catch {
    return false;
  }
}

function formatAuthErrorMessage(status: number, challenge?: WwwAuthenticateChallenge, rawText?: string): string {
  if (challenge?.errorDescription) return challenge.errorDescription;
  if (challenge?.error === 'invalid_token') return 'Authentication token expired or was rejected. Sign in again.';
  if (status === 401) return 'Authentication required. Sign in to connect this MCP server.';
  if (status === 403) return 'Access denied or additional OAuth scopes required.';
  const snippet = (rawText ?? '').trim().slice(0, 220);
  return `HTTP ${status}${snippet !== '' ? `: ${snippet}` : ''}`;
}

/**
 * Zero-dependency MCP client supporting Streamable HTTP (`http`), legacy
 * HTTP+SSE (`sse`, with automatic fallback from `http`), and local subprocess
 * (`stdio`) transports, plus OAuth 2.1 bearer refresh and 401 challenge detection.
 */
export class McpClient {
  private nextId = 1;
  private sessionId: string | undefined;
  private negotiatedProtocolVersion: string | undefined;
  private activeTransport: 'http' | 'sse' | 'stdio';
  private proc: ChildProcessWithoutNullStreams | undefined;
  private stdoutBuffer = '';
  private stderrTail = '';
  private sseAbort: AbortController | undefined;
  private sseEndpointUrl: string | undefined;
  private sseEndpointPromise: Promise<string> | undefined;
  private sseEndpointResolve: ((url: string) => void) | undefined;
  private sseEndpointReject: ((err: Error) => void) | undefined;
  private sseBuffer = '';
  private pending = new Map<number, PendingRpc>();
  private closed = false;
  private isReinitializing = false;

  private readonly fetchImpl: typeof fetch;
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;

  constructor(private readonly options: McpClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.activeTransport = options.config.transport;
  }

  async connectAndListTools(): Promise<McpHandshakeResult> {
    this.closed = false;
    this.sessionId = undefined;
    this.negotiatedProtocolVersion = undefined;
    this.activeTransport = this.options.config.transport;

    if (this.activeTransport === 'stdio') {
      this.spawnStdioProcess();
    } else {
      const url = this.options.config.url?.trim() ?? '';
      if (!/^https?:\/\//i.test(url)) {
        throw new Error('MCP server URL must start with http:// or https://');
      }
      if (this.activeTransport === 'sse') {
        await this.openSseTransport(url);
      }
    }

    let initResult: Record<string, unknown>;
    try {
      initResult = await this.performInitialize();
    } catch (error) {
      if (
        this.activeTransport === 'http' &&
        error instanceof McpMethodNotAllowedError &&
        this.options.config.url &&
        shouldFallbackToSse(this.options.config.url.trim(), error.status)
      ) {
        this.activeTransport = 'sse';
        await this.openSseTransport(this.options.config.url.trim());
        initResult = await this.performInitialize();
      } else {
        throw error;
      }
    }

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

    return {
      serverInfo,
      tools,
      ...(this.negotiatedProtocolVersion ? { protocolVersion: this.negotiatedProtocolVersion } : {}),
      resolvedTransport: this.activeTransport,
    };
  }

  private async performInitialize(): Promise<Record<string, unknown>> {
    const initResult = await this.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'granola-desktop', version: '0.1.0' },
      },
      this.connectTimeoutMs,
    );
    if (typeof initResult.protocolVersion === 'string' && initResult.protocolVersion.trim() !== '') {
      this.negotiatedProtocolVersion = initResult.protocolVersion.trim();
    } else {
      this.negotiatedProtocolVersion = PROTOCOL_VERSION;
    }
    return initResult;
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

    this.failAllPending(new Error('MCP client closed.'));

    if (this.sseAbort !== undefined) {
      this.sseAbort.abort();
      this.sseAbort = undefined;
    }
    if (this.sseEndpointReject !== undefined) {
      this.sseEndpointReject(new Error('MCP client closed.'));
      this.sseEndpointResolve = undefined;
      this.sseEndpointReject = undefined;
    }
    this.sseEndpointUrl = undefined;
    this.sseEndpointPromise = undefined;

    if (this.activeTransport === 'stdio' && this.proc !== undefined) {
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

    if (this.activeTransport === 'http' && this.sessionId !== undefined && this.options.config.url) {
      const sessionId = this.sessionId;
      this.sessionId = undefined;
      const authHeaders = await this.buildRequestAuthHeaders(false, false);
      await this.fetchImpl(this.options.config.url, {
        method: 'DELETE',
        headers: {
          'mcp-session-id': sessionId,
          ...(this.negotiatedProtocolVersion ? { 'mcp-protocol-version': this.negotiatedProtocolVersion } : {}),
          ...authHeaders,
        },
      }).catch(() => undefined);
    }
  }

  private async buildRequestAuthHeaders(
    forceRefresh: boolean,
    allowRefresh = true,
  ): Promise<Record<string, string>> {
    const authMode = this.options.config.authMode ?? 'auto';
    if (authMode === 'none') return {};

    // Static token mode or auto mode with a saved static token takes priority over OAuth.
    if (authMode === 'token' || (authMode === 'auto' && this.options.secret?.authToken?.trim())) {
      return buildAuthHeaders(this.options.config.authHeaderName, this.options.secret?.authToken);
    }

    if (allowRefresh && this.options.resolveAccessToken) {
      const refreshed = await this.options.resolveAccessToken(forceRefresh);
      if (refreshed) {
        return { Authorization: `Bearer ${refreshed}` };
      }
      if (forceRefresh) return {};
    }

    const accessToken = this.options.secret?.oauth?.tokens?.accessToken;
    if (accessToken?.trim()) {
      return { Authorization: `Bearer ${accessToken.trim()}` };
    }
    return {};
  }

  private async openSseTransport(url: string, hasRetriedAuth = false, preRefreshedToken?: string): Promise<void> {
    if (this.sseAbort !== undefined) {
      this.sseAbort.abort();
    }
    const controller = new AbortController();
    this.sseAbort = controller;
    this.sseEndpointUrl = undefined;
    this.sseBuffer = '';

    this.sseEndpointPromise = new Promise<string>((resolve, reject) => {
      this.sseEndpointResolve = resolve;
      this.sseEndpointReject = reject;
    });

    const connectTimer = setTimeout(() => {
      if (!this.sseEndpointUrl) {
        this.sseEndpointReject?.(new Error(`SSE stream timed out waiting for endpoint event.`));
        this.sseEndpointResolve = undefined;
        this.sseEndpointReject = undefined;
        controller.abort();
      }
    }, this.connectTimeoutMs);
    connectTimer.unref();

    const authHeaders = preRefreshedToken
      ? { Authorization: `Bearer ${preRefreshedToken}` }
      : await this.buildRequestAuthHeaders(false);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          'cache-control': 'no-cache',
          ...authHeaders,
        },
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(connectTimer);
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(`MCP SSE connection timed out after ${Math.round(this.connectTimeoutMs / 1000)}s.`);
      }
      throw error;
    }

    if (res.status === 401 || res.status === 403) {
      clearTimeout(connectTimer);
      const wwwAuth = res.headers.get('www-authenticate');
      const challenge = parseWwwAuthenticate(wwwAuth);
      if (res.status === 401 && !hasRetriedAuth && this.options.resolveAccessToken) {
        const refreshed = await this.options.resolveAccessToken(true);
        if (refreshed) {
          await this.openSseTransport(url, true, refreshed);
          return;
        }
      }
      const rawText = await res.text().catch(() => '');
      throw new McpAuthError(formatAuthErrorMessage(res.status, challenge, rawText), res.status, challenge);
    }

    if (!res.ok) {
      clearTimeout(connectTimer);
      const rawText = await res.text().catch(() => '');
      const snippet = rawText.trim().slice(0, 220);
      throw new Error(`SSE HTTP ${res.status}${snippet !== '' ? `: ${snippet}` : ''}`);
    }

    if (!res.body) {
      clearTimeout(connectTimer);
      throw new Error('SSE endpoint returned an empty response body.');
    }

    // Consume SSE events in the background until close() aborts the stream.
    void this.readSseStream(url, res.body, connectTimer);

    await this.sseEndpointPromise;
  }

  private async readSseStream(
    baseUrl: string,
    body: ReadableStream<Uint8Array>,
    connectTimer: NodeJS.Timeout,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          this.sseBuffer += decoder.decode(value, { stream: true });
          this.drainSseBuffer(baseUrl, connectTimer);
        }
      }
      this.sseBuffer += decoder.decode();
      this.drainSseBuffer(baseUrl, connectTimer);
      if (!this.closed) {
        const err = new Error('MCP SSE stream closed by server.');
        if (!this.sseEndpointUrl) {
          this.sseEndpointReject?.(err);
          this.sseEndpointResolve = undefined;
          this.sseEndpointReject = undefined;
        }
        this.failAllPending(err);
      }
    } catch (error) {
      if (!this.closed) {
        const err = error instanceof Error ? error : new Error(String(error));
        if (!this.sseEndpointUrl) {
          this.sseEndpointReject?.(err);
          this.sseEndpointResolve = undefined;
          this.sseEndpointReject = undefined;
        }
        this.failAllPending(err);
      }
    } finally {
      clearTimeout(connectTimer);
      reader.releaseLock();
    }
  }

  private drainSseBuffer(baseUrl: string, connectTimer: NodeJS.Timeout): void {
    // Normalize CRLF chunks into LF so event delimiters always match `\n\n`.
    this.sseBuffer = this.sseBuffer.replace(/\r\n/g, '\n');
    let sepIdx = this.sseBuffer.indexOf('\n\n');
    while (sepIdx !== -1) {
      const rawEvent = this.sseBuffer.slice(0, sepIdx);
      this.sseBuffer = this.sseBuffer.slice(sepIdx + 2);
      sepIdx = this.sseBuffer.indexOf('\n\n');
      this.handleSseEvent(baseUrl, rawEvent, connectTimer);
    }
  }

  private handleSseEvent(baseUrl: string, rawEvent: string, connectTimer: NodeJS.Timeout): void {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of rawEvent.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    const data = dataLines.join('\n').trim();
    if (data === '') return;

    if (eventName === 'endpoint') {
      clearTimeout(connectTimer);
      try {
        const resolved = new URL(data, baseUrl).toString();
        if (!isSameOriginUrl(baseUrl, resolved)) {
          throw new Error('SSE endpoint URL must match the MCP server origin.');
        }
        this.sseEndpointUrl = resolved;
        this.sseEndpointResolve?.(resolved);
        this.sseEndpointResolve = undefined;
        this.sseEndpointReject = undefined;
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        this.sseEndpointReject?.(err);
        this.sseEndpointResolve = undefined;
        this.sseEndpointReject = undefined;
      }
      return;
    }

    if (data === '[DONE]') return;
    try {
      const msg = JSON.parse(data) as JsonRpcResponse;
      if (msg && typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry !== undefined) {
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      }
    } catch {
      // Ignore non-JSON SSE frames.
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

    // Ensure desktop apps can also find sibling node/python binaries when given an absolute command.
    if (isAbsolute(command) && existsSync(command)) {
      const binDir = dirname(command);
      const pathKey = process.platform === 'win32' ? (Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path') : 'PATH';
      env[pathKey] = env[pathKey] ? `${binDir}${delimiter}${env[pathKey]}` : binDir;
    }

    // On Windows, bare commands like `npx`, `pnpm`, or `.cmd`/`.bat` wrappers need shell execution.
    const needsWindowsShell =
      process.platform === 'win32' && (!command.toLowerCase().endsWith('.exe') || /\.(cmd|bat)$/i.test(command));

    const proc = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: needsWindowsShell,
      windowsHide: true,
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

    if (this.activeTransport === 'stdio') {
      if (this.proc === undefined || this.proc.killed) return;
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
      return;
    }

    const url =
      this.activeTransport === 'sse'
        ? this.sseEndpointUrl ?? ''
        : this.options.config.url?.trim() ?? '';
    if (url === '') return;
    const authHeaders = await this.buildRequestAuthHeaders(false);
    await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(this.sessionId !== undefined ? { 'mcp-session-id': this.sessionId } : {}),
        ...(this.negotiatedProtocolVersion ? { 'mcp-protocol-version': this.negotiatedProtocolVersion } : {}),
        ...authHeaders,
      },
      body: JSON.stringify(payload),
    }).catch(() => undefined);
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.requestOnce(method, params, timeoutMs, false);
    } catch (error) {
      // Streamable HTTP spec: HTTP 404 on an active session means the server
      // dropped/expired the session; re-initialize once and retry cleanly.
      if (
        error instanceof McpSessionExpiredError &&
        this.activeTransport === 'http' &&
        !this.isReinitializing &&
        method !== 'initialize'
      ) {
        this.isReinitializing = true;
        try {
          this.sessionId = undefined;
          await this.performInitialize();
          await this.notify('notifications/initialized');
        } finally {
          this.isReinitializing = false;
        }
        return await this.requestOnce(method, params, timeoutMs, false);
      }
      throw error;
    }
  }

  private async requestOnce(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    hasRetriedAuth: boolean,
    preRefreshedToken?: string,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0' as const, id, method, params };

    if (this.activeTransport === 'stdio') {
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

    if (this.activeTransport === 'sse') {
      const endpointUrl = this.sseEndpointUrl;
      if (!endpointUrl) {
        throw new Error('MCP SSE endpoint is not connected.');
      }
      const authHeaders = preRefreshedToken
        ? { Authorization: `Bearer ${preRefreshedToken}` }
        : await this.buildRequestAuthHeaders(false);

      const responsePromise = new Promise<JsonRpcResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`MCP request "${method}" timed out after ${Math.round(timeoutMs / 1000)}s.`));
        }, timeoutMs);
        timer.unref();
        this.pending.set(id, { resolve, reject, timer });
      });

      const controller = new AbortController();
      const postTimer = setTimeout(() => controller.abort(), timeoutMs);
      postTimer.unref();

      let postRes: Response;
      try {
        postRes = await this.fetchImpl(endpointUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...authHeaders,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch (error) {
        clearTimeout(postTimer);
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
        }
        if (error instanceof Error && error.name === 'AbortError') {
          throw new Error(`MCP request "${method}" timed out after ${Math.round(timeoutMs / 1000)}s.`);
        }
        throw error;
      } finally {
        clearTimeout(postTimer);
      }

      if (postRes.status === 401 || postRes.status === 403) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
        }
        const challenge = parseWwwAuthenticate(postRes.headers.get('www-authenticate'));
        if (postRes.status === 401 && !hasRetriedAuth && this.options.resolveAccessToken) {
          const refreshed = await this.options.resolveAccessToken(true);
          if (refreshed) {
            return await this.requestOnce(method, params, timeoutMs, true, refreshed);
          }
        }
        const rawText = await postRes.text().catch(() => '');
        throw new McpAuthError(formatAuthErrorMessage(postRes.status, challenge, rawText), postRes.status, challenge);
      }

      if (!postRes.ok) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
        }
        const rawText = await postRes.text().catch(() => '');
        const snippet = rawText.trim().slice(0, 220);
        throw new Error(`HTTP ${postRes.status}${snippet !== '' ? `: ${snippet}` : ''}`);
      }

      // Some SSE servers respond inline to the POST with JSON instead of pushing over the SSE stream.
      const contentType = postRes.headers.get('content-type') ?? '';
      if (contentType.toLowerCase().includes('application/json')) {
        const rawText = await postRes.text();
        if (rawText.trim() !== '') {
          const parsed = parseMcpHttpBody(contentType, rawText, id);
          if (parsed !== null) {
            const entry = this.pending.get(id);
            if (entry) {
              this.pending.delete(id);
              clearTimeout(entry.timer);
            }
            if (parsed.error !== undefined) {
              throw new Error(parsed.error.message ?? `MCP error ${parsed.error.code ?? ''}`);
            }
            return parsed.result ?? {};
          }
        }
      }

      const response = await responsePromise;
      if (response.error !== undefined) {
        throw new Error(response.error.message ?? `MCP error ${response.error.code ?? ''}`);
      }
      return response.result ?? {};
    }

    const url = this.options.config.url?.trim() ?? '';
    const authHeaders = preRefreshedToken
      ? { Authorization: `Bearer ${preRefreshedToken}` }
      : await this.buildRequestAuthHeaders(false);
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
          ...(this.negotiatedProtocolVersion && method !== 'initialize'
            ? { 'mcp-protocol-version': this.negotiatedProtocolVersion }
            : {}),
          ...authHeaders,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const returnedSessionId = res.headers.get('mcp-session-id');
      if (returnedSessionId && returnedSessionId.trim() !== '') {
        this.sessionId = returnedSessionId.trim();
      }

      if (res.status === 401 || res.status === 403) {
        const challenge = parseWwwAuthenticate(res.headers.get('www-authenticate'));
        if (res.status === 401 && !hasRetriedAuth && this.options.resolveAccessToken) {
          const refreshed = await this.options.resolveAccessToken(true);
          if (refreshed) {
            return await this.requestOnce(method, params, timeoutMs, true, refreshed);
          }
        }
        const rawText = await res.text().catch(() => '');
        throw new McpAuthError(formatAuthErrorMessage(res.status, challenge, rawText), res.status, challenge);
      }

      if (res.status === 404 && this.sessionId !== undefined && method !== 'initialize') {
        throw new McpSessionExpiredError();
      }

      const rawText = await res.text();
      if (!res.ok) {
        if (method === 'initialize' && (res.status === 405 || res.status === 404)) {
          const snippet = rawText.trim().slice(0, 220);
          throw new McpMethodNotAllowedError(
            res.status,
            `HTTP ${res.status}${snippet !== '' ? `: ${snippet}` : ''}`,
          );
        }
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
