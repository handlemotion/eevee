// Zero-dependency Workers-compatible remote MCP client (Streamable HTTP + legacy SSE fallback).
// Used by Eevee cloud tool calls and connection discovery/probing.

import { McpAuthError, parseWwwAuthenticate, type WwwAuthenticateChallenge } from './oauth.js';
import type { CloudMcpRawTool, CloudMcpToolExecutionResult, CloudMcpTransport } from './types.js';

const PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_CONNECT_TIMEOUT_MS = 12_000;
const DEFAULT_CALL_TIMEOUT_MS = 25_000;
const MAX_TOOL_PAGES = 20;
const MAX_RESULT_CHARS = 24_000;

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface RemoteMcpHandshakeResult {
  serverInfo: { name?: string; version?: string };
  tools: CloudMcpRawTool[];
  protocolVersion: string;
  resolvedTransport: CloudMcpTransport;
}

export interface RemoteMcpClientOptions {
  url: string;
  transport: CloudMcpTransport;
  /** Returns fresh auth headers; called with `forceRefresh=true` once on 401. */
  getAuthHeaders: (forceRefresh: boolean) => Promise<Record<string, string>>;
  fetchImpl?: typeof fetch;
  /** Optional Workers waitUntil hook so session DELETE teardown does not block tool results. */
  waitUntil?: (promise: Promise<unknown>) => void;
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

function truncateText(text: string): string {
  if (text.length <= MAX_RESULT_CHARS) return text;
  return `${text.slice(0, MAX_RESULT_CHARS)}\n…[truncated ${text.length - MAX_RESULT_CHARS} chars]`;
}

/**
 * Normalizes MCP `tools/call` output into a clean payload for Gemini Live
 * `function_result`, omitting raw binary/base64 blobs.
 */
export function normalizeMcpToolResult(raw: Record<string, unknown> | undefined): CloudMcpToolExecutionResult {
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

  if (parts.length === 1 && (combined.startsWith('{') || combined.startsWith('['))) {
    try {
      const parsed: unknown = JSON.parse(combined);
      return { isError, result: parsed };
    } catch {
      // Plain text fallback.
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
      const nonNull = value.filter((t): t is string => typeof t === 'string' && t !== 'null');
      if (nonNull.length > 0) out.type = nonNull[0];
      if (value.includes('null')) out.nullable = true;
    } else {
      out[key] = value;
    }
  }

  return out;
}

/** Converts an MCP tool `inputSchema` into a Gemini-compatible JSON Schema object. */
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

/** Produces a unique Gemini-safe function name (`^[a-zA-Z_][a-zA-Z0-9_]*$`, <= 64 chars). */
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

/** Slugifies a connection name for `mcp_config.json` keys. */
export function buildMcpServerSlug(serverName: string, usedSlugs: Set<string>): string {
  const base =
    serverName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'mcp-server';
  let candidate = base;
  let counter = 2;
  while (usedSlugs.has(candidate)) {
    candidate = `${base.slice(0, 28)}-${counter}`;
    counter += 1;
  }
  usedSlugs.add(candidate);
  return candidate;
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

interface PendingRpc {
  resolve: (msg: JsonRpcResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Stateless-friendly remote MCP client for Cloudflare Workers.
 * Opens a session, executes initialize + tools/list or tools/call, and cleanly closes it.
 */
export class RemoteMcpClient {
  private nextId = 1;
  private sessionId: string | undefined;
  private negotiatedProtocolVersion = PROTOCOL_VERSION;
  private activeTransport: CloudMcpTransport;
  private sseAbort: AbortController | undefined;
  private sseEndpointUrl: string | undefined;
  private sseEndpointResolve: ((url: string) => void) | undefined;
  private sseEndpointReject: ((err: Error) => void) | undefined;
  private sseBuffer = '';
  private pending = new Map<number, PendingRpc>();
  private closed = false;
  private initialized = false;
  private initPromise: Promise<Record<string, unknown>> | undefined;
  private cachedAuthHeaders: Record<string, string> | undefined;

  private readonly fetchImpl: typeof fetch;
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;

  constructor(private readonly options: RemoteMcpClientOptions) {
    const customFetch = options.fetchImpl;
    this.fetchImpl = (input, init) =>
      customFetch && customFetch !== globalThis.fetch ? customFetch(input, init) : globalThis.fetch(input, init);
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.activeTransport = options.transport;
  }

  private async resolveAuthHeaders(forceRefresh = false): Promise<Record<string, string>> {
    if (!forceRefresh && this.cachedAuthHeaders !== undefined) {
      return this.cachedAuthHeaders;
    }
    const headers = await this.options.getAuthHeaders(forceRefresh);
    this.cachedAuthHeaders = headers;
    return headers;
  }

  private async ensureInitialized(): Promise<Record<string, unknown>> {
    if (this.initialized) return {};
    if (this.initPromise) return this.initPromise;
    const promise = this.initialize()
      .then((res) => {
        this.initialized = true;
        return res;
      })
      .catch((err) => {
        if (this.initPromise === promise) {
          this.initPromise = undefined;
        }
        throw err;
      });
    this.initPromise = promise;
    return promise;
  }

  private async initialize(): Promise<Record<string, unknown>> {
    if (this.activeTransport === 'sse') {
      await this.openSseTransport(this.options.url);
    }

    let initResult: Record<string, unknown>;
    try {
      initResult = await this.performInitialize();
    } catch (error) {
      if (
        this.activeTransport === 'http' &&
        error instanceof McpMethodNotAllowedError &&
        shouldFallbackToSse(this.options.url, error.status)
      ) {
        this.activeTransport = 'sse';
        await this.openSseTransport(this.options.url);
        initResult = await this.performInitialize();
      } else {
        throw error;
      }
    }

    await this.notify('notifications/initialized');
    return initResult;
  }

  async connectAndListTools(): Promise<RemoteMcpHandshakeResult> {
    try {
      const initResult = await this.initialize();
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

      const tools: CloudMcpRawTool[] = [];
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
              tools.push(item as CloudMcpRawTool);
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
        protocolVersion: this.negotiatedProtocolVersion,
        resolvedTransport: this.activeTransport,
      };
    } finally {
      await this.close();
    }
  }

  async probe(): Promise<{ resolvedTransport: CloudMcpTransport }> {
    try {
      await this.initialize();
      await this.request('tools/list', {}, this.connectTimeoutMs);
      return { resolvedTransport: this.activeTransport };
    } finally {
      await this.close();
    }
  }

  /**
   * Executes a tool call on a persistent session, lazily initializing once and
   * deduplicating concurrent `initialize` handshakes across parallel tool calls.
   * Caller must call `close()` when the turn finishes.
   */
  async callTool(name: string, args: Record<string, unknown>): Promise<CloudMcpToolExecutionResult> {
    await this.ensureInitialized();
    const raw = await this.request('tools/call', { name, arguments: args }, this.callTimeoutMs);
    return normalizeMcpToolResult(raw);
  }

  async callToolOnce(name: string, args: Record<string, unknown>): Promise<CloudMcpToolExecutionResult> {
    try {
      await this.ensureInitialized();
      const raw = await this.request('tools/call', { name, arguments: args }, this.callTimeoutMs);
      return normalizeMcpToolResult(raw);
    } finally {
      if (this.options.waitUntil) {
        this.options.waitUntil(this.close());
      } else {
        await this.close();
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.initialized = false;
    this.initPromise = undefined;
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

    if (this.activeTransport === 'http' && this.sessionId !== undefined) {
      const sessionId = this.sessionId;
      this.sessionId = undefined;
      const authHeaders = this.cachedAuthHeaders ?? (await this.options.getAuthHeaders(false).catch(() => ({})));
      await this.fetchImpl(this.options.url, {
        method: 'DELETE',
        headers: {
          'mcp-session-id': sessionId,
          'mcp-protocol-version': this.negotiatedProtocolVersion,
          ...authHeaders,
        },
        signal: AbortSignal.timeout(4_000),
      }).catch(() => undefined);
    }
    this.cachedAuthHeaders = undefined;
  }

  private async performInitialize(): Promise<Record<string, unknown>> {
    const initResult = await this.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'eevee-cloud', version: '0.1.0' },
      },
      this.connectTimeoutMs,
    );
    if (typeof initResult.protocolVersion === 'string' && initResult.protocolVersion.trim() !== '') {
      this.negotiatedProtocolVersion = initResult.protocolVersion.trim();
    }
    return initResult;
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    if (this.activeTransport === 'sse') {
      return this.requestSse(id, payload, timeoutMs);
    }
    return this.requestHttp(id, payload, timeoutMs, false);
  }

  private async notify(method: string): Promise<void> {
    const payload = { jsonrpc: '2.0', method };
    const authHeaders = await this.resolveAuthHeaders(false);
    const targetUrl = this.activeTransport === 'sse' ? this.sseEndpointUrl : this.options.url;
    if (!targetUrl) return;
    await this.fetchImpl(targetUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
        'mcp-protocol-version': this.negotiatedProtocolVersion,
        ...authHeaders,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.connectTimeoutMs),
    }).catch(() => undefined);
  }

  private async requestHttp(
    id: number,
    payload: Record<string, unknown>,
    timeoutMs: number,
    hasRetriedAuth: boolean,
    overrideHeaders?: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const authHeaders = overrideHeaders ?? (await this.resolveAuthHeaders(false));
    const res = await this.fetchImpl(this.options.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
        'mcp-protocol-version': this.negotiatedProtocolVersion,
        ...authHeaders,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const returnedSessionId = res.headers.get('mcp-session-id');
    if (returnedSessionId && returnedSessionId.trim() !== '') {
      this.sessionId = returnedSessionId.trim();
    }

    if (res.status === 401 || res.status === 403) {
      const challenge = parseWwwAuthenticate(res.headers.get('www-authenticate'));
      if (res.status === 401 && !hasRetriedAuth) {
        const refreshedHeaders = await this.resolveAuthHeaders(true);
        if (Object.keys(refreshedHeaders).length > 0 && JSON.stringify(refreshedHeaders) !== JSON.stringify(authHeaders)) {
          return this.requestHttp(id, payload, timeoutMs, true, refreshedHeaders);
        }
      }
      const rawText = await res.text().catch(() => '');
      throw new McpAuthError(formatAuthErrorMessage(res.status, challenge, rawText), res.status, challenge);
    }

    if (res.status === 405 || res.status === 404) {
      const rawText = await res.text().catch(() => '');
      throw new McpMethodNotAllowedError(res.status, `HTTP ${res.status}: ${rawText.trim().slice(0, 180)}`);
    }

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`MCP server returned HTTP ${res.status}${rawText.trim() ? `: ${rawText.trim().slice(0, 220)}` : ''}`);
    }

    const contentType = res.headers.get('content-type') ?? 'application/json';
    const parsed = parseMcpHttpBody(contentType, rawText, id);
    if (!parsed) {
      throw new Error('MCP server returned an empty JSON-RPC response.');
    }
    if (parsed.error) {
      throw new Error(parsed.error.message || `MCP error (${parsed.error.code ?? 'unknown'})`);
    }
    return parsed.result ?? {};
  }

  private async openSseTransport(
    url: string,
    hasRetriedAuth = false,
    overrideHeaders?: Record<string, string>,
  ): Promise<void> {
    if (this.sseAbort !== undefined) {
      this.sseAbort.abort();
    }
    const controller = new AbortController();
    this.sseAbort = controller;
    this.sseEndpointUrl = undefined;
    this.sseBuffer = '';

    const endpointPromise = new Promise<string>((resolve, reject) => {
      this.sseEndpointResolve = resolve;
      this.sseEndpointReject = reject;
    });

    const connectTimer = setTimeout(() => {
      if (!this.sseEndpointUrl) {
        this.sseEndpointReject?.(new Error('SSE stream timed out waiting for endpoint event.'));
        this.sseEndpointResolve = undefined;
        this.sseEndpointReject = undefined;
        controller.abort();
      }
    }, this.connectTimeoutMs);

    const authHeaders = overrideHeaders ?? (await this.resolveAuthHeaders(false));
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
      throw error;
    }

    if (res.status === 401 || res.status === 403) {
      clearTimeout(connectTimer);
      const challenge = parseWwwAuthenticate(res.headers.get('www-authenticate'));
      if (res.status === 401 && !hasRetriedAuth) {
        const refreshedHeaders = await this.resolveAuthHeaders(true);
        if (Object.keys(refreshedHeaders).length > 0 && JSON.stringify(refreshedHeaders) !== JSON.stringify(authHeaders)) {
          await this.openSseTransport(url, true, refreshedHeaders);
          return;
        }
      }
      const rawText = await res.text().catch(() => '');
      throw new McpAuthError(formatAuthErrorMessage(res.status, challenge, rawText), res.status, challenge);
    }

    if (!res.ok || !res.body) {
      clearTimeout(connectTimer);
      const rawText = await res.text().catch(() => '');
      throw new Error(`SSE HTTP ${res.status}${rawText.trim() ? `: ${rawText.trim().slice(0, 220)}` : ''}`);
    }

    void this.readSseStream(url, res.body, connectTimer);
    await endpointPromise;
  }

  private async readSseStream(
    baseUrl: string,
    body: ReadableStream<Uint8Array>,
    connectTimer: ReturnType<typeof setTimeout>,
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

  private drainSseBuffer(baseUrl: string, connectTimer: ReturnType<typeof setTimeout>): void {
    this.sseBuffer = this.sseBuffer.replace(/\r\n/g, '\n');
    let sepIdx = this.sseBuffer.indexOf('\n\n');
    while (sepIdx !== -1) {
      const rawEvent = this.sseBuffer.slice(0, sepIdx);
      this.sseBuffer = this.sseBuffer.slice(sepIdx + 2);
      sepIdx = this.sseBuffer.indexOf('\n\n');
      this.handleSseEvent(baseUrl, rawEvent, connectTimer);
    }
  }

  private handleSseEvent(baseUrl: string, rawEvent: string, connectTimer: ReturnType<typeof setTimeout>): void {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of rawEvent.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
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

  private async requestSse(
    id: number,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    if (!this.sseEndpointUrl) {
      throw new Error('SSE endpoint is not open.');
    }
    const responsePromise = new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP SSE request timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });

    const authHeaders = await this.resolveAuthHeaders(false);
    const res = await this.fetchImpl(this.sseEndpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...authHeaders,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 401 || res.status === 403) {
      const entry = this.pending.get(id);
      if (entry) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
      }
      const challenge = parseWwwAuthenticate(res.headers.get('www-authenticate'));
      const rawText = await res.text().catch(() => '');
      throw new McpAuthError(formatAuthErrorMessage(res.status, challenge, rawText), res.status, challenge);
    }

    if (!res.ok) {
      const entry = this.pending.get(id);
      if (entry) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
      }
      const rawText = await res.text().catch(() => '');
      throw new Error(`MCP SSE POST failed (HTTP ${res.status})${rawText.trim() ? `: ${rawText.trim().slice(0, 220)}` : ''}`);
    }

    const msg = await responsePromise;
    if (msg.error) {
      throw new Error(msg.error.message || `MCP error (${msg.error.code ?? 'unknown'})`);
    }
    return msg.result ?? {};
  }

  private failAllPending(err: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}
