import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { sanitizeSchemaForGemini } from '../mcp/client.js';

const execFileAsync = promisify(execFile);

const PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_CALL_TIMEOUT_MS = 45_000;
const MAX_TOOL_PAGES = 10;
const MAX_TEXT_CHARS = 24_000;
const MAX_IMAGE_BASE64_CHARS = 6_000_000;

export const CUA_QUICKSTART_URL = 'https://cua.ai/docs/cua-driver/quickstart';

/**
 * Deprecated or housekeeping tools excluded from the multimodal agent's
 * declaration list so the model stays focused on GUI & browser automation.
 */
export const EXCLUDED_CUA_TOOLS = new Set<string>([
  'get_accessibility_tree',
  'install_ffmpeg',
  'replay_trajectory',
  'check_for_update',
  'install_extension',
  'set_agent_cursor_theme',
  'set_agent_cursor_motion',
  'set_agent_cursor_badge',
  'set_agent_cursor_enabled',
  'get_agent_cursor_state',
  'start_recording',
  'stop_recording',
  'get_recording_state',
  'set_config',
  'get_config',
  'list_sessions',
  'get_session',
  'start_session',
  'end_session',
  'parse_visual_regions',
]);

export interface CuaDriverStatus {
  installed: boolean;
  binaryPath?: string;
  version?: string;
  permissions: 'granted' | 'missing' | 'unknown' | 'not_applicable';
  daemonRunning?: boolean;
  detail?: string;
}

export interface CuaRawTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface CuaGeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface CuaToolImage {
  mimeType: string;
  dataBase64: string;
}

export interface CuaToolCallResult {
  isError: boolean;
  text: string;
  images: CuaToolImage[];
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

/**
 * Locates the `cua-driver` binary cross-platform.
 * Checks explicit overrides, common install locations (important because packaged
 * macOS Electron apps often inherit a minimal PATH), and PATH directories.
 */
export function findCuaDriverBinary(customPath?: string): string | undefined {
  const candidates: string[] = [];
  if (customPath?.trim()) candidates.push(customPath.trim());
  const envBin = process.env.CUA_DRIVER_BIN?.trim();
  if (envBin) candidates.push(envBin);

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim();
    if (localAppData) {
      candidates.push(join(localAppData, 'cua-driver', 'cua-driver.exe'));
      candidates.push(join(localAppData, 'Programs', 'cua-driver', 'cua-driver.exe'));
    }
    candidates.push(join(homedir(), '.local', 'bin', 'cua-driver.exe'));
  } else {
    candidates.push(join(homedir(), '.local', 'bin', 'cua-driver'));
    candidates.push('/opt/homebrew/bin/cua-driver');
    candidates.push('/usr/local/bin/cua-driver');
    candidates.push('/usr/bin/cua-driver');
  }

  const exeName = process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver';
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed) candidates.push(join(trimmed, exeName));
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function parsePermissionStatusJson(raw: string): Pick<CuaDriverStatus, 'permissions' | 'daemonRunning' | 'detail'> {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const daemonRunning = typeof parsed.daemon_running === 'boolean' ? parsed.daemon_running : undefined;
    const detail =
      typeof parsed.next_step === 'string' && parsed.next_step.trim()
        ? parsed.next_step.trim()
        : typeof parsed.reason === 'string' && parsed.reason.trim()
          ? parsed.reason.trim()
          : undefined;

    const statusStr = typeof parsed.status === 'string' ? parsed.status.toLowerCase() : '';
    const accessibility =
      typeof parsed.accessibility === 'boolean'
        ? parsed.accessibility
        : typeof parsed.accessibility === 'string'
          ? parsed.accessibility.toLowerCase() === 'granted'
          : undefined;
    const screenRecording =
      typeof parsed.screen_recording === 'boolean'
        ? parsed.screen_recording
        : typeof parsed.screen_recording === 'string'
          ? parsed.screen_recording.toLowerCase() === 'granted'
          : typeof parsed.screenRecording === 'boolean'
            ? parsed.screenRecording
            : undefined;

    let permissions: CuaDriverStatus['permissions'] = 'unknown';
    if (accessibility === true && screenRecording === true) {
      permissions = 'granted';
    } else if (accessibility === false || screenRecording === false) {
      permissions = 'missing';
    } else if (statusStr === 'granted' || statusStr === 'ok' || statusStr === 'ready') {
      permissions = 'granted';
    } else if (statusStr === 'missing' || statusStr === 'denied' || statusStr === 'partial') {
      permissions = 'missing';
    }

    return {
      permissions,
      ...(daemonRunning !== undefined ? { daemonRunning } : {}),
      ...(detail ? { detail } : {}),
    };
  } catch {
    return { permissions: 'unknown' };
  }
}

/**
 * Probes whether `cua-driver` is installed, its version, and (on macOS)
 * whether Accessibility & Screen Recording permissions are granted.
 * Uses short timeouts and never blocks startup if TCC isn't granted yet.
 */
export async function probeCuaDriverStatus(options?: {
  binaryPath?: string;
  checkPermissions?: boolean;
}): Promise<CuaDriverStatus> {
  const binaryPath = findCuaDriverBinary(options?.binaryPath);
  if (!binaryPath) {
    return {
      installed: false,
      permissions: process.platform === 'darwin' ? 'unknown' : 'not_applicable',
      detail: 'Cua Driver is not installed.',
    };
  }

  let version: string | undefined;
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['--version'], {
      timeout: 3_000,
      windowsHide: true,
    });
    const combined = `${stdout}\n${stderr}`.trim();
    const match = combined.match(/cua-driver\s+([^\s]+)/i);
    version = match?.[1] ?? (combined.split('\n')[0]?.trim() || undefined);
  } catch (err) {
    return {
      installed: false,
      binaryPath,
      permissions: process.platform === 'darwin' ? 'unknown' : 'not_applicable',
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  if (process.platform !== 'darwin' || options?.checkPermissions === false) {
    return {
      installed: true,
      binaryPath,
      ...(version ? { version } : {}),
      permissions: process.platform === 'darwin' ? 'unknown' : 'not_applicable',
    };
  }

  try {
    const { stdout } = await execFileAsync(binaryPath, ['permissions', 'status', '--json'], {
      timeout: 4_000,
      windowsHide: true,
    });
    const perm = parsePermissionStatusJson(stdout);
    return {
      installed: true,
      binaryPath,
      ...(version ? { version } : {}),
      ...perm,
    };
  } catch {
    return {
      installed: true,
      binaryPath,
      ...(version ? { version } : {}),
      permissions: 'unknown',
      detail: 'Could not read macOS permissions status.',
    };
  }
}

/**
 * Spawns `cua-driver permissions grant` detached so the user can approve
 * Accessibility and Screen Recording in System Settings.
 */
export function launchCuaPermissionsGrant(binaryPath?: string): boolean {
  const bin = findCuaDriverBinary(binaryPath);
  if (!bin) return false;
  try {
    const child = spawn(bin, ['permissions', 'grant'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Filters out deprecated/housekeeping Cua tools and converts schemas for Gemini. */
export function filterAndBuildCuaDeclarations(rawTools: CuaRawTool[]): {
  tools: CuaRawTool[];
  declarations: CuaGeminiFunctionDeclaration[];
} {
  const tools = rawTools.filter((t) => typeof t.name === 'string' && t.name.trim() !== '' && !EXCLUDED_CUA_TOOLS.has(t.name));
  const declarations: CuaGeminiFunctionDeclaration[] = tools.map((tool) => ({
    name: tool.name,
    description: (tool.description ?? `Execute ${tool.name} via Cua Driver.`).slice(0, 1024),
    parameters: sanitizeSchemaForGemini(tool.inputSchema),
  }));
  return { tools, declarations };
}

function truncateText(text: string): string {
  if (text.length <= MAX_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_TEXT_CHARS)}\n…[truncated ${text.length - MAX_TEXT_CHARS} chars]`;
}

/**
 * Normalizes MCP `tools/call` output from Cua Driver while PRESERVING
 * image blocks (screenshots) so the multimodal desktop agent can see the screen.
 */
export function normalizeCuaToolResult(raw: Record<string, unknown> | undefined): CuaToolCallResult {
  if (!raw) return { isError: false, text: 'ok', images: [] };
  const isError = raw.isError === true;
  const images: CuaToolImage[] = [];
  const textParts: string[] = [];

  const content = Array.isArray(raw.content) ? raw.content : [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const block = item as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
    } else if (block.type === 'image' && typeof block.data === 'string' && block.data.length > 0) {
      const mimeType = typeof block.mimeType === 'string' && block.mimeType.trim() ? block.mimeType.trim() : 'image/png';
      if (block.data.length <= MAX_IMAGE_BASE64_CHARS) {
        images.push({ mimeType, dataBase64: block.data });
      } else {
        textParts.push(`[Image (${mimeType}) omitted: exceeds size limit]`);
      }
    } else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const resource = block.resource as Record<string, unknown>;
      if (typeof resource.text === 'string') {
        textParts.push(resource.text);
      } else if (typeof resource.uri === 'string') {
        textParts.push(`[Resource: ${resource.uri}]`);
      }
    }
  }

  if (textParts.length === 0 && raw.structuredContent !== undefined && raw.structuredContent !== null) {
    try {
      textParts.push(JSON.stringify(raw.structuredContent));
    } catch {
      textParts.push(String(raw.structuredContent));
    }
  }

  const combinedText = truncateText(textParts.join('\n').trim());
  return {
    isError,
    text: combinedText || (images.length > 0 ? `[Returned ${images.length} screenshot(s)]` : isError ? 'Tool call failed.' : 'ok'),
    images,
  };
}

export interface CuaMcpSessionOptions {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
}

export interface CuaMcpSessionLike {
  connect(): Promise<void>;
  getTools(): { tools: CuaRawTool[]; declarations: CuaGeminiFunctionDeclaration[] };
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<CuaToolCallResult>;
  close(): Promise<void>;
}

/**
 * Stdio MCP client session talking directly to `cua-driver mcp`.
 * Uses newline-delimited JSON-RPC 2.0 (`protocolVersion: '2025-06-18'`).
 */
export class CuaMcpSession implements CuaMcpSessionLike {
  private proc: ChildProcessWithoutNullStreams | undefined;
  private stdoutBuffer = '';
  private stderrTail = '';
  private nextId = 1;
  private closed = false;
  private rawTools: CuaRawTool[] = [];
  private filteredTools: CuaRawTool[] = [];
  private declarations: CuaGeminiFunctionDeclaration[] = [];
  private sessionStarted = false;
  private readonly pending = new Map<
    number,
    {
      resolve: (res: JsonRpcResponse) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(private readonly options: CuaMcpSessionOptions = {}) {}

  async connect(): Promise<void> {
    if (this.proc) return;
    const command = this.options.command ?? findCuaDriverBinary();
    if (!command) {
      throw new Error('Cua Driver is not installed. Install it from https://cua.ai/docs/cua-driver/quickstart');
    }
    const args = this.options.args ?? ['mcp'];
    const connectTimeoutMs = this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

    const proc = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(this.options.env ?? {}) },
      windowsHide: true,
    });
    this.proc = proc;

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => this.handleStdout(chunk));

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });

    proc.on('error', (error) => {
      this.failAllPending(new Error(`Failed to launch "${command}": ${error.message}`));
    });

    proc.on('close', (code, signal) => {
      this.proc = undefined;
      if (!this.closed) {
        const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : '';
        this.failAllPending(new Error(`cua-driver mcp exited (${code ?? signal ?? 'unknown'})${detail}`));
      }
    });

    await this.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'eevee-desktop', version: '0.1.0' },
      },
      connectTimeoutMs,
    );
    await this.notify('notifications/initialized');

    const discovered: CuaRawTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await this.request(
        'tools/list',
        cursor ? { cursor } : {},
        connectTimeoutMs,
      );
      const pageTools = Array.isArray(result.tools) ? (result.tools as CuaRawTool[]) : [];
      discovered.push(...pageTools);
      const nextCursor = typeof result.nextCursor === 'string' && result.nextCursor.trim() ? result.nextCursor.trim() : undefined;
      if (!nextCursor) break;
      cursor = nextCursor;
    }

    this.rawTools = discovered;
    const filtered = filterAndBuildCuaDeclarations(discovered);
    this.filteredTools = filtered.tools;
    this.declarations = filtered.declarations;

    if (discovered.some((t) => t.name === 'start_session')) {
      try {
        await this.request('tools/call', { name: 'start_session', arguments: {} }, 5_000);
        this.sessionStarted = true;
      } catch {
        // Optional lifecycle hook; continue even if start_session is unavailable.
      }
    }
  }

  getTools(): { tools: CuaRawTool[]; declarations: CuaGeminiFunctionDeclaration[] } {
    return {
      tools: this.filteredTools,
      declarations: this.declarations,
    };
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<CuaToolCallResult> {
    if (options?.signal?.aborted) {
      throw new Error('Task cancelled.');
    }
    const timeoutMs = options?.timeoutMs ?? this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    const result = await this.request(
      'tools/call',
      { name, arguments: args ?? {} },
      timeoutMs,
      options?.signal,
    );
    return normalizeCuaToolResult(result);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    const proc = this.proc;
    if (proc && this.sessionStarted && !proc.killed) {
      this.sessionStarted = false;
      try {
        await Promise.race([
          this.sendRawRequest('tools/call', { name: 'end_session', arguments: {} }, 2_000),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
      } catch {
        // Best-effort cleanup.
      }
    }

    this.failAllPending(new Error('Cua MCP session closed.'));
    this.proc = undefined;

    if (proc && !proc.killed) {
      try {
        proc.stdin.end();
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 1_500);
        killTimer.unref();
        proc.once('close', () => {
          clearTimeout(killTimer);
          resolve();
        });
        try {
          proc.kill('SIGTERM');
        } catch {
          clearTimeout(killTimer);
          resolve();
        }
      });
    }
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIdx = this.stdoutBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIdx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
      newlineIdx = this.stdoutBuffer.indexOf('\n');
      if (!line || !line.startsWith('{')) continue;
      try {
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            entry.resolve(msg);
          }
        }
      } catch {
        // Ignore non-JSON log lines on stdout.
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
    if (!this.proc || this.proc.killed) return;
    const payload = {
      jsonrpc: '2.0' as const,
      method,
      ...(params ? { params } : {}),
    };
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const response = await this.sendRawRequest(method, params, timeoutMs, signal);
    if (response.error) {
      throw new Error(response.error.message ?? `MCP error ${response.error.code ?? ''}`);
    }
    return response.result ?? {};
  }

  private sendRawRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<JsonRpcResponse> {
    if (!this.proc || this.proc.killed) {
      return Promise.reject(new Error('cua-driver mcp process is not running.'));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error('Task cancelled.'));
    }

    const id = this.nextId++;
    const payload = { jsonrpc: '2.0' as const, id, method, params };

    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const cleanupAbort = () => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const timer = setTimeout(() => {
        cleanupAbort();
        this.pending.delete(id);
        reject(new Error(`Cua MCP "${method}" timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      timer.unref();

      const onAbort = signal
        ? () => {
            clearTimeout(timer);
            this.pending.delete(id);
            reject(new Error('Task cancelled.'));
          }
        : undefined;

      if (signal && onAbort) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: (res) => {
          cleanupAbort();
          resolve(res);
        },
        reject: (err) => {
          cleanupAbort();
          reject(err);
        },
        timer,
      });

      this.proc!.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          cleanupAbort();
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }
}
