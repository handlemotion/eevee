/**
 * Native typed Eevee tools and `@ai-sdk/mcp` client bridge for Eevee's hosted task engine.
 *
 * - Native tools speak directly to `/v1/task-runtime/:taskId/*` and emit the shared task
 *   markers (`TASK_TODO_MARKER`, `TASK_PAUSE_MARKER`, `TASK_ARTIFACT_MARKER`, etc.) so
 *   web, desktop, and iPhone UIs stay live with zero shell-script wrapper fragility.
 * - Every tool (`bash`, file tools, and every MCP tool) passes through `EeveeSecretGuard`
 *   for blind `{{secret:NAME}}` substitution, payment grant enforcement, and output scrubbing.
 */

import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import {
  TASK_ARTIFACT_MARKER,
  TASK_PAUSE_MARKER,
  TASK_TITLE_MARKER,
  TASK_TODO_MARKER,
  TASK_UPDATE_MARKER,
} from '@eevee/shared';
import { createMCPClient, type MCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import { generateText, tool, type LanguageModel, type ToolSet } from 'ai';
import { z } from 'zod/v4';
import { stripTerminalNoise, truncateToolText } from './compaction.js';
import { globalWarmMcpPool, type WarmMcpPool } from './mcp-pool.js';
import { EeveeSecretGuard, type TaskRuntimeCredentials } from './secrets.js';
import { BUILTIN_SKILLS, BUILTIN_SKILL_NAMES, type BuiltinSkillName } from './skills.js';
import {
  downscaleMcpBase64Image,
  loadSharp,
  PlaywrightSnapshotTracker,
} from './snapshot-pruner.js';

const execFileAsync = promisify(execFile);

export interface EeveeTodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface EeveePauseSignal {
  message: string;
  kind: 'action' | 'input' | 'payment';
  inputRequestId?: string;
  checkpoint?: string;
}

export interface EeveeToolsContext {
  workspaceDir: string;
  stateDir: string;
  holdAliveFile: string;
  safeEnv: NodeJS.ProcessEnv;
  runtime: TaskRuntimeCredentials | null;
  secretGuard: EeveeSecretGuard;
  loadedSkills: Set<BuiltinSkillName>;
  todos: EeveeTodoItem[];
  onMarker: (markerLine: string) => void;
  onPause: (signal: EeveePauseSignal) => void;
  cheapModel?: LanguageModel | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

const MAX_TEXT_ARTIFACT_LEN = 450_000;
const MAX_IMAGE_ARTIFACT_LEN = 880_000;
const MAX_BINARY_ARTIFACT_BYTES = 10 * 1024 * 1024;
const MAX_HTTP_FETCH_BYTES = 2 * 1024 * 1024;
const DEFAULT_HTTP_FETCH_CHARS = 14_000;

const BLOCKED_FETCH_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
  'fd00:ec2::254',
]);

export function isBlockedFetchHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return BLOCKED_FETCH_HOSTS.has(lower);
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

/** Strips scripts/styles/markup from HTML into compact, readable plain text + page title. */
export function extractReadableHtmlText(html: string): { title: string | null; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]!.replace(/\s+/g, ' ').trim()) || null : null;

  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:p|div|section|article|main|header|footer|aside|nav|li|ul|ol|tr|td|th|table|blockquote|pre|h[1-6]|br|hr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const text = decodeHtmlEntities(stripped)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, text };
}

const BOT_WALL_RE =
  /\b(?:just a moment\.\.\.|verify you are human|checking your browser|cf-turnstile|challenge-platform|attention required!\s*\|\s*cloudflare|access denied|datadome|perimeterx|incapsula|enable cookies and javascript|please enable javascript)\b/i;

const SPA_SHELL_RE = /id=["'](?:root|app|__next|__nuxt)["']|__NEXT_DATA__|window\.__INITIAL_STATE__/i;

/** Detects bot-protection walls or empty JS-required SPA shells where Chrome is needed. */
export function detectJsOrBotWall(status: number, rawHtml: string, extractedText: string): string | null {
  if ((status === 403 || status === 429 || status === 503) && BOT_WALL_RE.test(rawHtml)) {
    return 'anti_bot_challenge';
  }
  if (BOT_WALL_RE.test(extractedText.slice(0, 1_500))) {
    return 'js_or_bot_wall';
  }
  if (rawHtml.length > 4_000 && extractedText.length < 180 && SPA_SHELL_RE.test(rawHtml)) {
    return 'js_spa_shell';
  }
  return null;
}

async function readResponseTextBounded(res: Response, maxBytes: number): Promise<{ text: string; truncatedBytes: boolean }> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { text: Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8'), truncatedBytes: true };
    }
    return { text, truncatedBytes: false };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let truncatedBytes = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (received + value.byteLength > maxBytes) {
        const remaining = maxBytes - received;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        truncatedBytes = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      received += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncatedBytes };
}

function guessMime(ext: string, kind: string): string {
  const e = ext.toLowerCase();
  if (kind === 'pdf' || e === '.pdf') return 'application/pdf';
  if (e === '.png') return 'image/png';
  if (e === '.jpg' || e === '.jpeg') return 'image/jpeg';
  if (e === '.webp') return 'image/webp';
  if (e === '.gif') return 'image/gif';
  if (e === '.svg') return 'image/svg+xml';
  if (e === '.pkpass') return 'application/vnd.apple.pkpass';
  if (e === '.ics') return 'text/calendar';
  if (e === '.csv') return 'text/csv';
  if (e === '.json') return 'application/json';
  if (e === '.txt' || e === '.md') return 'text/plain';
  if (e === '.zip') return 'application/zip';
  return 'application/octet-stream';
}

async function compressImageIfNeeded(
  srcPath: string,
  rawBuf: Buffer,
  currentMime: string,
): Promise<{ buf: Buffer; mime: string }> {
  if (`data:${currentMime};base64,${rawBuf.toString('base64')}`.length <= MAX_IMAGE_ARTIFACT_LEN) {
    return { buf: rawBuf, mime: currentMime };
  }
  // Fast path: in-process native `sharp` (~15ms, zero subprocess spawn).
  try {
    const sharp = await loadSharp();
    if (sharp) {
      for (const [maxDim, quality] of [
        [1600, 86],
        [1400, 78],
        [1200, 70],
      ] as const) {
        const outBuf = await sharp(rawBuf)
          .resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality, mozjpeg: true })
          .toBuffer();
        if (`data:image/jpeg;base64,${outBuf.toString('base64')}`.length <= MAX_IMAGE_ARTIFACT_LEN) {
          return { buf: outBuf, mime: 'image/jpeg' };
        }
      }
    }
  } catch {
    // Fall through to Python PIL / ffmpeg fallbacks
  }
  const tmpOut = join(tmpdir(), `eevee-img-${randomBytes(6).toString('hex')}.jpg`);
  try {
    const pyScript = [
      'import sys',
      'from PIL import Image',
      'im = Image.open(sys.argv[1]).convert("RGB")',
      'max_dim = int(sys.argv[3])',
      'if max(im.size) > max_dim: im.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)',
      'im.save(sys.argv[2], "JPEG", quality=int(sys.argv[4]), optimize=True)',
    ].join('; ');
    for (const [maxDim, quality] of [
      [1600, 86],
      [1400, 78],
      [1200, 70],
    ] as const) {
      try {
        execFileSync('python3', ['-c', pyScript, srcPath, tmpOut, String(maxDim), String(quality)], {
          stdio: 'ignore',
          timeout: 8_000,
        });
        const outBuf = readFileSync(tmpOut);
        if (`data:image/jpeg;base64,${outBuf.toString('base64')}`.length <= MAX_IMAGE_ARTIFACT_LEN) {
          return { buf: outBuf, mime: 'image/jpeg' };
        }
      } catch {
        // try next compression tier
      }
    }
    for (const [scale, q] of [
      ['1600', '4'],
      ['1280', '6'],
    ] as const) {
      try {
        execFileSync(
          'ffmpeg',
          ['-y', '-i', srcPath, '-vf', `scale='min(${scale},iw)':-2`, '-q:v', q, tmpOut],
          { stdio: 'ignore', timeout: 8_000 },
        );
        const outBuf = readFileSync(tmpOut);
        if (`data:image/jpeg;base64,${outBuf.toString('base64')}`.length <= MAX_IMAGE_ARTIFACT_LEN) {
          return { buf: outBuf, mime: 'image/jpeg' };
        }
      } catch {
        // try next fallback
      }
    }
  } finally {
    try {
      unlinkSync(tmpOut);
    } catch {
      // ignore
    }
  }
  return { buf: rawBuf, mime: currentMime };
}

function resolveWorkspacePath(workspaceDir: string, rawPath: string): string {
  return isAbsolute(rawPath) ? rawPath : resolve(workspaceDir, rawPath);
}

async function postTaskRuntime(
  runtime: TaskRuntimeCredentials | null,
  subpath: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  if (!runtime) {
    return { ok: false, status: 0, data: { message: 'Task runtime API is not configured.' } };
  }
  const url = `${runtime.serverUrl.replace(/\/+$/, '')}/v1/task-runtime/${encodeURIComponent(runtime.taskId)}${subpath}`;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${runtime.token}`,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text().catch(() => '');
    let data: Record<string, unknown> = {};
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      data = { message: text.slice(0, 300) };
    }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: { message: err instanceof Error ? err.message : String(err) },
    };
  }
}

function runBashCommand(
  command: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    const child = spawn('bash', ['-c', command], {
      cwd: opts.cwd,
      env: opts.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const killTree = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, sig);
        else process.kill(child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      }
    };

    const onAbort = () => killTree('SIGTERM');
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), 2_000).unref?.();
    }, opts.timeoutMs);
    timer.unref?.();

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolvePromise({ exitCode: code ?? 1, stdout, stderr, timedOut });
    };

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 200_000) stdout = stdout.slice(-200_000);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 100_000) stderr = stderr.slice(-100_000);
    });
    child.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(1);
    });
    child.on('close', (code) => finish(code));
  });
}

export function buildEeveeNativeTools(ctx: EeveeToolsContext): ToolSet {
  const fetchImpl = ctx.fetchImpl ?? fetch;

  const saveArtifactImpl = async (input: {
    kind: 'doc' | 'table' | 'image' | 'pdf' | 'file';
    title: string;
    filePath?: string;
    content?: string;
    summary?: string;
    sendToChat?: boolean;
    caption?: string;
  }) => {
    let kind = input.kind;
    let mimeType = '';
    let encodedContent = '';
    let sizeBytes = 0;

    if (input.filePath) {
      const fullPath = resolveWorkspacePath(ctx.workspaceDir, input.filePath);
      if (!existsSync(fullPath)) return { ok: false, error: `File not found: ${fullPath}` };
      const st = statSync(fullPath);
      if (st.size > MAX_BINARY_ARTIFACT_BYTES) {
        return { ok: false, error: `File exceeds 10 MB limit (${st.size} bytes).` };
      }
      sizeBytes = st.size;
      const ext = extname(fullPath).toLowerCase();
      mimeType = guessMime(ext, kind);
      if (kind === 'image' || mimeType.startsWith('image/')) {
        kind = 'image';
        const rawBuf = readFileSync(fullPath);
        const compressed = await compressImageIfNeeded(fullPath, rawBuf, mimeType);
        mimeType = compressed.mime;
        sizeBytes = compressed.buf.length;
        encodedContent = `data:${mimeType};base64,${compressed.buf.toString('base64')}`;
      } else if (kind === 'pdf' || kind === 'file' || !mimeType.startsWith('text/')) {
        const rawBuf = readFileSync(fullPath);
        encodedContent = `data:${mimeType};base64,${rawBuf.toString('base64')}`;
      } else {
        encodedContent = ctx.secretGuard.scrubText(readFileSync(fullPath, 'utf8').slice(0, MAX_TEXT_ARTIFACT_LEN));
      }
    } else if (typeof input.content === 'string') {
      encodedContent = ctx.secretGuard.scrubText(input.content.slice(0, MAX_TEXT_ARTIFACT_LEN));
      sizeBytes = Buffer.byteLength(encodedContent, 'utf8');
      mimeType = kind === 'table' ? 'text/csv' : 'text/markdown';
    } else {
      return { ok: false, error: 'Either filePath or content is required.' };
    }

    const id = `art_${randomBytes(6).toString('hex')}`;
    const title = input.title.trim() || (input.filePath ? basename(input.filePath) : 'Deliverable');

    if (ctx.runtime) {
      const uploadRes = await postTaskRuntime(
        ctx.runtime,
        '/artifacts',
        {
          id,
          kind,
          title,
          ...(input.summary ? { summary: input.summary } : {}),
          mimeType,
          sizeBytes,
          content: encodedContent,
          sendToChat: Boolean(input.sendToChat),
          ...(input.caption ? { caption: input.caption } : {}),
        },
        fetchImpl,
      );
      if (!uploadRes.ok && input.sendToChat) {
        return { ok: false, error: `Artifact upload failed (${uploadRes.status}): ${String(uploadRes.data.message || '')}` };
      }
    }

    const inlineMarkerPayload: Record<string, unknown> = {
      id,
      kind,
      title,
      ...(input.summary ? { summary: input.summary } : {}),
      mimeType,
      sizeBytes,
      ...(encodedContent.length <= 220_000 ? { content: encodedContent } : {}),
    };
    ctx.onMarker(TASK_ARTIFACT_MARKER + JSON.stringify(inlineMarkerPayload));
    return { ok: true, id, kind, title, sizeBytes, sentToChat: Boolean(input.sendToChat) };
  };

  const tools: ToolSet = {
    http_fetch: tool({
      description:
        'Fast lightweight HTTP GET/HEAD fetch for public web pages, docs, RSS, and JSON APIs without waking or driving Chrome (~10x faster and far fewer tokens than browser snapshots). Strips HTML boilerplate into clean text and flags JS-only/bot-walled pages so you can fall back to `agent_browser` or `browser_navigate`. Supports blind `{{secret:NAME}}` placeholders.',
      inputSchema: z.object({
        url: z.string().url().describe('Public http:// or https:// URL to fetch.'),
        method: z.enum(['GET', 'HEAD']).optional().describe('HTTP method (default GET).'),
        headers: z
          .array(z.object({ name: z.string().min(1), value: z.string() }))
          .max(16)
          .optional()
          .describe('Optional HTTP headers as [{ name, value }].'),
        maxChars: z.number().int().min(500).max(40_000).optional().describe('Max characters to return (default 14000).'),
        timeoutSeconds: z.number().int().min(1).max(30).optional().describe('Request timeout in seconds (default 15).'),
      }),
      execute: async (rawInput) => {
        const resolved = await ctx.secretGuard.resolveToolInput('http_fetch', rawInput);
        if (!resolved.ok) return { ok: false, error: resolved.reason };

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(resolved.input.url);
        } catch {
          return { ok: false, error: 'Invalid URL.' };
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          return { ok: false, error: `Unsupported URL protocol: ${parsedUrl.protocol}` };
        }
        if (isBlockedFetchHost(parsedUrl.hostname)) {
          return { ok: false, error: `Blocked metadata host: ${parsedUrl.hostname}` };
        }

        const method = resolved.input.method ?? 'GET';
        const maxChars = resolved.input.maxChars ?? DEFAULT_HTTP_FETCH_CHARS;
        const timeoutMs = (resolved.input.timeoutSeconds ?? 15) * 1000;

        const reqHeaders = new Headers({
          'user-agent': 'Mozilla/5.0 (compatible; EeveeBot/1.0; +https://eevee.work)',
          accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
        });
        if (resolved.input.headers) {
          for (const h of resolved.input.headers) {
            reqHeaders.set(h.name, h.value);
          }
        }

        const ctrl = new AbortController();
        const onParentAbort = () => ctrl.abort(ctx.signal?.reason);
        ctx.signal?.addEventListener('abort', onParentAbort, { once: true });
        const timer = setTimeout(() => ctrl.abort(new Error(`http_fetch timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();

        try {
          const res = await fetchImpl(parsedUrl.toString(), {
            method,
            headers: reqHeaders,
            redirect: 'follow',
            signal: ctrl.signal,
          });
          const finalUrl = res.url || parsedUrl.toString();
          try {
            const finalHost = new URL(finalUrl).hostname;
            if (isBlockedFetchHost(finalHost)) {
              return { ok: false, error: `Blocked redirect to metadata host: ${finalHost}` };
            }
          } catch {
            // ignore non-standard final URL
          }

          const contentType = (res.headers.get('content-type') || '').toLowerCase();
          const contentLength = res.headers.get('content-length');
          if (method === 'HEAD') {
            return {
              ok: res.ok,
              status: res.status,
              url: ctx.secretGuard.scrubText(finalUrl),
              contentType,
              ...(contentLength ? { contentLength: Number(contentLength) || contentLength } : {}),
            };
          }

          const isTextLike =
            !contentType ||
            contentType.startsWith('text/') ||
            contentType.includes('json') ||
            contentType.includes('xml') ||
            contentType.includes('javascript') ||
            contentType.includes('xhtml');

          if (!isTextLike) {
            await res.body?.cancel().catch(() => {});
            return {
              ok: false,
              status: res.status,
              url: ctx.secretGuard.scrubText(finalUrl),
              contentType,
              error: `Non-text content-type (${contentType}). Use bash (curl -o) to download binary files or agent_browser to view them.`,
            };
          }

          const { text: rawBody, truncatedBytes } = await readResponseTextBounded(res, MAX_HTTP_FETCH_BYTES);

          if (contentType.includes('json')) {
            let formatted = rawBody;
            try {
              formatted = JSON.stringify(JSON.parse(rawBody), null, 2);
            } catch {
              // keep raw text if invalid JSON
            }
            const scrubbed = truncateToolText(ctx.secretGuard.scrubText(formatted), maxChars);
            return {
              ok: res.ok,
              status: res.status,
              url: ctx.secretGuard.scrubText(finalUrl),
              contentType,
              ...(truncatedBytes ? { truncatedBytes: true } : {}),
              content: scrubbed,
            };
          }

          if (contentType.includes('html') || contentType.includes('xhtml') || /^\s*<!doctype\s+html|<html\b/i.test(rawBody)) {
            const { title, text } = extractReadableHtmlText(rawBody);
            const wallReason = detectJsOrBotWall(res.status, rawBody, text);
            const scrubbed = truncateToolText(ctx.secretGuard.scrubText(text), maxChars);
            return {
              ok: res.ok && !wallReason,
              status: res.status,
              url: ctx.secretGuard.scrubText(finalUrl),
              contentType,
              ...(title ? { title: ctx.secretGuard.scrubText(title) } : {}),
              ...(truncatedBytes ? { truncatedBytes: true } : {}),
              ...(wallReason
                ? {
                    needsBrowser: true,
                    wallReason,
                    hint: 'Page appears to require JavaScript or anti-bot verification. Open it with agent_browser instead.',
                  }
                : {}),
              content: scrubbed,
            };
          }

          const scrubbed = truncateToolText(ctx.secretGuard.scrubText(rawBody), maxChars);
          return {
            ok: res.ok,
            status: res.status,
            url: ctx.secretGuard.scrubText(finalUrl),
            contentType,
            ...(truncatedBytes ? { truncatedBytes: true } : {}),
            content: scrubbed,
          };
        } catch (err) {
          return {
            ok: false,
            error: ctx.secretGuard.scrubText(err instanceof Error ? err.message : String(err)),
          };
        } finally {
          clearTimeout(timer);
          ctx.signal?.removeEventListener('abort', onParentAbort);
        }
      },
    }),

    agent_browser: tool({
      description:
        'Fast Rust CDP browser CLI attached to live Chrome on port 9222. Core commands: `["open", "<url>"]`, `["snapshot", "-i"]` (compact interactive `@eN` refs), `["click", "@e1"]`, `["fill", "@e2", "text"]`, `["press", "Enter"]`, `["get", "text", "@e3"]`, `["get", "url"]`, `["eval", "<js>"]`, `["tab"]`, `["wait", "1000"]`, `["screenshot", "/tmp/out.png"]`. Supports blind `{{secret:NAME}}` placeholders.',
      inputSchema: z.object({
        args: z
          .array(z.string().min(1))
          .min(1)
          .max(12)
          .describe('Subcommand and arguments, e.g. ["open", "https://example.com"] or ["snapshot", "-i"] or ["click", "@e2"].'),
        timeoutSeconds: z.number().int().min(1).max(120).optional().describe('Timeout in seconds (default 30).'),
      }),
      execute: async (rawInput) => {
        const resolved = await ctx.secretGuard.resolveToolInput('agent_browser', rawInput);
        if (!resolved.ok) return { ok: false, error: resolved.reason };
        const cliArgs = ['--cdp', '9222', ...resolved.input.args];
        try {
          const { stdout, stderr } = await execFileAsync('agent-browser', cliArgs, {
            cwd: ctx.workspaceDir,
            env: ctx.safeEnv,
            timeout: (resolved.input.timeoutSeconds ?? 30) * 1000,
            maxBuffer: 2 * 1024 * 1024,
            signal: ctx.signal,
          });
          const out = truncateToolText(stripTerminalNoise(ctx.secretGuard.scrubText(stdout || '')), 14_000);
          const err = truncateToolText(stripTerminalNoise(ctx.secretGuard.scrubText(stderr || '')), 4_000);
          return {
            ok: true,
            ...(out ? { stdout: out } : {}),
            ...(err ? { stderr: err } : {}),
          };
        } catch (err) {
          const e = err as { stdout?: string; stderr?: string; message?: string; code?: string | number };
          const out = truncateToolText(stripTerminalNoise(ctx.secretGuard.scrubText(e.stdout || '')), 8_000);
          const stderr = truncateToolText(
            stripTerminalNoise(ctx.secretGuard.scrubText(e.stderr || e.message || String(err))),
            4_000,
          );
          return {
            ok: false,
            error: stderr || 'agent-browser failed',
            ...(out ? { stdout: out } : {}),
          };
        }
      },
    }),

    bash: tool({
      description:
        'Execute a bash command on Eevee’s persistent Linux machine in /data/workspace. Supports blind `{{secret:NAME}}` placeholders (resolved via env vars and automatically scrubbed from output).',
      inputSchema: z.object({
        command: z.string().min(1).describe('Shell command to run in bash -c.'),
        cwd: z.string().optional().describe('Working directory (defaults to /data/workspace).'),
        timeoutSeconds: z.number().int().min(1).max(300).optional().describe('Timeout in seconds (default 60).'),
      }),
      execute: async (rawInput) => {
        const resolved = await ctx.secretGuard.resolveToolInput('bash', rawInput, { isBash: true });
        if (!resolved.ok) return { ok: false, error: resolved.reason };
        const cwd = resolved.input.cwd ? resolveWorkspacePath(ctx.workspaceDir, resolved.input.cwd) : ctx.workspaceDir;
        mkdirSync(cwd, { recursive: true });
        const result = await runBashCommand(resolved.input.command, {
          cwd,
          env: ctx.safeEnv,
          timeoutMs: (resolved.input.timeoutSeconds ?? 60) * 1000,
          signal: ctx.signal,
        });
        const stdout = truncateToolText(stripTerminalNoise(ctx.secretGuard.scrubText(result.stdout)), 16_000);
        const stderr = truncateToolText(stripTerminalNoise(ctx.secretGuard.scrubText(result.stderr)), 8_000);
        return {
          ok: result.exitCode === 0 && !result.timedOut,
          exitCode: result.exitCode,
          ...(result.timedOut ? { timedOut: true } : {}),
          ...(stdout ? { stdout } : {}),
          ...(stderr ? { stderr } : {}),
        };
      },
    }),

    read_file: tool({
      description: 'Read a UTF-8 text file (optional 1-based line range).',
      inputSchema: z.object({
        path: z.string().min(1),
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional(),
      }),
      execute: async (input) => {
        const denied = ctx.secretGuard.checkProbeDenied('read_file', input);
        if (denied) return { ok: false, error: denied };
        const fullPath = resolveWorkspacePath(ctx.workspaceDir, input.path);
        if (!existsSync(fullPath)) return { ok: false, error: `File not found: ${fullPath}` };
        try {
          const text = readFileSync(fullPath, 'utf8');
          const lines = text.split('\n');
          const start = Math.max(1, input.startLine ?? 1);
          const end = Math.min(lines.length, input.endLine ?? Math.min(lines.length, start + 299));
          const slice = lines.slice(start - 1, end).join('\n');
          return {
            ok: true,
            path: fullPath,
            totalLines: lines.length,
            range: `${start}-${end}`,
            content: truncateToolText(ctx.secretGuard.scrubText(slice), 18_000),
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    }),

    write_file: tool({
      description: 'Create or overwrite a UTF-8 file in the workspace. Supports blind `{{secret:NAME}}` placeholders.',
      inputSchema: z.object({
        path: z.string().min(1),
        content: z.string(),
      }),
      execute: async (rawInput) => {
        const resolved = await ctx.secretGuard.resolveToolInput('write_file', rawInput);
        if (!resolved.ok) return { ok: false, error: resolved.reason };
        const fullPath = resolveWorkspacePath(ctx.workspaceDir, resolved.input.path);
        try {
          mkdirSync(resolve(fullPath, '..'), { recursive: true });
          writeFileSync(fullPath, resolved.input.content, 'utf8');
          return { ok: true, path: fullPath, bytes: Buffer.byteLength(resolved.input.content, 'utf8') };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    }),

    edit_file: tool({
      description: 'Replace an exact string occurrence inside a workspace file.',
      inputSchema: z.object({
        path: z.string().min(1),
        target: z.string().min(1),
        replacement: z.string(),
      }),
      execute: async (rawInput) => {
        const resolved = await ctx.secretGuard.resolveToolInput('edit_file', rawInput);
        if (!resolved.ok) return { ok: false, error: resolved.reason };
        const fullPath = resolveWorkspacePath(ctx.workspaceDir, resolved.input.path);
        if (!existsSync(fullPath)) return { ok: false, error: `File not found: ${fullPath}` };
        try {
          const current = readFileSync(fullPath, 'utf8');
          if (!current.includes(resolved.input.target)) {
            return { ok: false, error: 'Target text not found in file.' };
          }
          const updated = current.replace(resolved.input.target, resolved.input.replacement);
          writeFileSync(fullPath, updated, 'utf8');
          return { ok: true, path: fullPath };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    }),

    load_skill: tool({
      description: `Load a built-in Eevee skill playbook (${BUILTIN_SKILL_NAMES.join(', ')}).`,
      inputSchema: z.object({
        name: z.enum(BUILTIN_SKILL_NAMES as [BuiltinSkillName, ...BuiltinSkillName[]]),
      }),
      execute: async ({ name }) => {
        ctx.loadedSkills.add(name);
        return { ok: true, name, instructions: BUILTIN_SKILLS[name].body };
      },
    }),

    todo_set: tool({
      description: 'Set the task checklist (2–6 short steps) shown live to the user.',
      inputSchema: z.object({
        steps: z
          .array(
            z.object({
              content: z.string().min(1),
              status: z.enum(['pending', 'in_progress', 'completed']).default('pending'),
            }),
          )
          .min(1)
          .max(10),
        title: z.string().optional().describe('Optional short 2–6 word task title.'),
      }),
      execute: async ({ steps, title }) => {
        ctx.todos.splice(
          0,
          ctx.todos.length,
          ...steps.map((s) => ({ content: s.content.trim(), status: s.status })),
        );
        ctx.onMarker(TASK_TODO_MARKER + JSON.stringify(ctx.todos));
        if (title?.trim()) {
          ctx.onMarker(TASK_TITLE_MARKER + JSON.stringify({ title: title.trim() }));
        }
        return { ok: true, steps: ctx.todos };
      },
    }),

    todo_update: tool({
      description: 'Update the status (1-based index) of a checklist step.',
      inputSchema: z.object({
        index: z.number().int().min(1).describe('1-based index in the checklist.'),
        status: z.enum(['pending', 'in_progress', 'completed', 'deleted']),
        content: z.string().optional(),
      }),
      execute: async ({ index, status, content }) => {
        const i = index - 1;
        if (i < 0 || i >= ctx.todos.length) {
          return { ok: false, error: `Invalid step index ${index} (have ${ctx.todos.length} steps).` };
        }
        if (status === 'deleted') {
          ctx.todos.splice(i, 1);
        } else {
          ctx.todos[i]!.status = status;
          if (content?.trim()) ctx.todos[i]!.content = content.trim();
        }
        ctx.onMarker(TASK_TODO_MARKER + JSON.stringify(ctx.todos));
        return { ok: true, steps: ctx.todos };
      },
    }),

    task_update: tool({
      description: 'Send a brief live progress status line to the user.',
      inputSchema: z.object({
        message: z.string().min(1).max(200),
      }),
      execute: async ({ message }) => {
        const trimmed = message.trim();
        ctx.onMarker(TASK_UPDATE_MARKER + JSON.stringify({ message: trimmed, kind: 'progress' }));
        // Fire runtime notification asynchronously so progress updates never stall the agent step.
        void postTaskRuntime(ctx.runtime, '/update', { message: trimmed, kind: 'progress' }, fetchImpl).catch(() => {});
        return { ok: true };
      },
    }),

    task_pause: tool({
      description: 'Pause the task when human intervention is required (e.g. external verification) and save a checkpoint.',
      inputSchema: z.object({
        message: z.string().min(1).describe('What you need the user to do.'),
        checkpoint: z.string().optional().describe('Where you stopped so you can resume cleanly.'),
        nextStep: z.string().optional(),
      }),
      execute: async ({ message, checkpoint, nextStep }) => {
        const summary = checkpoint?.trim() || message.trim();
        await postTaskRuntime(
          ctx.runtime,
          '/pause',
          { message: message.trim(), kind: 'action', checkpoint: summary, ...(nextStep ? { nextStep } : {}) },
          fetchImpl,
        );
        ctx.onMarker(TASK_PAUSE_MARKER + JSON.stringify({ message: message.trim(), kind: 'action', checkpoint: summary }));
        ctx.onPause({ message: message.trim(), kind: 'action', checkpoint: summary });
        return { ok: true, paused: true, note: 'Task paused. Stop immediately.' };
      },
    }),

    request_input: tool({
      description:
        'Request true secrets ONLY (passwords, OTP/2FA codes, API keys) via a secure inline chat card. Automatically pauses the task until the user submits.',
      inputSchema: z.object({
        title: z.string().min(1),
        description: z.string().optional(),
        fields: z
          .array(
            z.object({
              name: z.string().min(1),
              label: z.string().min(1),
              kind: z.enum(['secret', 'otp', 'text']).default('secret'),
              placeholder: z.string().optional(),
            }),
          )
          .min(1),
        linkUrl: z.string().url().optional(),
        linkLabel: z.string().optional(),
        checkpoint: z.string().optional(),
      }),
      execute: async (input) => {
        const res = await postTaskRuntime(
          ctx.runtime,
          '/inputs',
          {
            title: input.title,
            ...(input.description ? { description: input.description } : {}),
            fields: input.fields,
            ...(input.linkUrl ? { link: { label: input.linkLabel || input.title, url: input.linkUrl } } : {}),
            ...(input.checkpoint ? { checkpoint: input.checkpoint } : {}),
            pause: true,
          },
          fetchImpl,
        );
        if (!res.ok) {
          return { ok: false, error: String(res.data.message || `HTTP ${res.status}`) };
        }
        const req = (res.data.request ?? {}) as { id?: string; fields?: Array<{ name: string }> };
        const refs = Array.isArray(req.fields) ? req.fields.map((f) => `{{secret:${f.name}}}`).join(', ') : '';
        const pauseMsg = `Waiting for secure input: ${input.title}`;
        ctx.onMarker(
          TASK_PAUSE_MARKER +
            JSON.stringify({
              message: pauseMsg,
              kind: 'input',
              ...(req.id ? { inputRequestId: req.id } : {}),
              ...(input.checkpoint ? { checkpoint: input.checkpoint } : {}),
            }),
        );
        ctx.onPause({
          message: pauseMsg,
          kind: 'input',
          ...(req.id ? { inputRequestId: req.id } : {}),
          ...(input.checkpoint ? { checkpoint: input.checkpoint } : {}),
        });
        return {
          ok: true,
          paused: true,
          requestId: req.id,
          refs,
          note: 'Secure input card sent. Stop immediately; task will resume automatically once submitted.',
        };
      },
    }),

    request_payment: tool({
      description:
        'Show an inline payment approval card in chat with exact merchant, line items, and total, then pause until the user approves.',
      inputSchema: z.object({
        merchant: z.string().min(1),
        amount: z.string().min(1).describe('Exact total with currency, e.g. "$363 MXN" or "$42.50 USD".'),
        url: z.string().url().optional(),
        description: z.string().optional(),
        verb: z.enum(['Pay', 'Book']).optional(),
        cardName: z.string().optional().describe('Optional Vault card name.'),
        items: z
          .array(z.object({ label: z.string(), value: z.string() }))
          .optional()
          .describe('Line items shown on the payment card.'),
        checkpoint: z.string().optional(),
      }),
      execute: async (input) => {
        const cpSummary =
          input.checkpoint?.trim() ||
          `Ready to pay ${input.amount} at ${input.merchant}${input.description ? ` (${input.description})` : ''}`;
        const res = await postTaskRuntime(
          ctx.runtime,
          '/payment-approval',
          {
            merchant: input.merchant,
            amount: input.amount,
            ...(input.url ? { merchantUrl: input.url } : {}),
            ...(input.description ? { description: input.description } : {}),
            ...(input.verb ? { ctaVerb: input.verb } : {}),
            ...(input.cardName ? { cardName: input.cardName } : {}),
            ...(input.items ? { items: input.items } : {}),
            checkpoint: cpSummary,
            pause: true,
          },
          fetchImpl,
        );
        if (!res.ok) {
          return { ok: false, error: String(res.data.message || `HTTP ${res.status}`) };
        }
        const req = (res.data.request ?? {}) as { id?: string };
        const pauseMsg = `Waiting for payment approval: ${input.amount} at ${input.merchant}`;
        ctx.onMarker(
          TASK_PAUSE_MARKER +
            JSON.stringify({
              message: pauseMsg,
              kind: 'input',
              ...(req.id ? { inputRequestId: req.id } : {}),
              checkpoint: cpSummary,
            }),
        );
        ctx.onPause({
          message: pauseMsg,
          kind: 'payment',
          ...(req.id ? { inputRequestId: req.id } : {}),
          checkpoint: cpSummary,
        });
        return {
          ok: true,
          paused: true,
          requestId: req.id,
          note: 'Payment approval card sent. Stop immediately; you will resume with temporary card secret refs once approved.',
        };
      },
    }),

    wait_bank: tool({
      description: 'Notify the user to approve a 3DS / bank-app push challenge and extend VM keep-alive.',
      inputSchema: z.object({
        bank: z.string().min(1),
        message: z.string().min(1),
        timeoutSeconds: z.number().int().min(30).max(360).optional(),
      }),
      execute: async ({ bank, message, timeoutSeconds }) => {
        const ttlSec = timeoutSeconds ?? 300;
        try {
          mkdirSync(ctx.stateDir, { recursive: true });
          writeFileSync(
            ctx.holdAliveFile,
            JSON.stringify({ holdAliveUntil: Date.now() + ttlSec * 1000 }),
            'utf8',
          );
        } catch {
          // ignore
        }
        const res = await postTaskRuntime(
          ctx.runtime,
          '/payment/wait-bank',
          { bank, message, timeoutSeconds: ttlSec },
          fetchImpl,
        );
        return { ok: res.ok, ...res.data };
      },
    }),

    confirm_payment: tool({
      description: 'Confirm the merchant accepted the payment, revoke card secrets, and mark the card Paid.',
      inputSchema: z.object({
        receipt: z.string().min(1).describe('Order or confirmation number.'),
        amount: z.string().optional(),
      }),
      execute: async ({ receipt, amount }) => {
        const res = await postTaskRuntime(
          ctx.runtime,
          '/payment/confirm',
          { receipt, ...(amount ? { amount } : {}) },
          fetchImpl,
        );
        return { ok: res.ok, ...res.data };
      },
    }),

    fail_payment: tool({
      description: 'Mark an approved payment as failed/declined and revoke card secrets.',
      inputSchema: z.object({
        reason: z.string().min(1),
      }),
      execute: async ({ reason }) => {
        const res = await postTaskRuntime(ctx.runtime, '/payment/fail', { reason }, fetchImpl);
        return { ok: res.ok, ...res.data };
      },
    }),

    save_artifact: tool({
      description:
        'Save a deliverable (cropped screenshot image, downloaded PDF/ticket/file, or user-requested doc/table). Set sendToChat=true to deliver directly into chat.',
      inputSchema: z.object({
        kind: z.enum(['doc', 'table', 'image', 'pdf', 'file']),
        title: z.string().min(1).describe('Specific descriptive title of what this file/image shows.'),
        filePath: z.string().optional().describe('Path to a local file on disk.'),
        content: z.string().optional().describe('Inline text content (for doc/table when filePath is omitted).'),
        summary: z.string().optional(),
        sendToChat: z.boolean().optional(),
        caption: z.string().optional(),
      }),
      execute: (input) => saveArtifactImpl(input),
    }),

    send_file: tool({
      description: 'Deliver a downloaded ticket, PDF, boarding pass, receipt, or image directly into the user’s chat.',
      inputSchema: z.object({
        filePath: z.string().min(1),
        title: z.string().optional(),
        caption: z.string().optional(),
      }),
      execute: async ({ filePath, title, caption }) => {
        const fullPath = resolveWorkspacePath(ctx.workspaceDir, filePath);
        if (!existsSync(fullPath)) return { ok: false, error: `File not found: ${fullPath}` };
        const ext = extname(fullPath).toLowerCase();
        const kind =
          ext === '.pdf'
            ? 'pdf'
            : ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)
              ? 'image'
              : 'file';
        return saveArtifactImpl({
          kind,
          title: title?.trim() || basename(fullPath),
          filePath: fullPath,
          sendToChat: true,
          ...(caption ? { caption } : {}),
        });
      },
    }),
  };

  if (ctx.cheapModel) {
    const cheapModel = ctx.cheapModel;
    tools.extract_with_luna = tool({
      description:
        'Use the ultra-cheap Luna model ($0.10/1M, zero reasoning latency) to extract structured facts, prices, links, or summaries from a large text dump OR local file (`filePath`) without bloating your main context.',
      inputSchema: z.object({
        question: z.string().min(1).describe('Exact data to extract.'),
        text: z.string().optional().describe('Raw text or page content to scan (optional if filePath is given).'),
        filePath: z
          .string()
          .optional()
          .describe('Path to a local file to read and extract from directly without pulling raw contents into main context.'),
      }),
      execute: async ({ question, text, filePath }) => {
        let source = text ?? '';
        if (!source && filePath) {
          const denied = ctx.secretGuard.checkProbeDenied('extract_with_luna', { filePath });
          if (denied) return { ok: false, error: denied };
          const fullPath = resolveWorkspacePath(ctx.workspaceDir, filePath);
          if (!existsSync(fullPath)) return { ok: false, error: `File not found: ${fullPath}` };
          try {
            source = readFileSync(fullPath, 'utf8');
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        }
        if (!source.trim()) {
          return { ok: false, error: 'Either non-empty text or filePath is required.' };
        }
        const scrubbed = ctx.secretGuard.scrubText(source.slice(0, 120_000));
        try {
          const out = await generateText({
            model: cheapModel,
            system: 'Extract only the requested facts accurately and concisely from the provided text. Never invent values.',
            prompt: `Request: ${question}\n\nSource text:\n${scrubbed}`,
            maxOutputTokens: 2048,
            providerOptions: {
              openai: {
                reasoningEffort: 'none',
                textVerbosity: 'low',
                // One-shot extraction dump: opt out of 1.25x implicit OpenAI cache writes.
                promptCacheOptions: { mode: 'explicit' },
                store: false,
              },
              anthropic: {
                effort: 'low',
              },
              google: {
                thinkingConfig: {
                  thinkingLevel: 'minimal',
                },
                cacheControl: { mode: 'OFF' },
              },
            },
            abortSignal: ctx.signal,
          });
          return { ok: true, extracted: truncateToolText(ctx.secretGuard.scrubText(out.text), 8_000) };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    });
  }

  return tools;
}

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  serverUrl?: string;
  headers?: Record<string, string>;
}

export interface ConnectedMcpTools {
  tools: ToolSet;
  closeAll: () => Promise<void>;
  warnings: string[];
}

const MCP_CONNECT_TIMEOUT_MS = 10_000;

/** Core browser tools kept eagerly loaded; secondary/rare tools (including screenshots on non-visual tasks) can be deferred via OpenAI `tool_search`. */
const EAGER_BROWSER_TOOLS: ReadonlySet<string> = new Set([
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_press_key',
  'browser_evaluate',
  'browser_tabs',
  'browser_wait_for',
]);

const EAGER_CORE_NATIVE_TOOLS: ReadonlySet<string> = new Set([
  'http_fetch',
  'agent_browser',
  'bash',
  'read_file',
  'write_file',
  'edit_file',
  'todo_set',
  'todo_update',
  'task_update',
  'save_artifact',
  'send_file',
  'extract_with_luna',
]);

/**
 * Tools safe to invoke from OpenAI Programmatic Tool Calling ("Code Mode") scripts.
 * Strictly excludes payment, pause, secret-input, and destructive/side-effecting tools.
 */
export const PROGRAMMATIC_ELIGIBLE_TOOLS: ReadonlySet<string> = new Set([
  'http_fetch',
  'agent_browser',
  'bash',
  'read_file',
  'extract_with_luna',
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_evaluate',
  'browser_tabs',
  'browser_wait_for',
]);

const CHECKOUT_NATIVE_TOOLS: ReadonlySet<string> = new Set([
  'request_payment',
  'wait_bank',
  'confirm_payment',
  'fail_payment',
]);

/**
 * Decides whether a tool schema should be marked `defer_loading: true` for OpenAI `tool_search`.
 * Keeps the hot path (~15-20 tools) immediately available while deferring rare browser tools,
 * `browser_take_screenshot` on non-visual tasks, `computer_*` fallback tools, non-checkout
 * payment tools, and extra remote MCP tools—slashing input token overhead and keeping tasks DOM-first.
 */
export function shouldDeferToolForOpenAi(toolName: string, initialSkills: ReadonlySet<BuiltinSkillName>): boolean {
  if (
    toolName === 'tool_search' ||
    toolName === 'programmatic_tool_calling' ||
    toolName === 'anthropic_tool_search' ||
    toolName === 'advisor'
  ) {
    return false;
  }
  if (toolName === 'agent_browser') return !initialSkills.has('browser');
  if (EAGER_CORE_NATIVE_TOOLS.has(toolName)) return false;
  if (CHECKOUT_NATIVE_TOOLS.has(toolName)) {
    return !initialSkills.has('checkout');
  }
  if (toolName === 'browser_take_screenshot') {
    return !initialSkills.has('visual');
  }
  if (toolName.startsWith('browser_')) {
    // Pure coding/shell tasks (no `browser` skill) defer all browser_* schemas (~1.8K tokens/step saved).
    if (!initialSkills.has('browser')) return true;
    return !EAGER_BROWSER_TOOLS.has(toolName);
  }
  // Defer computer_* fallback, load_skill/task_pause/request_input, and remote MCP tools on demand.
  return true;
}

/**
 * Applies deferred-loading metadata (`deferLoading: true`) for OpenAI `tool_search` and/or
 * Anthropic `tool_search_tool_bm25_20251119`, plus OpenAI `allowedCallers: ['direct', 'programmatic']`
 * on batch-safe tools when Programmatic Tool Calling ("Code Mode") is enabled.
 */
export function applyOpenAiDeferredToolOptions(
  tools: ToolSet,
  initialSkills: ReadonlySet<BuiltinSkillName>,
  opts: { enableProgrammatic?: boolean; enableOpenAiDefer?: boolean; enableAnthropicDefer?: boolean } = {},
): { tools: ToolSet; deferredCount: number; programmaticCount: number } {
  const enableOpenAiDefer = opts.enableOpenAiDefer !== false;
  const enableAnthropicDefer = opts.enableAnthropicDefer === true;
  let deferredCount = 0;
  let programmaticCount = 0;
  const out: ToolSet = {};
  for (const [name, def] of Object.entries(tools)) {
    const defer = shouldDeferToolForOpenAi(name, initialSkills);
    const allowProgrammatic = Boolean(opts.enableProgrammatic && PROGRAMMATIC_ELIGIBLE_TOOLS.has(name));
    if (defer) deferredCount += 1;
    if (allowProgrammatic) programmaticCount += 1;
    const attachOpenAi = (defer && enableOpenAiDefer) || allowProgrammatic;
    const attachAnthropic = defer && enableAnthropicDefer;
    if (attachOpenAi || attachAnthropic) {
      const existingPo = (def as { providerOptions?: Record<string, Record<string, unknown>> }).providerOptions ?? {};
      out[name] = {
        ...def,
        providerOptions: {
          ...existingPo,
          ...(attachOpenAi
            ? {
                openai: {
                  ...(existingPo.openai ?? {}),
                  ...(defer && enableOpenAiDefer ? { deferLoading: true } : {}),
                  ...(allowProgrammatic ? { allowedCallers: ['direct', 'programmatic'] as const } : {}),
                },
              }
            : {}),
          ...(attachAnthropic
            ? {
                anthropic: {
                  ...(existingPo.anthropic ?? {}),
                  deferLoading: true,
                },
              }
            : {}),
        },
      };
    } else {
      out[name] = def;
    }
  }
  return { tools: out, deferredCount, programmaticCount };
}

async function sanitizeMcpOutput(
  toolName: string,
  raw: unknown,
  secretGuard: EeveeSecretGuard,
  snapshotTracker: PlaywrightSnapshotTracker,
): Promise<unknown> {
  const isBrowserTool = toolName.startsWith('browser_');
  const scrubAndPruneText = (text: string): string =>
    isBrowserTool ? snapshotTracker.process(text) : truncateToolText(text);

  const scrubbed = secretGuard.scrubOutput(raw);
  if (!scrubbed || typeof scrubbed !== 'object') {
    return typeof scrubbed === 'string' ? scrubAndPruneText(scrubbed) : scrubbed;
  }
  const rec = scrubbed as Record<string, unknown>;
  if (Array.isArray(rec.content)) {
    const nextContent = await Promise.all(
      rec.content.map(async (item) => {
        if (!item || typeof item !== 'object') return item;
        const part = item as Record<string, unknown>;
        if (part.type === 'text' && typeof part.text === 'string') {
          return { ...part, text: scrubAndPruneText(part.text) };
        }
        if (part.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string') {
          const resized = await downscaleMcpBase64Image(part.data, part.mimeType);
          return { ...part, data: resized.data, mimeType: resized.mimeType };
        }
        return item;
      }),
    );
    return {
      ...rec,
      content: nextContent,
    };
  }
  return scrubbed;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolvePromise, rejectPromise) => {
    timer = setTimeout(() => {
      rejectPromise(new Error(`Timed out after ${timeoutMs}ms connecting to ${label}`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (val) => {
        if (timer) clearTimeout(timer);
        resolvePromise(val);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        rejectPromise(err);
      },
    );
  });
}

function buildStdioPoolKey(serverName: string, cfg: McpServerConfig, display: string | undefined): string {
  return JSON.stringify({
    serverName,
    command: cfg.command ?? '',
    args: cfg.args ?? [],
    env: cfg.env ?? {},
    display: display ?? '',
  });
}

/**
 * Connects configured stdio & HTTP MCP servers (`cua-driver` when needed + user remote MCPs)
 * via `@ai-sdk/mcp` and wraps every tool with Eevee's secret substitution, image downscaling,
 * and output scrubbing middleware.
 *
 * Local stdio servers (`computer`) are leased from `WarmMcpPool` so resumes and follow-up
 * tasks skip cold MCP spawn penalties while preserving strict per-task ownership.
 */
export async function connectEeveeMcpTools(opts: {
  mcpServers?: Record<string, McpServerConfig>;
  cuaDriverBin: string;
  baseEnv: NodeJS.ProcessEnv;
  secretGuard: EeveeSecretGuard;
  pool?: WarmMcpPool | null;
  connectTimeoutMs?: number;
  /** Skip connecting local `cua-driver` (`computer_*`) on pure coding/shell tasks to save startup time & RAM. */
  includeLocalComputerMcp?: boolean;
}): Promise<ConnectedMcpTools> {
  const directClients: MCPClient[] = [];
  const poolLeases: Array<{ release: (healthy?: boolean) => Promise<void>; markUnhealthy: () => void }> = [];
  const tools: ToolSet = {};
  const warnings: string[] = [];
  const pool = opts.pool === undefined ? globalWarmMcpPool : opts.pool;
  const connectTimeoutMs = opts.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS;
  const snapshotTracker = new PlaywrightSnapshotTracker();

  const servers: Record<string, McpServerConfig> = { ...(opts.mcpServers ?? {}) };
  if (opts.includeLocalComputerMcp === false) {
    if (servers.computer && !servers.computer.url && !servers.computer.serverUrl) {
      delete servers.computer;
    }
  } else if (!servers.computer) {
    servers.computer = { command: opts.cuaDriverBin, args: ['mcp'] };
  } else if (servers.computer.command === 'cua-driver' && opts.cuaDriverBin !== 'cua-driver') {
    servers.computer = { ...servers.computer, command: opts.cuaDriverBin };
  }

  const baseEnvStrings: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.baseEnv)) {
    if (typeof v === 'string') baseEnvStrings[k] = v;
  }

  await Promise.all(
    Object.entries(servers).map(async ([serverName, cfg]) => {
      if (!cfg) return;
      try {
        const url = cfg.url || cfg.serverUrl;
        let serverTools: ToolSet;
        let markUnhealthy: (() => void) | undefined;

        if (url) {
          const client = await withTimeout(
            createMCPClient({
              transport: {
                type: 'http',
                url,
                ...(cfg.headers && Object.keys(cfg.headers).length > 0 ? { headers: cfg.headers } : {}),
              },
            }),
            connectTimeoutMs,
            `MCP server "${serverName}"`,
          );
          directClients.push(client);
          serverTools = await withTimeout(client.tools(), connectTimeoutMs, `MCP tools "${serverName}"`);
        } else if (cfg.command) {
          const spawnLocal = async () => {
            const transport = new StdioMCPTransport({
              command: cfg.command!,
              args: cfg.args ?? [],
              env: { ...baseEnvStrings, ...(cfg.env ?? {}) },
              stderr: 'pipe',
            });
            const client = await withTimeout(
              createMCPClient({ transport }),
              connectTimeoutMs,
              `MCP server "${serverName}"`,
            );
            const discovered = await withTimeout(client.tools(), connectTimeoutMs, `MCP tools "${serverName}"`);
            return { client, tools: discovered };
          };

          if (pool) {
            const key = buildStdioPoolKey(serverName, cfg, baseEnvStrings.DISPLAY);
            const lease = await pool.acquire(key, spawnLocal);
            let healthy = true;
            const handle = {
              release: () => lease.release(healthy),
              markUnhealthy: () => {
                healthy = false;
              },
            };
            poolLeases.push(handle);
            markUnhealthy = handle.markUnhealthy;
            serverTools = lease.entry.tools;
          } else {
            const created = await spawnLocal();
            directClients.push(created.client);
            serverTools = created.tools;
          }
        } else {
          return;
        }

        for (const [rawName, mcpTool] of Object.entries(serverTools)) {
          const safePrefix = serverName.replace(/[^a-zA-Z0-9_-]/g, '_');
          const toolName =
            rawName.startsWith(`${safePrefix}_`) || rawName.startsWith(`${safePrefix}-`)
              ? rawName
              : `${safePrefix}_${rawName}`;
          const origExecute = mcpTool.execute;
          tools[toolName] = {
            ...mcpTool,
            ...(origExecute
              ? {
                  execute: async (input: unknown, execOpts: Parameters<typeof origExecute>[1]) => {
                    const resolved = await opts.secretGuard.resolveToolInput(toolName, input);
                    if (!resolved.ok) {
                      return { isError: true, content: [{ type: 'text', text: resolved.reason }] };
                    }
                    try {
                      const rawOut = await origExecute(resolved.input, execOpts);
                      return await sanitizeMcpOutput(toolName, rawOut, opts.secretGuard, snapshotTracker);
                    } catch (err) {
                      // Transport/process failure on a pooled local MCP client: evict from pool on release.
                      markUnhealthy?.();
                      throw err;
                    }
                  },
                }
              : {}),
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`MCP server "${serverName}" failed to connect: ${msg}`);
      }
    }),
  );

  return {
    tools,
    warnings,
    closeAll: async () => {
      await Promise.allSettled([
        ...directClients.map((c) => c.close()),
        ...poolLeases.map((l) => l.release()),
      ]);
    },
  };
}

/**
 * Background pre-warmer called on worker boot so even the very first hosted task on a freshly
 * woken Fly Machine skips the 2–4s cold spawn of `playwright-mcp` and `cua-driver mcp`.
 */
export function prewarmDefaultLocalMcpServers(opts: {
  cuaDriverBin: string;
  display: string;
  baseEnv?: NodeJS.ProcessEnv;
  pool?: WarmMcpPool;
  connectTimeoutMs?: number;
}): void {
  const pool = opts.pool ?? globalWarmMcpPool;
  const timeoutMs = opts.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS;
  const envStrings: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.baseEnv ?? process.env)) {
    if (typeof v === 'string') envStrings[k] = v;
  }
  envStrings.DISPLAY = opts.display;

  const targets: Array<[string, McpServerConfig]> = [
    ['computer', { command: opts.cuaDriverBin, args: ['mcp'] }],
  ];

  for (const [serverName, cfg] of targets) {
    const key = buildStdioPoolKey(serverName, cfg, envStrings.DISPLAY);
    void pool.prewarm(key, async () => {
      const transport = new StdioMCPTransport({
        command: cfg.command!,
        args: cfg.args ?? [],
        env: envStrings,
        stderr: 'pipe',
      });
      const client = await withTimeout(
        createMCPClient({ transport }),
        timeoutMs,
        `prewarm MCP "${serverName}"`,
      );
      const discovered = await withTimeout(client.tools(), timeoutMs, `prewarm MCP tools "${serverName}"`);
      return { client, tools: discovered };
    });
  }
}
